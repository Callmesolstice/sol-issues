// sol-issues: monitoring HQ feeder.
//
// Every 30 minutes: poll the Cloudflare Workers Observability Issues
// API, upsert rows into the Notion Sol.dev: Issues database (machine
// fields only; Triage is human-owned and never overwritten), and write
// Triage "Let go" back to Cloudflare as ignored. Every run leaves one
// Agent Run Log row; a missing row is a finding, so the subrequest
// budget reserves room for the log write (see budget.ts).
//
// Manual fire: POST /run with header x-trigger-token: <TRIGGER_SECRET>,
// or open /run?token=<TRIGGER_SECRET> in a browser.
// Health: GET /health.
import {
	resetSubrequests,
	subrequestsUsed,
	workLeft,
} from "./budget";
import { listIssues, patchIssueStatus, type CfIssue } from "./cloudflare";
import { notionToken, type Env } from "./env";
import {
	createIssueRow,
	loadIssueRows,
	loadWorkerPages,
	updateIssueRow,
	writeRunLog,
	type NotionProps,
} from "./notion";

const STATUS_LABEL: Record<CfIssue["status"], string> = {
	active: "Active",
	resolved: "Resolved",
	ignored: "Ignored",
};

function richText(content: string): unknown {
	return { rich_text: [{ text: { content: content.slice(0, 2000) } }] };
}

function isoFromEpochSeconds(sec: number | null): string | null {
	if (sec === null || sec <= 0) return null;
	return new Date(sec * 1000).toISOString();
}

// Machine-owned properties for one issue. Triage is deliberately absent
// here; it is set once at create time and never touched again.
function machineProps(
	issue: CfIssue,
	workerPageId: string | undefined,
): NotionProps {
	const props: NotionProps = {
		Issue: { title: [{ text: { content: issue.title.slice(0, 2000) } }] },
		cf_issue_id: richText(issue.id),
		service: richText(issue.service),
		status: { select: { name: STATUS_LABEL[issue.status] } },
		count: { number: issue.count },
	};
	if (issue.type) props.type = richText(issue.type);
	if (issue.fingerprint) props.fingerprint = richText(issue.fingerprint);
	const first = isoFromEpochSeconds(issue.firstObserved);
	if (first) props.first_observed = { date: { start: first } };
	const last = isoFromEpochSeconds(issue.lastObserved);
	if (last) props.last_observed = { date: { start: last } };
	if (workerPageId) {
		props["→ Worker"] = { relation: [{ id: workerPageId }] };
	}
	return props;
}

interface RunSummary {
	status: "Success" | "Partial" | "Failed";
	digest: string;
	pagesTouched: number;
	errors: string | null;
	metrics: Record<string, number>;
}

async function runOnce(
	env: Env,
	trigger: "Schedule" | "Manual",
): Promise<RunSummary> {
	const metrics: Record<string, number> = {};
	const failures: string[] = [];
	let created = 0;
	let updated = 0;
	let writtenBack = 0;
	let deferred = 0;

	const token = await notionToken(env);
	if (!token) {
		return {
			status: "Failed",
			digest: "Issues: no Notion token available (store + secret both empty)",
			pagesTouched: 0,
			errors: "notion token missing",
			metrics,
		};
	}
	if (!env.CF_ACCOUNT_ID || env.CF_ACCOUNT_ID === "REPLACE_WITH_ACCOUNT_ID") {
		const summary: RunSummary = {
			status: "Failed",
			digest: "Issues: CF_ACCOUNT_ID var not set yet, nothing polled",
			pagesTouched: 0,
			errors: "CF_ACCOUNT_ID placeholder",
			metrics,
		};
		await writeRunLog(env, token, { ...summary, trigger, metrics: null });
		return summary;
	}

	try {
		const { issues, deferredPages } = await listIssues(env);
		metrics.polled = issues.length;
		if (deferredPages) deferred += 1;

		const { rows, deferred: rowsDeferred } = await loadIssueRows(env, token);
		if (rowsDeferred) deferred += 1;
		const { pages: workerPages, source } = await loadWorkerPages(env, token);
		metrics.registry_source = source === "registry" ? 1 : 0;

		// Active first, then most recently observed: the freshest signal
		// syncs first if the subrequest budget ever runs short. Writes
		// are capped by the budget itself (workLeft), not a fixed count;
		// overflow defers to the next run and the digest says so.
		const ordered = [...issues].sort((a, b) => {
			const rank = (s: CfIssue["status"]) => (s === "active" ? 0 : 1);
			if (rank(a.status) !== rank(b.status)) {
				return rank(a.status) - rank(b.status);
			}
			return (b.lastObserved ?? 0) - (a.lastObserved ?? 0);
		});

		for (const issue of ordered) {
			const existing = rows.get(issue.id);

			// Write-back: Triage "Let go" + still active in Cloudflare
			// means ignore it there. Naturally idempotent: once ignored,
			// the condition stops matching. "Resolved" is never written
			// automatically; resolving is a human confirmation.
			if (
				existing?.triage === "Let go" &&
				issue.status === "active" &&
				workLeft() > 0
			) {
				try {
					await patchIssueStatus(env, issue.id, "ignored");
					writtenBack += 1;
					issue.status = "ignored";
				} catch (err) {
					failures.push(
						`write-back ${issue.id}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}

			if (workLeft() <= 0) {
				deferred += 1;
				continue;
			}
			const props = machineProps(issue, workerPages.get(issue.service));
			try {
				if (existing) {
					await updateIssueRow(env, token, existing.pageId, props);
					updated += 1;
				} else {
					props.Triage = { select: { name: "New" } };
					await createIssueRow(env, token, props);
					created += 1;
				}
			} catch (err) {
				failures.push(
					`upsert ${issue.id}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		metrics.created = created;
		metrics.updated = updated;
		metrics.written_back = writtenBack;
		metrics.deferred = deferred;
		metrics.failed = failures.length;
		metrics.subrequests = subrequestsUsed();

		const ok = created + updated + writtenBack;
		const status =
			failures.length === 0 ? "Success" : ok > 0 ? "Partial" : "Failed";
		const digest =
			`Issues: ${issues.length} polled, ${created} created, ` +
			`${updated} updated, ${writtenBack} written back (ignored), ` +
			`${deferred} deferred, ${failures.length} failed` +
			(source === "fallback"
				? " (registry not shared; fallback worker map)"
				: "");
		const summary: RunSummary = {
			status,
			digest,
			pagesTouched: created + updated,
			errors: failures.length ? failures.join("\n") : null,
			metrics,
		};
		await writeRunLog(env, token, {
			...summary,
			trigger,
			metrics: JSON.stringify(metrics),
		});
		return summary;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const summary: RunSummary = {
			status: "Failed",
			digest: `Issues: run failed before completing: ${message}`,
			pagesTouched: created + updated,
			errors: message,
			metrics,
		};
		await writeRunLog(env, token, {
			...summary,
			trigger,
			metrics: JSON.stringify(metrics),
		});
		return summary;
	}
}

export default {
	async scheduled(
		_event: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		resetSubrequests();
		ctx.waitUntil(runOnce(env, "Schedule"));
	},

	async fetch(req: Request, env: Env): Promise<Response> {
		const url = new URL(req.url);
		if (url.pathname === "/health") {
			return Response.json({ ok: true, worker: "sol-issues" });
		}
		// Manual fire: POST with the x-trigger-token header, or GET with
		// ?token=<TRIGGER_SECRET> so a browser visit can start a run.
		if (url.pathname === "/run" && (req.method === "POST" || req.method === "GET")) {
			const token =
				req.headers.get("x-trigger-token") ?? url.searchParams.get("token");
			if (!env.TRIGGER_SECRET || token !== env.TRIGGER_SECRET) {
				return new Response("unauthorized", { status: 401 });
			}
			resetSubrequests();
			const summary = await runOnce(env, "Manual");
			return Response.json(summary);
		}
		return new Response("not found", { status: 404 });
	},
};

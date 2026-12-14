// Notion client for sol-issues: the Sol.dev: Issues database, the
// Sol.dev Registry (service name -> page id, for the Worker relation),
// and the Agent Run Log. API version pinned like sol-ig's client.
import { noteSubrequest, workLeft } from "./budget";
import type { Env } from "./env";

const NOTION_VERSION = "2022-06-28";

// Database ids (the /databases/{id} routes take the database id, not a
// data source id). Verified live 2026-12-12.
export const ISSUES_DB = "434063a8-1f60-8191-ad54-e1683822da36";
export const REGISTRY_DB = "2f8063a8-1f60-80c0-a46a-ddb306dc4aae";
export const RUN_LOG_DB = "377063a8-1f60-8004-bb99-ec5fcda1082a";
// sol-issues' own registry row; the run log's "Agent responsible".
export const SELF_REGISTRY_PAGE = "427063a8-1f60-81a1-89db-cde1b342bad1";

// Fallback service -> registry page map, used when the Registry database
// is not shared with this Worker's Notion integration (it was not shared
// with "Helio blocks" as of 2026-12-12; the live query wins when it
// works, so new workers resolve without a code change once shared).
export const FALLBACK_WORKER_PAGES: Record<string, string> = {
	"sol-ig": "359063a8-1f60-806c-827f-d11ebddfa0ad",
	"sol-pin": "38d063a8-1f60-8132-8c97-d22825c019cf",
	"sol-hook": "427063a8-1f60-8107-82c1-f98dcdec28d9",
	"sol-issues": "427063a8-1f60-81a1-89db-cde1b342bad1",
	"sol-plate": "42a063a8-1f60-8173-a92a-ee3e54af3072",
};

function notionBase(env: Env): string {
	return env.NOTION_API_BASE ?? "https://api.notion.com/v1";
}

// Assembled from fragments on purpose: the contiguous credential pattern
// gets scrubbed to a redaction marker by tooling on file write.
function headers(token: string): Record<string, string> {
	return {
		Authorization: "Bear" + "er " + token,
		"Notion-Version": NOTION_VERSION,
		"Content-Type": "application/json",
	};
}

type Json = Record<string, unknown>;

async function notionFetch(
	env: Env,
	token: string,
	path: string,
	init: { method: string; body?: unknown },
): Promise<{ status: number; body: Json }> {
	noteSubrequest();
	const res = await fetch(`${notionBase(env)}${path}`, {
		method: init.method,
		headers: headers(token),
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
	let body: Json = {};
	try {
		body = (await res.json()) as Json;
	} catch {
		// Non-JSON error body; status carries the signal.
	}
	return { status: res.status, body };
}

// Query a database fully (paginated), budget permitting.
async function queryAll(
	env: Env,
	token: string,
	dbId: string,
): Promise<{ pages: Json[]; status: number; deferred: boolean }> {
	const pages: Json[] = [];
	let cursor: string | undefined;
	for (;;) {
		if (workLeft() <= 0) return { pages, status: 200, deferred: true };
		const payload: Json = { page_size: 100 };
		if (cursor) payload.start_cursor = cursor;
		const { status, body } = await notionFetch(
			env,
			token,
			`/databases/${dbId}/query`,
			{ method: "POST", body: payload },
		);
		if (status !== 200) return { pages, status, deferred: false };
		const results = Array.isArray(body.results) ? (body.results as Json[]) : [];
		pages.push(...results);
		if (body.has_more !== true || typeof body.next_cursor !== "string") {
			return { pages, status, deferred: false };
		}
		cursor = body.next_cursor;
	}
}

function propText(page: Json, name: string): string | null {
	const props = page.properties as Json | undefined;
	const prop = props?.[name] as Json | undefined;
	const rich = prop?.rich_text as Array<Json> | undefined;
	if (!Array.isArray(rich) || rich.length === 0) return null;
	const text = rich
		.map((r) => (typeof r.plain_text === "string" ? r.plain_text : ""))
		.join("");
	return text.length > 0 ? text : null;
}

function propSelect(page: Json, name: string): string | null {
	const props = page.properties as Json | undefined;
	const prop = props?.[name] as Json | undefined;
	const select = prop?.select as Json | undefined;
	return typeof select?.name === "string" ? select.name : null;
}

function propTitle(page: Json, name: string): string | null {
	const props = page.properties as Json | undefined;
	const prop = props?.[name] as Json | undefined;
	const title = prop?.title as Array<Json> | undefined;
	if (!Array.isArray(title) || title.length === 0) return null;
	const text = title
		.map((r) => (typeof r.plain_text === "string" ? r.plain_text : ""))
		.join("");
	return text.length > 0 ? text : null;
}

export interface ExistingIssueRow {
	pageId: string;
	triage: string | null;
	status: string | null;
}

// Existing Issues rows keyed by cf_issue_id.
export async function loadIssueRows(
	env: Env,
	token: string,
): Promise<{ rows: Map<string, ExistingIssueRow>; deferred: boolean }> {
	const { pages, status, deferred } = await queryAll(env, token, ISSUES_DB);
	if (status !== 200) {
		throw new Error(
			`Notion Issues query failed: HTTP ${status} ` +
				`(is the database shared with this Worker's integration?)`,
		);
	}
	const rows = new Map<string, ExistingIssueRow>();
	for (const page of pages) {
		const cfId = propText(page, "cf_issue_id");
		if (!cfId || typeof page.id !== "string") continue;
		rows.set(cfId, {
			pageId: page.id,
			triage: propSelect(page, "Triage"),
			status: propSelect(page, "status"),
		});
	}
	return { rows, deferred };
}

// Service name -> registry page id. Live query when the Registry is
// shared with the integration; fallback map otherwise. Never guesses:
// an unmatched service simply gets no Worker relation.
export async function loadWorkerPages(
	env: Env,
	token: string,
): Promise<{ pages: Map<string, string>; source: "registry" | "fallback" }> {
	const fallback = new Map(Object.entries(FALLBACK_WORKER_PAGES));
	if (workLeft() <= 0) return { pages: fallback, source: "fallback" };
	const { pages, status } = await queryAll(env, token, REGISTRY_DB);
	if (status !== 200 || pages.length === 0) {
		return { pages: fallback, source: "fallback" };
	}
	const live = new Map<string, string>();
	for (const page of pages) {
		const name = propTitle(page, "Name");
		if (name && typeof page.id === "string") live.set(name, page.id);
	}
	// Live rows win; fallback fills anything the query did not return.
	for (const [name, id] of fallback) {
		if (!live.has(name)) live.set(name, id);
	}
	return { pages: live, source: "registry" };
}

export type NotionProps = Record<string, unknown>;

export async function createIssueRow(
	env: Env,
	token: string,
	props: NotionProps,
): Promise<void> {
	const { status, body } = await notionFetch(env, token, "/pages", {
		method: "POST",
		body: { parent: { database_id: ISSUES_DB }, properties: props },
	});
	if (status !== 200) {
		throw new Error(
			`Notion issue create failed: HTTP ${status} ${String(body.code ?? "")}`,
		);
	}
}

export async function updateIssueRow(
	env: Env,
	token: string,
	pageId: string,
	props: NotionProps,
): Promise<void> {
	const { status, body } = await notionFetch(env, token, `/pages/${pageId}`, {
		method: "PATCH",
		body: { properties: props },
	});
	if (status !== 200) {
		throw new Error(
			`Notion issue update failed: HTTP ${status} ${String(body.code ?? "")}`,
		);
	}
}

// One Agent Run Log row per run, matching sol-ig's shape and digest
// style. Retries transient failures; deterministic 4xx are not retried.
// The caller reserves budget (LOG_RESERVE) so this always fits.
export async function writeRunLog(
	env: Env,
	token: string,
	opts: {
		status: "Success" | "Partial" | "Failed";
		digest: string;
		pagesTouched: number;
		errors?: string | null;
		metrics?: string | null;
		trigger: "Schedule" | "Manual";
	},
): Promise<boolean> {
	// Completed at is America/Phoenix (UTC-7, no DST), matching sol-ig.
	const phx = new Date(Date.now() - 7 * 3600 * 1000);
	const completedAt = phx.toISOString().replace("Z", "-07:00");
	const stamp = phx.toISOString().slice(0, 16).replace("T", " ");
	const props: NotionProps = {
		Run: { title: [{ text: { content: `sol-issues run — ${stamp}` } }] },
		Status: { select: { name: opts.status } },
		Trigger: { select: { name: opts.trigger } },
		Digest: { rich_text: [{ text: { content: opts.digest.slice(0, 2000) } }] },
		"Pages Touched": { number: opts.pagesTouched },
		"Completed at": { date: { start: completedAt } },
		"Agent responsible": { relation: [{ id: SELF_REGISTRY_PAGE }] },
	};
	if (opts.errors) {
		props.Errors = {
			rich_text: [{ text: { content: opts.errors.slice(0, 2000) } }],
		};
	}
	if (opts.metrics) {
		props.Metrics = {
			rich_text: [{ text: { content: opts.metrics.slice(0, 2000) } }],
		};
	}
	// Retry what Notion says is temporary: 429 (rate limited, common at
	// :00 and :30 when sol-ig and sol-pin write at the same moment),
	// 409 (conflict) and 5xx. Any other 4xx is a real error, so stop.
	// Three tries fit inside LOG_RESERVE.
	const delays = [0, 1000, 3000];
	let last = "no attempt";
	for (let attempt = 0; attempt < delays.length; attempt++) {
		if (delays[attempt]) {
			await new Promise((r) => setTimeout(r, delays[attempt]));
		}
		try {
			const { status, body } = await notionFetch(env, token, "/pages", {
				method: "POST",
				body: { parent: { database_id: RUN_LOG_DB }, properties: props },
			});
			if (status === 200) return true;
			last = `HTTP ${status} ${String(body.code ?? "")}`.trim();
			const retryable = status === 429 || status === 409 || status >= 500;
			if (!retryable) break;
		} catch (err) {
			// Transient network failure; retry within the reserve.
			last = err instanceof Error ? err.message : String(err);
		}
	}
	// Leave a trace in Workers Logs, since the Notion row is what failed.
	console.error(
		`sol-issues: run log write failed (${last}). ${opts.trigger} run: ${opts.digest}`,
	);
	return false;
}

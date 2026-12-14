# sol-issues

Monitoring HQ feeder. Every 30 minutes it polls the Cloudflare Workers
Observability Issues API and upserts rows into the Notion
**Sol.dev: Issues** database, then writes one Agent Run Log row with a
digest. Triage is human-owned: the Worker sets it to New at create time
and never overwrites it. Triage "Let go" on a still-active issue writes
back to Cloudflare as ignored. "Resolved" is never written
automatically; resolving is a human confirmation.

Design notes:

- Upsert key is `cf_issue_id`. Machine fields (title, service, type,
  status, count, first/last observed, fingerprint, Worker relation)
  sync every run; Triage does not.
- The Worker relation resolves the API `service` string against the
  Sol.dev Registry by name. If the Registry database is not shared with
  this Worker's Notion integration, a small fallback map of known
  workers is used and the digest says so. Unmatched services get no
  relation; nothing is guessed.
- Subrequest budget (src/budget.ts, same pattern as sol-ig): 5,000
  subrequests per run, half of the Workers Paid cap of 10,000. Writes
  are limited by that budget rather than a fixed count, overflow defers
  to the next run, and budget is always reserved for the run-log write.
- Notion token: Secrets Store binding `NOTION_TOKEN_STORE` (same as
  sol-plate), with an optional classic `NOTION_ACCESS_TOKEN` secret
  override that wins when set. The token's integration must be connected
  to Sol.dev: Issues and the Agent Run Log ("Helio blocks" is, verified
  2026-12-12).

## Deploy handback (Solstice steps)

1. Cloudflare dashboard: Workers & Pages, create/connect the Worker from
   Git, repo `Callmesolstice/sol-issues`, root directory is the repo
   root. (Moved out of the Solasis-Broadcasting-CF monorepo on
   2026-12-13 so Cloudflare Git connect can build it from a repo root.
   No workspace dependencies; standalone.)
2. Set the `CF_ACCOUNT_ID` var (Big Sol account id, from the dashboard
   sidebar). Either edit the placeholder in wrangler.jsonc and push, or
   set it in the dashboard under Settings, Variables. Note: a dashboard
   var can be overwritten by the next Git deploy if wrangler.jsonc still
   carries the placeholder, so the wrangler.jsonc edit is the durable
   one. Until it is set, runs log a Failed row saying so.
3. Set secrets (Settings, Variables and Secrets, or `wrangler secret put`):
   - `CF_OBSERVABILITY_TOKEN`: the Workers Observability Edit token from
     Proton Pass.
   - `TRIGGER_SECRET`: a random string you invent; gates manual fires.
   - `NOTION_ACCESS_TOKEN`: only if the Secrets Store token cannot see
     the Issues database / Agent Run Log. If the first run's digest says
     the Issues query failed with HTTP 404, set this to the Helio blocks
     integration token.
4. Optional but recommended: share the Sol.dev Registry database with
   the same Notion integration, so Worker relation resolution is live
   instead of the fallback map.
5. First manual fire:
   `curl -X POST https://sol-issues.big-sol.workers.dev/run -H "x-trigger-token: <TRIGGER_SECRET>"`
   (adjust the subdomain if Cloudflare assigns a different one).
6. Verify: the response digest, a new "sol-issues run" row in the Agent
   Run Log, and rows landing in Sol.dev: Issues with Triage New. A
   missing run-log row is a finding, not a success.

## Manual fire from a browser

Open `https://sol-issues.big-sol.workers.dev/run?token=<TRIGGER_SECRET>`
(adjust the subdomain if yours differs). The token lands in browser
history and Workers Logs; it can only start a sync.

## Local dev

`pnpm dev` (or `npx wrangler dev`). Put mock values in `.dev.vars`
(never commit it). `CF_API_BASE` / `NOTION_API_BASE` vars can point the
Worker at local mock servers for testing; unset in production.

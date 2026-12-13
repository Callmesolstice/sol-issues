// Subrequest budget: Cloudflare caps how many outbound fetch calls one
// Worker invocation may make. Crossing the cap throws "Too many
// subrequests by single Worker invocation" — and the run-log write is
// itself a subrequest, so an over-budget run dies without leaving a row
// (sol-ig's silent runs of Nov 28, 2026). Every outbound call in the run
// path is counted here; phases stop while there is still room left for
// the run-log write, and defer the rest to the next run. Same pattern as
// sol-ig/src/budget.ts.
//
// Big Sol moved to Workers Paid on Dec 13, 2026: the hard cap went from
// 50 to 10,000 per invocation. The working budget is set at half of
// that (Solstice's call), so the other half stays as headroom. The
// budget is the guardrail that stops a runaway loop; keep it.
//
// The counter is module state, and Workers reuse isolates across
// invocations, so index.ts resets it at every entry point.
export const SUBREQUEST_LIMIT = 5000;
export const LOG_RESERVE = 6;

let used = 0;

export function resetSubrequests(): void {
	used = 0;
}

export function noteSubrequest(): void {
	used += 1;
}

export function subrequestsUsed(): number {
	return used;
}

// Room left for real work: the raw remainder minus what is held back so
// the finally-block run-log write always fits.
export function workLeft(): number {
	return SUBREQUEST_LIMIT - used - LOG_RESERVE;
}

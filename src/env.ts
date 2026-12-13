// Worker bindings contract. Secrets are set with `wrangler secret put`
// (or .dev.vars locally), never committed. See wrangler.jsonc + README.
export interface Env {
	// Cloudflare API token, Account > Workers Observability > Edit.
	CF_OBSERVABILITY_TOKEN: string;
	// Big Sol account id (var, not a secret). Placeholder until set.
	CF_ACCOUNT_ID: string;
	// Shared Notion token via Secrets Store (same binding as sol-plate).
	// The store binding resolves to a SecretsStoreSecret object.
	NOTION_TOKEN_STORE?: SecretsStoreSecret;
	// Optional classic secret override. When set it wins over the store,
	// for the case where the store token's integration cannot see the
	// Issues database / Agent Run Log.
	NOTION_ACCESS_TOKEN?: string;
	// Gates the manual POST /run route (x-trigger-token header).
	TRIGGER_SECRET: string;
	// Test-only API base overrides (local mock servers). Unset in prod.
	CF_API_BASE?: string;
	NOTION_API_BASE?: string;
}

// Resolve the Notion token: explicit classic secret first, then the
// Secrets Store binding. Returns null when neither is available.
export async function notionToken(env: Env): Promise<string | null> {
	if (env.NOTION_ACCESS_TOKEN) return env.NOTION_ACCESS_TOKEN;
	if (env.NOTION_TOKEN_STORE) {
		try {
			return await env.NOTION_TOKEN_STORE.get();
		} catch {
			return null;
		}
	}
	return null;
}

import { existsSync } from "node:fs";
import { bindings, defineConfig } from "cf/config";

// Miniflux MCP server. Deploy with `cf deploy`; see README.md.

// The custom domain is kept out of the repository. It comes from the
// MINIFLUX_DOMAIN environment variable, or from the gitignored `.deploy.env`
// file next to this config (a line like `MINIFLUX_DOMAIN=miniflux.example.com`).
// process.loadEnvFile does not overwrite variables that are already set, so an
// exported MINIFLUX_DOMAIN wins over the file.
const deployEnvFile = new URL(".deploy.env", import.meta.url);
if (existsSync(deployEnvFile)) {
	process.loadEnvFile(deployEnvFile);
}
const domain = process.env.MINIFLUX_DOMAIN?.trim().toLowerCase() || undefined;

// Catch typos such as a pasted "https://" or a trailing path before they reach
// Cloudflare: only a bare hostname is accepted.
if (domain && !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
	throw new Error(`MINIFLUX_DOMAIN must be a bare hostname such as miniflux.example.com, got "${domain}"`);
}

// Without a domain the Worker falls back to its workers.dev URL. A real deploy
// in that state can detach an existing custom domain, so say so loudly.
if (!domain) {
	console.warn(
		"MINIFLUX_DOMAIN is not set (no .deploy.env): the Worker will be served on workers.dev, not a custom domain.",
	);
}

export default defineConfig({
	worker: {
		name: "miniflux-mcp",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: [
			"nodejs_compat",
			"global_fetch_strictly_public",
		],
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		// Serve the Worker only on the custom domain. Setting `domains` turns off
		// the workers.dev URL by default, so OAuth sees a single public address.
		...(domain ? { domains: [domain] } : {}),
		env: {
			// Secrets: set on deploy with `cf deploy --secrets-file <file>`, never committed.
			MINIFLUX_API_KEY: bindings.secret(),
			LOGIN_PASSWORD: bindings.secret(),
			MINIFLUX_URL: bindings.text("https://reader.miniflux.app"),
			// Pin the OAuth issuer and resource URLs to the custom domain above.
			...(domain ? { PUBLIC_URL: bindings.text(`https://${domain}`) } : {}),
			// OAuth callbacks allowed to receive a sign-in code: Claude, ChatGPT, Cursor and Grok Bot
			// (www.cursor.com, Cursor desktop's loopback and cursor:// callbacks), Grok on grok.com, and
			// Antigravity (local and Remote Agents). Hosts allow https on the host and its subdomains,
			// `localhost` allows loopback http, and a full URI allows exactly that callback.
			ALLOWED_REDIRECT_HOSTS: bindings.text(
				"claude.ai,claude.com,chatgpt.com,cursor.com,grok.com,antigravity.google,antigravity.google.com,localhost,cursor://anysphere.cursor-mcp/oauth/callback",
			),
			ENABLE_DELETE_TOOLS: bindings.text("true"),
			ENABLE_ADMIN_TOOLS: bindings.text("false"),
			OAUTH_KV: bindings.kv({
				id: "7843d0d734e84d69bd8845e36983333f",
			}),
			AUTH_LIMITER: bindings.rateLimit({
				namespace: "41001",
				simple: {
					limit: 10,
					period: 60,
				},
			}),
			MCP_LIMITER: bindings.rateLimit({
				namespace: "41002",
				simple: {
					limit: 300,
					period: 60,
				},
			}),
		},
	},
});

// Miniflux MCP server for Cloudflare Workers, with OAuth sign-in for Claude custom connectors.
import OAuthProvider, { type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { hasPrivateUseRedirects, handleAuthorize, isAllowedRedirect } from "./auth";
import type { Env } from "./env";
import { iconResponse, serverIcons } from "./icon";
import { MinifluxClient } from "./miniflux";
import { createMcpServer } from "./tools";

const VERSION = "1.0.0";
const truthy = (v?: string) => /^(1|true|yes|on)$/i.test((v ?? "").trim());

/** Handles /mcp. The OAuth provider only lets requests with a valid access token reach this. */
const mcpHandler = {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    if (!env.MINIFLUX_URL || !env.MINIFLUX_API_KEY) {
      return Response.json(
        { error: "server_misconfigured", error_description: "MINIFLUX_URL and the MINIFLUX_API_KEY secret are required" },
        { status: 500 },
      );
    }
    const server = createMcpServer(
      new MinifluxClient(env.MINIFLUX_URL, env.MINIFLUX_API_KEY),
      { deleteTools: truthy(env.ENABLE_DELETE_TOOLS), adminTools: truthy(env.ENABLE_ADMIN_TOOLS) },
      {
        name: "miniflux",
        version: VERSION,
        // Icon URLs use the pinned public address when there is one, like the OAuth metadata does.
        icons: serverIcons((env.PUBLIC_URL?.trim().replace(/\/+$/, "") || new URL(request.url).origin).toLowerCase()),
        instructions:
          "Tools for the user's Miniflux RSS reader. Lists shorten article content to plain text; use get_entry for a full article.",
      },
    );
    // Stateless: a new server and transport per request, so no Durable Objects are needed.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

/** Everything that is not /mcp or an OAuth endpoint: the sign-in page and a small home page. */
const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/authorize") return handleAuthorize(request, env as Env & { OAUTH_PROVIDER: OAuthHelpers });
    if (request.method === "GET") {
      const icon = iconResponse(url.pathname);
      if (icon) return icon;
    }
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(`Miniflux MCP server ${VERSION}\nAdd this connector URL in Claude: ${url.origin}/mcp\n`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

function buildProvider(origin: string, env: Env) {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      resource_name: "Miniflux",
    },
    accessTokenTTL: 60 * 60, // 1 hour
    refreshTokenTTL: 90 * 24 * 60 * 60, // sign in again after 90 days
    // Callbacks with a private-use scheme (Cursor's cursor://) are refused by the library unless this
    // is on. It is only turned on when the allow-list names such a callback, and isAllowedRedirect
    // still limits requests to the exact URIs listed.
    allowPrivateUseRedirectUris: hasPrivateUseRedirects(env),
    clientRegistrationCallback: ({ clientMetadata }) => {
      // Register a client only if at least one of its redirect URIs is allowed. Requiring all of them
      // would turn away Cursor, which lists its https, loopback and cursor:// callbacks together. The
      // URI a sign-in actually uses is checked again on /authorize, so an unlisted one never gets a code.
      const uris = Array.isArray(clientMetadata.redirect_uris) ? (clientMetadata.redirect_uris as unknown[]) : [];
      const ok = uris.some((u) => typeof u === "string" && isAllowedRedirect(u, env));
      if (!ok) return { description: "redirect_uris must include an allowed callback (see ALLOWED_REDIRECT_HOSTS)" };
    },
  });
}

// One provider per public origin (and allow-list), built on first use because the
// resource URL and the redirect allow-list come from the Worker's configuration.
const providers = new Map<string, ReturnType<typeof buildProvider>>();

const AUTH_PATHS = new Set(["/authorize", "/token", "/register"]);

/**
 * Per-IP rate limits, checked before anything touches KV. The free plan allows only
 * 1,000 KV writes a day, and sign-in, registration and token requests each write to KV,
 * so this keeps one visitor from using them all up. /register also has a small shared limit.
 */
async function rateLimited(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const checks: Array<[RateLimit | undefined, string]> = [];
  if (AUTH_PATHS.has(pathname)) {
    checks.push([env.AUTH_LIMITER, `auth:${ip}`]);
    if (pathname === "/register") checks.push([env.AUTH_LIMITER, "register:all"]);
  } else if (pathname === "/mcp") {
    checks.push([env.MCP_LIMITER, `mcp:${ip}`]);
  }
  for (const [limiter, key] of checks) {
    if (limiter && !(await limiter.limit({ key })).success) {
      return new Response(JSON.stringify({ error: "rate_limited", error_description: "Too many requests, try again in a minute." }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "60" },
      });
    }
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const limited = await rateLimited(request, env);
    if (limited) return limited;
    const origin = (env.PUBLIC_URL?.trim().replace(/\/+$/, "") || new URL(request.url).origin).toLowerCase();
    const key = `${origin}|${env.ALLOWED_REDIRECT_HOSTS ?? ""}`;
    let provider = providers.get(key);
    if (!provider) {
      provider = buildProvider(origin, env);
      providers.set(key, provider);
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

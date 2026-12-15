export interface Env {
  OAUTH_KV: KVNamespace;
  /** Rate limiter for the sign-in endpoints (/authorize, /token, /register). Optional so local tests run without it. */
  AUTH_LIMITER?: RateLimit;
  /** Rate limiter for /mcp. */
  MCP_LIMITER?: RateLimit;
  /** Var: your Miniflux address, e.g. https://reader.miniflux.app */
  MINIFLUX_URL: string;
  /** Secret: a Miniflux API key (Settings → API Keys) */
  MINIFLUX_API_KEY: string;
  /** Secret: the password you type on the sign-in page (12+ characters) */
  LOGIN_PASSWORD: string;
  /** Optional: this Worker's public URL, e.g. https://miniflux-mcp.you.workers.dev */
  PUBLIC_URL?: string;
  ALLOWED_REDIRECT_HOSTS?: string;
  ENABLE_DELETE_TOOLS?: string;
  ENABLE_ADMIN_TOOLS?: string;
}

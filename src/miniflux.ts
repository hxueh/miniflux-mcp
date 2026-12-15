// Minimal Miniflux REST API client for Cloudflare Workers.
// Endpoints follow Miniflux's official Go client (miniflux.app/v2/client).

export class MinifluxError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type Query = Record<string, string | number | boolean | Array<string | number> | undefined>;

export class MinifluxClient {
  private readonly base: string;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
  ) {
    // Accept "https://rss.example.com", "https://rss.example.com/" or ".../v1".
    this.base = baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  }

  private buildUrl(path: string, query?: Query): string {
    const url = new URL(this.base + path);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) url.searchParams.append(key, String(item));
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  async request<T = unknown>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options: { query?: Query; body?: unknown; raw?: boolean } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      "X-Auth-Token": this.apiKey,
      "User-Agent": "miniflux-mcp",
      Accept: "application/json",
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    const response = await fetch(this.buildUrl(path, options.query), {
      method,
      headers,
      body,
      redirect: "manual",
    });

    if (response.status >= 300 && response.status < 400) {
      throw new MinifluxError(
        `Miniflux answered with a redirect (${response.status}). Check MINIFLUX_URL (use the final https address).`,
        response.status,
      );
    }

    if (!response.ok) {
      let detail = "";
      try {
        const text = await response.text();
        try {
          const parsed = JSON.parse(text) as { error_message?: string };
          detail = parsed.error_message ?? text;
        } catch {
          detail = text;
        }
      } catch {
        // ignore
      }
      const hint =
        response.status === 401
          ? " (the API key was refused; check MINIFLUX_API_KEY)"
          : response.status === 403
            ? " (this Miniflux user is not allowed to do this; admin tools need an admin user's API key)"
            : "";
      throw new MinifluxError(
        `Miniflux ${method} ${path} failed: ${response.status}${hint}${detail ? `: ${detail.slice(0, 500)}` : ""}`,
        response.status,
      );
    }

    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (options.raw) return text as T;
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  get<T = unknown>(path: string, query?: Query) {
    return this.request<T>("GET", path, { query });
  }
  post<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("POST", path, { body });
  }
  put<T = unknown>(path: string, body?: unknown, query?: Query) {
    return this.request<T>("PUT", path, { body, query });
  }
  delete<T = unknown>(path: string) {
    return this.request<T>("DELETE", path);
  }

  async healthcheck(): Promise<string> {
    const response = await fetch(this.base + "/healthcheck", { redirect: "manual" });
    const text = await response.text();
    if (!response.ok) throw new MinifluxError(`Healthcheck failed: ${response.status} ${text}`, response.status);
    return text;
  }
}

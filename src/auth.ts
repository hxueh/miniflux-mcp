// The /authorize page: one form that is both the login (password) and the consent screen.
import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./env";

const MAX_FAILURES = 5;
const LOCKOUT_SECONDS = 15 * 60;
const MIN_PASSWORD_LENGTH = 12;

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * OAuth callbacks of the MCP clients this server supports, used when ALLOWED_REDIRECT_HOSTS is unset:
 * Claude (claude.ai, claude.com), ChatGPT (chatgpt.com), Cursor and Grok Bot (www.cursor.com, plus
 * Cursor desktop's loopback and cursor:// callbacks), Grok on grok.com, and Antigravity
 * (antigravity.google locally, antigravity.google.com for Remote Agents).
 */
export const DEFAULT_ALLOWED_REDIRECTS =
  "claude.ai,claude.com,chatgpt.com,cursor.com,grok.com,antigravity.google,antigravity.google.com,localhost,cursor://anysphere.cursor-mcp/oauth/callback";

/**
 * The allow-list has three kinds of entry:
 * - a host such as `claude.ai`: https callbacks on that host or any subdomain of it;
 * - `localhost`: http callbacks on a loopback address, any port (native apps per RFC 8252);
 * - a full URI containing `://`, such as `cursor://anysphere.cursor-mcp/oauth/callback`: that exact
 *   callback only. This is how private-use schemes are allowed without opening up the whole scheme.
 * Hosts are lowercased; exact URIs keep their case because paths are case-sensitive.
 */
function allowedRedirectEntries(env: Env): { hosts: string[]; uris: string[] } {
  const hosts: string[] = [];
  const uris: string[] = [];
  for (const raw of (env.ALLOWED_REDIRECT_HOSTS ?? DEFAULT_ALLOWED_REDIRECTS).split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.includes("://")) uris.push(entry);
    else hosts.push(entry.toLowerCase());
  }
  return { hosts, uris };
}

/** Host entries of the allow-list (see allowedRedirectEntries). */
export function allowedRedirectHosts(env: Env): string[] {
  return allowedRedirectEntries(env).hosts;
}

/**
 * True when the allow-list names an exact callback with a private-use scheme (not http or https).
 * The OAuth library refuses such callbacks unless allowPrivateUseRedirectUris is on, so the provider
 * turns that option on only in this case; isAllowedRedirect still limits them to the listed URIs.
 */
export function hasPrivateUseRedirects(env: Env): boolean {
  return allowedRedirectEntries(env).uris.some((u) => !/^https?:\/\//i.test(u));
}

/**
 * True when the callback is allowed: an exact listed URI, an https URL on a listed host (or a
 * subdomain of one), or a loopback http URL when `localhost` is listed.
 */
export function isAllowedRedirect(uri: string, env: Env): boolean {
  const { hosts, uris } = allowedRedirectEntries(env);
  if (uris.includes(uri.trim())) return true;
  let host: string;
  try {
    const url = new URL(uri);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) return false;
    host = url.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (isLoopback(host)) return hosts.includes("localhost");
  return hosts.some((a) => host === a || host.endsWith(`.${a}`));
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

async function passwordMatches(given: string, expected: string): Promise<boolean> {
  // Compare HMAC digests so the comparison takes the same time whatever the input length.
  const key = await crypto.subtle.importKey(
    "raw",
    crypto.getRandomValues(new Uint8Array(32)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.sign("HMAC", key, enc.encode(given)),
    crypto.subtle.sign("HMAC", key, enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

async function failureCount(env: Env, ip: string): Promise<number> {
  const value = await env.OAUTH_KV.get(`login-fail:${ip}`);
  return value ? Number(value) || 0 : 0;
}

async function recordFailure(env: Env, ip: string, current: number): Promise<void> {
  await env.OAUTH_KV.put(`login-fail:${ip}`, String(current + 1), { expirationTtl: LOCKOUT_SECONDS });
}

/**
 * CSP form-action sources. Browsers also apply form-action to the redirect that follows a
 * form post, so the allowed OAuth callback hosts must be listed or the 302 back to Claude is blocked.
 */
export function formActionSources(env: Env): string {
  const sources = ["'self'"];
  const { hosts, uris } = allowedRedirectEntries(env);
  for (const host of hosts) {
    if (host === "localhost") sources.push("http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*");
    else if (/^[a-z0-9.-]+$/.test(host)) sources.push(`https://${host}`, `https://*.${host}`);
  }
  // CSP can't name a single custom-scheme URI, so an exact entry adds its scheme (`cursor:`), or its
  // origin for an http(s) URI. Which exact callback may receive a code is still decided by isAllowedRedirect.
  for (const uri of uris) {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1]?.toLowerCase();
    if (!scheme) continue;
    if (scheme === "http" || scheme === "https") {
      try {
        sources.push(new URL(uri).origin);
      } catch {
        // An unparseable entry can never match a callback either, so leave it out of the CSP.
      }
    } else {
      sources.push(`${scheme}:`);
    }
  }
  return [...new Set(sources)].join(" ");
}

function page(title: string, body: string, status = 200, headers?: Headers, formAction = "'self'"): Response {
  const h = headers ?? new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
  );
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Cache-Control", "no-store");
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<style>
body{font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;max-width:420px;margin:48px auto;padding:0 20px;color:#222}
h1{font-size:20px}.box{border:1px solid #ddd;border-radius:10px;padding:20px}
.muted{color:#666;font-size:14px}.warn{background:#fff4e5;border-radius:6px;padding:8px 10px;font-size:14px}
.err{background:#fdecea;border-radius:6px;padding:8px 10px;font-size:14px}
input[type=password]{width:100%;box-sizing:border-box;padding:10px;font-size:16px;margin:6px 0 14px;border:1px solid #bbb;border-radius:6px}
button{padding:10px 18px;font-size:15px;border-radius:6px;border:1px solid #888;background:#fff;cursor:pointer}
button.primary{background:#2563eb;border-color:#2563eb;color:#fff}
</style></head><body>${body}</body></html>`,
    { status, headers: h },
  );
}

function consentPage(details: ConsentDescription, handle: string, formAction: string, error?: string, headers?: Headers): Response {
  const name = escape(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>`
    : "This app registered itself; its name is not verified.";
  return page(
    "Sign in to Miniflux MCP",
    `<h1>Allow “${name}” to access your Miniflux?</h1>
<div class="box">
<p class="muted">${origin}<br>If you allow it, the token goes to <strong>${escape(details.redirectHost)}</strong></p>
${details.redirectIsLoopback ? '<p class="warn">The token goes to a program on your own computer. Continue only if you just started this sign-in from that program.</p>' : ""}
${error ? `<p class="err">${escape(error)}</p>` : ""}
<form method="post" autocomplete="off">
<input type="hidden" name="handle" value="${escape(handle)}">
<label for="password">Sign-in password</label>
<input id="password" type="password" name="password" autofocus>
<button class="primary" name="decision" value="approve">Sign in and allow</button>
<button name="decision" value="deny">Deny</button>
</form>
</div>
<p class="muted">If you didn’t just add this connector in an app, choose Deny.</p>`,
    error ? 401 : 200,
    headers,
    formAction,
  );
}

function errorPage(message: string, status = 400): Response {
  return page("Can’t sign in", `<h1>Can’t sign in</h1><div class="box"><p>${escape(message)}</p></div>`, status);
}

export async function handleAuthorize(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (!env.LOGIN_PASSWORD || env.LOGIN_PASSWORD.length < MIN_PASSWORD_LENGTH) {
      return errorPage(`The server has no sign-in password, or it is shorter than ${MIN_PASSWORD_LENGTH} characters. Set LOGIN_PASSWORD with cf deploy --secrets-file (see the README).`, 500);
    }

    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      if (!isAllowedRedirect(details.redirectUri, env)) {
        return errorPage(`The callback ${details.redirectHost} is not on the allow-list (ALLOWED_REDIRECT_HOSTS).`, 403);
      }
      const consent = await oauth.beginConsent(authRequest);
      return consentPage(details, consent.handle, formActionSources(env), undefined, consent.headers);
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");

      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }

      const ip = clientIp(request);
      const failures = await failureCount(env, ip);
      if (failures >= MAX_FAILURES) {
        return errorPage("Too many wrong passwords. Try again in 15 minutes.", 429);
      }

      const password = String(form.get("password") ?? "");
      if (!(await passwordMatches(password, env.LOGIN_PASSWORD))) {
        await recordFailure(env, ip, failures);
        // The handle has not been used yet, so the same form can be shown again.
        // describeConsent needs the request, which only approveConsent returns; show a plain retry form instead.
        return page(
          "Wrong password",
          `<h1>Wrong password</h1><div class="box">
<p class="err">That password is wrong (${Math.max(0, MAX_FAILURES - failures - 1)} tries left).</p>
<form method="post" autocomplete="off">
<input type="hidden" name="handle" value="${escape(handle)}">
<label for="password">Sign-in password</label>
<input id="password" type="password" name="password" autofocus>
<button class="primary" name="decision" value="approve">Sign in and allow</button>
<button name="decision" value="deny">Deny</button>
</form></div>`,
          401,
          undefined,
          formActionSources(env),
        );
      }

      const approved = await oauth.approveConsent(request, handle);
      if (!isAllowedRedirect(approved.request.redirectUri, env)) {
        return errorPage("The callback is not on the allow-list.", 403);
      }
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: "owner",
        metadata: { label: "Miniflux MCP owner" },
        scope: approved.request.scope,
        props: { user: "owner" },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    return new Response("Method not allowed", { status: 405 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) {
      return errorPage(`The sign-in request is invalid or has expired: ${error.description}. Go back to the app and connect again.`);
    }
    if (error instanceof CimdFetchError) {
      return errorPage("Couldn’t verify this app’s details.");
    }
    throw error;
  }
}

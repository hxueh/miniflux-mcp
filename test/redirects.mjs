// Checks which OAuth callbacks may register and sign in, against `cf dev`.
// Usage: BASE=http://127.0.0.1:8787 node test/redirects.mjs
// It sends 6 sign-in requests, so run it on its own, not right after test/smoke.mjs: both share the
// per-IP limit of 10 sign-in requests a minute.
import assert from "node:assert/strict";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const step = (msg) => console.log("✓", msg);

const asMeta = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();

const register = (client_name, redirect_uris) =>
  fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name, redirect_uris, token_endpoint_auth_method: "none" }),
  });

// Only the sign-in page is fetched, so a placeholder PKCE challenge is enough.
const openSignIn = (clientId, redirectUri) => {
  const url = new URL(asMeta.authorization_endpoint);
  Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "s",
    code_challenge: "x".repeat(43),
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  }).forEach(([k, v]) => url.searchParams.set(k, v));
  return fetch(url, { redirect: "manual" });
};

// 1. Cursor registers its cursor://, loopback and https callbacks together, and a foreign callback
//    is listed here too. The client is accepted because at least one callback is allowed.
const CURSOR = "cursor://anysphere.cursor-mcp/oauth/callback";
const FOREIGN = "https://evil.example/cb";
let res = await register("Cursor", [CURSOR, "http://127.0.0.1:8787/callback", "https://www.cursor.com/agents/mcp/oauth/callback", FOREIGN]);
assert.equal(res.status, 201, await res.clone().text());
const cursor = await res.json();
step("a client listing allowed and foreign callbacks together can register");

// 2. Its exact cursor:// callback reaches the sign-in page, and the CSP lets the form redirect there.
res = await openSignIn(cursor.client_id, CURSOR);
assert.equal(res.status, 200, await res.clone().text());
assert.match(res.headers.get("content-security-policy") ?? "", /form-action [^;]*\bcursor:/);
step("the exact cursor:// callback reaches the sign-in page");

// 3. Signing in with the foreign callback is refused, so it can never receive a code.
res = await openSignIn(cursor.client_id, FOREIGN);
assert.equal(res.status, 403, await res.clone().text());
step("signing in with a registered but unlisted callback is refused");

// 4. Another path under the cursor:// scheme is not allowed: only the listed URI is.
res = await register("Fake Cursor", ["cursor://anysphere.cursor-mcp/other"]);
assert.equal(res.status, 400, await res.clone().text());
step("a different cursor:// callback cannot register");

// 5. The https clients: ChatGPT, Grok on grok.com and Antigravity (local and Remote Agents).
res = await register("Others", [
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://grok.com/connectors-oauth-exchange-code/",
  "https://antigravity.google/oauth-callback",
  "https://antigravity.google.com/oauth/callback",
]);
assert.equal(res.status, 201, await res.clone().text());
const others = await res.json();
res = await openSignIn(others.client_id, "https://antigravity.google.com/oauth/callback");
assert.equal(res.status, 200, await res.clone().text());
step("ChatGPT, Grok and Antigravity callbacks register and reach the sign-in page");

console.log("\nAll redirect checks passed.");

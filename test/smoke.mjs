// End-to-end check of the OAuth sign-in and the MCP tools against `wrangler dev`
// and test/mock-miniflux.mjs. Usage: BASE=http://127.0.0.1:8787 node test/smoke.mjs
import crypto from "node:crypto";
import assert from "node:assert/strict";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const PASSWORD = process.env.LOGIN_PASSWORD ?? "correct-horse-battery";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const step = (msg) => console.log("✓", msg);
const cookies = new Map();
const keepCookies = (res) => {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    cookies.set(pair.slice(0, i), pair.slice(i + 1));
  }
};
const cookieHeader = () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");

// 1. /mcp without a token is refused and points at the metadata
let res = await fetch(`${BASE}/mcp`, { method: "POST", body: "{}" });
assert.equal(res.status, 401);
assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata/);
step("/mcp without a token answers 401 with resource_metadata");

res = await fetch(`${BASE}/.well-known/oauth-authorization-server`);
const asMeta = await res.json();
assert.ok(asMeta.registration_endpoint && asMeta.token_endpoint && asMeta.authorization_endpoint);
step("authorization server metadata is published");

// 2. Registration with a foreign redirect is refused; Claude's is accepted
res = await fetch(asMeta.registration_endpoint, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_name: "Evil", redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }),
});
assert.equal(res.status, 400);
step("registration with a non-Claude redirect is refused");

res = await fetch(asMeta.registration_endpoint, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] }),
});
assert.equal(res.status, 201, await res.clone().text());
const client = await res.json();
step(`Claude-style client registered (${client.client_id.slice(0, 8)}…)`);

// 3. Authorization with PKCE
const verifier = crypto.randomBytes(32).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const state = crypto.randomBytes(8).toString("hex");
const authUrl = new URL(asMeta.authorization_endpoint);
Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, state, code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp` })
  .forEach(([k, v]) => authUrl.searchParams.set(k, v));
res = await fetch(authUrl, { redirect: "manual" });
keepCookies(res);
const html = await res.text();
assert.equal(res.status, 200, html);
assert.match(res.headers.get("x-frame-options") ?? res.headers.get("content-security-policy") ?? "", /DENY|frame-ancestors/);
const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
assert.ok(handle, "consent handle in page");
assert.match(html, /claude\.ai/);
step("sign-in page shows the client and its redirect host");

const post = (password, decision = "approve") =>
  fetch(authUrl.origin + authUrl.pathname, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHeader() },
    body: new URLSearchParams({ handle, password, decision }),
  });

res = await post("wrong-password");
assert.equal(res.status, 401);
step("wrong password is refused");

res = await post(PASSWORD);
keepCookies(res);
assert.equal(res.status, 302, await res.clone().text());
const location = new URL(res.headers.get("location"));
assert.equal(location.origin + location.pathname, REDIRECT);
assert.equal(location.searchParams.get("state"), state);
const code = location.searchParams.get("code");
assert.ok(code);
step("right password redirects to Claude with a code");

res = await post(PASSWORD);
assert.notEqual(res.status, 302);
step("the same sign-in form cannot be used twice");

// 4. Token exchange
res = await fetch(asMeta.token_endpoint, {
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
});
const tokens = await res.json();
assert.equal(res.status, 200, JSON.stringify(tokens));
assert.ok(tokens.access_token && tokens.refresh_token);
step("code exchanged for access and refresh tokens");

// 5. MCP calls
let rpcId = 0;
const rpc = async (method, params) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await r.text();
  assert.equal(r.status, 200, text);
  const msg = JSON.parse(text);
  assert.ok(!msg.error, JSON.stringify(msg.error));
  return msg.result;
};
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
assert.equal(init.serverInfo.name, "miniflux");
// The server info lists the icon, and the icon URLs it names are served.
const icons = init.serverInfo.icons ?? [];
assert.ok(icons.some((i) => i.mimeType === "image/svg+xml") && icons.some((i) => i.mimeType === "image/png"), JSON.stringify(icons));
for (const path of ["/icon.svg", "/icon.png", "/favicon.ico"]) {
  const res = await fetch(`${BASE}${path}`);
  assert.equal(res.status, 200, path);
  assert.match(res.headers.get("content-type") ?? "", /^image\//, path);
}
step("server info lists the icon, and /icon.svg, /icon.png and /favicon.ico are served");
const { tools } = await rpc("tools/list", {});
const names = tools.map((t) => t.name);
assert.ok(names.includes("get_entries") && names.includes("create_feed"));
// Which tools to expect follows the flags the server runs with: cloudflare.config.ts turns the
// delete tools on, so `cf dev` serves them unless .dev.vars says otherwise.
if (process.env.EXPECT_ALL_TOOLS) {
  assert.equal(names.length, 44);
  step("tools/list: all 44 tools when both flags are on");
} else if (process.env.EXPECT_DELETE_TOOLS) {
  assert.ok(names.includes("delete_feed") && names.includes("delete_category") && names.includes("flush_history"));
  assert.ok(!names.includes("create_user"));
  step(`tools/list: ${names.length} tools, delete tools on, admin tools hidden`);
} else {
  assert.ok(!names.includes("delete_feed") && !names.includes("create_user") && !names.includes("flush_history"));
  step(`tools/list: ${names.length} tools, delete and admin tools hidden by default`);
}

const call = async (name, args = {}) => rpc("tools/call", { name, arguments: args });
let r = await call("get_feeds");
assert.equal(JSON.parse(r.content[0].text)[0].title, "Example Blog");
r = await call("get_entries", { status: "unread" });
const list = JSON.parse(r.content[0].text);
assert.equal(list.entries[0].content_truncated, true);
assert.ok(!list.entries[0].content.includes("<b>") && !list.entries[0].content.includes("bad()"));
assert.equal(list.entries[0].feed.title, "Example Blog");
r = await call("get_entry", { entry_id: 10, content_format: "html" });
assert.match(JSON.parse(r.content[0].text).content, /<b>world<\/b>/);
r = await call("update_entry_status", { entry_ids: [10], status: "read" });
assert.match(r.content[0].text, /marked as read/);
r = await call("create_feed", { feed_url: "https://example.org/rss" });
assert.equal(JSON.parse(r.content[0].text).feed_id, 2);
r = await call("get_feed_icon", { feed_id: 1 });
assert.equal(r.content[1].type, "image");
r = await call("mark_all_as_read");
assert.match(r.content[0].text, /user 1/);
r = await call("get_feed", { feed_id: 999 });
assert.equal(r.isError, true);
step("tool calls work: feeds, entries (text shortened), status, create, icon, mark all read, errors");

// 6. Refresh token
res = await fetch(asMeta.token_endpoint, {
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
});
assert.equal(res.status, 200, await res.clone().text());
step("refresh token works");

const seen = await (await fetch("http://127.0.0.1:8790/__seen")).json().catch(() => null);
if (seen) console.log("Miniflux calls seen by mock:", seen.join(", "));
console.log("\nAll checks passed.");

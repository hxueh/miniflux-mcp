# Miniflux MCP Server for Cloudflare Workers

An MCP server that connects your [Miniflux](https://miniflux.app) RSS reader to Claude. It runs on the Cloudflare Workers **free plan**, signs you in with **OAuth**, and can be added in Claude as a **custom connector**.

- The tools are ported from [tssujt/miniflux-mcp](https://github.com/tssujt/miniflux-mcp) (Go, MIT license), rewritten in TypeScript against the Miniflux REST API.
- License: MIT, see `LICENSE` (the original author's copyright notice is kept).

---

## 1. How it works

```
Claude ──(OAuth token)──▶ Worker /mcp ──(X-Auth-Token: API key)──▶ your Miniflux
          ▲
          └─ on first connect, Claude opens the Worker's /authorize page, where you enter your password
```

- **Sign-in (OAuth 2.1)** uses Cloudflare's `@cloudflare/workers-oauth-provider` library. Claude discovers the server and registers itself (Dynamic Client Registration and Client ID Metadata Documents are both supported), then opens the sign-in page. Once you enter your password and approve, Claude gets an access token (1 hour) and a refresh token (you sign in again after 90 days).
- **Why this design**: it works on the free plan and needs only one KV namespace for tokens (tokens are stored as hashes, props are encrypted). **No Durable Objects.** MCP runs as stateless Streamable HTTP, so every request is handled on its own.
- **Miniflux credentials**: the Miniflux API key is a Worker secret. It is not in the code and never passes through Claude.

## 2. Tools

36 tools are on in `cloudflare.config.ts`: the 33 everyday tools plus the delete tools. Admin tools must be switched on. Without the setting, the delete tools are off too.

| Group | Tools | Default |
| --- | --- | --- |
| Feeds | `get_feeds` `get_feed` `create_feed` `update_feed` `refresh_feed` `refresh_all_feeds` `get_feed_entries` `get_feed_entry` `get_feed_icon` `mark_feed_as_read` | On |
| Entries | `get_entries` `get_entry` `update_entry_status` `toggle_starred` `save_entry` `fetch_original_content` `mark_all_as_read` | On |
| Categories | `get_categories` `create_category` `update_category` `get_category_feeds` `get_category_entries` `get_category_entry` `mark_category_as_read` `refresh_category` | On |
| Other | `get_me` `get_version` `healthcheck` `fetch_counters` `discover` `export` `get_icon` `get_enclosure` | On |
| Delete | `delete_feed` `delete_category` `flush_history` | **On** here (`ENABLE_DELETE_TOOLS=true`); off when unset |
| Admin | `get_users` `get_user_by_id` `get_user_by_username` `create_user` `delete_user` `get_api_keys` `create_api_key` `delete_api_key` | **Off** (set `ENABLE_ADMIN_TOOLS=true`) |

Changes from the original project:

- List tools return 20 entries by default, with content turned into plain text and cut to 1,500 characters (adjust with `limit`, `content_format` and `content_max_chars`), so one call doesn't flood Claude's context. `get_entry` returns the full article by default.
- `update_entry_status` accepts several `entry_ids` at once. `mark_all_as_read` defaults to the current user when `user_id` is left out. `create_feed` uses the first category when none is given.
- Every tool is annotated as read-only or destructive, so Claude is more careful before destructive calls.
- Icons are returned as images.
- The server has its own icon (an RSS mark), listed in its MCP server info and served at `/icon.svg`, `/icon.png` and `/favicon.ico`, so clients can show it next to the connector.

## 3. Before you deploy

1. **Miniflux must be reachable over public HTTPS.** The Worker runs on Cloudflare's network and can't reach private or localhost addresses. The hosted service at `https://reader.miniflux.app` works as is. For a self-hosted instance, use a domain on port 443, such as `https://rss.example.com`. If Cloudflare Access, an IP allowlist or Basic Auth sits in front of Miniflux, let the `/v1/` API through.
2. **Use a non-admin Miniflux user for Claude if you can** (an admin can add one under Settings → Users). Then a leaked key can't touch other users or server settings. Hosted accounts usually have a single user; in that case just keep the admin tools off.
3. Signed in as that user, create an API key under **Settings → API Keys**.
4. Pick a **sign-in password** of at least 12 characters (a random string from a password manager is best). You type it on the sign-in page when Claude connects. It has nothing to do with your Miniflux password.
5. You need a Cloudflare account (free is fine). Node.js 18+ is only needed if you deploy from your own machine.

## 4. Deploy

The project uses the [Cloudflare CLI](https://developers.cloudflare.com/cf/) (`cf`), configured in `cloudflare.config.ts`. The commands below assume `cf` is installed globally (`npm install -g cf@latest`). It is also a dev dependency, so without a global install you can run every command as `npx cf …` instead. The config already has the KV namespace id for this repository's owner. If you fork it, create your own namespace (`cf kv namespaces create --title miniflux-mcp-oauth` or in the dashboard) and put its id in `cloudflare.config.ts`.

```bash
git clone https://github.com/hxueh/miniflux-mcp.git && cd miniflux-mcp

# 1. Install dependencies (includes cf and wrangler)
npm install

# 2. Sign in to Cloudflare (opens a browser), then check the account
cf auth login
cf auth whoami

# 3. Put the two secrets in a private temp file outside the repo
umask 077
cat > ~/miniflux-mcp-secrets.env <<'EOS'
MINIFLUX_API_KEY=paste-your-miniflux-api-key
LOGIN_PASSWORD=paste-a-random-password-of-12-plus-characters
EOS
#    Edit the file and replace both values, e.g. `nano ~/miniflux-mcp-secrets.env`

# 4. Deploy the Worker with its secrets, then delete the file
cf deploy --secrets-file ~/miniflux-mcp-secrets.env
rm ~/miniflux-mcp-secrets.env
```

`cf` has no command to set a single secret yet, so secrets go up with a deploy. They're stored encrypted by Cloudflare and kept on later deploys, so after the first one a plain `cf deploy` is enough. Only the keys declared in `cloudflare.config.ts` (`MINIFLUX_API_KEY`, `LOGIN_PASSWORD`) are uploaded from the file.

The Miniflux address is `MINIFLUX_URL` in `cloudflare.config.ts`. It defaults to the hosted `https://reader.miniflux.app`; change it if you self-host.

When it's deployed, the Worker is served at your custom domain, such as `https://miniflux.example.com` (see "Custom domain" below), or at `https://miniflux-mcp.<your-subdomain>.workers.dev` if you set none. Open it in a browser: `Miniflux MCP server … Add this connector URL in Claude: …/mcp` means it's running.

`.github/workflows/ci.yml` runs a type check and `cf deploy --dry-run` on every push and pull request.

### Custom domain

The domain is not stored in the repository. `cloudflare.config.ts` reads it from `MINIFLUX_DOMAIN`, either an exported environment variable or a line in a gitignored `.deploy.env` file next to the config:

```bash
umask 077
echo 'MINIFLUX_DOMAIN=miniflux.example.com' > .deploy.env
```

With a domain set, `cf deploy` attaches it as a Workers custom domain, turns off the `workers.dev` URL, and sets `PUBLIC_URL` so OAuth accepts only that one address. The domain must be a zone in your Cloudflare account with no existing DNS record for the hostname. Without `MINIFLUX_DOMAIN`, the config prints a warning and the Worker is served on `workers.dev`; deploying that way can detach a custom domain attached earlier, so keep `.deploy.env` on any machine you deploy from.

## 5. Add the connector in Claude

1. In Claude, open **Settings → Connectors → Add custom connector**.
2. Any name works (for example "Miniflux"). For the URL use your Worker's address plus `/mcp`, such as `https://miniflux.example.com/mcp` (note the `/mcp` at the end). Leave the OAuth client ID and secret empty.
3. Click Connect. The Worker's sign-in page opens. Check that it says the token goes to `claude.ai`, enter your sign-in password and press **Sign in and allow** (or **Deny** if you didn't start this).
4. Back in Claude, you can now ask things like "show me today's unread articles" or "mark these as read".

### Other clients

The same `/mcp` URL works in other MCP clients that sign in with OAuth. Their callbacks are allowed by default (see `ALLOWED_REDIRECT_HOSTS` below):

| Client | Callback it uses |
| --- | --- |
| Claude | `https://claude.ai/…`, `https://claude.com/…` |
| ChatGPT | `https://chatgpt.com/…` |
| Cursor | `cursor://anysphere.cursor-mcp/oauth/callback`, `http://localhost:<port>/…`, or `https://www.cursor.com/…` |
| Grok Bot | `https://www.cursor.com/agents/mcp/oauth/callback` |
| Grok on grok.com | `https://grok.com/…` |
| Antigravity | `https://antigravity.google/oauth-callback`, and `https://antigravity.google.com/oauth/callback` for Remote Agents |

On the sign-in page, check that the callback host matches the client you are connecting.

## 6. Settings (`env` in `cloudflare.config.ts`)

| Variable | Default | Meaning |
| --- | --- | --- |
| `MINIFLUX_URL` | `https://reader.miniflux.app` | Your Miniflux address (must be public HTTPS). |
| `ALLOWED_REDIRECT_HOSTS` | the clients under "Other clients" above | OAuth callbacks that may receive a sign-in code, comma separated. A host (`claude.ai`) allows https on that host and its subdomains; `localhost` allows http on a loopback address (Cursor desktop, MCP Inspector); a full URI (`cursor://anysphere.cursor-mcp/oauth/callback`) allows exactly that callback. A client registers if at least one of its callbacks is listed, and can only sign in with a listed one. |
| `ENABLE_DELETE_TOOLS` | `true` (`false` when unset) | Turns on the delete tools. Each one is marked destructive, so clients ask before calling it. |
| `ENABLE_ADMIN_TOOLS` | `false` | Turns on the admin tools (needs an admin user's API key; for a normal user, `get_api_keys` and the like only cover their own keys). |
| `PUBLIC_URL` | `https://` + `MINIFLUX_DOMAIN` | Set from the custom domain; the one public address OAuth accepts. See "Custom domain" above. |

Run `cf deploy` after changing these.

## 7. Security

- Sign-in page: the password is compared in constant time; 5 wrong tries from one IP lock it out for 15 minutes; the page can't be framed; all client-supplied text is escaped; the consent form is single-use, expires in 10 minutes and is bound to the browser (the library's consent handle).
- Rate limits: per IP, at most 10 sign-in, registration or token requests and 300 MCP requests a minute, plus a shared cap on registration. This blocks password guessing and stops anyone from using up the free plan's 1,000 KV writes a day.
- The sign-in page's Content Security Policy lets the form post only to the Worker itself and the allowed callbacks (plus the `cursor:` scheme, for Cursor's exact callback), and loads no scripts.
- Only callbacks in `ALLOWED_REDIRECT_HOSTS` can receive a code, so a fake client pointed at another site can't trick you into signing in. A client may list other callbacks when it registers, but signing in with one of them is refused.
- `localhost` is on the list so Cursor desktop can sign in through a loopback callback. Any program on your own computer could ask for that callback too, so the sign-in password is what protects it; read the client name and callback host before you approve. Remove `localhost` if you don't use Cursor desktop.
- Tokens are stored in KV only as hashes. The Miniflux API key and the sign-in password exist only as encrypted Worker secrets, never in code, GitHub or logs.
- Admin tools are off. The delete tools are on in this repository's config; set `ENABLE_DELETE_TOOLS` to `false` to hide them.
- **Advice**: use a non-admin Miniflux user where possible; use a long sign-in password you don't use anywhere else. To revoke every grant, clear the KV data (or switch to a new KV namespace and redeploy) and delete the API key in Miniflux.

## 8. Free plan limits (plenty for one person)

- Workers: 100,000 requests a day, 10 ms CPU per request. The tool list is built once per Worker instance and cached; locally a request takes a few milliseconds of CPU.
- KV: 100,000 reads and 1,000 writes a day. A sign-in writes a few entries and the hourly token refresh writes too, well under the limit for personal use.
- Up to 50 outgoing subrequests per request; each tool call makes 1 or 2 calls to Miniflux.

## 9. Local testing

```bash
cp .dev.vars.example .dev.vars
node test/mock-miniflux.mjs &          # a fake Miniflux on port 8790
cf dev -- --port 8787 --ip 127.0.0.1 &
EXPECT_DELETE_TOOLS=1 node test/smoke.mjs   # runs the whole OAuth flow and calls tools
sleep 60 && node test/redirects.mjs     # which callbacks may register and sign in
npm run typecheck
```

Both scripts count against the limit of 10 sign-in requests a minute, so wait a minute between them.

`test/redirects.mjs` checks that: Cursor can register with its cursor://, loopback and https callbacks plus a foreign one, its exact cursor:// callback reaches the sign-in page, signing in with the foreign callback is refused, a different cursor:// callback can't register, and the ChatGPT, Grok and Antigravity callbacks register.

`test/smoke.mjs` checks that: requests without a token are refused, registration with a non-Claude callback is refused, the sign-in page renders, a wrong password is refused, the right password returns a code, the form can't be reused, the code exchanges for tokens, the server info lists the icon and the icon files are served, the tool list has the delete tools (with `EXPECT_DELETE_TOOLS=1`; without it, it expects them hidden) and hides the admin tools, several tool calls work, and the refresh token works.

## 10. FAQ

- **Tool calls return 401**: `MINIFLUX_API_KEY` is wrong, or something in front of Miniflux asks for extra authentication.
- **Redirect (3xx) error**: `MINIFLUX_URL` isn't the final address (for example http redirects to https). Use the final https address.
- **Sign-in page says the callback isn't allowed**: the client isn't one of those listed, or it changed its callback. Add that host (or, for a custom scheme, the exact callback URI) to `ALLOWED_REDIRECT_HOSTS`.
- **Sign-in page says no password is set**: deploy again with `--secrets-file` (see section 4), or add `LOGIN_PASSWORD` (12+ characters) as a Secret under the Worker's Settings → Variables and Secrets in the dashboard.
- **Logs**: `npx wrangler tail miniflux-mcp`, or Workers → miniflux-mcp → Logs in the Cloudflare dashboard.

// A tiny fake Miniflux API for local testing.
import http from "node:http";
const KEY = "test-api-key";
const feeds = [{ id: 1, title: "Example Blog", feed_url: "https://example.com/feed.xml", site_url: "https://example.com", disabled: false, category: { id: 1, title: "All", user_id: 1 }, scraper_rules: "" }];
const entries = [
  { id: 10, feed_id: 1, status: "unread", starred: false, title: "Hello &amp; welcome", url: "https://example.com/hello", content: "<p>Hello <b>world</b> &amp; friends.</p><script>bad()</script><p>" + "x".repeat(3000) + "</p>", feed: feeds[0], published_at: "2026-12-12T00:00:00Z" },
];
const seen = [];
http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  seen.push(`${req.method} ${url.pathname}${url.search}`);
  const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(body === undefined ? "" : JSON.stringify(body)); };
  if (url.pathname === "/__seen") return send(200, seen);
  if (url.pathname === "/healthcheck") { res.writeHead(200); return res.end("OK"); }
  if (req.headers["x-auth-token"] !== KEY) return send(401, { error_message: "Access Unauthorized" });
  const p = `${req.method} ${url.pathname}`;
  if (p === "GET /v1/feeds") return send(200, feeds);
  if (p === "GET /v1/me") return send(200, { id: 1, username: "reader", is_admin: false });
  if (p === "GET /v1/entries") return send(200, { total: 1, entries });
  if (p === "GET /v1/entries/10") return send(200, entries[0]);
  if (p === "PUT /v1/entries") return send(204);
  if (p === "GET /v1/categories") return send(200, [{ id: 1, title: "All" }]);
  if (p === "POST /v1/feeds") return send(201, { feed_id: 2 });
  if (p === "GET /v1/feeds/1/icon") return send(200, { id: 5, mime_type: "image/png", data: "image/png;base64,iVBORw0KGgo=" });
  if (p === "PUT /v1/users/1/mark-all-as-read") return send(204);
  return send(404, { error_message: "not found in mock" });
}).listen(8790, () => console.log("mock miniflux on 8790"));

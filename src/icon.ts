// The server's icon: an RSS feed mark on an orange rounded square. It is listed in the MCP server
// info (so clients can show it next to the connector) and served as /favicon.ico for clients and
// browsers that look up the domain's favicon instead.
//
// The PNG is rendered from the same geometry by scripts/make-icon.py
// (`python3 scripts/make-icon.py 192 icon.png`, then `base64 -i icon.png`), because Workers
// can't rasterize SVG and some favicon fetchers only accept bitmaps.

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<rect width="64" height="64" rx="14" fill="#e8590c"/>
<g fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round">
<path d="M20 30a14 14 0 0 1 14 14"/>
<path d="M20 18a26 26 0 0 1 26 26"/>
</g>
<circle cx="20" cy="44" r="5" fill="#fff"/>
</svg>`;

const ICON_PNG_BASE64 = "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";

// Decoded once per Worker instance, then reused for every icon request.
const ICON_PNG = Uint8Array.from(atob(ICON_PNG_BASE64), (c) => c.charCodeAt(0));

/** Icons for the MCP server info (the `icons` field of Implementation). */
export function serverIcons(origin: string) {
  return [
    { src: `${origin}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    { src: `${origin}/icon.png`, mimeType: "image/png", sizes: ["192x192"] },
  ];
}

/** Serves /icon.svg, /icon.png and /favicon.ico (the PNG); returns null for any other path. */
export function iconResponse(pathname: string): Response | null {
  // Icons never change between deploys of the same version, so let clients cache them for a day.
  const headers = { "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" };
  if (pathname === "/icon.svg") {
    return new Response(ICON_SVG, { headers: { ...headers, "Content-Type": "image/svg+xml" } });
  }
  if (pathname === "/icon.png" || pathname === "/favicon.ico") {
    return new Response(ICON_PNG, { headers: { ...headers, "Content-Type": "image/png" } });
  }
  return null;
}

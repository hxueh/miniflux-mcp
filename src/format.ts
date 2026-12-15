// Helpers that keep tool results small enough for a model's context window.

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
  reg: "®",
  trade: "™",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (Number.isFinite(n) && n > 0 && n <= 0x10ffff) {
        try {
          return String.fromCodePoint(n);
        } catch {
          return match;
        }
      }
      return match;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** Rough HTML → plain text: drops scripts/styles, keeps paragraph breaks and link targets. */
export function htmlToText(html: string): string {
  let text = html
    .replace(/<(script|style|noscript|iframe|svg)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, "").trim();
      if (!label) return href;
      return label === href ? label : `${label} (${href})`;
    })
    .replace(/<img\s[^>]*alt\s*=\s*["']([^"']*)["'][^>]*>/gi, (_m, alt: string) => (alt ? `[image: ${alt}]` : ""))
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "\n- ")
    .replace(/<\/\s*(p|div|section|article|h[1-6]|li|ul|ol|blockquote|pre|tr|table|figure|figcaption)\s*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");
  text = decodeEntities(text)
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

export type ContentFormat = "text" | "html" | "none";

export interface ContentOptions {
  format: ContentFormat;
  maxChars: number; // 0 = no limit
}

export function shapeContent(content: unknown, options: ContentOptions): { content?: string; content_truncated?: boolean } {
  if (options.format === "none" || typeof content !== "string") return {};
  let value = options.format === "text" ? htmlToText(content) : content;
  if (options.maxChars > 0 && value.length > options.maxChars) {
    value = value.slice(0, options.maxChars) + "…";
    return { content: value, content_truncated: true };
  }
  return { content: value };
}

type AnyRecord = Record<string, unknown>;

export function summarizeFeed(feed: unknown): AnyRecord | undefined {
  if (!feed || typeof feed !== "object") return undefined;
  const f = feed as AnyRecord;
  const category = f.category as AnyRecord | undefined;
  return {
    id: f.id,
    title: f.title,
    feed_url: f.feed_url,
    site_url: f.site_url,
    disabled: f.disabled,
    category: category ? { id: category.id, title: category.title } : undefined,
  };
}

export function shapeEntry(entry: unknown, options: ContentOptions): unknown {
  if (!entry || typeof entry !== "object") return entry;
  const { content, feed, ...rest } = entry as AnyRecord;
  return { ...rest, feed: summarizeFeed(feed), ...shapeContent(content, options) };
}

export function shapeEntryList(result: unknown, options: ContentOptions): unknown {
  if (!result || typeof result !== "object") return result;
  const r = result as { total?: number; entries?: unknown[] };
  return {
    total: r.total,
    returned: r.entries?.length ?? 0,
    entries: (r.entries ?? []).map((entry) => shapeEntry(entry, options)),
  };
}

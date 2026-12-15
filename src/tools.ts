// MCP tools for Miniflux. Ported from tssujt/miniflux-mcp (MIT), see LICENSE.
import { z } from "zod";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { MinifluxClient, type Query } from "./miniflux";
import { shapeEntry, shapeEntryList, summarizeFeed, type ContentFormat, type ContentOptions } from "./format";

export interface ToolFlags {
  deleteTools: boolean;
  adminTools: boolean;
}

type Group = "default" | "delete" | "admin";

const id = (what: string) => z.number().int().positive().describe(`The ID of the ${what}`);

const STATUS = z.enum(["read", "unread", "removed"]);

const contentShape = {
  content_format: z
    .enum(["text", "html", "none"])
    .optional()
    .describe('How to return article content: "text" (HTML stripped, default), "html" (as stored) or "none"'),
  content_max_chars: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Cut each article's content to this many characters (0 = no limit)"),
};

const entryFilterShape = {
  status: STATUS.optional().describe("Filter by entry status"),
  statuses: z.array(STATUS).optional().describe("Filter by several statuses; takes precedence over status"),
  limit: z.number().int().min(1).max(500).optional().describe("Maximum entries to return (default here: 20)"),
  offset: z.number().int().min(0).optional().describe("Offset for pagination"),
  after: z.number().int().optional().describe("Entries published after this Unix timestamp (alias of published_after)"),
  before: z.number().int().optional().describe("Entries published before this Unix timestamp (alias of published_before)"),
  published_after: z.number().int().optional().describe("Entries published after this Unix timestamp"),
  published_before: z.number().int().optional().describe("Entries published before this Unix timestamp"),
  changed_after: z.number().int().optional().describe("Entries changed after this Unix timestamp"),
  changed_before: z.number().int().optional().describe("Entries changed before this Unix timestamp"),
  after_entry_id: z.number().int().optional().describe("Entries with an ID greater than this"),
  before_entry_id: z.number().int().optional().describe("Entries with an ID lower than this"),
  search: z.string().optional().describe("Search entry title and content"),
  starred: z.boolean().optional().describe("Only starred (true) or only not starred (false)"),
  order: z
    .enum(["id", "status", "changed_at", "published_at", "created_at", "category_title", "category_id", "title", "author"])
    .optional()
    .describe("Field used to sort entries"),
  direction: z.enum(["asc", "desc"]).optional().describe("Sort direction"),
  globally_visible: z.boolean().optional().describe("Only globally visible entries when true"),
  ...contentShape,
};

type EntryFilterArgs = {
  status?: string;
  statuses?: string[];
  limit?: number;
  offset?: number;
  after?: number;
  before?: number;
  published_after?: number;
  published_before?: number;
  changed_after?: number;
  changed_before?: number;
  after_entry_id?: number;
  before_entry_id?: number;
  search?: string;
  starred?: boolean;
  order?: string;
  direction?: string;
  globally_visible?: boolean;
  category_id?: number;
  feed_id?: number;
};

function entryQuery(args: EntryFilterArgs, opts: { includeCategory?: boolean; includeFeed?: boolean } = {}): Query {
  return {
    status: args.statuses && args.statuses.length > 0 ? args.statuses : args.status,
    limit: args.limit ?? 20,
    offset: args.offset,
    after: args.after,
    before: args.before,
    published_after: args.published_after,
    published_before: args.published_before,
    changed_after: args.changed_after,
    changed_before: args.changed_before,
    after_entry_id: args.after_entry_id,
    before_entry_id: args.before_entry_id,
    search: args.search,
    starred: args.starred === undefined ? undefined : args.starred ? "1" : "0",
    order: args.order,
    direction: args.direction,
    globally_visible: args.globally_visible ? "true" : undefined,
    category_id: opts.includeCategory ? args.category_id : undefined,
    feed_id: opts.includeFeed ? args.feed_id : undefined,
  };
}

function contentOptions(
  args: { content_format?: ContentFormat; content_max_chars?: number },
  defaults: ContentOptions,
): ContentOptions {
  return {
    format: args.content_format ?? defaults.format,
    maxChars: args.content_max_chars ?? defaults.maxChars,
  };
}

const LIST_CONTENT: ContentOptions = { format: "text", maxChars: 1500 };
const SINGLE_CONTENT: ContentOptions = { format: "text", maxChars: 0 };

const feedSettingsShape = {
  crawler: z.boolean().optional().describe("Enable the web scraper to fetch full article content"),
  user_agent: z.string().optional().describe("Custom user agent for fetching the feed"),
  cookie: z.string().optional().describe("Cookie header for fetching the feed"),
  username: z.string().optional().describe("Username for the feed's HTTP basic authentication"),
  password: z.string().optional().describe("Password for the feed's HTTP basic authentication"),
  scraper_rules: z.string().optional().describe("CSS selectors for scraping article content"),
  rewrite_rules: z.string().optional().describe("Content rewrite rules"),
  urlrewrite_rules: z.string().optional().describe("URL rewrite rules"),
  blocklist_rules: z.string().optional().describe("Entry blocklist rules"),
  keeplist_rules: z.string().optional().describe("Entry keeplist rules"),
  block_filter_entry_rules: z.string().optional().describe("Entry block filter rules"),
  keep_filter_entry_rules: z.string().optional().describe("Entry keep filter rules"),
  disabled: z.boolean().optional().describe("Disable fetching this feed"),
  ignore_http_cache: z.boolean().optional().describe("Ignore HTTP cache headers"),
  allow_self_signed_certificates: z.boolean().optional().describe("Allow self-signed TLS certificates"),
  fetch_via_proxy: z.boolean().optional().describe("Fetch the feed through Miniflux's configured proxy"),
  hide_globally: z.boolean().optional().describe("Hide this feed's entries from the global unread list"),
  disable_http2: z.boolean().optional().describe("Disable HTTP/2 when fetching the feed"),
  proxy_url: z.string().optional().describe("Proxy URL used to fetch the feed"),
};

function definedOnly<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const WRITE_IDEMPOTENT: ToolAnnotations = { ...WRITE, idempotentHint: true };
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

type Result = unknown;

interface ToolDef {
  name: string;
  group: Group;
  description: string;
  annotations: ToolAnnotations;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  shape: Record<string, z.ZodType<any>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any, mf: MinifluxClient) => Promise<Result | CallToolResult>;
}

function iconResult(icon: unknown): CallToolResult {
  const i = icon as { id?: number; mime_type?: string; data?: string } | undefined;
  const match = i?.data?.match(/^([\w.+-]+\/[\w.+-]+);base64,(.+)$/s);
  const mime = i?.mime_type ?? match?.[1];
  if (match && mime && mime.startsWith("image/")) {
    return {
      content: [
        { type: "text", text: JSON.stringify({ id: i?.id, mime_type: mime }) },
        { type: "image", data: match[2], mimeType: mime },
      ],
    };
  }
  return { content: [{ type: "text", text: JSON.stringify(icon, null, 2) }] };
}

const TOOLS: ToolDef[] = [
  // ---------- Feeds ----------
  {
    name: "get_feeds",
    group: "default",
    description:
      "List all RSS/Atom feeds with their IDs, titles, URLs, disabled state and categories. Use get_feed for one feed's full settings.",
    annotations: READ,
    shape: {},
    run: async (_a, mf) => ((await mf.get<unknown[]>("/v1/feeds")) ?? []).map(summarizeFeed),
  },
  {
    name: "get_feed",
    group: "default",
    description: "Get one feed's full details and settings by ID",
    annotations: READ,
    shape: { feed_id: id("feed") },
    run: (a, mf) => mf.get(`/v1/feeds/${a.feed_id}`),
  },
  {
    name: "create_feed",
    group: "default",
    description: "Subscribe to a new RSS/Atom feed. Tip: use discover first if you only have a website address.",
    annotations: WRITE,
    shape: {
      feed_url: z.string().url().describe("The URL of the RSS/Atom feed"),
      category_id: z.number().int().positive().optional().describe("Category to put the feed in (default: the first category)"),
      ...feedSettingsShape,
    },
    run: async (a, mf) => {
      const { feed_url, category_id, ...settings } = a;
      let category = category_id as number | undefined;
      if (!category) {
        const categories = (await mf.get<Array<{ id: number }>>("/v1/categories")) ?? [];
        category = categories[0]?.id;
      }
      const created = await mf.post<{ feed_id: number }>("/v1/feeds", {
        feed_url,
        category_id: category,
        ...definedOnly(settings),
      });
      return { feed_id: created?.feed_id, message: "Feed created" };
    },
  },
  {
    name: "update_feed",
    group: "default",
    description: "Change an existing feed's title, URLs, category or fetch settings. Only the fields you pass are changed.",
    annotations: WRITE_IDEMPOTENT,
    shape: {
      feed_id: id("feed"),
      feed_url: z.string().optional().describe("New RSS/Atom feed URL"),
      site_url: z.string().optional().describe("New website URL"),
      title: z.string().optional().describe("New feed title"),
      category_id: z.number().int().positive().optional().describe("Move the feed to this category"),
      ...feedSettingsShape,
    },
    run: async (a, mf) => {
      const { feed_id, ...changes } = a;
      const body = definedOnly(changes);
      if (Object.keys(body).length === 0) throw new Error("Pass at least one field to change");
      return mf.put(`/v1/feeds/${feed_id}`, body);
    },
  },
  {
    name: "delete_feed",
    group: "delete",
    description: "Unsubscribe from a feed and delete all its entries. This cannot be undone.",
    annotations: DESTRUCTIVE,
    shape: { feed_id: id("feed") },
    run: async (a, mf) => {
      await mf.delete(`/v1/feeds/${a.feed_id}`);
      return `Feed ${a.feed_id} deleted`;
    },
  },
  {
    name: "refresh_feed",
    group: "default",
    description: "Fetch new entries for one feed now",
    annotations: WRITE_IDEMPOTENT,
    shape: { feed_id: id("feed") },
    run: async (a, mf) => {
      await mf.put(`/v1/feeds/${a.feed_id}/refresh`);
      return `Refresh of feed ${a.feed_id} started`;
    },
  },
  {
    name: "refresh_all_feeds",
    group: "default",
    description: "Fetch new entries for all feeds now (runs in the background on Miniflux)",
    annotations: WRITE_IDEMPOTENT,
    shape: {},
    run: async (_a, mf) => {
      await mf.put("/v1/feeds/refresh");
      return "Refresh of all feeds started";
    },
  },
  {
    name: "get_feed_entries",
    group: "default",
    description: "List entries (articles) of one feed, newest first by default, with content shortened to text.",
    annotations: READ,
    shape: { feed_id: id("feed"), ...entryFilterShape },
    run: async (a, mf) =>
      shapeEntryList(await mf.get(`/v1/feeds/${a.feed_id}/entries`, entryQuery(a)), contentOptions(a, LIST_CONTENT)),
  },
  {
    name: "get_feed_entry",
    group: "default",
    description: "Get one entry of a feed, with its full content",
    annotations: READ,
    shape: { feed_id: id("feed"), entry_id: id("entry"), ...contentShape },
    run: async (a, mf) =>
      shapeEntry(await mf.get(`/v1/feeds/${a.feed_id}/entries/${a.entry_id}`), contentOptions(a, SINGLE_CONTENT)),
  },
  {
    name: "get_feed_icon",
    group: "default",
    description: "Get a feed's icon as an image",
    annotations: READ,
    shape: { feed_id: id("feed") },
    run: async (a, mf) => iconResult(await mf.get(`/v1/feeds/${a.feed_id}/icon`)),
  },
  {
    name: "mark_feed_as_read",
    group: "default",
    description: "Mark every entry in one feed as read",
    annotations: WRITE_IDEMPOTENT,
    shape: { feed_id: id("feed") },
    run: async (a, mf) => {
      await mf.put(`/v1/feeds/${a.feed_id}/mark-all-as-read`);
      return `All entries of feed ${a.feed_id} marked as read`;
    },
  },

  // ---------- Entries ----------
  {
    name: "get_entries",
    group: "default",
    description:
      "List entries (articles) across all feeds, with filters (status, starred, search, dates, category, feed). Content is shortened to text; use get_entry for one full article.",
    annotations: READ,
    shape: {
      ...entryFilterShape,
      category_id: z.number().int().positive().optional().describe("Only entries in this category"),
      feed_id: z.number().int().positive().optional().describe("Only entries of this feed"),
    },
    run: async (a, mf) =>
      shapeEntryList(
        await mf.get("/v1/entries", entryQuery(a, { includeCategory: true, includeFeed: true })),
        contentOptions(a, LIST_CONTENT),
      ),
  },
  {
    name: "get_entry",
    group: "default",
    description: "Get one entry by ID, with its full content",
    annotations: READ,
    shape: { entry_id: id("entry"), ...contentShape },
    run: async (a, mf) => shapeEntry(await mf.get(`/v1/entries/${a.entry_id}`), contentOptions(a, SINGLE_CONTENT)),
  },
  {
    name: "update_entry_status",
    group: "default",
    description: "Mark one or more entries as read, unread or removed",
    annotations: WRITE_IDEMPOTENT,
    shape: {
      entry_id: z.number().int().positive().optional().describe("The ID of one entry"),
      entry_ids: z.array(z.number().int().positive()).optional().describe("Several entry IDs at once"),
      status: STATUS.describe("New status"),
    },
    run: async (a, mf) => {
      const ids = [...(a.entry_ids ?? []), ...(a.entry_id ? [a.entry_id] : [])];
      if (ids.length === 0) throw new Error("Pass entry_id or entry_ids");
      await mf.put("/v1/entries", { entry_ids: ids, status: a.status });
      return `${ids.length} entr${ids.length === 1 ? "y" : "ies"} marked as ${a.status}`;
    },
  },
  {
    name: "toggle_starred",
    group: "default",
    description: "Star an entry, or unstar it if it is already starred",
    annotations: WRITE,
    shape: { entry_id: id("entry") },
    run: async (a, mf) => {
      await mf.put(`/v1/entries/${a.entry_id}/star`);
      return `Starred state of entry ${a.entry_id} toggled`;
    },
  },
  {
    name: "save_entry",
    group: "default",
    description: "Send an entry to the third-party services set up in Miniflux's integrations (for example Pocket or Wallabag)",
    annotations: { ...WRITE, openWorldHint: true },
    shape: { entry_id: id("entry") },
    run: async (a, mf) => {
      await mf.post(`/v1/entries/${a.entry_id}/save`);
      return `Entry ${a.entry_id} sent to the configured integrations`;
    },
  },
  {
    name: "fetch_original_content",
    group: "default",
    description: "Download the full article from the original website (Miniflux's scraper) and return it",
    annotations: { readOnlyHint: true, openWorldHint: true },
    shape: { entry_id: id("entry"), ...contentShape },
    run: async (a, mf) => {
      const result = await mf.get<{ content?: string }>(`/v1/entries/${a.entry_id}/fetch-content`);
      return shapeEntry({ id: a.entry_id, content: result?.content ?? "" }, contentOptions(a, SINGLE_CONTENT));
    },
  },
  {
    name: "mark_all_as_read",
    group: "default",
    description: "Mark every unread entry as read. Without user_id it applies to the signed-in Miniflux user.",
    annotations: WRITE_IDEMPOTENT,
    shape: { user_id: z.number().int().positive().optional().describe("The user ID (default: the current user)") },
    run: async (a, mf) => {
      const userId = a.user_id ?? (await mf.get<{ id: number }>("/v1/me")).id;
      await mf.put(`/v1/users/${userId}/mark-all-as-read`);
      return `All entries marked as read for user ${userId}`;
    },
  },

  // ---------- Categories ----------
  {
    name: "get_categories",
    group: "default",
    description: "List all categories",
    annotations: READ,
    shape: { counts: z.boolean().optional().describe("Include feed and unread counts") },
    run: (a, mf) => mf.get("/v1/categories", a.counts ? { counts: "true" } : undefined),
  },
  {
    name: "create_category",
    group: "default",
    description: "Create a category",
    annotations: WRITE,
    shape: { title: z.string().min(1).describe("Category title") },
    run: (a, mf) => mf.post("/v1/categories", { title: a.title }),
  },
  {
    name: "update_category",
    group: "default",
    description: "Rename a category",
    annotations: WRITE_IDEMPOTENT,
    shape: { category_id: id("category"), title: z.string().min(1).describe("New title") },
    run: (a, mf) => mf.put(`/v1/categories/${a.category_id}`, { title: a.title }),
  },
  {
    name: "delete_category",
    group: "delete",
    description: "Delete a category. Miniflux also deletes the feeds in it and their entries. This cannot be undone.",
    annotations: DESTRUCTIVE,
    shape: { category_id: id("category") },
    run: async (a, mf) => {
      await mf.delete(`/v1/categories/${a.category_id}`);
      return `Category ${a.category_id} deleted`;
    },
  },
  {
    name: "get_category_feeds",
    group: "default",
    description: "List the feeds in one category",
    annotations: READ,
    shape: { category_id: id("category") },
    run: async (a, mf) => ((await mf.get<unknown[]>(`/v1/categories/${a.category_id}/feeds`)) ?? []).map(summarizeFeed),
  },
  {
    name: "get_category_entries",
    group: "default",
    description: "List entries in one category, with content shortened to text",
    annotations: READ,
    shape: { category_id: id("category"), ...entryFilterShape },
    run: async (a, mf) =>
      shapeEntryList(
        await mf.get(`/v1/categories/${a.category_id}/entries`, entryQuery(a)),
        contentOptions(a, LIST_CONTENT),
      ),
  },
  {
    name: "get_category_entry",
    group: "default",
    description: "Get one entry of a category, with its full content",
    annotations: READ,
    shape: { category_id: id("category"), entry_id: id("entry"), ...contentShape },
    run: async (a, mf) =>
      shapeEntry(await mf.get(`/v1/categories/${a.category_id}/entries/${a.entry_id}`), contentOptions(a, SINGLE_CONTENT)),
  },
  {
    name: "mark_category_as_read",
    group: "default",
    description: "Mark every entry in one category as read",
    annotations: WRITE_IDEMPOTENT,
    shape: { category_id: id("category") },
    run: async (a, mf) => {
      await mf.put(`/v1/categories/${a.category_id}/mark-all-as-read`);
      return `All entries in category ${a.category_id} marked as read`;
    },
  },
  {
    name: "refresh_category",
    group: "default",
    description: "Fetch new entries for every feed in one category now",
    annotations: WRITE_IDEMPOTENT,
    shape: { category_id: id("category") },
    run: async (a, mf) => {
      await mf.put(`/v1/categories/${a.category_id}/refresh`);
      return `Refresh of category ${a.category_id} started`;
    },
  },

  // ---------- Account and server ----------
  {
    name: "get_me",
    group: "default",
    description:
      "Get the Miniflux user this server signs in as. The custom stylesheet and JavaScript are shown only as their lengths.",
    annotations: READ,
    shape: {},
    run: async (_a, mf) => {
      // The user's custom CSS and JS can run to tens of thousands of characters, so they are
      // replaced by their lengths to keep the reply small.
      const me = await mf.get<Record<string, unknown>>("/v1/me");
      for (const field of ["stylesheet", "custom_js"]) {
        const value = me[field];
        if (typeof value === "string") {
          delete me[field];
          me[`${field}_length`] = value.length;
        }
      }
      return me;
    },
  },
  {
    name: "get_version",
    group: "default",
    description: "Get Miniflux version information",
    annotations: READ,
    shape: {},
    run: (_a, mf) => mf.get("/v1/version"),
  },
  {
    name: "healthcheck",
    group: "default",
    description: "Check that the Miniflux server is up",
    annotations: READ,
    shape: {},
    run: async (_a, mf) => `Miniflux healthcheck: ${await mf.healthcheck()}`,
  },
  {
    name: "fetch_counters",
    group: "default",
    description: "Get read and unread entry counts per feed",
    annotations: READ,
    shape: {},
    run: (_a, mf) => mf.get("/v1/feeds/counters"),
  },
  {
    name: "discover",
    group: "default",
    description: "Find the RSS/Atom feeds a website offers",
    annotations: { readOnlyHint: true, openWorldHint: true },
    shape: { url: z.string().url().describe("Website address") },
    run: (a, mf) => mf.post("/v1/discover", { url: a.url }),
  },
  {
    name: "export",
    group: "default",
    description: "Export all subscriptions as OPML",
    annotations: READ,
    shape: {},
    run: (_a, mf) => mf.request<string>("GET", "/v1/export", { raw: true }),
  },
  {
    name: "get_icon",
    group: "default",
    description: "Get an icon by its icon ID, as an image",
    annotations: READ,
    shape: { icon_id: id("icon") },
    run: async (a, mf) => iconResult(await mf.get(`/v1/icons/${a.icon_id}`)),
  },
  {
    name: "get_enclosure",
    group: "default",
    description: "Get an enclosure (attached media such as a podcast file) by ID",
    annotations: READ,
    shape: { enclosure_id: id("enclosure") },
    run: (a, mf) => mf.get(`/v1/enclosures/${a.enclosure_id}`),
  },
  {
    name: "flush_history",
    group: "delete",
    description: "Permanently remove all read entries from history (starred entries are kept). This cannot be undone.",
    annotations: DESTRUCTIVE,
    shape: {},
    run: async (_a, mf) => {
      await mf.put("/v1/flush-history");
      return "History flushed";
    },
  },

  // ---------- Admin: users and API keys ----------
  {
    name: "get_users",
    group: "admin",
    description: "List all Miniflux users (admin only)",
    annotations: READ,
    shape: {},
    run: (_a, mf) => mf.get("/v1/users"),
  },
  {
    name: "get_user_by_id",
    group: "admin",
    description: "Get a Miniflux user by ID (admin only)",
    annotations: READ,
    shape: { user_id: id("user") },
    run: (a, mf) => mf.get(`/v1/users/${a.user_id}`),
  },
  {
    name: "get_user_by_username",
    group: "admin",
    description: "Get a Miniflux user by username (admin only)",
    annotations: READ,
    shape: { username: z.string().min(1).describe("Username") },
    run: (a, mf) => mf.get(`/v1/users/${encodeURIComponent(a.username)}`),
  },
  {
    name: "create_user",
    group: "admin",
    description: "Create a Miniflux user (admin only)",
    annotations: WRITE,
    shape: {
      username: z.string().min(1).describe("Username"),
      password: z.string().min(6).describe("Password"),
      is_admin: z.boolean().optional().describe("Make the user an administrator"),
    },
    run: (a, mf) => mf.post("/v1/users", { username: a.username, password: a.password, is_admin: a.is_admin ?? false }),
  },
  {
    name: "delete_user",
    group: "admin",
    description: "Delete a Miniflux user and all their data (admin only). This cannot be undone.",
    annotations: DESTRUCTIVE,
    shape: { user_id: id("user") },
    run: async (a, mf) => {
      await mf.delete(`/v1/users/${a.user_id}`);
      return `User ${a.user_id} deleted`;
    },
  },
  {
    name: "get_api_keys",
    group: "admin",
    description: "List the current user's Miniflux API keys",
    annotations: READ,
    shape: {},
    run: (_a, mf) => mf.get("/v1/api-keys"),
  },
  {
    name: "create_api_key",
    group: "admin",
    description: "Create a Miniflux API key for the current user. The new key is shown in the result.",
    annotations: WRITE,
    shape: { description: z.string().min(1).describe("What the key is for") },
    run: (a, mf) => mf.post("/v1/api-keys", { description: a.description }),
  },
  {
    name: "delete_api_key",
    group: "admin",
    description: "Delete a Miniflux API key. Anything using it stops working. This cannot be undone.",
    annotations: DESTRUCTIVE,
    shape: { api_key_id: id("API key") },
    run: async (a, mf) => {
      await mf.delete(`/v1/api-keys/${a.api_key_id}`);
      return `API key ${a.api_key_id} deleted`;
    },
  },
];

export function enabledTools(flags: ToolFlags): ToolDef[] {
  return TOOLS.filter(
    (t) => t.group === "default" || (t.group === "delete" && flags.deleteTools) || (t.group === "admin" && flags.adminTools),
  );
}

// The tool list (with JSON Schemas) is built once per isolate and reused, because converting
// the schemas on every request costs several milliseconds of CPU, and the free plan allows 10 ms.
const listCache = new Map<string, Tool[]>();
const validators = new Map<string, z.ZodType>();

function toolList(flags: ToolFlags): Tool[] {
  const key = `${flags.deleteTools}|${flags.adminTools}`;
  let list = listCache.get(key);
  if (!list) {
    list = enabledTools(flags).map((t) => {
      const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(z.object(t.shape), { io: "input" }) as Record<string, unknown>;
      return { name: t.name, description: t.description, inputSchema: inputSchema as Tool["inputSchema"], annotations: t.annotations };
    });
    listCache.set(key, list);
  }
  return list;
}

function validator(tool: ToolDef): z.ZodType {
  let v = validators.get(tool.name);
  if (!v) {
    v = z.object(tool.shape).strict();
    validators.set(tool.name, v);
  }
  return v;
}

export function createMcpServer(
  mf: MinifluxClient,
  flags: ToolFlags,
  info: { name: string; version: string; instructions?: string; icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }> },
): Server {
  // icons is part of the server info that clients get on initialize, so they can show it with the connector.
  const server = new Server({ name: info.name, version: info.version, icons: info.icons }, { capabilities: { tools: {} }, instructions: info.instructions });
  const tools = new Map(enabledTools(flags).map((t) => [t.name, t]));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList(flags) }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const tool = tools.get(request.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    const parsed = validator(tool).safeParse(request.params.arguments ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ");
      return { content: [{ type: "text", text: `Invalid arguments: ${issues}` }], isError: true };
    }
    try {
      const result = await tool.run(parsed.data, mf);
      if (result && typeof result === "object" && "content" in result && Array.isArray((result as CallToolResult).content)) {
        return result as CallToolResult;
      }
      const text = typeof result === "string" ? result : JSON.stringify(result ?? null, null, 2);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text", text: message }], isError: true };
    }
  });

  return server;
}

export const ALL_TOOL_NAMES = TOOLS.map((t) => `${t.name} (${t.group})`);

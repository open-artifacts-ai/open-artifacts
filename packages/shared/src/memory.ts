import { z } from "zod";
import { MCP_PATH, MEMORY_MCP_PATH } from "./routes.js";
import { IdSchema } from "./schemas.js";

/**
 * Pure contracts for the memory tools (#1218). No storage lives here: the
 * schemas, the project key rules and the size-cap checks only.
 */

// ------------------------------------------------------------- project key

/**
 * The one source of every memory size cap (Leo's 2026-12-11 directive: a
 * 100,000-character always-on budget, about 25,000 tokens at 4 characters
 * per token). Every limit
 * shown, checked or stored (UI meters, ask cards, tool errors, the D1
 * `memory_scope_cap` CHECK) derives from these values.
 */
export const MEMORY_LIMITS = {
  /** Characters (not bytes) of the always-on block: 100,000 (~25,000 tokens). */
  alwaysOnChars: 100_000,
  /** UTF-8 bytes of one item (16 KB). */
  itemBytes: 16_384,
  /** UTF-8 bytes of all items in one project (256 KB). */
  projectBytes: 262_144,
  /** UTF-8 bytes of all global items (256 KB). */
  globalBytes: 262_144,
  /** Maximum items in one memory scope (global or one project; Leo's Dec 5 pick). */
  scopeItems: 100,
  titleMax: 80,
  summaryMax: 200,
} as const;

// ----------------------------------------- configurable always-on limit (#4336)

/**
 * The typed `int` Quonfig config holding the hosted install's Always-on
 * default and ceiling (#4336, Layer 1). Absent (self-hosted, offline) or
 * malformed, the compiled `MEMORY_LIMITS.alwaysOnChars` applies.
 */
export const MEMORY_ALWAYS_ON_LIMIT_CONFIG = "memory.always_on_max_chars";

/** The D1 `settings` key of a workspace's Always-on limit override (#4336, Layer 2). */
export const MEMORY_ALWAYS_ON_LIMIT_SETTING = "memory_always_on_limit";

/**
 * Safe bounds for the Always-on limit (#4336). `min` is the lowest a
 * workspace may set; `hardMax` caps any install ceiling, so a bad Quonfig
 * value can never make session instructions unbounded (the global memory
 * scope holds 256 KB, so more could never load anyway).
 */
export const MEMORY_ALWAYS_ON_LIMIT_BOUNDS = {
  min: 1_500,
  hardMax: 200_000,
} as const;

/** The quick presets Settings > Experimental offers (DoR SWC3gmnPxYQoaqVe). */
export const MEMORY_ALWAYS_ON_LIMIT_PRESETS = [
  1_500, 10_000, 50_000, 100_000,
] as const;

/** Approximate tokens for a char count (4 characters per token). */
export const approxTokens = (chars: number): number => Math.round(chars / 4);

/**
 * The install ceiling from a raw Quonfig value: a finite integer (a number,
 * or an int64 sent as a decimal string) clamped into
 * `[min, hardMax]`; anything else falls back to the compiled default.
 */
export function clampAlwaysOnCeiling(raw: unknown): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^-?\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isSafeInteger(n)) return MEMORY_LIMITS.alwaysOnChars;
  return Math.min(
    MEMORY_ALWAYS_ON_LIMIT_BOUNDS.hardMax,
    Math.max(MEMORY_ALWAYS_ON_LIMIT_BOUNDS.min, n),
  );
}

/**
 * The limit a workspace runs at: its override clamped into
 * `[min, ceiling]`, or the ceiling when it has none.
 */
export function effectiveAlwaysOnLimit(
  ceiling: number,
  override: number | null,
): number {
  if (override === null) return ceiling;
  return Math.min(
    ceiling,
    Math.max(MEMORY_ALWAYS_ON_LIMIT_BOUNDS.min, override),
  );
}

/** Extracts the normalized pathname of an OAuth resource URI or path. */
function resourcePath(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith("/")) return s.replace(/\/+$/, "") || "/";
  try {
    return new URL(s).pathname.replace(/\/+$/, "") || "/";
  } catch {
    return s.replace(/\/+$/, "");
  }
}

/** True when an OAuth grant resource (URI, path, or list) targets `/memory/mcp` (#3846). */
export function isMemoryResource(
  resource: string | readonly string[] | undefined | null,
): boolean {
  if (!resource) return false;
  const list = typeof resource === "string" ? [resource] : resource;
  return list.some((r) => {
    const p = resourcePath(r);
    return p === MEMORY_MCP_PATH || p.startsWith(`${MEMORY_MCP_PATH}/`);
  });
}

/** Canonical MCP endpoint path (`"/mcp"` or `"/memory/mcp"`) for an OAuth grant resource (#3846). */
export function resourceEndpointPath(
  resource: string | readonly string[] | undefined | null,
): typeof MCP_PATH | typeof MEMORY_MCP_PATH {
  return isMemoryResource(resource) ? MEMORY_MCP_PATH : MCP_PATH;
}

const KEY_MAX_CHARS = 200;
const KEY_MAX_SEGMENTS = 5;
const KEY_SEGMENT = /^[a-z0-9._-]+$/;

/**
 * 1 to 200 characters; 1 to 5 segments of `[a-z0-9._-]` joined by `/`; no `.`
 * or `..` segment; lower case only.
 */
export const ProjectKeySchema = z
  .string()
  .min(1)
  .max(KEY_MAX_CHARS)
  .refine((k) => {
    const segs = k.split("/");
    return (
      segs.length <= KEY_MAX_SEGMENTS &&
      segs.every((s) => KEY_SEGMENT.test(s) && s !== "." && s !== "..")
    );
  }, "invalid project key");
export type ProjectKey = z.infer<typeof ProjectKeySchema>;

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/** Transport protocols a remote may use; anything else (file in any case, data, javascript...) is refused. */
const ALLOWED_PROTOCOLS = new Set([
  "https:",
  "http:",
  "ssh:",
  "git:",
  "git+ssh:",
]);

/**
 * A git remote (scp form or ssh/https URL) to a project key
 * `host/owner/repo`: the whole key lower-cased, user, port and `.git`
 * dropped. Intentional folds, all meaning "the same project": case of the
 * whole key (the lead chose full lower-casing, so `Acme/Widgets` and
 * `acme/widgets` on a case-sensitive server share memory), scheme (https, ssh
 * and scp forms), user, port, trailing and doubled slashes, `.` segments and
 * one trailing `.git`. Returns null, never a truncated key, when the result is not a
 * valid ProjectKey (local paths, junk, `..` segments, too long, odd
 * characters).
 */
export function normalizeProjectKey(remote: string): string | null {
  const s = remote.trim();
  if (
    !s ||
    s.startsWith("/") ||
    s.startsWith(".") ||
    s.startsWith("~") ||
    s.includes("\\") ||
    s.includes("%") || // percent-encoded dot segments would be resolved silently
    /[\s\p{Cc}]/u.test(s) || // the URL parser strips these silently
    s.split(/[/:]/).includes("..") // URL parsing would resolve it silently
  )
    return null;
  let host: string;
  let path: string;
  if (SCHEME.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    // Decide on the parsed, lower-cased protocol, not on the raw text.
    if (!ALLOWED_PROTOCOLS.has(u.protocol.toLowerCase())) return null;
    host = u.hostname;
    path = u.pathname;
  } else {
    // scp form `[user@]host:path`. Without a user the host must look like a
    // domain, so `foo:bar` and `C:/x` are not taken for remotes.
    const scp = /^(?:([^@/\s]+)@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(s);
    if (!scp) return null;
    const [, user, h, p] = scp;
    if (!user && !/\.[A-Za-z]{2,}$/.test(h as string)) return null;
    host = h as string;
    path = p as string;
  }
  const segs: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    segs.push(seg);
  }
  const last = segs.length - 1;
  if (last >= 0)
    // At most one transport suffix: `widgets.git.git` and `widgets.git` can be
    // two distinct bare repositories on a self-hosted server.
    segs[last] = (segs[last] as string).replace(/\.git$/i, "");
  if (!host || !segs.length || segs.some((x) => !x)) return null;
  const key = [host, ...segs].join("/").toLowerCase();
  return ProjectKeySchema.safeParse(key).success ? key : null;
}

// --------------------------------------------------------- provenance & L2

export const MEMORY_SOURCES_MAX = 20;
export const MEMORY_TTL_MAX_SECONDS = 365 * 24 * 60 * 60;

const SOURCE_LABEL = z.string().trim().min(1).max(200).optional();
const SAFE_HTTP_URL = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine((u) => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  }, "url must be http or https");

/**
 * Structured provenance pointer on a memory item (#1218 Bitter-Lesson upgrade 1).
 * Lets an agent drop down one hop from L0/L1 to verify raw original wording.
 */
export const MemorySourceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("artifact"),
      id: IdSchema,
      version: z.number().int().min(1).optional(),
      label: SOURCE_LABEL,
    })
    .strict(),
  z
    .object({
      kind: z.literal("thread"),
      artifactId: IdSchema,
      threadId: z.string().min(1).max(128),
      commentId: z.string().min(1).max(128).optional(),
      label: SOURCE_LABEL,
    })
    .strict(),
  z
    .object({
      kind: z.literal("decision"),
      artifactId: IdSchema,
      threadId: z.string().min(1).max(128),
      commentId: z.string().min(1).max(128),
      label: SOURCE_LABEL,
    })
    .strict(),
  z
    .object({
      kind: z.literal("url"),
      url: SAFE_HTTP_URL,
      label: SOURCE_LABEL,
    })
    .strict(),
]);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const MemorySourcesSchema = z
  .array(MemorySourceSchema)
  .max(MEMORY_SOURCES_MAX);

export const MemorySearchScopeSchema = z.enum([
  "memory",
  "decisions",
  "threads",
  "versions",
]);
export type MemorySearchScope = z.infer<typeof MemorySearchScopeSchema>;

// ---------------------------------------------------------- tool contracts

export const LoadMemoryInputSchema = z
  .object({ project: ProjectKeySchema.optional() })
  .strict();
export type LoadMemoryInput = z.infer<typeof LoadMemoryInputSchema>;

export const ForgetMemoryInputSchema = z
  .object({
    id: IdSchema,
    expectedVersion: z.number().int().min(1),
    reason: z.string().max(200).optional(),
  })
  .strict();
export type ForgetMemoryInput = z.infer<typeof ForgetMemoryInputSchema>;

export const SaveMemoryInputSchema = z
  .object({
    project: ProjectKeySchema.optional(),
    id: IdSchema.optional(),
    expectedVersion: z.number().int().min(1).optional(),
    title: z.string().trim().min(1).max(MEMORY_LIMITS.titleMax),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(MEMORY_LIMITS.summaryMax)
      .refine((s) => !/[\r\n]/.test(s), "one line"),
    /** Bytes are checked by checkMemoryCaps (too_large), not by zod. */
    body: z.string(),
    /** True proposes an always-on confirm Ask card (Global: every session; a project: that project's sessions only); false demotes to L1. */
    alwaysOn: z.boolean().optional(),
    /** Optional provenance pointers to original artifacts, threads, decisions, or URLs. */
    sources: MemorySourcesSchema.optional(),
    /** Optional TTL in seconds (null clears TTL on update). */
    ttl: z
      .number()
      .int()
      .min(1)
      .max(MEMORY_TTL_MAX_SECONDS)
      .nullable()
      .optional(),
    confirmNew: z.boolean().optional(),
    /** When true, refuse with project_unbound if the project key is not yet bound. */
    requireBoundProject: z.boolean().optional(),
  })
  .strict()
  .refine((v) => (v.id === undefined) === (v.expectedVersion === undefined), {
    message: "expectedVersion goes with id",
    path: ["expectedVersion"],
  });
// #4446: alwaysOn is valid with a project too; the rule then loads only in that project's sessions.
export type SaveMemoryInput = z.infer<typeof SaveMemoryInputSchema>;

export const MemorySearchInputSchema = z
  .object({
    q: z.string().trim().min(1).max(500),
    scopes: z.array(MemorySearchScopeSchema).min(1).max(4).optional(),
    project: ProjectKeySchema.optional(),
    limit: z.number().int().min(1).max(30).optional(),
  })
  .strict();
export type MemorySearchInput = z.infer<typeof MemorySearchInputSchema>;

/**
 * The `/memory/mcp` connection reaches only the owner's private Memory folder,
 * so its `memory_search` advertises only that scope (#4452). The server still
 * refuses the others if a client sends them anyway.
 */
export const MemoryOnlySearchInputSchema = z
  .object({
    q: z.string().trim().min(1).max(500),
    scopes: z.array(z.literal("memory")).min(1).max(1).optional(),
    project: ProjectKeySchema.optional(),
    limit: z.number().int().min(1).max(30).optional(),
  })
  .strict();

export const MemoryReadInputSchema = z
  .object({
    kind: z.enum(["memory", "artifact", "thread", "decision"]),
    id: IdSchema.optional(),
    artifactId: IdSchema.optional(),
    version: z.number().int().min(1).optional(),
    threadId: z.string().min(1).max(128).optional(),
    commentId: z.string().min(1).max(128).optional(),
    fromLine: z.number().int().min(1).optional(),
    maxLines: z.number().int().min(1).max(400).optional(),
  })
  .strict()
  .refine((v) => v.id !== undefined || v.artifactId !== undefined, {
    message: "id or artifactId is required",
    path: ["id"],
  })
  .refine(
    (v) =>
      v.id === undefined || v.artifactId === undefined || v.id === v.artifactId,
    {
      message: "id and artifactId must match when both are provided",
      path: ["artifactId"],
    },
  )
  .refine(
    (v) =>
      (v.kind !== "thread" && v.kind !== "decision") ||
      v.threadId !== undefined,
    {
      message: "threadId is required when kind is thread or decision",
      path: ["threadId"],
    },
  );
export type MemoryReadInput = z.infer<typeof MemoryReadInputSchema>;

// Output shapes follow "Tool contracts" in
// docs/superpowers/specs/2026-11-03-shared-memory-design.md + Bitter-Lesson L0/L1/L2.

/** A project item as `load_memory` returns it, in full. */
export interface ProjectMemoryItem {
  id: string;
  version: number;
  title: string;
  summary: string;
  body: string;
  /** ISO time. */
  updatedAt: string;
  /** The agent that last wrote it. */
  agent: string;
  sources?: MemorySource[];
  expiresAt?: string;
  lastUsedAt?: string;
  hitCount?: number;
}

/** A global always-on item listed in `load_memory`. */
export interface GlobalAlwaysOnItem {
  id: string;
  version: number;
  title: string;
  sources?: MemorySource[];
  expiresAt?: string;
  lastUsedAt?: string;
  hitCount?: number;
}

/** A global item that is not always-on, shown as an index entry. */
export interface GlobalIndexItem {
  id: string;
  version: number;
  title: string;
  summary: string;
  /** ISO time. */
  updatedAt: string;
  sources?: MemorySource[];
  expiresAt?: string;
  alwaysOnPending?: true;
}

/** A neighbour returned by `save_memory`. */
export interface MemoryCloseMatch {
  id: string;
  version: number;
  title: string;
  summary: string;
}

/** #4478: result of the row menu's Always-on toggle. */
export const MemoryAlwaysOnToggleOutputSchema = z.object({
  id: z.string(),
  alwaysOn: z.boolean(),
  /** Set when a confirmation card is open for this memory (the owner decides there). */
  proposal: z
    .object({
      proposalId: z.string(),
      status: z.literal("pending"),
      artifactId: z.string(),
      threadId: z.string(),
      commentId: z.string(),
      url: z.string(),
    })
    .optional(),
});
export type MemoryAlwaysOnToggleOutput = z.infer<
  typeof MemoryAlwaysOnToggleOutputSchema
>;

/** Pending always-on confirmation Ask card reference returned by `save_memory`. */
export interface MemoryAlwaysOnProposalRef {
  proposalId: string;
  status: "pending";
  artifactId: string;
  threadId: string;
  commentId: string;
  url: string;
}

export interface LoadMemoryOutput {
  /** Null when the key has no project memory yet (see `note`). */
  project: {
    key: ProjectKey;
    folder: string;
    items: ProjectMemoryItem[];
  } | null;
  global: {
    /** A read view of the always-on items; their text is in the instructions. */
    alwaysOn: GlobalAlwaysOnItem[];
    index: GlobalIndexItem[];
  };
  /** ISO time of the newest memory save or forget, any scope. */
  lastChanged: string;
  note?: string;
}

export interface SaveMemoryOutput {
  id: string;
  version: number;
  scope: "global" | ProjectKey;
  closeMatches: MemoryCloseMatch[];
  sources?: MemorySource[];
  expiresAt?: string;
  alwaysOnProposal?: MemoryAlwaysOnProposalRef;
}

export interface ForgetMemoryOutput {
  id: string;
  deleted: true;
}

export type MemorySearchPointer =
  | { kind: "memory"; id: string; version: number }
  | { kind: "artifact"; id: string; version: number }
  | {
      kind: "thread";
      artifactId: string;
      threadId: string;
      commentId?: string;
    }
  | {
      kind: "decision";
      artifactId: string;
      threadId: string;
      commentId: string;
    };

export interface MemorySearchHit {
  kind: "memory" | "decision" | "thread" | "version";
  pointer: MemorySearchPointer;
  title: string;
  snippet: string;
  updatedAt: string;
  scope?: "global" | ProjectKey;
  summary?: string;
  sources?: MemorySource[];
  optionLabel?: string;
  message?: string;
}

export interface MemorySearchOutput {
  query: string;
  hits: MemorySearchHit[];
  /**
   * "hybrid": meaning and keyword lists were fused. "keyword": keywords only,
   * because recall by meaning is not set up, is paused, or failed for this call.
   */
  recall: "hybrid" | "keyword";
}

export interface MemoryReadComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  ask?: {
    question: string;
    options: Array<{ id: string; label: string }>;
    answer?: {
      optionId: string;
      optionLabel?: string;
      ownWords?: string;
      reason?: string;
      answeredAt: string;
      by: string;
    };
  };
}

export type MemoryReadOutput =
  | {
      kind: "memory";
      id: string;
      version: number;
      title: string;
      summary: string;
      scope: "global" | ProjectKey;
      alwaysOn: boolean;
      body: string;
      fromLine: number;
      toLine: number;
      totalLines: number;
      updatedAt: string;
      agent: string;
      sources?: MemorySource[];
      expiresAt?: string;
      lastUsedAt?: string;
      hitCount?: number;
      alwaysOnPending?: true;
    }
  | {
      kind: "artifact";
      id: string;
      version: number;
      title: string;
      description: string | null;
      format: string;
      message: string | null;
      content: string;
      fromLine: number;
      toLine: number;
      totalLines: number;
      updatedAt: string;
    }
  | {
      kind: "thread" | "decision";
      artifactId: string;
      threadId: string;
      status: string;
      focusCommentId?: string;
      comments: MemoryReadComment[];
    };

// -------------------------------------------------------------- size caps

export interface MemoryCapItem {
  id: string;
  title: string;
  /** UTF-8 bytes. */
  bytes: number;
}

export interface MemoryCapCandidate {
  title: string;
  /** UTF-8 bytes of the candidate as it would be stored. */
  bytes: number;
  scope: "project" | "global";
}

export type MemoryCapResult =
  | { ok: true; totalBytes: number }
  | { ok: false; code: "too_large"; bytes: number; limit: number }
  | {
      ok: false;
      code: "memory_full";
      /** Bytes in the scope with the candidate counted. */
      totalBytes: number;
      limit: number;
      /** Items in the scope with the candidate counted (present when item limit is exceeded). */
      totalItems?: number;
      /** Per-scope item limit (`MEMORY_LIMITS.scopeItems`, present when item limit is exceeded). */
      itemLimit?: number;
      /** The largest existing items (without the replaced one): merge or forget these. */
      largest: MemoryCapItem[];
    };

const NAMED_LARGEST = 3;

/**
 * Size and item-count checks for one save, over the items already in the same
 * scope. Refuses and never truncates. `replacingId` marks an update: the
 * candidate counts in place of that item's old size and slot.
 */
export function checkMemoryCaps(
  existing: readonly MemoryCapItem[],
  candidate: MemoryCapCandidate,
  replacingId?: string,
): MemoryCapResult {
  if (candidate.bytes > MEMORY_LIMITS.itemBytes)
    return {
      ok: false,
      code: "too_large",
      bytes: candidate.bytes,
      limit: MEMORY_LIMITS.itemBytes,
    };
  const others = existing.filter((i) => i.id !== replacingId);
  const totalBytes = others.reduce((n, i) => n + i.bytes, 0) + candidate.bytes;
  const totalItems = others.length + 1;
  const limit =
    candidate.scope === "project"
      ? MEMORY_LIMITS.projectBytes
      : MEMORY_LIMITS.globalBytes;
  if (totalBytes <= limit && totalItems <= MEMORY_LIMITS.scopeItems) {
    return { ok: true, totalBytes };
  }
  const largest = [...others]
    .sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id))
    .slice(0, NAMED_LARGEST);
  if (totalItems > MEMORY_LIMITS.scopeItems) {
    return {
      ok: false,
      code: "memory_full",
      totalBytes,
      limit,
      totalItems,
      itemLimit: MEMORY_LIMITS.scopeItems,
      largest,
    };
  }
  return { ok: false, code: "memory_full", totalBytes, limit, largest };
}

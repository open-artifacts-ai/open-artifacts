import { z } from "zod";
import { MCP_PATH, MEMORY_MCP_PATH } from "./routes.js";
import { IdSchema } from "./schemas.js";

/**
 * Pure contracts for the memory tools (#1218). No storage lives here: the
 * schemas, the project key rules and the size-cap checks only.
 */

// ------------------------------------------------------------- project key

export const MEMORY_LIMITS = {
  /** Characters (not bytes) of the always-on block. */
  alwaysOnChars: 1500,
  /** UTF-8 bytes of one item. */
  itemBytes: 4096,
  /** UTF-8 bytes of all items in one project. */
  projectBytes: 25600,
  /** UTF-8 bytes of all global items. */
  globalBytes: 25600,
  /** Maximum items in one memory scope (global or one project; Leo's Dec 5 pick). */
  scopeItems: 100,
  titleMax: 80,
  summaryMax: 200,
} as const;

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
    confirmNew: z.boolean().optional(),
  })
  // alwaysOn is held: strict makes it bad_request today, and adding it later is additive.
  .strict()
  .refine((v) => (v.id === undefined) === (v.expectedVersion === undefined), {
    message: "expectedVersion goes with id",
    path: ["expectedVersion"],
  });
export type SaveMemoryInput = z.infer<typeof SaveMemoryInputSchema>;

// Output shapes follow "Tool contracts" in
// docs/superpowers/specs/2026-11-03-shared-memory-design.md field by field.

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
}

/** A global item that is not always-on, shown as an index entry. */
export interface GlobalIndexItem {
  id: string;
  version: number;
  title: string;
  summary: string;
  /** ISO time. */
  updatedAt: string;
}

/** A neighbour returned by `save_memory`. */
export interface MemoryCloseMatch {
  id: string;
  version: number;
  title: string;
  summary: string;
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
    alwaysOn: Array<{ id: string; version: number; title: string }>;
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
}

export interface ForgetMemoryOutput {
  id: string;
  deleted: true;
}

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
      /** The largest existing items (without the replaced one): merge or forget these. */
      largest: MemoryCapItem[];
    };

const NAMED_LARGEST = 3;

/**
 * Size checks for one save, over the items already in the same scope. Refuses
 * and never truncates. `replacingId` marks an update: the candidate counts in
 * place of that item's old size.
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
  const limit =
    candidate.scope === "project"
      ? MEMORY_LIMITS.projectBytes
      : MEMORY_LIMITS.globalBytes;
  if (totalBytes <= limit) return { ok: true, totalBytes };
  const largest = [...others]
    .sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id))
    .slice(0, NAMED_LARGEST);
  return { ok: false, code: "memory_full", totalBytes, limit, largest };
}

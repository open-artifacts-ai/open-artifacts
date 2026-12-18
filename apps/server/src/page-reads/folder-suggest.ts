import {
  type FolderSuggestion,
  type Member,
  type SuggestFolderInput,
  type SuggestFolderResult,
  stripNameControls,
} from "@oa/shared";
import { type Caller, checkListSpace } from "../auth/authz.js";
import { isSealedKind } from "../auth/sealed.js";
import { featuresOf } from "../billing/features.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { linkedFolderFor } from "./folder-project-links.js";
import {
  type FolderLifecycleRow,
  folderTarget,
  MAX_FOLDER_NAME,
} from "./folders-lifecycle.js";

/**
 * #1499 Slice 2A: Smart folder suggestions, path resolution, and auto-filing.
 *
 * Strictly excludes sealed folders at every layer (SQL `kind = 'normal'`,
 * JS `!isSealedKind(...)`, and ancestor-chain filtering) so sealed/Memory
 * folders are NEVER suggested, resolved by path, or auto-filed into.
 */

const spacesOn = (env: Env): boolean => featuresOf(env).includes("spaces");
const notFound = () => new ApiError("not_found", "Not found");

/** Minimum confidence score for `publish_artifact({ autoFile: true })` to auto-file. */
export const AUTO_FILE_MIN_SCORE = 0.35;

const MAX_CANDIDATE_FOLDERS = 200;
const MAX_SAMPLE_ARTIFACTS = 300;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "have",
  "in",
  "into",
  "is",
  "it",
  "its",
  "my",
  "new",
  "no",
  "not",
  "of",
  "on",
  "or",
  "our",
  "page",
  "the",
  "this",
  "to",
  "untitled",
  "v1",
  "v2",
  "via",
  "with",
]);

const FORMAT_FALLBACK_NAME: Record<string, string> = {
  doc: "Docs",
  markdown: "Notes",
  html: "Pages",
  code: "Snippets",
  pdf: "Documents",
  image: "Images",
};

function tokenize(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return [];
  const out: string[] = [];
  for (const w of cleaned.split(/\s+/)) {
    if (w.length < 2 || STOP_WORDS.has(w)) continue;
    out.push(w);
  }
  return out;
}

function titleCaseWord(w: string): string {
  const first = w[0];
  if (!first) return w;
  if (w === w.toUpperCase() && w.length <= 5) return w;
  return first.toUpperCase() + w.slice(1).toLowerCase();
}

/**
 * Derives a contextual "+ New folder" name from an artifact title / format,
 * returning null if it would clash with an existing top-level folder name.
 */
export function deriveSuggestedFolderName(
  title: string | undefined,
  format: string | undefined,
  existingTopNames: ReadonlySet<string>,
): string | null {
  const rawTitle = stripNameControls(title ?? "").trim();
  let candidate = "";

  if (rawTitle && rawTitle.toLowerCase() !== "untitled") {
    // 1. Prefix before ":" / "—" / "–" / " - " (e.g. "RFC: Folder Merge" -> "RFC")
    const prefixMatch = rawTitle.match(
      /^([^:—–\n/]{2,36}?)(?:\s*[:—–]\s*|\s+-\s+)/,
    );
    if (prefixMatch?.[1]) {
      const prefixWords = prefixMatch[1].trim().split(/\s+/);
      if (prefixWords.length >= 1 && prefixWords.length <= 3) {
        candidate = prefixMatch[1].trim();
      }
    }

    // 2. Otherwise first 2 meaningful words from the title
    if (!candidate) {
      const words = rawTitle
        .replace(/[/\\]/g, " ")
        .split(/\s+/)
        .map((w) => w.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ""))
        .filter((w) => w.length >= 2 && !STOP_WORDS.has(w.toLowerCase()));
      if (words.length > 0) {
        candidate = words.slice(0, 2).map(titleCaseWord).join(" ");
      }
    }
  }

  const formatFallback = format ? FORMAT_FALLBACK_NAME[format] : undefined;
  if (!candidate && formatFallback) {
    candidate = formatFallback;
  }

  candidate = stripNameControls(candidate)
    .replace(/\//g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FOLDER_NAME);

  if (!candidate) return null;
  if (existingTopNames.has(candidate.toLowerCase())) return null;
  return candidate;
}

type CandidateRow = {
  id: string;
  parentId: string | null;
  name: string;
  kind: string;
  depth: number;
};

/**
 * Suggests matching live non-sealed folders in the caller's target space for a
 * given title/description/format, plus a contextual `suggestedNewName`.
 * Strictly excludes sealed folders.
 */
export async function suggestFolders(
  env: Env,
  caller: Caller,
  input: SuggestFolderInput,
  /**
   * #4591: the caller's server-verified bus namespace, passed only while
   * `folders.project_links` is on. Its linked folder and that folder's
   * subfolders rank first. Never a request field.
   */
  opts: { linkedNamespace?: string } = {},
): Promise<SuggestFolderResult> {
  if (caller.kind !== "user") {
    throw new ApiError("unauthorized", "Login required");
  }
  const spaceId = input.spaceId ?? caller.user.id;
  if (spaceId !== caller.user.id) {
    if (!spacesOn(env)) throw notFound();
    try {
      await checkListSpace(env, caller, spaceId);
    } catch (e) {
      if (e instanceof ApiError && e.code === "space_personal") {
        throw notFound();
      }
      throw e;
    }
  }

  // Reserve candidates for the linked tree and its ancestors *before* the
  // cap. Otherwise a deep link disappears in spaces with 200 top folders.
  const root =
    opts.linkedNamespace !== undefined && spaceId === caller.user.id
      ? await linkedFolderFor(env, caller.user, opts.linkedNamespace)
      : null;
  const priority = root
    ? "case when id in (select ancestor_id from folder_paths where folder_id = ?) or id in (select folder_id from folder_paths where ancestor_id = ?) then 0 else 1 end,"
    : "";
  // page-read-ok: system reads live non-sealed folders in a space the caller already passed checkListSpace for; strictly excludes sealed folders
  const { results: rawFolders } = await env.DB.prepare(
    `select id, parent_id as parentId, name, kind, depth
     from folders
     where space_id = ? and deleted_at is null and kind = 'normal'
     order by ${priority} depth asc, name collate nocase
     limit ?`,
  )
    .bind(spaceId, ...(root ? [root.id, root.id] : []), MAX_CANDIDATE_FOLDERS)
    .all<CandidateRow>();

  // Defense-in-depth: keep only non-sealed folders whose entire ancestor chain is non-sealed & live.
  const linked = new Set<string>();
  const inTree = (id: string) => linked.has(id);
  const byId = new Map<string, CandidateRow>();
  for (const f of rawFolders) {
    if (isSealedKind(f.kind)) continue;
    if (f.parentId !== null && !byId.has(f.parentId)) continue;
    byId.set(f.id, f);
    if (root && (f.id === root.id || (f.parentId && inTree(f.parentId))))
      linked.add(f.id);
  }

  const existingTopNames = new Set<string>();
  for (const f of byId.values()) {
    if (f.parentId === null) existingTopNames.add(f.name.toLowerCase());
  }

  const suggestedNewName = deriveSuggestedFolderName(
    input.title,
    input.format,
    existingTopNames,
  );

  if (byId.size === 0) {
    return { suggestions: [], suggestedNewName };
  }

  const titleLower = (input.title ?? "").toLowerCase();
  const descLower = (input.description ?? "").toLowerCase();
  const queryTokens = new Set([
    ...tokenize(input.title ?? ""),
    ...tokenize(input.description ?? ""),
  ]);

  if (queryTokens.size === 0 && !titleLower.trim() && !root) {
    return { suggestions: [], suggestedNewName };
  }

  // page-read-ok: system reads recent live page titles in live non-sealed folders of a space the caller can list, solely to rank folder suggestions; strictly excludes sealed folders
  const { results: samplePages } = await env.DB.prepare(
    `select a.folder_id as folderId, a.title as title
     from artifacts a
     join folders f on f.id = a.folder_id
     where a.space_id = ? and a.deleted_at is null
       and a.folder_id is not null
       and f.deleted_at is null and f.kind = 'normal'
     order by a.updated_at desc
     limit ?`,
  )
    .bind(spaceId, MAX_SAMPLE_ARTIFACTS)
    .all<{ folderId: string; title: string }>();

  const folderPageTokens = new Map<string, Set<string>>();
  for (const p of samplePages) {
    if (!byId.has(p.folderId)) continue;
    let bag = folderPageTokens.get(p.folderId);
    if (!bag) {
      bag = new Set();
      folderPageTokens.set(p.folderId, bag);
    }
    for (const tok of tokenize(p.title)) bag.add(tok);
  }

  const pathOf = (f: CandidateRow): string => {
    const parts: string[] = [f.name];
    let cur = f.parentId;
    let guard = 0;
    while (cur && guard++ < 25) {
      const p = byId.get(cur);
      if (!p) break;
      parts.unshift(p.name);
      cur = p.parentId;
    }
    return parts.join(" / ");
  };

  const limit = input.limit ?? 3;
  const scored: (FolderSuggestion & { depth: number })[] = [];

  for (const f of byId.values()) {
    const fullPath = pathOf(f);
    const nameLower = f.name.toLowerCase();
    const nameTokens = new Set(tokenize(f.name));
    const pathTokens = new Set(tokenize(fullPath));
    const pageTokens = folderPageTokens.get(f.id);

    let score = 0;
    let reason = "";

    // 1. Direct folder name match in title or description
    if (nameLower.length >= 2 && titleLower.includes(nameLower)) {
      score += 0.75;
      reason = "Matches folder name in title";
    } else if (nameLower.length >= 2 && descLower.includes(nameLower)) {
      score += 0.5;
      reason = "Matches folder name in description";
    }

    // 2. Token overlap with folder name / path
    if (queryTokens.size > 0 && pathTokens.size > 0) {
      let nameHits = 0;
      for (const tok of nameTokens) {
        if (queryTokens.has(tok)) nameHits++;
      }
      let pathHits = 0;
      for (const tok of pathTokens) {
        if (queryTokens.has(tok)) pathHits++;
      }
      const nameRatio = nameTokens.size > 0 ? nameHits / nameTokens.size : 0;
      const pathRatio = pathHits / Math.max(queryTokens.size, pathTokens.size);
      const tokenScore = Math.max(nameRatio * 0.65, pathRatio * 0.55);
      if (tokenScore > 0) {
        score = Math.max(score, tokenScore);
        if (!reason) reason = "Matches folder name keywords";
      }
    }

    // 3. Token overlap with recent pages already filed in this folder
    if (queryTokens.size > 0 && pageTokens && pageTokens.size > 0) {
      let hits = 0;
      for (const tok of queryTokens) {
        if (pageTokens.has(tok)) hits++;
      }
      if (hits > 0) {
        const pageBoost = Math.min(0.4, (hits / queryTokens.size) * 0.45);
        score = Math.min(1, score + pageBoost);
        if (!reason) reason = "Similar to pages in this folder";
      }
    }

    if (root && inTree(f.id)) {
      if (f.id === root.id) {
        score = 1;
        reason = "Linked to this project";
      } else {
        score = Math.max(score, 0.4);
        if (!reason) reason = "In this project's folder";
      }
    }

    if (score > 0) {
      scored.push({
        folder: { id: f.id, name: f.name, parentId: f.parentId },
        path: fullPath,
        score: Math.round(Math.min(1, score) * 1000) / 1000,
        reason,
        depth: f.depth,
      });
    }
  }

  scored.sort(
    (a, b) =>
      Number(inTree(b.folder.id)) - Number(inTree(a.folder.id)) ||
      Number(b.folder.id === root?.id) - Number(a.folder.id === root?.id) ||
      b.score - a.score ||
      a.depth - b.depth ||
      a.path.localeCompare(b.path, undefined, { sensitivity: "base" }),
  );

  return {
    suggestions: scored.slice(0, limit).map(({ depth: _, ...s }) => s),
    suggestedNewName,
  };
}

/**
 * Resolves a slash-separated folder path (e.g. "Engineering/RFCs") in `spaceId`
 * to a live, non-sealed folder the caller can file into. Never resolves sealed
 * folders (answers 404).
 */
export async function resolveFolderPath(
  env: Env,
  user: Member,
  rawPath: string,
  spaceId?: string,
): Promise<FolderLifecycleRow> {
  const segments = rawPath
    .split("/")
    .map((s) => stripNameControls(s).trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new ApiError("bad_request", "Folder path cannot be empty", {
      path: "folderPath",
      reason: "invalid",
    });
  }
  const space = spaceId ?? user.id;
  if (space !== user.id && !spacesOn(env)) throw notFound();

  let parentId: string | null = null;
  for (const seg of segments) {
    // page-read-ok: system resolves one segment of a live non-sealed folder path before folderTarget enforces full write authority; never matches sealed folders
    const row: { id: string; kind: string } | null = await env.DB.prepare(
      `select id, kind from folders
       where space_id = ? and coalesce(parent_id, '') = coalesce(?, '')
         and name = ? collate nocase and deleted_at is null and kind = 'normal'
       limit 1`,
    )
      .bind(space, parentId, seg)
      .first<{ id: string; kind: string }>();
    if (!row || isSealedKind(row.kind)) throw notFound();
    parentId = row.id;
  }

  return folderTarget(env, user, parentId as string, spaceId);
}

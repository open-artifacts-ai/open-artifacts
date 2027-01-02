import { DOC_ENTRY, DOC_STATE_SV_MAX_BYTES } from "@oa/shared";
import { HTTPException } from "hono/http-exception";
import { accessLevel } from "../auth/authz.js";
import type { ResolvedDocQuote } from "../docs/quote-anchor.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { MAX_VERIFY_BYTES } from "../services/comment-anchor.js";
import { docsUnavailable } from "../services/doc-format.js";
import { docsCreationEnabled } from "../services/docs-available.js";
import { b64urlDecode } from "../util/crypto.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";

/** Only a signed-in reader can retrieve a replica of the live room. */
export async function readDocState(
  env: Env,
  request: RequestCaller,
  artifactId: string,
  rawSv?: string,
) {
  const who = requestCallerOf(request);
  if (who.kind !== "user")
    throw new ApiError("unauthorized", "Log in to read a doc's state");
  const r = await accessLevel(env, who, artifactId);
  if (!r) throw new ApiError("not_found", "Not found");
  if (!r.artifact.doc)
    throw new ApiError(
      "bad_request",
      "This artifact is not a doc, so it has no live state. Read its files from its current version instead.",
      { path: "id", reason: "not_a_doc" },
    );
  if (!(await docsCreationEnabled(env, who.user))) throw docsUnavailable();
  const rooms = env.DOC_ROOM;
  if (!rooms)
    throw new HTTPException(503, { message: "doc rooms unavailable" });
  const badSv = (reason: string, message: string) =>
    new ApiError("bad_request", message, { path: "sv", reason });
  let sv: Uint8Array | undefined;
  if (rawSv !== undefined) {
    if (rawSv.length > Math.ceil((DOC_STATE_SV_MAX_BYTES * 4) / 3))
      throw badSv(
        "state_vector_too_large",
        `sv holds at most ${DOC_STATE_SV_MAX_BYTES} bytes. Leave sv out to read the whole state.`,
      );
    const bytes = b64urlDecode(rawSv);
    if (bytes) sv = bytes;
  }
  const res =
    rawSv !== undefined && sv === undefined
      ? ({ refused: "bad_state_vector" } as const)
      : await rooms
          .get(rooms.idFromName(artifactId))
          .state(`u:${who.user.id}`, sv);
  if ("refused" in res) {
    if (res.refused === "rate_limited")
      throw new ApiError(
        "rate_limited",
        "Too many state reads for this doc; try again shortly.",
        undefined,
        { "Retry-After": "10" },
      );
    throw badSv(
      "bad_state_vector",
      "sv is not a base64url Yjs state vector. Send Y.encodeStateVector(doc) as base64url, or leave sv out to read the whole state.",
    );
  }
  return { ...res, version: r.artifact.currentVersion };
}

/** Validate comment metadata against the live room, never expose its contents. */
export async function matchesLiveQuote(
  env: Env,
  request: RequestCaller,
  id: string,
  from: Uint8Array,
  to: Uint8Array,
  exact: string,
) {
  const who = requestCallerOf(request);
  const flags = await runtimeFlags(env, flagUserOf(who), undefined, {
    allowStale: false,
  });
  const rooms = env.DOC_ROOM;
  if (!rooms || !flags["docs.enabled"] || !(await accessLevel(env, who, id)))
    return false;
  const actor = who.kind === "user" ? `u:${who.user.id}` : "ip:anon";
  return rooms.get(rooms.idFromName(id)).matchesQuote(from, to, exact, actor);
}

/**
 * Resolve a quote-only text anchor against the live DocRoom and stamp Yjs
 * relative positions server-side (#6201). Never exposes doc contents on miss.
 */
export async function resolveLiveQuote(
  env: Env,
  request: RequestCaller,
  id: string,
  exact: string,
  prefix: string,
  suffix: string,
): Promise<ResolvedDocQuote | null> {
  const who = requestCallerOf(request);
  const rooms = env.DOC_ROOM;
  if (!rooms) return null;
  const access = await accessLevel(env, who, id);
  if (access?.artifact.doc !== 1) return null;
  const actor = who.kind === "user" ? `u:${who.user.id}` : "ip:anon";
  return rooms
    .get(rooms.idFromName(id))
    .resolveQuote(exact, prefix, suffix, actor);
}

export type VersionDocQuoteResult =
  | { status: "found"; exact: string; prefix: string; suffix: string }
  | { status: "not_found" }
  | { status: "missing_version" };

/**
 * Validate a quote-only text anchor against a pinned older Doc version's
 * stored `doc.json` / `doc.md` without mutating R2 or stamping live Yjs
 * positions (#6201).
 */
export async function resolveVersionDocQuote(
  env: Env,
  request: RequestCaller,
  id: string,
  version: number,
  exact: string,
  prefix: string,
  suffix: string,
): Promise<VersionDocQuoteResult> {
  const who = requestCallerOf(request);
  const access = await accessLevel(env, who, id);
  if (access?.artifact.doc !== 1) return { status: "not_found" };
  const row = await env.DB.prepare(
    "select entry, manifest, doc_save as docSave from versions where artifact_id = ? and version = ?",
  )
    .bind(id, version)
    .first<{ entry: string; manifest: string; docSave: string | null }>();
  if (!row) return { status: "missing_version" };

  let files: { path: string; key: string; size?: number }[];
  try {
    files = JSON.parse(row.manifest) as {
      path: string;
      key: string;
      size?: number;
    }[];
  } catch {
    return { status: "not_found" };
  }

  const readBounded = async (path: string): Promise<string | null> => {
    const entry = files.find((e) => e.path === path);
    if (!entry || (entry.size ?? 0) > MAX_VERIFY_BYTES) return null;
    const obj = await env.FILES.get(entry.key);
    if (!obj || obj.size > MAX_VERIFY_BYTES) return null;
    return await obj.text();
  };

  const paths = new Set(files.map((e) => e.path));
  const hasNativeFullManifest =
    paths.size === 4 &&
    paths.has("index.html") &&
    paths.has(DOC_ENTRY) &&
    paths.has("doc.json") &&
    paths.has("doc.yjs");
  const isNativeDocSnapshot =
    row.entry === DOC_ENTRY &&
    paths.has("doc.json") &&
    (row.docSave != null || hasNativeFullManifest || !paths.has(DOC_ENTRY));

  const [{ docFromJSON, markdownToDoc }, { findDocQuote }] = await Promise.all([
    import("@oa/doc-schema"),
    import("../docs/quote-anchor.js"),
  ]);

  let pm: ReturnType<typeof docFromJSON> | null = null;
  if (isNativeDocSnapshot) {
    const rawJson = await readBounded("doc.json");
    if (rawJson !== null) {
      try {
        pm = docFromJSON(JSON.parse(rawJson));
      } catch {
        pm = null;
      }
    }
  }
  if (!pm) {
    const md = await readBounded(row.entry);
    if (md === null) return { status: "not_found" };
    pm = markdownToDoc(md).doc;
  }

  const found = findDocQuote(pm, { exact, prefix, suffix });
  if (!found) return { status: "not_found" };
  return {
    status: "found",
    exact: found.exact,
    prefix: found.prefix,
    suffix: found.suffix,
  };
}

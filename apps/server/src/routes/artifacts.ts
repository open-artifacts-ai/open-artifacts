import {
  AI_TOOL_SEARCH_FLAG,
  AI_WORKSPACE_READS_FLAG,
  ArtifactPatchSchema,
  CopyArtifactInputSchema,
  DESIGN_CREATE_PATH,
  DesignApplySchema,
  DesignCreateSchema,
  DesignInspectSchema,
  DesignUndoSchema,
  DocSaveVersionBodySchema,
  EditDocBodySchema,
  HOSTED_AI_FLAG,
  INLINE_EDIT_LIMITS,
  INLINE_EDIT_SOURCE_LIMITS,
  INLINE_TOO_LARGE_MESSAGE,
  InlineEditInputSchema,
  InlineEditSourceInputSchema,
  isId,
  LIMITS,
  ListQuerySchema,
  MemoryAlwaysOnToggleInputSchema,
  MoveArtifactFolderInputSchema,
  MoveArtifactInputSchema,
  PdfExportInputSchema,
  PdfPageFormatSchema,
  PinnedListQuerySchema,
  type PublishInput,
  PublishInputSchema,
  R,
  type RateKey,
  RelinkAgentBodySchema,
  SLIDES_EDIT_LIMITS,
  SlidesEditInputSchema,
  TransferArtifactInputSchema,
  TrashQuerySchema,
} from "@oa/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { assistant } from "../ai/assistant-stub.js";
import { canConnect } from "../auth/agents.js";
import {
  authorize,
  caller,
  callerOf,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { scopedPatArtifactWriteError } from "../auth/pat-scopes.js";
import { isGuestRole, isPubliclyServable } from "../auth/policy.js";
import { mw } from "../auth/route-policy.js";
import { readSession, sessionCookieName } from "../auth/session.js";
import {
  contentViewer,
  publicPrefix,
  signContent,
} from "../content/signing.js";
import { runtimeFlags } from "../flags/index.js";
import {
  cappedJson,
  JSON_BODY_MAX,
  PUBLISH_BODY_MAX,
  readCapped,
} from "../http/body.js";
import { ApiError, appOrigin, contentOrigin } from "../http/errors.js";
import {
  type AppEnv,
  execCtx,
  requestCaller,
  restSearchCredential,
} from "../http/middleware.js";
import {
  applyInlineEdit,
  applyInlineEditSource,
  applySlidesEdit,
  assertInlineEditEligible,
  authorizeInlineEdit,
  authorizePage,
  authorizeSlidesEdit,
  buildVersionArchive,
  connectInlineEditRoom,
  mintHostedAiJobCaller,
  readPresenterNotes,
  recheck,
  touchViewerAgentLater,
  withMarkdownUnification,
} from "../page-reads/index.js";
import { ipKey } from "../runtime/routes.js";
import { restViewerAgent } from "../runtime/viewer-presence-agent.js";
import type { AgentAttr } from "../services/agent-usage.js";
import {
  getSummary,
  hidesAgents,
  list,
  listVersionsWaiting,
  patch,
  publish,
  putThumbnail,
  readThumbnail,
  readVersionFile,
  restoreVersion,
  softDelete,
  undelete,
} from "../services/artifacts.js";
import { promote, withAttachmentFields } from "../services/attachments.js";
import { linkedAgentOverride, pageAgentFor } from "../services/comments.js";
import { copyArtifact } from "../services/copy.js";
import {
  commitDesign,
  createDesign,
  inspectDesign,
} from "../services/design.js";
import { requireDesignEnabled } from "../services/design-enabled.js";
import {
  authorizeDocEdit,
  editDoc,
  restoreDocVersion,
  saveDocVersion,
} from "../services/doc-edit.js";
import { listFolderChildren } from "../services/folder-read.js";
import { moveArtifactFolder } from "../services/folders.js";
import { withImportKeys } from "../services/import-keys.js";
import { planFiles, RESERVED_KEYS } from "../services/manifest.js";
import { setMemoryAlwaysOn } from "../services/memory.js";
import { mintPdfExport, renderPdfExport } from "../services/pdf-export.js";
import { isPinsEnabled, listPinned, withPins } from "../services/pins.js";
import { relinkAgent } from "../services/relink-agent.js";
import { putExtractedText, search } from "../services/search.js";
import {
  moveArtifact,
  requireSpaces,
  transferArtifact,
} from "../services/spaces.js";
import { thumbnailType } from "../services/thumbs.js";
import { listTrash } from "../services/trash.js";
import { utf8Decoder } from "../util/text.js";
import type { AppType } from "./index.js";

// JSON escaping at most doubles inline text (`"` and `\`; base64 is 4/3), plus
// 64 KB for the rest of the body. A body past it can only be oversize inline
// content: 413 with the upload hint, from Content-Length before it is read or
// parsed, so an oversize burst costs no JSON.parse. (Text of control
// characters, escaped 6×, can be refused under the limit; uploads take it.)
const MAX_BODY = PUBLISH_BODY_MAX;
const MAX_INLINE_EDIT_BODY =
  2 * INLINE_EDIT_LIMITS.maxRequestTextBytes + 64 * 1024;
const MAX_INLINE_EDIT_SOURCE_BODY =
  2 * INLINE_EDIT_SOURCE_LIMITS.maxTotalBytes + 64 * 1024;
const MAX_SLIDES_EDIT_BODY = 2 * SLIDES_EDIT_LIMITS.maxTotalBytes + 128 * 1024;
const ARTIFACT = "/api/v1/artifacts/:id";
const VERSIONS = `${ARTIFACT}/versions`;
const VERSION_FILE = `${VERSIONS}/:v/files/*`;
const MAX_PATCH = 64 * 1024;
const VERSION_NUM = /^[1-9]\d{0,8}$/;

/** Parses PublishInput; schema failures re-run planFiles for a precise {path, reason}. */
async function publishInput(
  c: Context<AppEnv>,
  id?: string,
): Promise<PublishInput> {
  const buf = await readCapped(c, MAX_BODY, INLINE_TOO_LARGE_MESSAGE);
  let raw: unknown;
  try {
    raw = JSON.parse(utf8Decoder.decode(buf));
  } catch {
    throw new ApiError("bad_request", "Invalid JSON body");
  }
  const files = (raw as { files?: unknown } | null)?.files;
  if (files && typeof files === "object")
    for (const k of RESERVED_KEYS)
      if (Object.hasOwn(files, k))
        throw new ApiError(
          "bad_request",
          `Invalid file "${k}": reserved_name`,
          {
            path: k,
            reason: "reserved_name",
          },
        );
  const fileEntries = (raw as { fileEntries?: unknown } | null)?.fileEntries;
  if (Array.isArray(fileEntries))
    for (const item of fileEntries) {
      const p =
        item && typeof item === "object"
          ? (item as { path?: unknown }).path
          : undefined;
      if (typeof p === "string" && RESERVED_KEYS.has(p))
        throw new ApiError(
          "bad_request",
          `Invalid file "${p}": reserved_name`,
          {
            path: p,
            reason: "reserved_name",
          },
        );
    }
  if (id !== undefined && raw && typeof raw === "object" && !Array.isArray(raw))
    (raw as { id?: unknown }).id = id;
  const r = PublishInputSchema.safeParse(raw);
  if (r.success) return r.data;
  // Edits and top-level uploadId plan from stored state, not the raw body: the schema's issues say what is wrong.
  if (
    raw &&
    typeof raw === "object" &&
    !("edits" in raw) &&
    !("uploadId" in raw)
  )
    planFiles(raw as PublishInput);
  throw new ApiError("bad_request", "Invalid request body", r.error.issues);
}

/** REST attribution: the PAT label when authenticated by token, else none. */
const agentOf = (c: Context<AppEnv>): AgentAttr | null =>
  c.var.tokenId && c.var.tokenLabel
    ? {
        name: c.var.tokenLabel,
        version: null,
        via: { kind: "token", id: c.var.tokenId },
      }
    : null;

const notFound = () => new ApiError("not_found", "Not found");

const designWriter = (c: Context<AppEnv>) => {
  requireUser(c);
  return requestCaller(c);
};

/** The :id param, or 404 for anything that isn't an id. */
const idParam = (c: Context<AppEnv>): string => {
  const id = c.req.param("id");
  if (!id || !isId(id)) throw notFound();
  return id;
};
const versionParam = (c: Context<AppEnv>): number => {
  const v = c.req.param("v") ?? "";
  if (!VERSION_NUM.test(v)) throw notFound();
  return Number(v);
};

/** The decoded file path after `/files/`, from the raw URL; malformed → 404. */
function filePath(c: Context<AppEnv>): string {
  const raw = new URL(c.req.url).pathname;
  const i = raw.indexOf("/files/");
  if (i < 0) throw notFound();
  try {
    return raw
      .slice(i + "/files/".length)
      .split("/")
      .map(decodeURIComponent)
      .join("/");
  } catch {
    throw notFound();
  }
}

/** RFC 5987 ext-value: encodeURIComponent plus the ' ( ) * it leaves bare. */
const rfc5987 = (s: string) =>
  encodeURIComponent(s).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );

async function checkPdfRate(c: Context<AppEnv>, id: string) {
  const rl = c.env.RL_ANON;
  if (!rl) {
    if (c.env.ENVIRONMENT !== "dev")
      throw new ApiError("storage_unavailable", "Rate limiter unavailable");
  } else {
    const ip = ipKey(c.req.header("cf-connecting-ip") ?? "") ?? "unknown";
    const [byIp, byArt] = await Promise.all([
      rl.limit({ key: `pdf:ip:${ip}` satisfies RateKey<"pdfIp"> }),
      rl.limit({ key: `pdf:art:${id}` satisfies RateKey<"pdfArtifact"> }),
    ]);
    if (!byIp.success || !byArt.success)
      throw new ApiError(
        "rate_limited",
        "Too many PDF exports; try again in a minute",
      );
  }
}

function pdfAttachment(bytes: Uint8Array, filename: string) {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987(filename)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function mountArtifacts(app: AppType): void {
  // Gate before parsing a new Design payload, including invalid input while off.
  for (const path of [
    DESIGN_CREATE_PATH,
    `${ARTIFACT}/design`,
    `${ARTIFACT}/design/undo`,
  ])
    app.use(
      path,
      mw(async (c, next) => {
        await requireDesignEnabled(c.env, requestCaller(c), execCtx(c));
        await next();
      }),
    );
  app.post(DESIGN_CREATE_PATH, async (c) =>
    c.json(
      await createDesign(
        c.env,
        designWriter(c),
        await cappedJson(c, DesignCreateSchema, PUBLISH_BODY_MAX),
        agentOf(c),
        execCtx(c),
      ),
      201,
    ),
  );
  app.get(`${ARTIFACT}/design`, async (c) => {
    const id = idParam(c);
    const raw = c.req.query("version");
    const input = DesignInspectSchema.safeParse({
      id,
      version: raw === undefined ? undefined : Number(raw),
    });
    if (!input.success)
      throw new ApiError("bad_request", "Invalid design version.");
    return c.json(
      await inspectDesign(c.env, requestCaller(c), id, input.data.version),
    );
  });
  app.post(`${ARTIFACT}/design`, async (c) =>
    c.json(
      await commitDesign(
        c.env,
        designWriter(c),
        idParam(c),
        await cappedJson(c, DesignApplySchema, PUBLISH_BODY_MAX),
        agentOf(c),
        execCtx(c),
      ),
    ),
  );
  app.post(`${ARTIFACT}/design/undo`, async (c) =>
    c.json(
      await commitDesign(
        c.env,
        designWriter(c),
        idParam(c),
        await cappedJson(c, DesignUndoSchema, PUBLISH_BODY_MAX),
        agentOf(c),
        execCtx(c),
      ),
    ),
  );

  app.get(R.artifacts, async (c) => {
    const user = requireUser(c);
    const excludeMemory = !interactiveSession(c);
    // #3929: `?pinned=true` is the caller's pins (404 while library.pins is
    // off, whatever its value, so the parameter reveals nothing).
    const pinsOn = await isPinsEnabled(c.env, callerOf(user), execCtx(c));
    if (c.req.query("pinned") !== undefined) {
      if (!pinsOn) throw notFound();
      const pq = PinnedListQuerySchema.safeParse(c.req.query());
      if (!pq.success)
        throw new ApiError("bad_request", "Invalid query", pq.error.issues);
      return c.json(
        await listPinned(c.env, requestCaller(c), pq.data, {
          excludeMemory,
          ctx: execCtx(c),
        }),
      );
    }
    const q = ListQuerySchema.safeParse(c.req.query());
    if (!q.success)
      throw new ApiError("bad_request", "Invalid query", q.error.issues);
    /** #3929: `pinned` and `pinnedAt` on each page while library.pins is on. */
    const pinned = async <
      P extends { items: import("@oa/shared").ArtifactSummary[] },
    >(
      page: P,
    ) => {
      if (pinsOn) await withPins(c.env, callerOf(user), page.items, execCtx(c));
      // #4263: the owner's importKey on each page while artifacts.react_runtime is on.
      await withImportKeys(c.env, callerOf(user), page.items, execCtx(c));
      // #6162: auto-migrate eligible legacy Markdown rows and tag read-only backups when docs.unify_markdown is on.
      await withMarkdownUnification(
        c.env,
        callerOf(user),
        page.items,
        execCtx(c),
      );
      return page;
    };
    // #1499, #4198: a folder's direct children (without `q`), or subtree search
    // (with non-empty `q`, matching GET /api/v1/search?folderId=...&q=...).
    if (q.data.folderId !== undefined) {
      const queryText = q.data.q?.trim() ?? "";
      if (queryText.length > 0) {
        return c.json(
          await pinned(
            await search(
              c.env,
              callerOf(user),
              queryText,
              q.data.cursor,
              q.data.limit,
              q.data.spaceId,
              q.data.agentVia,
              {
                folderId: q.data.folderId,
                format: q.data.format,
                owner: q.data.owner,
                owners: q.data.owners,
                updatedSince: q.data.updatedSince,
                updatedBefore: q.data.updatedBefore,
                madeByAgent: q.data.madeByAgent,
                agent: q.data.agent,
                sort: q.data.sort === "updated" ? "updated" : undefined,
                includeAttachments: q.data.includeAttachments,
                excludeMemory,
                credential: restSearchCredential(c),
                ctx: execCtx(c),
              },
            ),
          ),
        );
      }
      return c.json(
        await pinned(
          await listFolderChildren(
            c.env,
            callerOf(user),
            q.data.folderId,
            q.data,
            { excludeMemory },
          ),
        ),
      );
    }
    return c.json(
      await pinned(
        await list(c.env, callerOf(user), q.data, { excludeMemory }),
      ),
    );
  });

  // P4 item 9: what the caller may restore (services/trash.ts).
  app.get(R.trash, async (c) => {
    const user = requireUser(c);
    const q = TrashQuerySchema.safeParse(c.req.query());
    if (!q.success)
      throw new ApiError("bad_request", "Invalid query", q.error.issues);
    return c.json(
      await listTrash(c.env, callerOf(user), q.data, execCtx(c), {
        excludeMemory: !interactiveSession(c),
      }),
    );
  });

  app.get(ARTIFACT, async (c) => {
    const who = requestCaller(c);
    const proof = await authorizePage(c.env, who, idParam(c), "view");
    const s = await getSummary(c.env, proof);
    // #3929: the caller's pin (pinned, pinnedAt) while library.pins is on.
    await withPins(c.env, who, [s], execCtx(c));
    // #4363: attachmentOnly and the readable parents.
    await withAttachmentFields(c.env, who, s);
    // #4263: the owner's importKey while artifacts.react_runtime is on.
    await withImportKeys(c.env, who, [s], execCtx(c));
    touchViewerAgentLater(c.env, execCtx(c), proof, await restViewerAgent(c));
    // #2610: the page's publishing agent, members only; a guest or a signed-out visitor gets none.
    if (who.kind !== "user" || hidesAgents(who)) return c.json(s);
    const pageAgent = await pageAgentFor(c.env, s, who.user.id);
    const la = await linkedAgentOverride(c.env, s.id, who.user.id);
    const out = { ...s, ...(pageAgent ? { pageAgent } : {}) };
    if (la !== undefined) (out as Record<string, unknown>).linkedAgent = la;
    return c.json(out);
  });

  app.patch(ARTIFACT, async (c) => {
    const user = requireUser(c);
    const id = idParam(c);
    const buf = await readCapped(c, MAX_PATCH);
    let raw: unknown;
    try {
      raw = JSON.parse(utf8Decoder.decode(buf));
    } catch {
      throw new ApiError("bad_request", "Invalid JSON body");
    }
    const p = ArtifactPatchSchema.safeParse(raw);
    if (!p.success)
      throw new ApiError("bad_request", "Invalid request body", p.error.issues);
    const scopeErr = scopedPatArtifactWriteError(
      c.var.tokenScopes,
      p.data,
      "update",
    );
    if (scopeErr) throw new ApiError("insufficient_scope", scopeErr);
    // #4363: `attachmentOnly: false` promotes an attachment into the Library.
    const { attachmentOnly, ...rest } = p.data;
    if (attachmentOnly !== undefined) await promote(c.env, callerOf(user), id);
    return c.json(await patch(c.env, user, id, rest, execCtx(c)));
  });

  app.delete(ARTIFACT, async (c) => {
    const user = requireUser(c);
    await softDelete(c.env, user, idParam(c), execCtx(c));
    return c.body(null, 204);
  });

  // Hosted M1 (P3 T10): 404 without the spaces feature.
  app.post(`${ARTIFACT}/move`, async (c) => {
    requireSpaces(c.env);
    const user = requireUser(c);
    const id = idParam(c);
    const { spaceId } = await cappedJson(
      c,
      MoveArtifactInputSchema,
      JSON_BODY_MAX,
    );
    return c.json(await moveArtifact(c.env, user, id, spaceId, execCtx(c)));
  });

  // #1499: same-space page move into/out of a folder (no spaces/plan gate in My Artifacts).
  app.post(`${ARTIFACT}/folder`, async (c) => {
    const user = requireUser(c);
    if (isGuestRole(user.role)) throw notFound();
    const id = idParam(c);
    const body = await cappedJson(
      c,
      MoveArtifactFolderInputSchema,
      JSON_BODY_MAX,
    );
    return c.json(
      await moveArtifactFolder(
        c.env,
        user,
        id,
        body,
        { interactive: interactiveSession(c) },
        execCtx(c),
      ),
    );
  });

  // #4478: the owner's row-menu Always-on toggle (browser session only).
  app.post(`${ARTIFACT}/memory-always-on`, async (c) => {
    const user = requireUser(c);
    if (isGuestRole(user.role)) throw notFound();
    if (!interactiveSession(c))
      throw new ApiError(
        "human_session_required",
        "Changing Always-on requires an interactive browser session.",
      );
    const id = idParam(c);
    const { alwaysOn } = await cappedJson(
      c,
      MemoryAlwaysOnToggleInputSchema,
      JSON_BODY_MAX,
    );
    return c.json(
      await setMemoryAlwaysOn(c.env, user, id, alwaysOn, execCtx(c)),
    );
  });

  app.post(`${ARTIFACT}/transfer`, async (c) => {
    requireSpaces(c.env);
    const user = requireUser(c);
    const id = idParam(c);
    const { userId } = await cappedJson(
      c,
      TransferArtifactInputSchema,
      JSON_BODY_MAX,
    );
    return c.json(await transferArtifact(c.env, user, id, userId, execCtx(c)));
  });

  app.post(`${ARTIFACT}/undelete`, async (c) => {
    const user = requireUser(c);
    return c.json(await undelete(c.env, user, idParam(c), execCtx(c)));
  });

  // #3461: make a copy of a page, for any uncapped signed-in member who can see it.
  app.post(`${ARTIFACT}/copy`, async (c) => {
    const user = requireUser(c);
    if (isGuestRole(user.role)) throw new ApiError("not_found", "Not found");
    const id = idParam(c);
    const buf = await readCapped(c, MAX_PATCH);
    let raw: unknown = {};
    if (buf.byteLength > 0) {
      const text = utf8Decoder.decode(buf).trim();
      if (text.length > 0) {
        try {
          raw = JSON.parse(text);
        } catch {
          throw new ApiError("bad_request", "Invalid JSON body");
        }
      }
    }
    const parsed = CopyArtifactInputSchema.safeParse(raw);
    if (!parsed.success)
      throw new ApiError(
        "bad_request",
        "Invalid request body",
        parsed.error.issues,
      );
    return c.json(
      await copyArtifact(
        c.env,
        requestCaller(c),
        id,
        parsed.data,
        agentOf(c),
        execCtx(c),
      ),
      201,
    );
  });

  // Viewer+. Defaults to the current version; ?v= must exist (else 404).
  // `version` names the one served, so a caller fetching this in parallel
  // with the artifact keeps its version consistent across a publish.
  app.get(`${ARTIFACT}/content-url`, async (c) => {
    const id = idParam(c);
    const who = caller(c);
    const { artifact: a, sealed } = await authorize(
      c.env,
      who,
      id,
      "content.mint",
    );
    const q = c.req.query("v");
    if (q !== undefined && !VERSION_NUM.test(q)) throw notFound();
    const v = q === undefined ? a.currentVersion : Number(q);
    // page-read-ok: after-authorize content mint: authorize(content.mint) runs first; the versions row is immutable
    const exists = await c.env.DB.prepare(
      "select 1 as ok from versions where artifact_id = ? and version = ?",
    )
      .bind(id, v)
      .first();
    if (!exists) throw notFound();
    const origin = contentOrigin(c.env);
    // Unsigned only when the artifact may be served publicly (the same rule
    // as the content host's /p/); otherwise a signed, expiring URL.
    if (
      isPubliclyServable({
        visibility: a.visibility,
        deleted: a.deletedAt != null,
        sealed,
      })
    )
      return c.json({
        url: `${origin}${publicPrefix(id, v)}__view`,
        expiresAt: null,
        version: v,
      });
    // Bind the minting session's read cap as well as the viewer and epoch.
    const { prefix, exp } = await signContent(
      c.env,
      id,
      v,
      Date.now(),
      LIMITS.signedUrlTtlSec,
      "frame",
      contentViewer(
        c.env,
        c.var.user?.id,
        c.var.sessionEpoch,
        capOfCaller(who),
      ),
    );
    return c.json({
      url: `${origin}${prefix}__view`,
      expiresAt: new Date(exp * 1000).toISOString(),
      version: v,
    });
  });

  // #3996: mint a short-lived (2h) capability-scoped PDF download URL.
  app.post(`${ARTIFACT}/pdf`, async (c) => {
    const who = caller(c);
    const id = idParam(c);
    const buf = await readCapped(c, MAX_PATCH);
    let raw: unknown = {};
    if (buf.byteLength > 0) {
      const text = utf8Decoder.decode(buf).trim();
      if (text.length > 0) {
        try {
          raw = JSON.parse(text);
        } catch {
          throw new ApiError("bad_request", "Invalid JSON body");
        }
      }
    }
    const parsed = PdfExportInputSchema.safeParse(raw);
    if (!parsed.success)
      throw new ApiError(
        "bad_request",
        "Invalid request body",
        parsed.error.issues,
      );
    return c.json(
      await mintPdfExport(
        c.env,
        who,
        { id, ...parsed.data },
        c.var.sessionEpoch,
      ),
    );
  });

  // The model receives a lookup key, never the capability URL. A forwarded
  // link looks in the reader's own store and cannot open the original export.
  app.get("/api/v1/ai/pdf/:id", async (c) => {
    const who = requestCaller(c);
    const missingPdf = () =>
      new ApiError("not_found", "PDF download unavailable.");
    if (
      who.kind !== "user" ||
      !interactiveSession(c) ||
      !c.var.sessionExp ||
      !c.env.ASSISTANT_AGENT
    )
      throw missingPdf();
    const receipt = c.req.param("id");
    if (!isId(receipt)) throw missingPdf();
    const selected = await assistant(c.env, who.user.id).lookupPdf(
      who.user.id,
      receipt,
    );
    if (!selected || selected.epoch !== c.var.sessionEpoch) throw missingPdf();
    const {
      artifactId: id,
      version,
      format,
      landscape,
      expiresAt,
      epoch,
    } = selected;
    const verify = async () => {
      // Logout revokes a single session without changing the member epoch.
      const session = await readSession(
        c.env,
        getCookie(c, sessionCookieName(c.env)),
      );
      if (!session || session.uid !== who.user.id || (session.e ?? 0) !== epoch)
        throw missingPdf();
      const current = await mintHostedAiJobCaller(c.env, who.user.id);
      if (
        !current ||
        current.sessionEpoch !== epoch ||
        !canConnect(current.user)
      )
        throw missingPdf();
      const flags = await runtimeFlags(c.env, current.user, execCtx(c), {
        allowStale: false,
      });
      if (
        !flags[HOSTED_AI_FLAG] ||
        !flags[AI_TOOL_SEARCH_FLAG] ||
        !flags[AI_WORKSPACE_READS_FLAG]
      )
        throw missingPdf();
      const page = await authorizePage(c.env, current.caller, id, "view");
      if (
        page.sealed ||
        Date.parse(expiresAt) <= Date.now() ||
        (c.var.sessionExp ?? 0) <= Date.now()
      )
        throw missingPdf();
      return current.caller;
    };
    const caller = await verify();
    await checkPdfRate(c, id);
    const exportInfo = await mintPdfExport(
      c.env,
      caller,
      { id, version, format, landscape },
      epoch,
    );
    const token = new URL(exportInfo.url).searchParams.get("token");
    if (!token) throw missingPdf();
    const { bytes, filename } = await renderPdfExport(
      c.env,
      { id, version, format, landscape, token },
      execCtx(c),
    );
    const latest = await verify();
    await recheck(c.env, id, latest, "view");
    return pdfAttachment(bytes, filename);
  });

  // #3996: capability-scoped PDF download (no session cookies needed; token
  // binds id, version, format, landscape, exp, and optional viewer).
  app.get(`${ARTIFACT}/pdf/download`, async (c) => {
    const id = idParam(c);
    await checkPdfRate(c, id);
    const token = c.req.query("token") ?? "";
    const vRaw = c.req.query("v") ?? "";
    const formatRaw = c.req.query("format") ?? "Letter";
    const landscapeRaw = c.req.query("landscape") ?? "0";
    if (!token || !VERSION_NUM.test(vRaw)) throw notFound();
    const formatParsed = PdfPageFormatSchema.safeParse(formatRaw);
    if (!formatParsed.success) throw notFound();
    if (landscapeRaw !== "0" && landscapeRaw !== "1") throw notFound();
    const { bytes, filename } = await renderPdfExport(
      c.env,
      {
        id,
        version: Number(vRaw),
        format: formatParsed.data,
        landscape: landscapeRaw === "1",
        token,
      },
      execCtx(c),
    );
    return pdfAttachment(bytes, filename);
  });

  app.get(VERSIONS, async (c) => {
    const id = idParam(c);
    const b = c.req.query("before");
    if (b !== undefined && !VERSION_NUM.test(b))
      throw new ApiError("bad_request", "before must be a positive integer", {
        path: "before",
        reason: "invalid",
      });
    const w = c.req.query("wait");
    if (w !== undefined && !/^\d{1,16}$/.test(w))
      throw new ApiError("bad_request", "wait must be a non-negative integer", {
        path: "wait",
        reason: "invalid",
      });
    return c.json(
      await listVersionsWaiting(
        c.env,
        requestCaller(c),
        id,
        b === undefined ? undefined : Number(b),
        w === undefined ? 0 : Number(w),
      ),
    );
  });

  app.get(`${VERSIONS}/:v/presenter-notes`, async (c) => {
    const notes = await readPresenterNotes(
      c.env,
      requestCaller(c),
      idParam(c),
      versionParam(c),
    );
    c.header("Cache-Control", "private, no-store");
    return c.json(notes);
  });

  app.get(VERSION_FILE, async (c) => {
    const id = idParam(c);
    const v = versionParam(c);
    const path = filePath(c);
    const { body, contentType } = await readVersionFile(
      c.env,
      caller(c),
      id,
      v,
      path,
    );
    const name = path.slice(path.lastIndexOf("/") + 1);
    return new Response(body.body, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(body.size),
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `attachment; filename*=UTF-8''${rfc5987(name)}`,
        "Cache-Control": "private, no-store",
      },
    });
  });

  // #6162: exact-byte ZIP archive of every file in a version (for multi-file
  // read-only Markdown backup downloads). Gated on `docs.unify_markdown` in
  // route-policy-table.ts (404 when off).
  app.get(`${VERSIONS}/:v/archive`, async (c) => {
    const id = idParam(c);
    const v = versionParam(c);
    await authorizePage(c.env, requestCaller(c), id, "version.file");
    const { bytes, filename } = await buildVersionArchive(c.env, id, v);
    const ascii = filename.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Length": String(bytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987(filename)}`,
        "Cache-Control": "private, no-store",
      },
    });
  });

  app.post(`${VERSIONS}/:v/restore`, async (c) => {
    requireUser(c);
    const id = idParam(c);
    const v = versionParam(c);
    return c.json(
      await restoreVersion(
        c.env,
        requestCaller(c),
        id,
        v,
        agentOf(c),
        execCtx(c),
        await restViewerAgent(c),
      ),
      201,
    );
  });

  // #4143: surgical inline text editing.
  // Interactive human owner/editor only (404 when non-viewable;
  // 403 human_session_required for PAT / OAuth agent tokens; 403 forbidden for
  // viewers/commenters/guests).
  app.post(`${ARTIFACT}/inline-edit`, async (c) => {
    const user = requireUser(c);
    const who = requestCaller(c);
    const id = idParam(c);
    const proof = await authorizeInlineEdit(c.env, who, user, id, execCtx(c), {
      requireSlidesManualEdit: true,
    });
    if (!interactiveSession(c)) {
      throw new ApiError(
        "human_session_required",
        "Inline editing requires an interactive human browser session. Agents and API tokens cannot use inline edit.",
      );
    }
    const body = await cappedJson(
      c,
      InlineEditInputSchema,
      MAX_INLINE_EDIT_BODY,
    );
    const result = await applyInlineEdit(c.env, proof, user, body, execCtx(c));
    return c.json(result, result.coalesced ? 200 : 201);
  });

  // #4143 Slice 4: raw source editing (HTML/bundles, Markdown, code)
  // (interactive human Owner/Editor only).
  app.post(`${ARTIFACT}/inline-edit/source`, async (c) => {
    const user = requireUser(c);
    const who = requestCaller(c);
    const id = idParam(c);
    const proof = await authorizeInlineEdit(c.env, who, user, id, execCtx(c));
    if (!interactiveSession(c)) {
      throw new ApiError(
        "human_session_required",
        "Inline editing requires an interactive human browser session. Agents and API tokens cannot use inline edit.",
      );
    }
    const body = await cappedJson(
      c,
      InlineEditSourceInputSchema,
      MAX_INLINE_EDIT_SOURCE_BODY,
    );
    const result = await applyInlineEditSource(
      c.env,
      proof,
      user,
      body,
      execCtx(c),
    );
    return c.json(result, result.coalesced ? 200 : 201);
  });

  // #4232: manual Slides bundle + presenterNotes editing behind Quonfig
  // `slides.manual_edit` (interactive human Owner/Editor only).
  app.post(`${ARTIFACT}/slides/edit`, async (c) => {
    const user = requireUser(c);
    const who = requestCaller(c);
    const id = idParam(c);
    const proof = await authorizeSlidesEdit(c.env, who, user, id, execCtx(c));
    if (!interactiveSession(c)) {
      throw new ApiError(
        "human_session_required",
        "Slide editing requires an interactive human browser session. Agents and API tokens cannot use slide edit.",
      );
    }
    const body = await cappedJson(
      c,
      SlidesEditInputSchema,
      MAX_SLIDES_EDIT_BODY,
    );
    const result = await applySlidesEdit(c.env, proof, user, body, execCtx(c));
    return c.json(result, result.coalesced ? 200 : 201);
  });

  // #4143 Slice 3: real-time multi-editor sync & live presence WebSocket room
  // (interactive Owner/Editor only).
  app.get(`${ARTIFACT}/inline-edit/ws`, async (c) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== appOrigin(c.env)) {
      throw new ApiError("csrf", "Cross-site request");
    }
    const user = requireUser(c);
    const who = requestCaller(c);
    const id = idParam(c);
    const proof = await authorizeInlineEdit(c.env, who, user, id, execCtx(c), {
      requireSlidesManualEdit: true,
    });
    if (!interactiveSession(c)) {
      throw new ApiError(
        "human_session_required",
        "Inline editing requires an interactive human browser session. Agents and API tokens cannot use inline edit.",
      );
    }
    assertInlineEditEligible(proof);
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return c.text("Expected WebSocket upgrade", 426);
    }
    const authzAt = c.get("authzAt");
    if (authzAt === undefined) {
      throw new Error("authzAt not stamped (enforcePolicy)");
    }
    return connectInlineEditRoom(c.env, proof, user, authzAt);
  });

  // #1100, #4142: agent edits and tracked suggestions to a doc, through its room (the REST twin of edit_doc).
  // Authorize BEFORE Zod body validation (peeking only at `suggest === true`)
  // so non-editors sending malformed direct-edit bodies get 404/403 instead of 400.
  app.post(`${ARTIFACT}/doc/ops`, async (c) => {
    const user = requireUser(c);
    const id = idParam(c);
    const exec = execCtx(c);
    let raw: unknown;
    let jsonOk = true;
    try {
      raw = await c.req.json();
    } catch {
      jsonOk = false;
    }
    const suggestMode =
      jsonOk &&
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw as { suggest?: unknown }).suggest === true;
    const access = await authorizeDocEdit(
      c.env,
      callerOf(user),
      user,
      id,
      suggestMode,
      exec,
    );
    if (!jsonOk) throw new ApiError("bad_request", "Invalid JSON body");
    const parsed = EditDocBodySchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiError(
        "bad_request",
        "Invalid request body",
        parsed.error.issues,
      );
    }
    return c.json(
      await editDoc(c.env, user, agentOf(c), id, parsed.data, exec, access),
    );
  });

  // #1100, #2496: "Save version" on a doc, through its room.
  app.post(`${ARTIFACT}/doc/versions`, async (c) => {
    const user = requireUser(c);
    const id = idParam(c);
    const body = await cappedJson(c, DocSaveVersionBodySchema, JSON_BODY_MAX);
    return c.json(await saveDocVersion(c.env, user, agentOf(c), id, body), 201);
  });

  // #1100, #2140: restore a doc version through its room.
  app.post(`${ARTIFACT}/doc/versions/:v/restore`, async (c) => {
    const user = requireUser(c);
    const id = idParam(c);
    const v = versionParam(c);
    return c.json(await restoreDocVersion(c.env, user, agentOf(c), id, v), 201);
  });

  // Signed-in viewer+ contributes a pdf version's text (text/plain, ≤ extractedTextBytes).
  app.put(`${VERSIONS}/:v/text`, async (c) => {
    const user = requireUser(c);
    const id = idParam(c);
    const v = versionParam(c);
    const ct = c.req.header("content-type") ?? "";
    if (!/^text\/plain\s*(;|$)/i.test(ct))
      throw new ApiError("bad_request", "Content-Type must be text/plain");
    const buf = await readCapped(c, LIMITS.extractedTextBytes);
    await putExtractedText(
      c.env,
      callerOf(user),
      id,
      v,
      utf8Decoder.decode(buf),
    );
    return c.body(null, 204);
  });

  app.get(`${ARTIFACT}/thumbnail`, async (c) => {
    const body = await readThumbnail(c.env, caller(c), idParam(c));
    return new Response(body.body, {
      headers: {
        // webp, or an image artifact's own PNG, JPEG or GIF (never SVG).
        "Content-Type": thumbnailType(body.httpMetadata?.contentType),
        "Content-Length": String(body.size),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  });

  /**
   * PUT thumbnail (image/webp, ≤ LIMITS.thumbnailBytes). Optional `?v=` is
   * the version the image depicts (default: the current one). A thumbnail is
   * only replaced by one of the same or a newer version: an upload for an
   * older version than the stored thumbnail answers 409 conflict (so a client
   * knows its image was not used), never silently ignored.
   */
  app.put(`${ARTIFACT}/thumbnail`, async (c) => {
    const user = requireUser(c);
    const id = idParam(c);
    const vq = c.req.query("v");
    if (vq !== undefined && !/^[1-9]\d{0,8}$/.test(vq))
      throw new ApiError("bad_request", "v must be a version number");
    const ct = c.req.header("content-type") ?? "";
    if (!/^image\/webp\s*(;|$)/i.test(ct))
      throw new ApiError("bad_request", "Content-Type must be image/webp");
    const buf = await readCapped(c, LIMITS.thumbnailBytes);
    await putThumbnail(
      c.env,
      user,
      id,
      buf,
      vq === undefined ? undefined : Number(vq),
    );
    return c.body(null, 204);
  });

  app.post(R.artifacts, async (c) => {
    const user = requireUser(c);
    const input = await publishInput(c);
    const scopeErr = scopedPatArtifactWriteError(
      c.var.tokenScopes,
      input,
      "create",
    );
    if (scopeErr) throw new ApiError("insufficient_scope", scopeErr);
    return c.json(
      await publish(c.env, user, input, agentOf(c), execCtx(c), "create", {
        viewerAgent: await restViewerAgent(c),
      }),
      201,
    );
  });

  app.post(VERSIONS, async (c) => {
    const user = requireUser(c);
    const id = c.req.param("id");
    if (!isId(id)) throw new ApiError("not_found", "Not found");
    const input = await publishInput(c, id);
    const scopeErr = scopedPatArtifactWriteError(
      c.var.tokenScopes,
      input,
      "update",
    );
    if (scopeErr) throw new ApiError("insufficient_scope", scopeErr);
    return c.json(
      await publish(c.env, user, input, agentOf(c), execCtx(c), "version", {
        viewerAgent: await restViewerAgent(c),
      }),
      201,
    );
  });

  app.put(`${ARTIFACT}/linked-agent`, async (c) => {
    const user = requireUser(c);
    const id = idParam(c);
    const body = await cappedJson(c, RelinkAgentBodySchema, JSON_BODY_MAX);
    await relinkAgent(c.env, user, id, body, execCtx(c));
    return c.body(null, 204);
  });
}

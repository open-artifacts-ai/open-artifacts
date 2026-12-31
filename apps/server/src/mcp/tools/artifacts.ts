import type { McpServer } from "@modelcontextprotocol/server";
import {
  type ArtifactSummary,
  DesignApplySchema,
  type DesignResolvedNode,
  DOC_ENTRY,
  DOCS_UNIFY_MARKDOWN_FLAG,
  designArtboardPreset,
  designHtmlFilePath,
  designHtmlServedPath,
  type GetArtifactResult,
  type ListQuery,
  projectDesignComponents,
  type VersionInfo,
  viewerPath,
} from "@oa/shared";
import { authorize, capOfCaller } from "../../auth/authz.js";
import { authConfig } from "../../auth/config.js";
import { scopedPatArtifactWriteError } from "../../auth/pat-scopes.js";
import {
  type ContentViewer,
  contentViewer,
  signDownload,
} from "../../content/signing.js";
import type { Env } from "../../env.js";
import { ApiError, appOrigin, contentOrigin } from "../../http/errors.js";
import {
  authorizePage,
  touchViewerAgentLater,
} from "../../page-reads/index.js";
import {
  getSummary,
  isSettingsOnly,
  list,
  listVersions,
  patch,
  publish,
  publishSettings,
  readVersionFile,
  restoreVersion,
  softDelete,
  undelete,
} from "../../services/artifacts.js";
import {
  attachmentsFor,
  withAttachmentFields,
} from "../../services/attachments.js";
import { listComments } from "../../services/comments.js";
import {
  commitDesign,
  createDesign,
  inspectDesign,
} from "../../services/design.js";
import { toFolder } from "../../services/folder-access.js";
import {
  requestArtifactFolderMove,
  requestBulkFolderMove,
  requestFolderMove,
} from "../../services/folder-move-confirm.js";
import {
  folderDetail,
  listFolderChildren,
  openFolderRead,
} from "../../services/folder-read.js";
import {
  isBulkMoveEnabled,
  isProjectLinksEnabled,
  makeFolder,
  renameFolder,
  restoreFolder,
  suggestFolders,
  trashFolder,
} from "../../services/folders.js";
import { withImportKeys } from "../../services/import-keys.js";
import { htmlToText, unifiedDiff } from "../../services/page-text.js";
import { mintPdfExport } from "../../services/pdf-export.js";
import { search } from "../../services/search.js";
import {
  deleteShare,
  guestShareLine,
  putShare,
} from "../../services/shares.js";
import { publishableSpaces, spacesOn } from "../../services/spaces.js";
import {
  checkSliceArgs,
  INLINE_TEXT_BYTES,
  notSliceable,
  SLICE_TEXT_BYTES,
  sliceText,
  wantsSlice,
} from "../../services/text-window.js";
import { captureDesignBoard } from "../../services/thumbs.js";
import { appendUploadChunk } from "../../services/upload-chunks.js";
import { createUpload } from "../../services/uploads.js";
import { observeDesktopProof } from "../desktop-connection.js";
import { assistantFolderInputs } from "../folder-input.js";
import { guard, ok, type ToolEnv } from "../server.js";
import {
  clipJsonUtf8,
  fitItemsToBudget,
  MCP_DEFAULT_JSON_BUDGET_BYTES,
  MCP_DEFAULT_LIST_LIMIT,
  MCP_OFFLOAD_CLIFF_BYTES,
  utf8Bytes,
} from "../size-budget.js";
import { DESIGN_APPLY_RESULT, toolConfig } from "../tool-defs.js";
import { openComments } from "./comments.js";

const TEXT_TYPE =
  /^(text\/|application\/(json|javascript|ecmascript|xml|x-yaml|yaml|toml|x-sh|sql|graphql)\b|image\/svg\+xml\b|[a-z]+\/[\w.-]+\+(json|xml)\b)/i;
export const isTextType = (ct: string) => TEXT_TYPE.test(ct);
const HTML_TYPE = /^text\/html\b/i;
const isHtmlType = (ct: string) => HTML_TYPE.test(ct);

const notFound = () => new ApiError("not_found", "Not found");

const viewUrl = (env: Env, id: string) => appOrigin(env) + viewerPath(id);
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
const more = (cursor: string | null) => (cursor ? " (more: pass cursor)" : "");

/**
 * Content-host download URL for one file, signed for 10 minutes: an explicit
 * download (attachment), so a browser that opens it saves the file rather
 * than rendering it. Bound to `viewer` (P3 T11; every install, parity 1).
 */
async function downloadUrl(
  env: Env,
  a: ArtifactSummary,
  v: number,
  path: string,
  viewer: ContentViewer | null,
): Promise<string> {
  const { path: p } = await signDownload(
    env,
    a.id,
    v,
    path,
    Date.now(),
    viewer,
  );
  return `${contentOrigin(env)}${p}`;
}

import { editDoc } from "../../services/doc-edit.js";
import {
  docsAvailable,
  docsCreationOpenFor,
} from "../../services/docs-available.js";

/** Bounded (< 2 KiB) summary/reference for a single version whose file manifest exceeds the 10 KiB default budget. */
function summarizeOversizedVersion(v: VersionInfo) {
  const files: VersionInfo["files"] = [];
  let used = 0;
  for (const f of v.files) {
    const next = utf8Bytes(JSON.stringify(f)) + 1;
    if (files.length >= 5 || used + next > 1_024) break;
    files.push(f);
    used += next;
  }
  return {
    ...v,
    message: v.message ? clipJsonUtf8(v.message, 256) : v.message,
    files,
    fileCount: v.files.length,
    truncated: true as const,
  };
}

async function moveAuthority(t: ToolEnv, name: string, page?: string) {
  if (!t.agent?.hosted && !t.agentNow()?.hosted) return;
  const review = t.assistantMove;
  if (!review || !page) throw notFound();
  await review.claim(name, page);
  return { epoch: t.sessionEpoch, committed: review.committed };
}

export function registerArtifactTools(server: McpServer, t: ToolEnv): void {
  const { env, user, caller } = t;
  // Without the spaces feature no description names spaces, and
  // list_spaces isn't offered (parity 1, B12).
  const sp = spacesOn(env);
  server.registerTool(
    "design_create",
    toolConfig("design_create", sp),
    (input) =>
      guard(async () => {
        const binding = t.agent?.hosted ? t.assistantCreateDesign : undefined;
        if (
          t.agent?.hosted &&
          (!binding ||
            input.spaceId !== undefined ||
            input.folderId !== undefined ||
            input.folderPath !== undefined ||
            input.autoFile !== undefined)
        )
          throw notFound();
        if (
          (input.folderId !== undefined ||
            input.folderPath !== undefined ||
            input.autoFile !== undefined) &&
          !(await isProjectLinksEnabled(env, t.caller, t.exec))
        )
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: "Project filing for Designs is not enabled on this instance.",
              },
            ],
          };
        return ok(
          "Created Design",
          await createDesign(
            env,
            binding ? await binding.claim() : t.caller,
            input,
            t.agentNow(),
            t.exec,
            binding?.committed,
          ),
        );
      }),
  );
  server.registerTool(
    "design_inspect",
    toolConfig("design_inspect", sp),
    ({ id, version, includeComments, boardId, preview }) =>
      guard(async () => {
        const snapshot = await inspectDesign(env, t.caller, id, version);
        if (preview && !boardId)
          throw new ApiError(
            "bad_request",
            "Pass boardId to render an artboard preview.",
          );
        let rendered:
          | Awaited<ReturnType<typeof captureDesignBoard>>
          | undefined;
        let properties: Record<string, unknown> = snapshot;
        let boardElements: Set<string> | undefined;
        if (boardId) {
          const native = snapshot.native;
          const page = native?.layout.value.find(({ boards }) =>
            boards.some(({ id }) => id === boardId),
          );
          const board = page?.boards.find(({ id }) => id === boardId);
          if (!native || !page || !board)
            throw new ApiError(
              "not_found",
              "Design artboard not found at this version.",
            );
          const ids = new Set(board.elements.map(({ id }) => id));
          const resolvedElements: DesignResolvedNode[] =
            projectDesignComponents(native)
              .board(board.id)
              .map(({ layer, label, appearance, lineage }) => ({
                ...layer,
                label,
                ...(appearance && { appearance }),
                ...(lineage && { provenance: lineage }),
              }));
          boardElements = new Set(resolvedElements.map(({ id }) => id));
          const componentValue = native.components?.value;
          const instances = Object.fromEntries(
            Object.entries(componentValue?.instances ?? {}).filter(([id]) =>
              ids.has(id),
            ),
          );
          const definitionIds = new Set(
            Object.values(instances).map(({ definitionId }) => definitionId),
          );
          const definitions = Object.fromEntries(
            Object.entries(componentValue?.definitions ?? {}).filter(([id]) =>
              definitionIds.has(id),
            ),
          );
          if (preview) {
            const size = board.size ?? designArtboardPreset(board.device);
            rendered = await captureDesignBoard(
              env,
              id,
              snapshot.version,
              boardId,
              size,
              t.caller,
              contentViewer(env, user.id, t.sessionEpoch),
              board.src
                ? (designHtmlServedPath(native, board.src) ??
                    designHtmlFilePath(board.src))
                : undefined,
            );
          }
          properties = {
            version: snapshot.version,
            pageId: page.id,
            board,
            resolvedElements,
            ...(native.components && {
              components: {
                revision: native.components.revision,
                value: componentValue && {
                  schemaVersion: 1,
                  definitions,
                  instances,
                },
              },
            }),
            ...(native.styles && { styles: native.styles }),
            ...(rendered && { preview: rendered.geometry }),
            elements: Object.fromEntries(
              Object.entries(native.elements).filter(([id]) => ids.has(id)),
            ),
            appearance: Object.fromEntries(
              Object.entries(native.appearance ?? {}).filter(([id]) =>
                ids.has(id),
              ),
            ),
          };
        }
        const result = (message: string, values: Record<string, unknown>) => {
          const response = ok(message, values);
          if (!rendered) return response;
          const emptyImage = {
            type: "image" as const,
            mimeType: "image/webp",
            data: "",
          };
          const envelopeBytes = utf8Bytes(
            JSON.stringify({
              ...response,
              content: [...response.content, emptyImage],
            }),
          );
          if (
            envelopeBytes + 4 * Math.ceil(rendered.bytes.byteLength / 3) >
            MCP_OFFLOAD_CLIFF_BYTES
          )
            return ok(
              "Preview exceeds the inline budget. Open this Design to view the artboard.",
              {
                id,
                version: snapshot.version,
                boardId,
                previewOmitted: true,
                truncated: true,
                url: `${appOrigin(env)}/a/${id}`,
              },
            );
          return {
            ...response,
            content: [
              ...response.content,
              {
                type: "image" as const,
                mimeType: "image/webp",
                data: Buffer.from(rendered.bytes).toString("base64"),
              },
            ],
          };
        };
        if (!includeComments) return result("Design properties", properties);
        const { artifact } = await authorize(env, caller, id, "comments.read");
        const opened =
          artifact.comments === 1
            ? await openComments(t, id, "comments.read")
            : null;
        const comments = opened
          ? await listComments(env, opened.proof, "open", opened.viewer)
          : { threads: [], truncated: false };
        return result("Design properties and open comments", {
          ...properties,
          comments: comments.threads.filter(
            (thread) =>
              (!boardElements ||
                (thread.anchor.kind === "text" &&
                  thread.anchor.elementId !== undefined &&
                  boardElements.has(thread.anchor.elementId))) &&
              thread.version <= snapshot.version &&
              (version === undefined ||
                thread.version === version ||
                thread.anchor.kind === "note"),
          ),
          commentsTruncated: comments.truncated,
        });
      }),
  );
  server.registerTool(
    "design_apply",
    toolConfig("design_apply", sp),
    ({ id, ...input }) =>
      guard(async () => {
        const command = DesignApplySchema.parse(input);
        const preview = t.agent?.hosted ? t.assistantDesign : undefined;
        let caller = t.caller;
        if (t.agent?.hosted) {
          if (!preview || !("changes" in command)) throw notFound();
          caller = await preview.claim(id, command);
        }
        const result = await commitDesign(
          env,
          caller,
          id,
          command,
          t.agentNow(),
          t.exec,
          preview ? { exactBase: true } : undefined,
        );
        preview?.committed(result);
        return ok(DESIGN_APPLY_RESULT, result);
      }),
  );
  server.registerTool(
    "design_undo",
    toolConfig("design_undo", sp),
    ({ id, ...input }) =>
      guard(async () => {
        // The native handler can undo a whole receipt. A hosted preview
        // alone never authorizes that operation.
        const agent = t.agentNow();
        if ((t.agent?.hosted || agent?.hosted) && !t.assistantUndoId)
          throw notFound();
        return ok(
          "Undid Design change",
          await commitDesign(
            env,
            t.caller,
            id,
            input,
            agent,
            t.exec,
            t.assistantUndoId
              ? { exactBase: true, assistantUndoId: t.assistantUndoId }
              : undefined,
          ),
        );
      }),
  );

  server.registerTool(
    "publish_artifact",
    toolConfig(
      "publish_artifact",
      sp,
      docsCreationOpenFor(env, t.flags ?? {}),
      docsCreationOpenFor(env, t.flags ?? {}) &&
        t.flags?.[DOCS_UNIFY_MARKDOWN_FLAG] === true,
    ),
    (input) =>
      guard(async () => {
        const scopeErr = scopedPatArtifactWriteError(
          t.tokenScopes,
          input,
          input.id !== undefined ? "update" : "create",
        );
        if (scopeErr) throw new ApiError("insufficient_scope", scopeErr);
        // An id with no payload (content, files, fileEntries, uploadId, edits): settings only, no version (#681 D).
        if (isSettingsOnly(input)) {
          const r = await publishSettings(env, user, input, t.exec);
          const line = `Updated the settings of ${r.id} in place (still v${r.version}, no new version): ${r.url}`;
          return ok(r.warning ? `${line} Warning: ${r.warning}` : line, r);
        }
        const agent = t.agentNow();
        let r: Awaited<ReturnType<typeof publish>>;
        try {
          r = await publish(
            env,
            user,
            input,
            agent,
            t.exec,
            agent?.hosted && input.id ? "version" : "any",
            {
              viewerAgent: t.viewerAgent,
              assistantCaller: agent?.hosted ? t.caller : undefined,
            },
          );
        } catch (e) {
          if (
            t.onDocEditError &&
            e instanceof ApiError &&
            e.details &&
            typeof e.details === "object" &&
            !Array.isArray(e.details)
          ) {
            const d = e.details as Record<string, unknown>;
            if (e.code === "conflict" && d.reason === "doc_unreadable") {
              t.onDocEditError({ reason: "doc_unreadable" });
            } else if (
              e.code === "forbidden" &&
              d.reason === "markdown_read_only"
            ) {
              t.onDocEditError({ reason: "markdown_read_only" });
            }
          }
          throw e;
        }
        if (r.version === 1) observeDesktopProof(t, "published", r.id);
        const line = `Published ${input.title ? `"${input.title}" ` : ""}${r.id} v${r.version}: ${r.url}`;
        return ok(r.warning ? `${line} Warning: ${r.warning}` : line, r);
      }),
  );

  server.registerTool(
    "create_upload",
    toolConfig("create_upload", sp),
    (input) =>
      guard(async () => {
        const r = await createUpload(env, user, input);
        return ok(
          `Upload ${r.uploadId} reserved for artifact ${r.artifactId}: PUT the bytes to ${r.url} before ${r.expiresAt}, then call publish_artifact with id: "${r.artifactId}" and uploadId: "${r.uploadId}" (or fileEntries for multi-file bundles)`,
          r,
        );
      }),
  );

  server.registerTool(
    "append_upload_chunk",
    toolConfig("append_upload_chunk", sp),
    (input) =>
      guard(async () => {
        const r = await appendUploadChunk(env, user, input, t.exec);
        return ok(
          r.complete
            ? `Upload ${r.uploadId} is complete (${r.receivedBytes} bytes): publish_artifact with uploadId: "${r.uploadId}" (or fileEntries for multi-file bundles).`
            : `Chunk ${r.index} stored (${r.receivedBytes} bytes so far). Send chunk ${r.nextIndex} next.`,
          r,
        );
      }),
  );

  server.registerTool("get_artifact", toolConfig("get_artifact", sp), (input) =>
    guard(async () => {
      const slicing = wantsSlice(input);
      // #3165: sinceVersion returns a whole diff, never a view or a slice.
      if (
        input.sinceVersion !== undefined &&
        (slicing || input.view !== undefined)
      )
        throw new ApiError(
          "bad_request",
          "sinceVersion cannot be combined with view, find, cursor, startLine, maxLines or offset",
        );
      checkSliceArgs(input, input.includeContent);
      const proof = await authorizePage(env, caller, input.id, "view");
      const artifact = await getSummary(env, proof);
      const v = input.version ?? artifact.currentVersion;
      if (input.sinceVersion !== undefined && input.sinceVersion >= v)
        throw new ApiError(
          "bad_request",
          `sinceVersion (${input.sinceVersion}) must be less than version (${v})`,
        );
      const [version] = await listVersions(env, t.caller, input.id, v + 1);
      if (!version || version.version !== v) throw notFound();
      const path = input.path ?? version.entry;
      const file = version.files.find((f) => f.path === path);
      const isLiveDoc =
        artifact.format === "doc" &&
        v === artifact.currentVersion &&
        (path === DOC_ENTRY || path === "doc.json");
      const virtualLiveDocJson =
        !file &&
        isLiveDoc &&
        path === "doc.json" &&
        input.includeContent &&
        docsAvailable(env, t.flags);
      if (!file && !virtualLiveDocJson) throw notFound();
      // #4363: attachmentOnly, readable parents and the page's attachments
      // as this caller may see them.
      await withAttachmentFields(env, caller, artifact);
      await withImportKeys(env, caller, [artifact], t.exec);
      const attachments = await attachmentsFor(env, caller, input.id);
      const out: GetArtifactResult = { artifact, version };
      const assistantRead = t.credential?.kind === "assistant_read";
      const textLimit = slicing ? SLICE_TEXT_BYTES : INLINE_TEXT_BYTES;
      if (
        virtualLiveDocJson ||
        (file &&
          !(assistantRead && version.format === "image") &&
          input.includeContent &&
          isTextType(file.contentType) &&
          file.size <= textLimit)
      ) {
        let raw = file
          ? await (
              await readVersionFile(env, caller, input.id, v, path)
            ).body.text()
          : "";
        // A doc's room holds edits newer than its last saved version (and can
        // materialize live doc.json even when the saved version only has doc.md).
        if (isLiveDoc) {
          const rooms = env.DOC_ROOM;
          if (rooms && docsAvailable(env, t.flags)) {
            const live = await rooms
              .get(rooms.idFromName(input.id))
              [path === "doc.json" ? "json" : "markdown"]()
              .catch(() => (file ? raw : null));
            if (live === null) throw notFound();
            raw = live;
          } else if (!file) {
            throw notFound();
          }
        }
        const html = file ? isHtmlType(file.contentType) : false;
        // #3165: unified diff from sinceVersion. #5664: otherwise the whole
        // text, one window of it or one page of matches.
        if (input.sinceVersion !== undefined) {
          const [prevVersion] = await listVersions(
            env,
            t.caller,
            input.id,
            input.sinceVersion + 1,
          );
          if (!prevVersion || prevVersion.version !== input.sinceVersion)
            throw notFound();
          const prevPath = input.path ?? prevVersion.entry;
          const prevFile = prevVersion.files.find((f) => f.path === prevPath);
          let prevText = "";
          if (
            prevFile &&
            !(assistantRead && prevVersion.format === "image") &&
            isTextType(prevFile.contentType) &&
            prevFile.size <= INLINE_TEXT_BYTES
          ) {
            const prev = await readVersionFile(
              env,
              caller,
              input.id,
              input.sinceVersion,
              prevPath,
            );
            const prevRaw = await prev.body.text();
            prevText = isHtmlType(prevFile.contentType)
              ? htmlToText(prevRaw)
              : prevRaw;
          }
          const curText = html ? htmlToText(raw) : raw;
          out.content =
            unifiedDiff(prevText, curText, input.sinceVersion, v) ||
            `No text changes from v${input.sinceVersion} to v${v}.`;
        } else {
          Object.assign(
            out,
            await sliceText(
              html && input.view === "text" ? htmlToText(raw) : raw,
              { id: input.id, version: v, path },
              input,
            ),
          );
        }
      } else if (
        slicing &&
        !(assistantRead && out.version.format === "image")
      ) {
        throw notSliceable(!assistantRead);
      } else if (!assistantRead) {
        out.downloadUrl = await downloadUrl(
          env,
          artifact,
          v,
          path,
          contentViewer(env, user.id, t.sessionEpoch, capOfCaller(caller)),
        );
      }
      if (attachments) out.attachments = attachments;
      touchViewerAgentLater(env, t.exec, proof, t.viewerAgent, input.activity);
      const what =
        out.content !== undefined
          ? input.sinceVersion !== undefined
            ? `${path} diff v${input.sinceVersion}..v${v}`
            : input.find !== undefined
              ? `${path} ${plural(out.matches ?? 0, "match", "matches")}`
              : `${path} ${
                  out.window
                    ? `lines ${out.window.startLine}-${out.window.endLine} of ${out.window.totalLines}`
                    : input.view === "text"
                      ? "text inline"
                      : "inline"
                }`
          : assistantRead
            ? `${path} metadata`
            : `${path} at downloadUrl (10 min)`;
      return ok(
        `"${artifact.title}" ${artifact.format} v${v}, ${what}${more(out.nextCursor ?? null)}: ${viewUrl(env, artifact.id)}`,
        out,
      );
    }),
  );

  server.registerTool(
    "list_artifacts",
    toolConfig("list_artifacts", sp, docsAvailable(env, t.flags)),
    (input) =>
      guard(async () => {
        const explicit = input.limit !== undefined;
        const q = { ...input, limit: input.limit ?? MCP_DEFAULT_LIST_LIMIT };
        const opts = {
          ...(explicit ? {} : { maxBytes: MCP_DEFAULT_JSON_BUDGET_BYTES }),
          excludeMemory: true,
        };
        // #1499: one folder's direct children, folders then pages.
        if (input.folderId !== undefined) {
          const kids = await listFolderChildren(
            env,
            caller,
            input.folderId,
            q as ListQuery,
            opts,
          );
          return ok(
            `${plural(kids.folders.length, "folder")}, ${plural(kids.items.length, "artifact")}${more(kids.nextCursor)}: ${appOrigin(env)}/`,
            kids,
          );
        }
        const page = await list(env, caller, q as ListQuery, opts);
        const hasOversized = page.items.some(
          (i) => "truncated" in i && i.truncated === true,
        );
        return ok(
          `${plural(page.items.length, "artifact")}${
            hasOversized
              ? " (oversized item summarized: call get_artifact for full details)"
              : ""
          }${more(page.nextCursor)}: ${appOrigin(env)}/`,
          page,
        );
      }),
  );

  server.registerTool(
    "search_artifacts",
    toolConfig("search_artifacts", sp),
    (input) =>
      guard(async () => {
        const explicit = input.limit !== undefined;
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(input)) {
          if (value !== undefined && key !== "limit" && key !== "cursor")
            params.set(key === "spaceId" ? "space" : key, String(value));
        }
        const searchUrl = `${appOrigin(env)}/search?${params}`;
        const searchBudget = Math.min(
          MCP_DEFAULT_JSON_BUDGET_BYTES,
          Math.max(1024, MCP_OFFLOAD_CLIFF_BYTES - 192 - utf8Bytes(searchUrl)),
        );
        const page = await search(
          env,
          caller,
          input.q,
          input.cursor,
          input.limit ?? MCP_DEFAULT_LIST_LIMIT,
          input.spaceId,
          input.agentVia,
          {
            ...input,
            maxBytes: explicit ? undefined : searchBudget,
            excludeMemory: true,
            credential: t.credential,
            ctx: t.exec,
          },
        );
        const hasOversized = page.items.some(
          (i) => "truncated" in i && i.truncated === true,
        );
        return ok(
          `${plural(page.items.length, "match", "matches")}${
            hasOversized
              ? " (oversized match summarized: call get_artifact for full details)"
              : ""
          }${more(page.nextCursor)}: ${searchUrl}`,
          page,
        );
      }),
  );

  server.registerTool(
    "create_folder",
    {
      ...toolConfig("create_folder", sp),
      inputSchema: t.agent?.hosted
        ? assistantFolderInputs.create_folder
        : toolConfig("create_folder", sp).inputSchema,
    },
    (input) =>
      guard(async () => {
        const f = toFolder(await makeFolder(env, user, input));
        t.onFolderChange?.();
        return ok(`Made folder "${f.name}" ${f.id}`, f);
      }),
  );

  server.registerTool("get_folder", toolConfig("get_folder", sp), (input) =>
    guard(async () => {
      // One snapshot answers the folder and its children (read once).
      const read = await openFolderRead(env, caller, input.id, {
        excludeMemory: true,
      });
      const detail = folderDetail(read);
      const kids = await listFolderChildren(
        env,
        caller,
        input.id,
        {
          cursor: input.cursor,
          limit: input.limit ?? MCP_DEFAULT_LIST_LIMIT,
        },
        {
          read,
          excludeMemory: true,
          ...(input.limit === undefined
            ? { maxBytes: MCP_DEFAULT_JSON_BUDGET_BYTES }
            : {}),
        },
      );
      return ok(
        `Folder "${detail.name}": ${plural(kids.folders.length, "folder")}, ${plural(kids.items.length, "artifact")}${more(kids.nextCursor)}`,
        { folder: detail, ...kids },
      );
    }),
  );

  server.registerTool(
    "rename_folder",
    {
      ...toolConfig("rename_folder", sp),
      inputSchema: t.agent?.hosted
        ? assistantFolderInputs.rename_folder
        : toolConfig("rename_folder", sp).inputSchema,
    },
    (input) =>
      guard(async () => {
        const expected = t.agent?.hosted
          ? assistantFolderInputs.rename_folder.parse(input).expectedName
          : undefined;
        const f = toFolder(
          await renameFolder(env, user, input.id, input.name, expected),
        );
        if (expected !== f.name) t.onFolderChange?.();
        return ok(`Renamed folder ${f.id} to "${f.name}"`, f);
      }),
  );

  server.registerTool("trash_folder", toolConfig("trash_folder", sp), (input) =>
    guard(async () => {
      if (t.agent?.hosted || t.agentNow()?.hosted) {
        if (!t.assistantTrash) throw notFound();
        await t.assistantTrash.apply("trash_folder", input.id);
        return ok("Review applied.", { applied: true });
      }
      const r = await trashFolder(env, user, input.id, t.exec);
      return ok(
        `Trashed folder ${input.id} with ${plural(r.pages, "artifact")}`,
        r,
      );
    }),
  );

  server.registerTool(
    "restore_folder",
    toolConfig("restore_folder", sp),
    (input) =>
      guard(async () => {
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          if (!t.assistantTrash) throw notFound();
          await t.assistantTrash.apply("restore_folder", input.id);
          return ok("Review applied.", { applied: true });
        }
        const f = toFolder(await restoreFolder(env, user, input.id, t.exec));
        return ok(`Restored folder "${f.name}" ${f.id}`, f);
      }),
  );

  server.registerTool(
    "move_artifact_folder",
    toolConfig("move_artifact_folder", sp),
    (input) =>
      guard(async () => {
        const r = await requestArtifactFolderMove(
          env,
          user,
          input,
          t.agentNow(),
          caller,
          t.exec,
          await moveAuthority(t, "move_artifact_folder", input.askArtifactId),
        );
        if (r.alreadyInFolder) {
          return ok(
            `Artifact ${input.id} is already in ${input.folderId ? `folder ${input.folderId}` : "the top level"}.`,
            r,
          );
        }
        const gained = r.accessChanges.gained.length;
        const accessNote =
          gained === 0
            ? "No new people will gain access."
            : `${plural(gained, "new person", "new people")} will gain access (${r.accessChanges.gained
                .slice(0, 5)
                .map((g) => `${g.email} as ${g.role}`)
                .join(", ")}${gained > 5 ? `, +${gained - 5} more` : ""}).`;
        return ok(
          `Preview ready to move "${r.item.label}" to ${r.item.to}. ${accessNote} Confirm on the ask card at ${r.card?.url ?? viewUrl(env, input.id)} to execute the move.`,
          r,
        );
      }),
  );

  server.registerTool(
    "move_artifacts_folder",
    toolConfig("move_artifacts_folder", sp),
    (input) =>
      guard(async () => {
        if (!(await isBulkMoveEnabled(env, caller, t.exec))) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: "Bulk folder moves are not enabled on this instance.",
              },
            ],
          };
        }
        const result = await requestBulkFolderMove(
          env,
          user,
          input,
          t.agentNow(),
          caller,
          await moveAuthority(t, "move_artifacts_folder", input.askArtifactId),
        );
        return ok(
          `Nothing moved. Review the private preview for ${plural(result.count, "page")} and confirm in your browser at ${result.card.url}`,
          result,
        );
      }),
  );

  server.registerTool("move_folder", toolConfig("move_folder", sp), (input) =>
    guard(async () => {
      const r = await requestFolderMove(
        env,
        user,
        input,
        t.agentNow(),
        caller,
        t.exec,
        await moveAuthority(t, "move_folder", input.askArtifactId),
      );
      if (r.alreadyInFolder) {
        return ok(
          `Folder "${r.folder.name}" (${r.folder.id}) is already in ${input.parentId ? `folder ${input.parentId}` : "the top level"}.`,
          r,
        );
      }
      const gained = r.accessChanges.gained.length;
      const accessNote =
        gained === 0
          ? "No new people will gain access."
          : `${plural(gained, "new person", "new people")} will gain access (${r.accessChanges.gained
              .slice(0, 5)
              .map((g) => `${g.email} as ${g.role}`)
              .join(", ")}${gained > 5 ? `, +${gained - 5} more` : ""}).`;
      const actionNote = r.card
        ? `Confirm on the ask card at ${r.card.url} to execute the move.`
        : "Pass askArtifactId (a comment-enabled artifact) to post an ask confirmation card, or confirm the move in the web app.";
      return ok(
        `Preview ready to move folder "${r.item.label}" to ${r.item.to}. ${accessNote} ${actionNote}`,
        r,
      );
    }),
  );

  server.registerTool(
    "suggest_folder",
    toolConfig("suggest_folder", sp),
    (input) =>
      guard(async () => {
        // #4591: rank the linked project folder first, by the VERIFIED bus namespace.
        const ns =
          t.credential?.kind === "assistant_read"
            ? undefined
            : t.agentNow()?.identity?.namespace;
        const r = await suggestFolders(
          env,
          caller,
          input,
          ns !== undefined &&
            (await isProjectLinksEnabled(t.env, t.caller, t.exec))
            ? { linkedNamespace: ns }
            : {},
        );
        const top = r.suggestions[0];
        const summary = top
          ? `Suggested ${plural(r.suggestions.length, "folder")}: top match "${top.path}" (${top.folder.id}, score ${top.score})`
          : r.suggestedNewName
            ? `No existing folder matched; suggested new folder name: "${r.suggestedNewName}"`
            : "No folder suggestions found";
        return ok(summary, r);
      }),
  );

  server.registerTool(
    "list_versions",
    toolConfig("list_versions", sp),
    (input) =>
      guard(async () => {
        const raw = await listVersions(
          env,
          t.caller,
          input.id,
          input.cursor === undefined ? undefined : Number(input.cursor),
        );
        const items =
          input.limit !== undefined
            ? raw.slice(0, input.limit)
            : fitItemsToBudget(
                raw,
                64,
                MCP_DEFAULT_JSON_BUDGET_BYTES,
                summarizeOversizedVersion,
              ).items;
        // The REST cursor: page on with before = the last version. A page may stop
        // short of 20 on manifest/size bytes, so only version 1 (or nothing) ends it.
        const last = items[items.length - 1];
        const nextCursor =
          last && last.version > 1 ? String(last.version) : null;
        return ok(
          `${plural(items.length, "version")} of ${input.id}${
            nextCursor ? " (more versions: pass nextCursor as cursor)" : ""
          }: ${viewUrl(env, input.id)}`,
          { items, nextCursor },
        );
      }),
  );

  server.registerTool(
    "restore_version",
    toolConfig("restore_version", sp),
    (input) =>
      guard(async () => {
        if (t.agent?.hosted && !t.assistantRestoreId)
          throw new ApiError("not_found", "Not found");
        const r = await restoreVersion(
          env,
          t.caller,
          input.id,
          input.version,
          t.agentNow(),
          t.exec,
          t.viewerAgent,
          t.agent?.hosted ? t.assistantRestoreId : undefined,
        );
        return ok(
          `Restored v${input.version} of ${r.id} as v${r.version}: ${r.url}`,
          r,
        );
      }),
  );

  // #1100, #4142: offered only where docs are (as publish_artifact's doc format is).
  if (docsAvailable(env, t.flags))
    server.registerTool("edit_doc", toolConfig("edit_doc", sp), (input) =>
      guard(async () => {
        const { id, ...body } = input;
        try {
          const r = await editDoc(env, user, t.agentNow(), id, body, t.exec);
          return ok(
            r.suggested
              ? `Suggested edits on doc ${id} (${r.applied} operation${r.applied === 1 ? "" : "s"}, ${r.suggestionIds?.length ?? 0} suggestion${r.suggestionIds?.length === 1 ? "" : "s"}, now ${r.bytes} bytes): ${viewUrl(env, id)}`
              : `Edited doc ${id} (${r.applied} operation${r.applied === 1 ? "" : "s"}, now ${r.bytes} bytes${r.savedVersion ? `; saved v${r.savedVersion} first` : ""}): ${viewUrl(env, id)}`,
            r as unknown as Record<string, unknown>,
          );
        } catch (e) {
          if (
            t.onDocEditError &&
            e instanceof ApiError &&
            e.details &&
            typeof e.details === "object" &&
            !Array.isArray(e.details)
          ) {
            const d = e.details as Record<string, unknown>;
            if (e.code === "conflict" && d.reason === "doc_unreadable") {
              t.onDocEditError({ reason: "doc_unreadable" });
            } else if (
              e.code === "bad_request" &&
              d.reason === "invalid_op" &&
              typeof d.tableCount === "number" &&
              Number.isInteger(d.tableCount) &&
              d.tableCount >= 0
            ) {
              t.onDocEditError({
                reason: "invalid_op",
                tableCount: d.tableCount,
                ...(typeof d.opIndex === "number" &&
                Number.isInteger(d.opIndex) &&
                d.opIndex >= 0
                  ? { opIndex: d.opIndex }
                  : {}),
              });
            }
          }
          throw e;
        }
      }),
    );

  server.registerTool(
    "share_artifact",
    toolConfig("share_artifact", sp),
    (input) =>
      guard(async () => {
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          if (!t.assistantAccess) throw notFound();
          await t.assistantAccess.apply("share_artifact", input);
          return ok("Access change applied.", { applied: true });
        }
        const s = await putShare(env, user, input.id, input, t.exec);
        return ok(
          `${
            s.guest && authConfig(env).guestsReadOnly
              ? `Shared ${input.id} with ${s.email}. ${guestShareLine(s)} ${viewUrl(env, input.id)}.`
              : `Shared ${input.id} with ${s.email} as ${s.role}: ${viewUrl(env, input.id)}.`
          } ${s.emailed ? `Emailed ${s.email} a link.` : "No email sent."}${
            s.recipient
              ? s.recipient.reason === "needs_invite"
                ? ` ${s.email} can't log in until an admin invites them as a member.`
                : s.recipient.reason === "workspace_only"
                  ? ` ${s.email} can log in only if the address is a Google Workspace account.`
                  : s.recipient.status === "removed"
                    ? ` ${s.email} was removed from this team, so they can't open it until an admin restores them in Settings › Members.`
                    : s.recipient.status === "suspended"
                      ? ` ${s.email}'s account is suspended, so they can't open it until an admin restores it in Settings › Members.`
                      : ` ${s.email} can't log in to this instance with the login methods it offers.`
              : ""
          }`,
          s,
        );
      }),
  );

  server.registerTool(
    "unshare_artifact",
    toolConfig("unshare_artifact", sp),
    (input) =>
      guard(async () => {
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          if (!t.assistantAccess) throw notFound();
          await t.assistantAccess.apply("unshare_artifact", input);
          return ok("Access change applied.", { applied: true });
        }
        await deleteShare(env, user, input.id, input.email);
        return ok(
          `Removed ${input.email}'s share of ${input.id}: ${viewUrl(env, input.id)}`,
          { id: input.id, email: input.email, removed: true },
        );
      }),
  );

  server.registerTool(
    "set_visibility",
    toolConfig("set_visibility", sp),
    (input) =>
      guard(async () => {
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          if (!t.assistantAccess) throw notFound();
          await t.assistantAccess.apply("set_visibility", input);
          return ok("Access change applied.", { applied: true });
        }
        const { id: _, ...p } = input;
        const a = await patch(env, user, input.id, p);
        const line = `${a.id} is now ${a.visibility}: ${viewUrl(env, a.id)}`;
        return ok(a.warning ? `${line} Warning: ${a.warning}` : line, a);
      }),
  );

  if (sp)
    server.registerTool("list_spaces", toolConfig("list_spaces", sp), () =>
      guard(async () => {
        const items = await publishableSpaces(env, caller);
        return ok(
          `${plural(items.length, "space")} you can publish into: ${appOrigin(env)}/`,
          { items },
        );
      }),
    );

  server.registerTool(
    "delete_artifact",
    toolConfig("delete_artifact", sp),
    (input) =>
      guard(async () => {
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          if (!t.assistantTrash) throw notFound();
          await t.assistantTrash.apply("delete_artifact", input.id);
          return ok("Review applied.", { applied: true });
        }
        await softDelete(env, user, input.id);
        return ok(
          `Deleted ${input.id}. Restore it from Trash in the dashboard, or with undelete_artifact, within 30 days: ${appOrigin(env)}/`,
          { id: input.id, deleted: true },
        );
      }),
  );

  server.registerTool(
    "undelete_artifact",
    toolConfig("undelete_artifact", sp),
    (input) =>
      guard(async () => {
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          if (!t.assistantTrash) throw notFound();
          await t.assistantTrash.apply("undelete_artifact", input.id);
          return ok("Review applied.", { applied: true });
        }
        const a = await undelete(env, user, input.id);
        return ok(`Restored "${a.title}" (${a.id}): ${viewUrl(env, a.id)}`, a);
      }),
  );

  server.registerTool("download_pdf", toolConfig("download_pdf", sp), (input) =>
    guard(async () => {
      const r = await mintPdfExport(env, caller, input, t.sessionEpoch);
      return ok(
        `PDF export link for ${r.artifactId} v${r.version} (${r.format}${r.landscape ? ", landscape" : ""}), valid until ${r.expiresAt}: ${r.url}`,
        r,
      );
    }),
  );
}

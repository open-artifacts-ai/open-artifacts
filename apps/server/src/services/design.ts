import { initialDesign } from "@oa/render/design";
import {
  DESIGN_FIELDS,
  DESIGN_HTML_ARTBOARD_MAX_BYTES,
  DESIGN_HTML_TOTAL_MAX_BYTES,
  DesignAppearanceSchema,
  type DesignApplySchema,
  DesignComponentError,
  type DesignComponentOp,
  type DesignComponents,
  DesignComponentsSchema,
  type DesignCreateSchema,
  DesignElementIdSchema,
  DesignHtmlBodySchema,
  DesignHtmlError,
  type DesignHtmlFileRef,
  DesignHtmlFileRefSchema,
  DesignHtmlPatchValueSchema,
  DesignLabelSchema,
  DesignLayoutSchema,
  type DesignSource,
  DesignSourceSchema,
  DesignStylesSchema,
  type DesignUndoSchema,
  designAppearanceField,
  designFreeSizingIssue,
  designHtmlBlobBytes,
  designHtmlSrcOf,
  INLINE_EDIT_LIMITS,
  parseDesignHtmlShorthand,
  projectDesignComponents,
  resolveDesignAppearance,
  storeDesignHtmlFiles,
  validateDesignComponentTransition,
  validateDesignHtmlArtboards,
  viewerPath,
} from "@oa/shared";
import { z } from "zod";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import {
  authorizePage,
  commitNativeVersion,
  nativeCommandState,
  nativeCreateState,
  nativeSnapshot,
  type RequestCaller,
  readNativeHtmlBody,
} from "../page-reads/index.js";
import type { AgentAttr } from "./agent-usage.js";
import {
  compileDesignComponent,
  componentDependencies,
} from "./design-components.js";
import {
  isDesignHtmlArtboardsEnabled,
  requireDesignEnabled,
} from "./design-enabled.js";
import { applyHtmlInlinePatches } from "./inline-edit-patch.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;
type Apply = z.infer<typeof DesignApplySchema>;
type Undo = z.infer<typeof DesignUndoSchema>;
type PublicChange = Extract<Apply, { changes: unknown }>["changes"][number];
type Field = PublicChange["field"] | "components";
type Change = {
  field: Field;
  revision: string | null;
  value: PublicChange["value"] | DesignComponents | DesignHtmlFileRef;
  merge?: true;
};
type Guard = Pick<Change, "field" | "revision">;
type InverseEnvelope = { schemaVersion: 1; changes: Change[]; guards: Guard[] };
type Receipt = { version: number; fingerprint: string; inverse: string };

export async function createDesign(
  env: Env,
  who: RequestCaller,
  input: z.infer<typeof DesignCreateSchema>,
  agent: AgentAttr | null,
  ctx?: Ctx,
  onCreated?: (page: { id: string; version: number; url: string }) => void,
) {
  await requireDesignEnabled(env, who, ctx);
  if (
    input.folderId !== undefined ||
    input.folderPath !== undefined ||
    input.autoFile !== undefined
  ) {
    const { isProjectLinksEnabled } = await import("./folders.js");
    if (!(await isProjectLinksEnabled(env, who, ctx)))
      throw new ApiError("not_found", "Not found");
  }
  const { template, styles, html, files } = input;
  const usesHtml =
    html !== undefined ||
    files !== undefined ||
    input.pages?.some(({ boards }) =>
      boards.some(({ kind, src }) => kind === "html" || src !== undefined),
    );
  if (usesHtml && !(await isDesignHtmlArtboardsEnabled(env, who, ctx)))
    throw htmlDisabled();
  const state = await nativeCreateState(env, who, agent, input);
  if (state.receipt) return state.receipt;
  let pages = input.pages;
  let htmlFiles = files;
  if (html !== undefined) {
    try {
      const parsed = parseDesignHtmlShorthand(html);
      htmlFiles = parsed.files;
      pages = [
        {
          id: crypto.randomUUID(),
          name: "Page 1",
          boards: parsed.boards.map(
            ({ name, src, device, position, size }) => ({
              id: crypto.randomUUID(),
              name,
              device,
              kind: "html" as const,
              src,
              position,
              size,
              elements: [],
            }),
          ),
        },
      ];
    } catch (e) {
      if (!(e instanceof DesignHtmlError)) throw e;
      throw new ApiError("bad_request", e.message, { reason: e.reason });
    }
  }
  if (styles && pages === undefined)
    throw new ApiError(
      "bad_request",
      "Pass pages when creating a Design with shared styles.",
    );
  if (htmlFiles !== undefined && pages === undefined)
    throw new ApiError("bad_request", "Pass pages with HTML Artboard files.");
  const source = initialDesign(pages === undefined ? template : "blank");
  const stored =
    htmlFiles === undefined ? undefined : await storeDesignHtmlFiles(htmlFiles);
  if (pages !== undefined) {
    if (template === "sample")
      throw new ApiError("bad_request", "Use pages with a blank Design.");
    const elements: NonNullable<DesignSource["native"]>["elements"] = {};
    const appearance: NonNullable<DesignSource["native"]>["appearance"] = {};
    const layout = pages.map((page) => ({
      ...page,
      boards: page.boards.map((board) =>
        board.kind === "html"
          ? board
          : {
              ...board,
              background: board.background ?? "transparent",
              mode: "authoring" as const,
              elements: board.elements.map(
                ({ label, appearance: look, ...element }) => {
                  elements[element.id] = {
                    value: label ?? element.kind,
                    revision: crypto.randomUUID(),
                  };
                  if (look || element.kind === "container")
                    appearance[element.id] = {
                      value:
                        element.kind === "container" && !look?.style
                          ? { wrap: false, ...look }
                          : (look ?? {}),
                      revision: crypto.randomUUID(),
                    };
                  return element;
                },
              ),
            },
      ),
    }));
    const validated = DesignLayoutSchema.safeParse(layout);
    if (!validated.success)
      throw new ApiError(
        "bad_request",
        validated.error.issues[0]?.message ?? "Invalid Design layout.",
      );
    source.native = {
      layout: { value: validated.data, revision: crypto.randomUUID() },
      elements,
      appearance,
      ...(styles && {
        styles: { value: styles, revision: crypto.randomUUID() },
      }),
      ...(stored && {
        html: { value: stored.refs, revision: crypto.randomUUID() },
      }),
    };
    const htmlIssue = validateDesignHtmlArtboards(source.native);
    if (htmlIssue)
      throw new ApiError(
        "bad_request",
        htmlIssue.reason === "design_html_src_missing"
          ? `Artboard ${htmlIssue.src} has no file.`
          : `File ${htmlIssue.src} is not used by an Artboard.`,
        htmlIssue,
      );
    validateStyleReferences(source.native);
    validateFreeSizing(source.native);
  }
  try {
    const result = await commitNativeVersion(
      env,
      state.authority,
      { source, inverse: "[]", htmlBlobs: stored?.blobs },
      ctx,
    );
    onCreated?.(result);
    return result;
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "conflict") throw e;
    const concurrent = (await nativeCreateState(env, who, agent, input))
      .receipt;
    if (concurrent) return concurrent;
    throw e;
  }
}

export async function inspectDesign(
  env: Env,
  who: RequestCaller,
  id: string,
  version?: number,
) {
  await requireDesignEnabled(env, who);
  return nativeSnapshot(
    env,
    await authorizePage(env, who, id, "version.file"),
    version,
  );
}

export const htmlDisabled = () =>
  new ApiError("bad_request", "HTML Artboards are not enabled.", {
    reason: "design_html_artboards_disabled",
  });

/** Identity of every HTML board plus its file, so a flag-off commit can tell an edit from a pass-through. */
export function htmlBoardSignature(native?: DesignSource["native"]) {
  const files = native?.html?.value ?? {};
  return JSON.stringify(
    (native?.layout.value ?? [])
      .flatMap(({ boards }) => boards)
      .filter(({ kind }) => kind === "html")
      .map(({ id, src }) => [id, src, src ? files[src] : null])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}

function conflict(
  source: DesignSource & { version: number },
  fields: Field[],
  details: Record<string, unknown> = {},
) {
  return new ApiError(
    "version_conflict",
    `Design v${source.version} has different field revisions. Inspect the current version before retrying.`,
    {
      ...details,
      currentVersion: source.version,
      componentsRevision: source.native?.components?.revision ?? null,
      fields: [...new Set(fields)].map((field) => ({
        field,
        ...readField(source, field),
      })),
    },
  );
}

const elementId = (field: Field) =>
  DesignElementIdSchema.parse(field.slice(field.indexOf(".") + 1));
const absent = { value: null, revision: null } as const;
function readField(
  source: DesignSource,
  field: Field,
): { value: Change["value"]; revision: string | null } {
  if (field === "components") return source.native?.components ?? absent;
  if (field === "layout") return source.native?.layout ?? absent;
  if (field === "styles") return source.native?.styles ?? absent;
  if (field.startsWith("element."))
    return source.native?.elements[elementId(field)] ?? absent;
  if (field.startsWith("appearance."))
    return source.native?.appearance?.[elementId(field)] ?? absent;
  if (isHtmlField(field))
    return {
      value: source.native?.html?.value?.[designHtmlSrcOf(field)] ?? null,
      revision: source.native?.html?.revision ?? null,
    };
  return source.fields[field as keyof typeof DESIGN_FIELDS];
}

const isHtmlField = (field: string): field is `html.${string}` =>
  field.startsWith("html.");

function normalize(changes: PublicChange[]): PublicChange[] {
  const seen = new Set<Field>();
  return changes
    .map(({ field, revision, value, merge }) => {
      if (seen.has(field))
        throw new ApiError(
          "bad_request",
          `Field ${field} occurs more than once.`,
        );
      seen.add(field);
      if (isHtmlField(field)) {
        if (merge)
          throw new ApiError(
            "bad_request",
            "Merge requires an appearance object.",
            { field },
          );
        if (value === "")
          throw new ApiError(
            "bad_request",
            "An HTML Artboard file cannot be empty.",
            {
              reason: "design_html_empty",
              field,
            },
          );
        const parsedHtml = z
          .union([DesignHtmlBodySchema, DesignHtmlPatchValueSchema])
          .safeParse(value);
        if (!parsedHtml.success)
          throw new ApiError(
            "bad_request",
            `Invalid value for ${field}.`,
            parsedHtml.error.issues,
          );
        const body = parsedHtml.data;
        const encoder = new TextEncoder();
        const bytes =
          typeof body === "string"
            ? encoder.encode(body).length
            : body.patches.reduce(
                (sum, { beforeText, afterText }) =>
                  sum +
                  encoder.encode(beforeText).length +
                  encoder.encode(afterText).length,
                0,
              );
        const limit =
          typeof body === "string"
            ? DESIGN_HTML_ARTBOARD_MAX_BYTES
            : INLINE_EDIT_LIMITS.maxRequestTextBytes;
        if (bytes > limit)
          throw new ApiError(
            "too_large",
            "The HTML Artboard edit is too large.",
            {
              reason: "design_html_too_large",
              field,
              bytes,
              limit,
            },
          );
        return { field, revision, value: body };
      }
      const schema =
        field === "layout"
          ? DesignLayoutSchema
          : field === "styles"
            ? DesignStylesSchema.nullable()
            : field.startsWith("element.")
              ? DesignLabelSchema.nullable()
              : field.startsWith("appearance.")
                ? DesignAppearanceSchema.nullable()
                : DESIGN_FIELDS[field as keyof typeof DESIGN_FIELDS];
      if (merge && (!field.startsWith("appearance.") || value === null))
        throw new ApiError(
          "bad_request",
          "Merge requires an appearance object.",
          { field },
        );
      const parsed = schema.safeParse(value);
      if (!parsed.success)
        throw new ApiError(
          "bad_request",
          `Invalid value for ${field}.`,
          parsed.error.issues,
        );
      return { field, revision, value: parsed.data, ...(merge && { merge }) };
    })
    .sort((a, b) => a.field.localeCompare(b.field));
}

function validateStyleReferences(
  native: NonNullable<DesignSource["native"]>,
  undoHead?: DesignSource & { version: number },
) {
  const styles = native.styles?.value ?? {};
  for (const [id, { value }] of Object.entries(native.appearance ?? {})) {
    if (value?.style && !Object.hasOwn(styles, value.style)) {
      const field = designAppearanceField(id);
      if (undoHead)
        throw conflict(undoHead, [field, "styles"], { style: value.style });
      throw new ApiError(
        "bad_request",
        "Element references a missing shared style.",
        {
          field,
          style: value.style,
        },
      );
    }
  }
}

function validateFreeSizing(
  native: NonNullable<DesignSource["native"]>,
  undoHead?: DesignSource & { version: number },
) {
  for (const { boards } of native.layout.value) {
    for (const { elements } of boards) {
      for (const layer of elements) {
        if (!layer.placement) continue;
        const local = native.appearance?.[layer.id]?.value;
        const issue = designFreeSizingIssue(
          resolveDesignAppearance(local, native.styles?.value),
        );
        if (!issue) continue;
        const field = designAppearanceField(layer.id);
        const message =
          issue.reason === "design_free_fill"
            ? `Free layers cannot use Fill for ${issue.axis}.`
            : `Free layers need a numeric ${issue.axis} for Fixed sizing.`;
        const fields: Field[] = ["layout", field];
        if (local?.style) fields.push("styles");
        throw new ApiError(
          undoHead ? "version_conflict" : "bad_request",
          undoHead
            ? `Undo would restore incompatible sizing. ${message}`
            : message,
          {
            ...issue,
            layerId: layer.id,
            field,
            ...(undoHead && {
              currentVersion: undoHead.version,
              fields: fields.map((field) => ({
                field,
                ...readField(undoHead, field),
              })),
            }),
          },
        );
      }
    }
  }
}

function applyChanges(
  current: DesignSource & { version: number },
  changes: Change[],
  applying: boolean,
  htmlEnabled: boolean,
  component?: ReturnType<typeof compileDesignComponent>,
) {
  const fields = { ...current.fields };
  const native = current.native && {
    ...current.native,
    elements: { ...current.native.elements },
    appearance: current.native.appearance && { ...current.native.appearance },
  };
  // One revision covers the whole html map, so two boards in one request still undo.
  const htmlRevision = crypto.randomUUID();
  const inverse = changes.map(({ field, value, merge }) => {
    const revision = isHtmlField(field) ? htmlRevision : crypto.randomUUID();
    const original = readField(current, field);
    if (
      field === "layout" ||
      field === "styles" ||
      field === "components" ||
      field.startsWith("element.") ||
      field.startsWith("appearance.") ||
      isHtmlField(field)
    ) {
      if (!native)
        throw new ApiError(
          "bad_request",
          "This Design uses the sample layout.",
        );
      if (field === "layout") {
        const layout = DesignLayoutSchema.parse(value);
        if (applying) {
          const previous = new Map(
            native.layout.value.flatMap(({ boards }) =>
              boards.map((board) => [board.id, board] as const),
            ),
          );
          for (const { boards } of layout) {
            for (const board of boards) {
              if (board.kind === "html") continue;
              const old = previous.get(board.id);
              const background =
                board.background ?? (old ? old.background : "transparent");
              if (background !== undefined) board.background = background;
            }
          }
        }
        native.layout = { value: layout, revision };
      } else if (field === "components") {
        native.components = {
          value: DesignComponentsSchema.nullable().parse(value),
          revision,
        };
      } else if (field === "styles") {
        native.styles = {
          value: DesignStylesSchema.nullable().parse(value),
          revision,
        };
      } else if (isHtmlField(field)) {
        const src = designHtmlSrcOf(field);
        // A ref comes from a server-resolved write or an undo receipt, never from the public API.
        const stored =
          typeof value === "string"
            ? value
            : DesignHtmlFileRefSchema.parse(value);
        native.html = {
          value: { ...native.html?.value, [src]: stored },
          revision,
        };
      } else if (field.startsWith("appearance.")) {
        native.appearance ??= {};
        const id = elementId(field);
        const appearance = DesignAppearanceSchema.nullable().parse(value);
        native.appearance[id] = {
          value: merge
            ? { ...native.appearance[id]?.value, ...appearance }
            : appearance,
          revision,
        };
      } else {
        const id = elementId(field);
        if (
          applying &&
          !component &&
          original.value === null &&
          (original.revision !== null || value === null)
        )
          throw new ApiError(
            "bad_request",
            value === null
              ? "Only an existing element can be removed."
              : "Use a fresh ID for a new element.",
          );
        native.elements[id] = {
          value: DesignLabelSchema.nullable().parse(value),
          revision,
        };
      }
    } else {
      Object.assign(fields, { [field]: { value, revision } });
    }
    return { field, revision, value: original.value };
  });
  if (native) {
    // A deleted board keeps its file so undo can restore it; a missing file never commits.
    const htmlIssue = validateDesignHtmlArtboards(native, {
      allowOrphans: true,
    });
    if (htmlIssue) {
      if (!applying) throw conflict(current, ["layout"], htmlIssue);
      throw new ApiError(
        "bad_request",
        `Artboard ${htmlIssue.src} has no file.`,
        htmlIssue,
      );
    }
    const htmlTotal = designHtmlBlobBytes(native.html?.value);
    if (htmlTotal > DESIGN_HTML_TOTAL_MAX_BYTES) {
      if (!applying)
        throw conflict(
          current,
          changes.map(({ field }) => field).filter(isHtmlField),
        );
      throw new ApiError("too_large", "HTML Artboard files are too large.", {
        reason: "design_html_too_large",
        total: htmlTotal,
        limit: DESIGN_HTML_TOTAL_MAX_BYTES,
      });
    }
    if (
      !htmlEnabled &&
      htmlBoardSignature(current.native) !== htmlBoardSignature(native)
    )
      throw htmlDisabled();
    validateStyleReferences(native, applying ? undefined : current);
    validateFreeSizing(native, applying ? undefined : current);
    if (applying && !component && current.native) {
      const markers = (source: NonNullable<DesignSource["native"]>) =>
        source.layout.value
          .flatMap(({ boards }) =>
            boards.flatMap(({ elements }) =>
              elements
                .filter(({ kind }) => kind === "instance")
                .map(({ id }) => id),
            ),
          )
          .sort();
      if (
        JSON.stringify(markers(current.native)) !==
        JSON.stringify(markers(native))
      )
        throw new ApiError(
          "bad_request",
          "Use a component operation to add or remove instance markers.",
          {
            reason: "design_component_marker_write",
            field: "layout",
          },
        );
      const projected = projectDesignComponents(current.native);
      for (const { field } of changes) {
        if (!field.startsWith("element.") && !field.startsWith("appearance."))
          continue;
        const id = elementId(field);
        if (
          projected.layer(id)?.lineage ||
          (current.native.elements[id]?.value === null &&
            field.startsWith("appearance."))
        )
          throw new ApiError(
            "bad_request",
            "Use a component operation to edit an instance or definition.",
            { field },
          );
      }
    }
    try {
      if (applying && current.native)
        validateDesignComponentTransition(
          current.native,
          native,
          component?.representationChanges,
        );
      else projectDesignComponents(native);
    } catch (error) {
      if (!(error instanceof DesignComponentError)) throw error;
      const details = {
        reason: error.reason,
        target: error.target,
        axis: error.axis,
        ...error.counts,
      };
      if (!applying) {
        const dependencies: Field[] = ["layout", "styles", "components"];
        if (current.native?.appearance?.[error.target])
          dependencies.push(designAppearanceField(error.target));
        throw conflict(
          current,
          [...changes.map(({ field }) => field), ...dependencies],
          details,
        );
      }
      throw new ApiError("bad_request", error.message, details);
    }
  }
  return {
    next: DesignSourceSchema.parse({
      renderer: current.renderer,
      fields,
      native,
    }),
    inverse,
  };
}

function componentTargets(op: DesignComponentOp) {
  return {
    ...("instanceId" in op && { instanceId: op.instanceId }),
    ...("definitionId" in op && { definitionId: op.definitionId }),
    ...("instanceIds" in op && { instanceIds: op.instanceIds }),
    ...("rootLayerId" in op && { rootLayerId: op.rootLayerId }),
    ...(op.kind === "editMeasuredGeometry" && {
      boardId: op.boardId,
      rootIds: op.edit.rootIds,
    }),
  };
}

/** Turn html.<slug> bodies and patches into content-addressed file refs; blobs collect the new bytes. */
async function resolveHtmlChanges(
  env: Env,
  authority: NonNullable<Parameters<typeof readNativeHtmlBody>[1]>,
  current: DesignSource & { version: number },
  changes: Change[],
  blobs: Record<string, string>,
): Promise<Change[]> {
  if (!current.native)
    throw new ApiError("bad_request", "This Design uses the sample layout.");
  // Check against the layout this request leaves behind, so a board it removes takes no write.
  const layoutChange = changes.filter(({ field }) => field === "layout").at(-1);
  const nextLayout = layoutChange
    ? DesignLayoutSchema.safeParse(layoutChange.value)
    : undefined;
  const boards = new Set(
    (nextLayout?.success
      ? nextLayout.data
      : current.native.layout.value
    ).flatMap(({ boards }) =>
      boards.flatMap(({ kind, src }) =>
        kind === "html" && src !== undefined ? [src] : [],
      ),
    ),
  );
  const out: Change[] = [];
  for (const change of changes) {
    const { field, value } = change;
    if (!isHtmlField(field)) {
      out.push(change);
      continue;
    }
    const src = designHtmlSrcOf(field);
    if (!boards.has(src) || current.native.html?.value?.[src] === undefined)
      throw new ApiError("bad_request", `Artboard ${src} has no file.`, {
        reason: "design_html_src_missing",
        src,
      });
    const patchValue = DesignHtmlPatchValueSchema.safeParse(value);
    let body: string;
    if (typeof value === "string") body = value;
    else if (patchValue.success) {
      const outcome = applyHtmlInlinePatches(
        await readNativeHtmlBody(env, authority, src),
        patchValue.data.patches,
      );
      if (!outcome.ok) {
        if (outcome.reason === "before_text_mismatch")
          throw conflict(current, [field], {
            reason: "design_html_patch_conflict",
            patchIndex: outcome.patchIndex,
            actualText: outcome.actualText,
          });
        throw new ApiError("bad_request", outcome.message, {
          reason: "design_html_patch_refused",
          code: outcome.code,
          patchIndex: outcome.patchIndex,
        });
      }
      body = outcome.content;
    } else throw new ApiError("bad_request", `Invalid value for ${field}.`);
    const bytes = new TextEncoder().encode(body).length;
    if (bytes === 0)
      throw new ApiError(
        "bad_request",
        "An HTML Artboard file cannot be empty.",
        {
          reason: "design_html_empty",
          field,
        },
      );
    if (bytes > DESIGN_HTML_ARTBOARD_MAX_BYTES)
      throw new ApiError("too_large", "The HTML Artboard edit is too large.", {
        reason: "design_html_too_large",
        field,
        bytes,
        limit: DESIGN_HTML_ARTBOARD_MAX_BYTES,
      });
    const stored = await storeDesignHtmlFiles({ [src]: body });
    Object.assign(blobs, stored.blobs);
    out.push({ ...change, value: stored.refs[src] as DesignHtmlFileRef });
  }
  return out;
}

export async function commitDesign(
  env: Env,
  who: RequestCaller,
  id: string,
  command: Apply | Undo,
  agent: AgentAttr | null,
  ctx?: Ctx,
  options?: { exactBase: boolean; assistantUndoId?: string },
) {
  await requireDesignEnabled(env, who, ctx);
  const htmlEnabled = await isDesignHtmlArtboardsEnabled(env, who, ctx);
  const applying = "baseVersion" in command;
  const approval = options?.assistantUndoId;
  if (Boolean(approval) !== Boolean(agent?.hosted && !applying))
    throw new ApiError("not_found", "Not found");
  const op = "componentOp" in command ? command.componentOp : undefined;
  if ("changes" in command)
    command = { ...command, changes: normalize(command.changes) };
  const normalized = "changes" in command ? command.changes : null;
  const readState = async () =>
    nativeCommandState(
      env,
      await authorizePage(env, who, id, "publish"),
      agent,
      command,
    );
  // Never claim an existing command receipt as this approval's result.
  const replay = async () => (approval ? null : (await readState()).receipt);
  const result = (version: number) => ({
    id,
    version,
    format: "design" as const,
    url: appOrigin(env) + viewerPath(id, version),
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await readState();
    if (state.receipt && approval) throw new ApiError("not_found", "Not found");
    if (state.receipt) return state.receipt;
    if (!state.current || !state.base || !state.authority)
      throw new Error("native command state missing");
    const current = state.current;
    // A hosted preview describes one version. A retry may never rebase
    // the preview, even if a concurrent edit touched a disjoint field.
    if (
      options?.exactBase &&
      "baseVersion" in command &&
      current.version !== command.baseVersion
    )
      throw conflict(current, []);
    let changes: Change[];
    let dependencies: Guard[] = [];
    let component: ReturnType<typeof compileDesignComponent> | undefined;
    if (applying) {
      const base = state.base;
      if (op) {
        if (!base.native || !current.native)
          throw new ApiError(
            "bad_request",
            "This Design uses the sample layout.",
          );
        const expected: Guard[] = [
          { field: "components", revision: op.componentsRevision },
        ];
        if ("layoutRevision" in op)
          expected.push({ field: "layout", revision: op.layoutRevision });
        if (op.kind === "updateDefinition" && op.measured)
          expected.push({
            field: "layout",
            revision: op.measured.layoutRevision,
          });
        for (const field of componentDependencies(base.native, op))
          if (!expected.some((guard) => guard.field === field))
            expected.push({ field, revision: readField(base, field).revision });
        const stale = expected.filter(
          ({ field, revision }) =>
            readField(base, field).revision !== revision ||
            readField(current, field).revision !== revision,
        );
        if (stale.length) {
          const duplicate = await replay();
          if (duplicate) return duplicate;
          throw conflict(
            current,
            stale.map(({ field }) => field),
            componentTargets(op),
          );
        }
        component = compileDesignComponent(current.native, op);
        changes = [...component.writes].map(([field, value]) => ({
          field,
          value,
          revision: readField(base, field).revision,
        }));
        dependencies = expected;
      } else {
        changes = normalized ?? [];
        if (!htmlEnabled && changes.some(({ field }) => isHtmlField(field)))
          throw htmlDisabled();
        const invalid = changes.filter(
          ({ field, revision }) => readField(base, field).revision !== revision,
        );
        if (invalid.length)
          throw conflict(
            current,
            invalid.map(({ field }) => field),
          );
      }
    } else if ("version" in command) {
      const prior = state.prior;
      if (!prior || command.version === 1)
        throw new ApiError(
          "not_found",
          "No Design change by this author at that version.",
        );
      const receipt = JSON.parse(prior.inverse) as Change[] | InverseEnvelope;
      if (!Array.isArray(receipt) && receipt.schemaVersion !== 1)
        throw new ApiError("bad_request", "Unsupported Design undo receipt.");
      changes = Array.isArray(receipt) ? receipt : receipt.changes;
      dependencies = Array.isArray(receipt) ? [] : receipt.guards;
      if (!htmlEnabled && changes.some(({ field }) => isHtmlField(field)))
        throw htmlDisabled();
    } else {
      throw new ApiError("bad_request", "Missing Design changes.");
    }
    const startingVersion =
      "baseVersion" in command ? command.baseVersion : command.version;
    // A full restore can repeat field revisions. Treat it as a new baseline
    // for pending commands.
    // After v1, only full restore has no receipt in the Design history.
    const restored = state.restored;
    const checks = [...changes, ...dependencies];
    const stale = restored
      ? checks
      : checks.filter(
          ({ field, revision }) =>
            readField(current, field).revision !== revision,
        );
    const removedWithAppearance = new Set<Field>();
    if (!applying) {
      // An older creation receipt may predate appearance fields. Undo must
      // still protect an appearance added after that element was created.
      const affected = new Set(changes.map(({ field }) => field));
      for (const { field, value } of changes) {
        if (!field.startsWith("element.") || value !== null) continue;
        const id = elementId(field);
        const appearance = designAppearanceField(id);
        if (
          current.native?.appearance?.[id]?.value &&
          !affected.has(appearance)
        )
          removedWithAppearance.add(appearance);
      }
    }
    if (stale.length || removedWithAppearance.size) {
      // The same request may have committed between the receipt and head reads.
      const duplicate = await replay();
      if (duplicate) return duplicate;
      throw conflict(
        current,
        [...stale.map(({ field }) => field), ...removedWithAppearance],
        op && componentTargets(op),
      );
    }
    if (component && !changes.length) {
      throw new ApiError(
        "bad_request",
        "The component operation has no changes.",
        {
          reason: "design_no_changes",
        },
      );
    }
    const htmlBlobs: Record<string, string> = {};
    if (applying && changes.some(({ field }) => isHtmlField(field))) {
      if (!htmlEnabled) throw htmlDisabled();
      changes = await resolveHtmlChanges(
        env,
        state.authority,
        current,
        changes,
        htmlBlobs,
      );
    }
    const { next, inverse } = applyChanges(
      current,
      changes,
      applying,
      htmlEnabled,
      component,
    );
    const guardFields = new Set<Field>(
      component?.guards ?? dependencies.map(({ field }) => field),
    );
    for (const { field } of inverse) guardFields.delete(field);
    const guards = [...guardFields].map((field) => ({
      field,
      revision: readField(next, field).revision,
    }));
    const receiptInverse: Change[] | InverseEnvelope =
      component ||
      dependencies.length ||
      changes.some(({ field }) => field === "components")
        ? { schemaVersion: 1, changes: inverse, guards }
        : inverse;
    try {
      const published = await commitNativeVersion(
        env,
        state.authority,
        {
          source: next,
          inverse: JSON.stringify(receiptInverse),
          htmlBlobs,
          assistantUndoId: approval,
        },
        ctx,
      );
      return result(published.version);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (approval) throw e;
      if (e.code !== "version_conflict") {
        // Materialization may see the winning retry's upload as consumed.
        const duplicate = await replay();
        if (duplicate) return duplicate;
        throw e;
      }
    }
  }
  const previous = await replay();
  if (previous) return previous;
  throw conflict(await inspectDesign(env, who, id), []);
}

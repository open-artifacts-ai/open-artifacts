import {
  DESIGN_FIELDS,
  DESIGN_SOURCE,
  DesignAppearanceSchema,
  type DesignApplySchema,
  DesignComponentError,
  type DesignComponentOp,
  type DesignComponents,
  DesignComponentsSchema,
  type DesignCreateSchema,
  DesignElementIdSchema,
  DesignImagePathSchema,
  DesignLabelSchema,
  DesignLayoutSchema,
  type DesignSource,
  DesignSourceSchema,
  DesignStylesSchema,
  type DesignUndoSchema,
  designAppearanceField,
  designFreeSizingIssue,
  digestId,
  type Member,
  projectDesignComponents,
  resolveDesignAppearance,
  validateDesignComponentTransition,
  viewerPath,
} from "@oa/shared";
import type { z } from "zod";
import { authorize, type Caller, callerOf } from "../auth/authz.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { decodeBase64 } from "../util/base64.js";
import { type AgentAttr, viaKey } from "./agent-usage.js";
import { publish, readVersionFile } from "./artifacts.js";
import {
  canonicalDesignJson,
  compileDesignComponent,
  componentDependencies,
} from "./design-components.js";
import { validateDesignImage } from "./design-image.js";
import { initialDesign, renderDesign } from "./design-render.js";
import { type ManifestEntry, planDesignFiles } from "./manifest.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;
type Apply = z.infer<typeof DesignApplySchema>;
type Undo = z.infer<typeof DesignUndoSchema>;
type PublicChange = Extract<Apply, { changes: unknown }>["changes"][number];
type Field = PublicChange["field"] | "components";
type Change = {
  field: Field;
  revision: string | null;
  value: PublicChange["value"] | DesignComponents;
  merge?: true;
};
type Guard = Pick<Change, "field" | "revision">;
type InverseEnvelope = { schemaVersion: 1; changes: Change[]; guards: Guard[] };
type Receipt = { version: number; fingerprint: string; inverse: string };

function* authoredImages(
  native: DesignSource["native"],
): Generator<[string, string]> {
  for (const [id, { value }] of Object.entries(native?.appearance ?? {})) {
    if (value?.image) yield [designAppearanceField(id), value.image];
  }
  for (const [id, { nodes }] of Object.entries(
    native?.components?.value?.definitions ?? {},
  )) {
    for (const { id: nodeId, appearance } of nodes) {
      if (appearance?.image)
        yield [`definition.${id}.${nodeId}`, appearance.image];
    }
  }
}

async function authoredPlan(
  env: Env,
  id: string,
  source: DesignSource,
  current: DesignSource & { version: number },
  uploads?: Apply["uploads"],
  undoBase?: number,
  operation?: DesignComponentOp["kind"],
) {
  const plan = planDesignFiles(DESIGN_SOURCE, renderDesign(source));
  const paths = new Set<string>();
  const seenInline = new Set<string>();
  const previous = new Map(authoredImages(current.native));
  const priorInline = new Set(previous.values());
  const carriesInline =
    operation === "createFromSelection" ||
    operation === "duplicateDefinition" ||
    operation === "detachInstances";
  for (const [field, image] of authoredImages(source.native)) {
    const path = DesignImagePathSchema.safeParse(image);
    if (path.success) {
      paths.add(path.data);
      continue;
    }
    if (undoBase !== undefined || previous.get(field) === image) continue;
    // Conversions can move previously verified legacy bytes to another authored origin.
    if (carriesInline && priorInline.has(image)) continue;
    if (field.startsWith("definition."))
      throw new ApiError(
        "bad_request",
        "Upload new definition images before saving.",
        { field },
      );
    if (seenInline.has(image)) continue;
    const comma = image.indexOf(",");
    const bytes = decodeBase64(image.slice(comma + 1));
    await validateDesignImage(
      bytes ?? new Uint8Array(),
      bytes?.length ?? 0,
      image.slice(5, image.indexOf(";")),
      field,
    );
    seenInline.add(image);
  }
  for (const path of Object.keys(uploads ?? {})) {
    if (!paths.has(path))
      throw new ApiError(
        "bad_request",
        "The Design does not reference this upload.",
        { path },
      );
  }
  if (!paths.size) return plan;
  const head = current.version;
  const versions =
    undoBase === undefined || undoBase === head ? [head] : [undoBase, head];
  const manifests = await env.DB.prepare(
    "select manifest from versions where artifact_id = ? and version in (select value from json_each(?)) and native_design = 1 and format = 'html'",
  )
    .bind(id, JSON.stringify(versions))
    .all<{ manifest: string }>();
  const kept = new Map<string, ManifestEntry>();
  for (const { manifest } of manifests.results) {
    for (const file of JSON.parse(manifest) as ManifestEntry[]) {
      if (paths.has(file.path)) kept.set(file.path, file);
    }
  }
  for (const path of paths) {
    const uploadId = uploads?.[path];
    const keep = kept.get(path);
    if (!uploadId && !keep)
      throw new ApiError(
        "bad_request",
        "Upload the Design image before saving it.",
        { path },
      );
    if (uploadId) plan.files.push({ path, source: { uploadId } });
    else if (keep) plan.files.push({ path, source: { keep } });
  }
  return plan;
}

const missing = () => new ApiError("not_found", "Design version not found.");
const digest = async (value: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

const actorOf = (user: Member, agent: AgentAttr | null) =>
  digest(JSON.stringify([user.id, agent?.via ? viaKey(agent.via) : null]));

export async function createDesign(
  env: Env,
  user: Member,
  input: z.infer<typeof DesignCreateSchema>,
  agent: AgentAttr | null,
  ctx?: Ctx,
) {
  const { requestId, title, spaceId, template, pages, styles } = input;
  const actor = await actorOf(user, agent);
  const id = digestId(
    await digest(JSON.stringify(["design-create", actor, requestId])),
  );
  const fingerprint = await digest(
    JSON.stringify([
      "create",
      title,
      spaceId ?? user.id,
      ...(template === "blank" ? ["blank"] : []),
      ...(pages === undefined ? [] : [pages]),
      ...(styles === undefined ? [] : [{ styles }]),
    ]),
  );
  const replay = async () => {
    const receipt = await env.DB.prepare(
      "select version, fingerprint from design_requests where artifact_id = ? and actor = ? and request_id = ?",
    )
      .bind(id, actor, requestId)
      .first<Receipt>();
    if (!receipt) return null;
    const { artifact } = await authorize(env, callerOf(user), id, "view");
    if (artifact.nativeDesign !== 1 || receipt.fingerprint !== fingerprint)
      throw new ApiError(
        "conflict",
        "This requestId already belongs to a different Design command.",
      );
    return {
      id,
      version: receipt.version,
      format: "design" as const,
      url: appOrigin(env) + viewerPath(id),
    };
  };
  const previous = await replay();
  if (previous) return previous;
  if (styles && pages === undefined)
    throw new ApiError(
      "bad_request",
      "Pass pages when creating a Design with shared styles.",
    );
  const source = initialDesign(pages === undefined ? template : "blank");
  if (pages !== undefined) {
    if (template === "sample")
      throw new ApiError("bad_request", "Use pages with a blank Design.");
    const elements: NonNullable<DesignSource["native"]>["elements"] = {};
    const appearance: NonNullable<DesignSource["native"]>["appearance"] = {};
    const layout = pages.map((page) => ({
      ...page,
      boards: page.boards.map((board) => ({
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
      })),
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
    };
    validateStyleReferences(source.native);
    validateFreeSizing(source.native);
  }
  try {
    return await publish(
      env,
      user,
      {
        title,
        spaceId,
        format: "design",
        entry: DESIGN_SOURCE,
      },
      agent,
      ctx,
      "create",
      {
        design: {
          creationId: id,
          plan: planDesignFiles(DESIGN_SOURCE, renderDesign(source)),
          receipt: { actor, requestId, fingerprint, inverse: "[]" },
        },
      },
    );
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "conflict") throw e;
    const concurrent = await replay();
    if (concurrent) return concurrent;
    throw e;
  }
}

export async function inspectDesign(
  env: Env,
  caller: Caller,
  id: string,
  version?: number,
) {
  const { artifact } = await authorize(env, caller, id, "version.file");
  if (artifact.nativeDesign !== 1)
    throw new ApiError(
      "bad_request",
      "This artifact has no Design properties.",
    );
  const v = version ?? artifact.currentVersion;
  const info = await env.DB.prepare(
    "select 1 from versions where artifact_id = ? and version = ? and native_design = 1 and format = 'html'",
  )
    .bind(id, v)
    .first();
  if (!info) throw missing();
  const { body } = await readVersionFile(env, caller, id, v, DESIGN_SOURCE);
  const source = DesignSourceSchema.parse(await body.json());
  return { ...source, version: v };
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
  return source.fields[field as keyof typeof DESIGN_FIELDS];
}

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
  component?: ReturnType<typeof compileDesignComponent>,
) {
  const fields = { ...current.fields };
  const native = current.native && {
    ...current.native,
    elements: { ...current.native.elements },
    appearance: current.native.appearance && { ...current.native.appearance },
  };
  const inverse = changes.map(({ field, value, merge }) => {
    const revision = crypto.randomUUID();
    const original = readField(current, field);
    if (
      field === "layout" ||
      field === "styles" ||
      field === "components" ||
      field.startsWith("element.") ||
      field.startsWith("appearance.")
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

export async function commitDesign(
  env: Env,
  user: Member,
  id: string,
  command: Apply | Undo,
  agent: AgentAttr | null,
  ctx?: Ctx,
) {
  const caller = callerOf(user);
  await authorize(env, caller, id, "publish");
  const actor = await actorOf(user, agent);
  const applying = "baseVersion" in command;
  const op = "componentOp" in command ? command.componentOp : undefined;
  const normalized = "changes" in command ? normalize(command.changes) : null;
  const fingerprint = await digest(
    JSON.stringify(
      applying
        ? [
            "apply",
            command.baseVersion,
            op ? ["componentOp", canonicalDesignJson(op)] : normalized,
            ...(command.uploads && Object.keys(command.uploads).length
              ? [
                  Object.entries(command.uploads).sort(([a], [b]) =>
                    a.localeCompare(b),
                  ),
                ]
              : []),
          ]
        : ["undo", command.version],
    ),
  );
  const result = (version: number) => ({
    id,
    version,
    format: "design" as const,
    url: appOrigin(env) + viewerPath(id, version),
  });
  const replay = async () => {
    const receipt = await env.DB.prepare(
      "select version, fingerprint from design_requests where artifact_id = ? and actor = ? and request_id = ?",
    )
      .bind(id, actor, command.requestId)
      .first<Receipt>();
    if (!receipt) return null;
    if (receipt.fingerprint !== fingerprint)
      throw new ApiError(
        "conflict",
        "This requestId already belongs to a different Design command.",
      );
    return result(receipt.version);
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    await authorize(env, caller, id, "publish");
    const previous = await replay();
    if (previous) return previous;
    const current = await inspectDesign(env, caller, id);
    let changes: Change[];
    let dependencies: Guard[] = [];
    let component: ReturnType<typeof compileDesignComponent> | undefined;
    if (applying) {
      const base =
        command.baseVersion === current.version
          ? current
          : await inspectDesign(env, caller, id, command.baseVersion);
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
      const prior = await env.DB.prepare(
        "select inverse from design_requests where artifact_id = ? and actor = ? and version = ?",
      )
        .bind(id, actor, command.version)
        .first<Receipt>();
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
    } else {
      throw new ApiError("bad_request", "Missing Design changes.");
    }
    const startingVersion =
      "baseVersion" in command ? command.baseVersion : command.version;
    // A full restore can repeat field revisions. Treat it as a new baseline
    // for pending commands.
    // After v1, only full restore has no receipt in the Design history.
    const restored =
      startingVersion < current.version &&
      (await env.DB.prepare(
        `select 1 from versions v where v.artifact_id = ?
       and v.version > ? and v.version <= ?
       and not exists (select 1 from design_requests r where r.artifact_id = v.artifact_id and r.version = v.version)
       limit 1`,
      )
        .bind(id, startingVersion, current.version)
        .first());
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
    const { next, inverse } = applyChanges(
      current,
      changes,
      applying,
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
      const published = await publish(
        env,
        user,
        {
          id,
          entry: DESIGN_SOURCE,
          format: "design",
          expectedVersion: current.version,
          message: applying
            ? "Updated design properties"
            : `Undid design changes from v${command.version}`,
        },
        agent,
        ctx,
        "version",
        {
          design: {
            plan: await authoredPlan(
              env,
              id,
              next,
              current,
              applying ? command.uploads : undefined,
              applying ? undefined : command.version - 1,
              op?.kind,
            ),
            receipt: {
              actor,
              requestId: command.requestId,
              fingerprint,
              inverse: JSON.stringify(receiptInverse),
            },
          },
        },
      );
      return result(published.version);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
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
  throw conflict(await inspectDesign(env, caller, id), []);
}

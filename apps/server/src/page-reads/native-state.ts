import { renderDesign } from "@oa/render/design";
import {
  DESIGN_SOURCE,
  type DesignApplySchema,
  type DesignComponentOp,
  type DesignCreateSchema,
  DesignImagePathSchema,
  type DesignSource,
  DesignSourceSchema,
  type DesignUndoSchema,
  designAppearanceField,
  designHtmlBlobs,
  designHtmlInlineBytes,
  digestId,
  type Member,
  viewerPath,
} from "@oa/shared";
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { type AgentAttr, viaKey } from "../services/agent-usage.js";
import { canonicalDesignJson } from "../services/design-components.js";
import { validateDesignImage } from "../services/design-image.js";
import { type ManifestEntry, planDesignFiles } from "../services/manifest.js";
import { decodeBase64 } from "../util/base64.js";
import { utf8Encoder } from "../util/text.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { capsActionSql, capsInputsSql, capsStaticOf } from "./caps.js";
import { pageDb } from "./db.js";
import { callerNow, callerShareOn, sameUserSql } from "./guard.js";
import {
  authorizePage,
  callerOfProof,
  type PageProof,
  pageOf,
} from "./proof.js";
import { publishNative } from "./version-writes.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;
type Apply = z.infer<typeof DesignApplySchema>;
type Undo = z.infer<typeof DesignUndoSchema>;
type Receipt = { version: number; fingerprint: string; inverse: string };
type Action =
  | "publish"
  | "restore"
  | "version.file"
  | "view"
  | "versions"
  | "copy";
declare const nativeAuthority: unique symbol;
export type NativeAuthority = { readonly [nativeAuthority]: true };
type Authority = {
  who: RequestCaller;
  agent: AgentAttr | null;
  id: string;
  actor: string;
  requestId: string;
  fingerprint: string;
  proof?: PageProof<"publish">;
  create?: z.infer<typeof DesignCreateSchema>;
  command?: Apply | Undo;
  current?: DesignSource & { version: number };
};
const authorities = new WeakMap<NativeAuthority, Authority>();
const mint = (value: Authority): NativeAuthority => {
  const a = Object.freeze({}) as NativeAuthority;
  authorities.set(a, value);
  return a;
};
const missing = () => new ApiError("not_found", "Design version not found.");
const result = (env: Env, id: string, version: number) => ({
  id,
  version,
  format: "design" as const,
  url: appOrigin(env) + viewerPath(id, version),
});

/** Private: exact page + action + current caller policy in the row statement. */
export async function nativePredicate<A extends Action>(
  env: Env,
  proof: PageProof<A>,
  action: A,
) {
  return pagePredicate(
    env,
    proof,
    action,
    action !== "versions" && action !== "copy",
  );
}

/** Use the same live policy predicate on ordinary Assistant revisions.
 * The allocation statement already pins the ordinary format. */
export function ordinaryPublishPredicate(
  env: Env,
  proof: PageProof<"publish">,
) {
  return pagePredicate(env, proof, "publish", false);
}

async function pagePredicate<A extends Action>(
  env: Env,
  proof: PageProof<A>,
  action: A,
  requireNative: boolean,
) {
  const id = pageOf(proof, action);
  const fresh = await callerNow(env, callerOfProof(proof, action));
  if (!fresh) throw missing();
  const q = pageDb(env)
    .select({ ok: sql`1` })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(fresh))
    .where(
      and(
        eq(artifacts.id, id),
        requireNative ? eq(artifacts.nativeDesign, 1) : undefined,
        capsActionSql(action, capsStaticOf(fresh), capsInputsSql(fresh)),
        sameUserSql(fresh),
      ),
    )
    .toSQL();
  return { sql: `exists (${q.sql})`, params: q.params, caller: fresh };
}

export async function nativeSnapshot(
  env: Env,
  proof: PageProof<"version.file">,
  version?: number,
) {
  const id = pageOf(proof, "version.file");
  if (proof.artifact.nativeDesign !== 1)
    throw new ApiError(
      "bad_request",
      "This artifact has no Design properties.",
    );
  const guard = await nativePredicate(env, proof, "version.file");
  const row =
    await env.DB.prepare(`select v.version,v.manifest from artifacts a join versions v on v.artifact_id=a.id and v.version=coalesce(?,a.current_version)
 where a.id=? and a.native_design=1 and v.native_design=1 and v.format='html' and ${guard.sql}`)
      .bind(version ?? null, id, ...guard.params)
      .first<{ version: number; manifest: string }>();
  if (!row) throw missing();
  const file = (JSON.parse(row.manifest) as ManifestEntry[]).find(
    (f) => f.path === DESIGN_SOURCE,
  );
  if (!file) throw missing();
  const object = await env.FILES.get(file.key);
  if (!object) throw missing();
  const source = DesignSourceSchema.parse(await object.json());
  // Fresh immutable keys are selected by a guarded manifest. Legacy mutable
  // storage is still rechecked after fetch; no body leaves this module.
  const check = await nativePredicate(env, proof, "version.file");
  if (
    !(await env.DB.prepare(`select 1 where ${check.sql}`)
      .bind(...check.params)
      .first())
  )
    throw missing();
  return { ...source, version: row.version };
}
const digest = async (value: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

const actorOf = (user: Member, agent: AgentAttr | null) =>
  digest(JSON.stringify([user.id, agent?.via ? viaKey(agent.via) : null]));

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
  proof?: PageProof<"publish">,
  htmlBlobs?: Record<string, string>,
) {
  const plan = planDesignFiles(
    DESIGN_SOURCE,
    { ...renderDesign(source), ...htmlBlobs },
    0,
    designHtmlInlineBytes(source.native?.html?.value),
    Object.values(htmlBlobs ?? {}).reduce(
      (sum, html) => sum + utf8Encoder.encode(html).length,
      0,
    ),
  );
  const paths = new Set<string>();
  // Every referenced HTML file rides along, including a deleted board's so undo can bring it back.
  const htmlPaths = new Set(designHtmlBlobs(source.native?.html?.value).keys());
  for (const path of htmlPaths) paths.add(path);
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
    if (!paths.has(path) || htmlPaths.has(path))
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
  if (!proof) throw new Error("native plan needs publish proof");
  const access = await nativePredicate(env, proof, "publish");
  const manifests = await env.DB.prepare(
    `select manifest from versions where artifact_id = ? and version in (select value from json_each(?)) and native_design = 1 and format = 'html' and ${access.sql}`,
  )
    .bind(id, JSON.stringify(versions), ...access.params)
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
    if (htmlPaths.has(path)) {
      // A body written with this commit is inline in the plan already.
      if (htmlBlobs?.[path] !== undefined) continue;
      const sha = path.slice("design/artboards/".length, -".html".length);
      if (!keep || (keep.digest !== undefined && keep.digest !== sha))
        throw new ApiError(
          "bad_request",
          "An HTML Artboard file is missing from this Design.",
          { path, reason: "design_html_file_missing" },
        );
      plan.files.push({ path, source: { keep } });
      continue;
    }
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

export async function nativeCreateState(
  env: Env,
  who: RequestCaller,
  agent: AgentAttr | null,
  input: z.infer<typeof DesignCreateSchema>,
) {
  requestCallerOf(who);
  if (who.kind !== "user") throw missing();
  const actor = await actorOf(who.user, agent);
  const { requestId, title, spaceId, template, pages, styles, files, html } =
    input;
  const id = digestId(
    await digest(JSON.stringify(["design-create", actor, requestId])),
  );
  const fingerprint = await digest(
    JSON.stringify([
      "create",
      title,
      spaceId ?? who.user.id,
      // Keep old request fingerprints byte-identical without filing inputs.
      ...(input.folderId === undefined ? [] : [{ folderId: input.folderId }]),
      ...(input.folderPath === undefined
        ? []
        : [{ folderPath: input.folderPath }]),
      ...(input.autoFile === undefined ? [] : [{ autoFile: input.autoFile }]),
      ...(template === "blank" ? ["blank"] : []),
      ...(pages === undefined ? [] : [pages]),
      ...(styles === undefined ? [] : [{ styles }]),
      ...(files === undefined ? [] : [{ files }]),
      ...(html === undefined ? [] : [{ html }]),
    ]),
  );
  const row = await env.DB.prepare(
    "select version,fingerprint from design_requests where artifact_id=? and actor=? and request_id=?",
  )
    .bind(id, actor, requestId)
    .first<Receipt>();
  let receipt = null;
  if (row) {
    const proof = await authorizePage(env, who, id, "view");
    const guard = await nativePredicate(env, proof, "view");
    const kept = await env.DB.prepare(
      `select version,fingerprint from design_requests where artifact_id=? and actor=? and request_id=? and ${guard.sql}`,
    )
      .bind(id, actor, requestId, ...guard.params)
      .first<Receipt>();
    if (!kept) throw missing();
    if (proof.artifact.nativeDesign !== 1 || kept.fingerprint !== fingerprint)
      throw new ApiError(
        "conflict",
        "This requestId already belongs to a different Design command.",
      );
    receipt = {
      ...result(env, id, kept.version),
      url: appOrigin(env) + viewerPath(id),
    };
  }
  return {
    id,
    receipt,
    authority: mint({
      who,
      agent,
      id,
      actor,
      requestId,
      fingerprint,
      create: input,
    }),
  };
}

export async function nativeCommandState(
  env: Env,
  proof: PageProof<"publish">,
  agent: AgentAttr | null,
  command: Apply | Undo,
) {
  const id = pageOf(proof, "publish");
  const who = callerOfProof(proof, "publish");
  if (who.kind !== "user") throw missing();
  const actor = await actorOf(who.user, agent);
  const applying = "baseVersion" in command;
  const op = "componentOp" in command ? command.componentOp : undefined;
  const fingerprint = await digest(
    JSON.stringify(
      applying
        ? [
            "apply",
            command.baseVersion,
            op
              ? ["componentOp", canonicalDesignJson(op)]
              : "changes" in command
                ? command.changes
                : null,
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
  const guard = await nativePredicate(env, proof, "publish");
  const receipt = await env.DB.prepare(
    `select version,fingerprint from design_requests where artifact_id=? and actor=? and request_id=? and ${guard.sql}`,
  )
    .bind(id, actor, command.requestId, ...guard.params)
    .first<Receipt>();
  if (receipt && receipt.fingerprint !== fingerprint)
    throw new ApiError(
      "conflict",
      "This requestId already belongs to a different Design command.",
    );
  if (receipt)
    return {
      receipt: result(env, id, receipt.version),
      current: null,
      base: null,
      prior: null,
      restored: false,
      authority: null,
    };
  const readProof = await authorizePage(env, who, id, "version.file");
  const current = await nativeSnapshot(env, readProof);
  const starting = applying ? command.baseVersion : command.version;
  const base =
    applying && starting !== current.version
      ? await nativeSnapshot(env, readProof, starting)
      : current;
  const prior = !applying
    ? await env.DB.prepare(
        `select inverse from design_requests where artifact_id=? and actor=? and version=? and ${guard.sql}`,
      )
        .bind(id, actor, starting, ...guard.params)
        .first<Receipt>()
    : null;
  const restored =
    starting < current.version &&
    !!(await env.DB.prepare(
      `select 1 from versions v where v.artifact_id=? and v.version>? and v.version<=? and not exists(select 1 from design_requests r where r.artifact_id=v.artifact_id and r.version=v.version) and ${guard.sql} limit 1`,
    )
      .bind(id, starting, current.version, ...guard.params)
      .first());
  return {
    receipt: null,
    current,
    base,
    prior,
    restored,
    authority: mint({
      who,
      agent,
      id,
      actor,
      requestId: command.requestId,
      fingerprint,
      proof,
      command,
      current,
    }),
  };
}

/** Fixed native operation. Owns materialization, submission and outcome cleanup. */
export async function commitNativeVersion(
  env: Env,
  authority: NativeAuthority,
  values: {
    source: DesignSource;
    inverse: string;
    assistantUndoId?: string;
    /** Content-addressed HTML files written with this commit, by served path. */
    htmlBlobs?: Record<string, string>;
  },
  ctx?: Ctx,
) {
  const state = authorities.get(authority);
  if (!state) throw new Error("no native authority");
  const {
    who,
    agent,
    id,
    actor,
    requestId,
    fingerprint,
    create,
    command,
    proof,
  } = state;
  DesignSourceSchema.parse(values.source);
  requestCallerOf(who);
  if (who.kind !== "user") throw missing();
  if (create) {
    // Assistant creates at the personal root. A project link or the
    // installation's default visibility must never add an audience.
    if (
      agent?.hosted &&
      (create.folderId !== undefined ||
        create.folderPath !== undefined ||
        create.spaceId !== undefined ||
        create.autoFile !== undefined)
    )
      throw missing();
    return publishNative(
      env,
      who.user,
      {
        title: create.title,
        ...(agent?.hosted ? { visibility: "private" as const } : {}),
        spaceId: create.spaceId,
        folderId: create.folderId,
        folderPath: create.folderPath,
        autoFile: create.autoFile,
        format: "design",
        entry: DESIGN_SOURCE,
      },
      agent,
      ctx,
      "create",
      {
        assistantCaller: agent?.hosted ? who : undefined,
        design: {
          authority,
          creationId: id,
          plan: planDesignFiles(
            DESIGN_SOURCE,
            { ...renderDesign(values.source), ...values.htmlBlobs },
            0,
            designHtmlInlineBytes(values.source.native?.html?.value),
            Object.values(values.htmlBlobs ?? {}).reduce(
              (sum, html) => sum + utf8Encoder.encode(html).length,
              0,
            ),
          ),
          receipt: { actor, requestId, fingerprint, inverse: "[]" },
        },
      },
    );
  }
  if (!proof || !command) throw new Error("native command missing");
  pageOf(proof, "publish");
  const fresh = state.current;
  if (!fresh) throw new Error("native head missing");
  const applying = "baseVersion" in command;
  return publishNative(
    env,
    who.user,
    {
      id,
      entry: DESIGN_SOURCE,
      format: "design",
      expectedVersion: fresh.version,
      message: applying
        ? "Updated design properties"
        : `Undid design changes from v${command.version}`,
    },
    agent,
    ctx,
    "version",
    {
      design: {
        authority,
        assistantUndoId: values.assistantUndoId,
        plan: await authoredPlan(
          env,
          id,
          values.source,
          fresh,
          applying ? command.uploads : undefined,
          applying ? undefined : command.version - 1,
          "componentOp" in command ? command.componentOp?.kind : undefined,
          proof,
          values.htmlBlobs,
        ),
        receipt: { actor, requestId, fingerprint, inverse: values.inverse },
      },
    },
  );
}

/**
 * The stored body of one HTML Artboard at the command's head: a legacy inline
 * string, or the content-addressed file named by the head manifest.
 */
export async function readNativeHtmlBody(
  env: Env,
  authority: NativeAuthority,
  src: string,
): Promise<string> {
  const state = authorities.get(authority);
  if (!state || !state.proof || !state.current)
    throw new Error("no native authority");
  const { proof, current, id } = state;
  const stored = current.native?.html?.value?.[src];
  const fileMissing = () =>
    new ApiError("bad_request", "An HTML Artboard file is missing.", {
      reason: "design_html_file_missing",
      path: src,
    });
  if (typeof stored === "string") return stored;
  if (!stored) throw fileMissing();
  const access = await nativePredicate(env, proof, "publish");
  const row = await env.DB.prepare(
    `select manifest from versions where artifact_id = ? and version = ? and native_design = 1 and format = 'html' and ${access.sql}`,
  )
    .bind(id, current.version, ...access.params)
    .first<{ manifest: string }>();
  const entry = row
    ? (JSON.parse(row.manifest) as ManifestEntry[]).find(
        (file) => file.path === stored.file,
      )
    : undefined;
  const sha = stored.file.slice("design/artboards/".length, -".html".length);
  if (!entry || (entry.digest !== undefined && entry.digest !== sha))
    throw fileMissing();
  const object = await env.FILES.get(entry.key);
  if (!object) throw fileMissing();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      await object.arrayBuffer(),
    );
  } catch {
    throw fileMissing();
  }
}

/** Private leaf only: validates the authority before any store/commit effect. */
export function nativeAuthorityOf(authority: NativeAuthority) {
  const state = authorities.get(authority);
  if (!state) throw new Error("no native authority");
  requestCallerOf(state.who);
  return state;
}

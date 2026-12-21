import {
  ASK_QUESTION_MAX,
  type AskAction,
  AskChangeSchema,
  type BusRoleProposal,
  IdSchema,
  INSTANCE_CONFIG_ASK_TTL_MS,
  type InstanceConfigDiff,
  InstanceConfigDiffSchema,
  InstanceConfigPatchSchema,
  LIMITS,
  type Member,
  MemoryReviewStateSchema,
  newId,
  RecordRemovalSchema,
  type RoleCard,
  SYSTEM_ASKS_FLAG,
  type SystemAsk,
  UndoLabelSchema,
  WatchChoiceSchema,
  WatchEventSchema,
  WatchReceiptSchema,
} from "@oa/shared";
import { z } from "zod";
import { accessTarget } from "../ai/access-target.js";
import { attachmentTarget } from "../ai/attachment-target.js";
import { signatureTarget } from "../ai/signature-target.js";
import { trashTarget } from "../ai/trash-target.js";
import type { LinkProposalView } from "../bus/link-proposals.js";
import type { ReachProposalView } from "../bus/reach-proposals.js";
import {
  insertSystemAsks,
  type SystemRow,
  systemRef,
  systemRows,
} from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { sha256Hex } from "../util/crypto.js";
import { getUser } from "./users.js";

export const systemAsksOn = async (env: Env, actor: Member | string) => {
  const user = typeof actor === "string" ? await getUser(env, actor) : actor;
  return (
    !!user &&
    (await runtimeFlags(env, user, undefined, { allowStale: false }))[
      SYSTEM_ASKS_FLAG
    ]
  );
};

const ref = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const base = z.strictObject({
  id: ref,
  question: z.string().min(1).max(ASK_QUESTION_MAX),
});
export const streamPayload = base.extend({
  source: z.literal("stream"),
  stream: z.string(),
  machineId: ref,
});
export const rolePayload = base.extend({
  source: z.literal("role"),
  action: z.enum(["clear", "set", "repoint"]),
});
export const reachLinkPayload = base.extend({
  source: z.enum(["reach", "link"]),
  action: z.enum(["link", "unlink", "reach"]),
});
export const heldPayload = base.extend({
  source: z.literal("held"),
  artifactId: ref,
  revision: z.string().regex(/^[a-f0-9]{32}$/),
});
export const configChangePayload = base.extend({
  source: z.literal("config"),
  section: z.string().min(1).max(40),
  operation: z.string().min(1).max(80),
  targetId: z.string().nullable(),
  patch: InstanceConfigPatchSchema,
  diff: InstanceConfigDiffSchema,
  connectorOp: z
    .strictObject({
      action: z.enum(["toggle", "disconnect", "start_oauth"]),
      connectorId: z.string().min(1).max(80).optional(),
      assistantKey: z.string().min(1).max(128).optional(),
      enabled: z.boolean().optional(),
      writePolicy: z
        .enum(["read_only", "ask_to_write", "allow_writes"])
        .optional(),
      presetId: z.string().min(1).max(80).optional(),
      name: z.string().min(1).max(80).optional(),
      serverUrl: z.string().min(1).max(2048).optional(),
      returnTo: z.string().max(2048).optional(),
    })
    .optional(),
});
export const memoryForgetPayload = base.extend({
  source: z.literal("forget"),
  noteId: IdSchema,
  version: z.int().positive(),
  folderId: IdSchema,
  title: z.string().min(1).max(500),
  scope: z.string().min(1).max(512),
  epoch: z.int().nonnegative(),
  passkey: z.boolean(),
});
export const restorePayload = base.extend({
  source: z.literal("restore"),
  pageId: IdSchema,
  currentVersion: z.int().positive(),
  sourceVersion: z.int().positive(),
  sourceAt: z.iso.datetime(),
  descriptionHash: z.string().regex(/^[a-f0-9]{64}$/),
  title: z.string().min(1).max(500),
  workspace: z.string().min(1).max(512),
  epoch: z.int().nonnegative(),
  passkey: z.boolean(),
});
export const watchPayload = base
  .extend({
    source: z.literal("watch"),
    pageId: IdSchema,
    workspace: z.string().min(1).max(512),
    epoch: z.int().nonnegative(),
    passkey: z.boolean(),
    trigger: IdSchema,
    target: z.strictObject({
      kind: z.enum(["page", "repo"]),
      source: z.string().min(1).max(256),
      title: z.string().min(1).max(500),
      taskTitle: z.string().min(1).max(500),
      thread: IdSchema,
      request: IdSchema,
      prompt: z.string().min(1).max(2000),
      name: z.enum(["follow", "unfollow"]),
      events: z.array(WatchEventSchema).max(2),
      watch: WatchReceiptSchema.nullable(),
    }),
  })
  .refine(({ target: t, trigger }) =>
    t.name === "follow"
      ? t.request === trigger && t.watch === null && t.events.length > 0
      : t.watch !== null && !t.events.length,
  );
export const accessPayload = base
  .extend({
    source: z.literal("access"),
    pageId: IdSchema,
    workspace: z.string().min(1).max(512),
    epoch: z.int().nonnegative(),
    passkey: z.boolean(),
    target: accessTarget,
  })
  .refine((p) => p.pageId !== p.target.page.id);
export const trashPayload = base
  .extend({
    source: z.literal("trash"),
    pageId: IdSchema,
    workspace: z.string().min(1).max(512),
    epoch: z.int().nonnegative(),
    passkey: z.boolean(),
    target: trashTarget,
  })
  .refine((p) => p.pageId !== p.target.id);
export const signaturePayload = base
  .extend({
    source: z.literal("signature"),
    pageId: IdSchema,
    workspace: z.string().min(1).max(512),
    epoch: z.int().nonnegative(),
    passkey: z.boolean(),
    target: signatureTarget,
    requestId: IdSchema,
  })
  .refine(
    (p) =>
      p.pageId === p.target.page.id &&
      p.id !== p.requestId &&
      (p.target.operation.name === "request_signatures" ||
        p.requestId === p.target.operation.requestId),
  );
export const attachmentPayload = base
  .extend({
    source: z.literal("attachment"),
    pageId: IdSchema,
    workspace: z.string().min(1).max(512),
    epoch: z.int().nonnegative(),
    passkey: z.boolean(),
    target: attachmentTarget,
  })
  .refine((p) => p.pageId === p.target.parent.id);
export const askChangePayload = restorePayload
  .omit({ sourceVersion: true, sourceAt: true })
  .extend({
    source: z.literal("ask_change"),
    target: AskChangeSchema,
    postedAt: z.iso.datetime(),
    placementHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  })
  .refine(
    (p) =>
      (p.target.operation.name === "withdraw_ask") ===
      (p.placementHash === null),
  );
export const recordPayload = restorePayload
  .omit({ sourceVersion: true, sourceAt: true })
  .extend({
    source: z.literal("record"),
    record: RecordRemovalSchema,
  });
export const undoPayload = restorePayload
  .omit({ sourceVersion: true, sourceAt: true })
  .extend({
    source: z.literal("undo"),
    requestId: z.uuid(),
    changeVersion: z.int().min(2),
    fields: z
      .array(UndoLabelSchema.extend({ revision: z.uuid() }))
      .min(1)
      .max(8),
  });
const payloadSchema = z.discriminatedUnion("source", [
  streamPayload,
  rolePayload,
  reachLinkPayload,
  heldPayload,
  memoryForgetPayload,
  restorePayload,
  undoPayload,
  recordPayload,
  signaturePayload,
  watchPayload,
  accessPayload,
  trashPayload,
  attachmentPayload,
  askChangePayload,
  configChangePayload,
]);
type Payload = z.infer<typeof payloadSchema>;

export function systemId(payload: Payload) {
  return `${payload.source}_${payload.id}${payload.source === "held" ? `_${payload.revision}` : ""}`;
}

const decision = {
  confirm: "confirm",
  label: "Confirm",
  cancel: "reject",
  cancelLabel: "Reject",
} as const;
const namespace = { kind: "bus_reach_link", ...decision } as const;
const options = {
  stream: {
    kind: "stream_key_mint",
    confirm: "approve",
    label: "Create key",
    cancel: "deny",
    cancelLabel: "Deny",
  },
  role: { kind: "bus_role_handover", ...decision },
  reach: namespace,
  link: namespace,
  held: {
    kind: "held_agent_request",
    confirm: "allow",
    label: "Allow",
    cancel: "not_now",
    cancelLabel: "Not now",
  },
  watch: {
    kind: "assistant_watch",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  access: {
    kind: "assistant_access",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  trash: {
    kind: "assistant_trash",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  signature: {
    kind: "assistant_signature",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  attachment: {
    kind: "assistant_attachment",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  ask_change: {
    kind: "assistant_ask_change",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  record: {
    kind: "assistant_record_delete",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  undo: {
    kind: "assistant_design_undo",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  restore: {
    kind: "assistant_version_restore",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  forget: {
    kind: "assistant_memory_forget",
    confirm: "approve_once",
    label: "Approve once",
    cancel: "cancel",
    cancelLabel: "Cancel",
  },
  config: {
    kind: "instance_config_change",
    confirm: "approve",
    label: "Approve with passkey",
    cancel: "reject",
    cancelLabel: "Reject",
  },
} as const;

function binding(
  actorId: string,
  createdAt: number,
  expiresAt: number,
  payload: Payload,
): SystemRow {
  const id = systemId(payload);
  const {
    kind,
    confirm: confirmOptionId,
    cancel: cancelOptionId,
  } = options[payload.source];
  return {
    id,
    askRef: systemRef(id),
    kind,
    actorId,
    askArtifactId: null,
    targetArtifactId:
      payload.source === "restore" ||
      payload.source === "undo" ||
      payload.source === "record" ||
      payload.source === "watch" ||
      payload.source === "access" ||
      payload.source === "trash" ||
      payload.source === "signature" ||
      payload.source === "attachment" ||
      payload.source === "ask_change"
        ? payload.pageId
        : payload.source === "held"
          ? payload.artifactId
          : payload.source === "forget"
            ? payload.noteId
            : null,
    confirmOptionId,
    cancelOptionId,
    requireUnedited: 1,
    payloadJson: JSON.stringify(payloadSchema.parse(payload)),
    status: "pending",
    resultJson: null,
    expiresAt,
    createdAt,
    decidedAt: null,
  };
}

export function streamBinding(
  actorId: string,
  r: {
    id: string;
    streamName: string;
    machineId: string;
    createdAt: number;
    expiresAt: number;
  },
) {
  return binding(actorId, r.createdAt, r.expiresAt, {
    source: "stream",
    id: r.id,
    stream: r.streamName,
    machineId: r.machineId,
    question: `Create a write-only key for stream “${r.streamName}”?`,
  });
}

export function roleBinding(
  actorId: string,
  p: BusRoleProposal | RoleCard,
  createdAt: string,
) {
  const who = p.agentName ?? "the new session";
  const question =
    p.action === "clear"
      ? `Remove role “${p.name}” in ${p.namespace}?`
      : p.action === "repoint"
        ? `Hand over “${p.name}” in ${p.namespace} from ${p.priorHolderName ?? "the current session"} to ${who}?`
        : `Give ${who} the role “${p.name}” in ${p.namespace}?`;
  return binding(actorId, Date.parse(createdAt), Date.parse(p.expiresAt), {
    source: "role",
    id: "proposalId" in p ? p.proposalId : p.id,
    action: p.action,
    question,
  });
}

export function busBinding(
  actorId: string,
  p: LinkProposalView | ReachProposalView,
) {
  const reach = "namespaces" in p;
  const question = reach
    ? `Let “${p.roleName}” in ${p.roleNamespace} reach ${p.namespaces.join(", ")}?`
    : `${p.action === "link" ? "Link" : "Unlink"} ${p.a} and ${p.b}?`;
  return binding(actorId, p.createdAt, p.expiresAt, {
    source: reach ? "reach" : "link",
    id: p.id,
    action: reach ? "reach" : p.action,
    question:
      question.length <= ASK_QUESTION_MAX
        ? question
        : "Review the requested namespace access before confirming.",
  });
}

// A request groups multiple comments. An edit that re-holds a delivery, a
// partial release or a new item must not inherit the previous answer. No
// comment text, poll secret, sealed key or confirmation URL enters D1 here.
export async function heldBinding(
  actorId: string,
  r: {
    id: string;
    artifact_id: string;
    created_at: number;
    expires_at: number;
    revision: string;
  },
) {
  return binding(actorId, r.created_at, r.expires_at, {
    source: "held",
    id: r.id,
    artifactId: r.artifact_id,
    revision: (await sha256Hex(r.revision)).slice(0, 32),
    question: "Allow the selected requests to reach your agents?",
  });
}

export function configChangeBinding(
  actorId: string,
  input: {
    requestId: string;
    question: string;
    section: string;
    operation: string;
    targetId: string | null;
    patch: z.infer<typeof InstanceConfigPatchSchema>;
    diff: InstanceConfigDiff;
    connectorOp?: z.infer<typeof configChangePayload>["connectorOp"];
  },
  now = Date.now(),
) {
  return binding(actorId, now, now + INSTANCE_CONFIG_ASK_TTL_MS, {
    source: "config",
    id: input.requestId,
    question: input.question.slice(0, ASK_QUESTION_MAX),
    section: input.section,
    operation: input.operation,
    targetId: input.targetId,
    patch: input.patch,
    diff: input.diff,
    ...(input.connectorOp ? { connectorOp: input.connectorOp } : {}),
  });
}

export function memoryForgetBinding(
  actorId: string,
  input: Omit<
    z.infer<typeof memoryForgetPayload>,
    "id" | "source" | "question"
  >,
  now = Date.now(),
) {
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "forget",
    id: newId(),
    question: "Forget this memory?",
  });
}

export function purgeTime(deletedAt: number) {
  const at = deletedAt + LIMITS.softDeleteDays * 86400000;
  if (!Number.isFinite(new Date(at).getTime()))
    throw new ApiError("conflict", "Invalid restore deadline.");
  return at;
}
export function watchBinding(
  actorId: string,
  input: Omit<z.infer<typeof watchPayload>, "id" | "source" | "question">,
  now = Date.now(),
) {
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "watch",
    id: newId(),
    question:
      input.target.name === "follow" ? "Start one watch?" : "Stop this watch?",
  });
}
export function accessBinding(
  actorId: string,
  input: Omit<z.infer<typeof accessPayload>, "id" | "source" | "question">,
  now = Date.now(),
) {
  const { target: t } = input;
  const question =
    t.operation === "set_visibility"
      ? t.after === "public"
        ? "Make this page public?"
        : t.after === "team"
          ? "Set visibility to team?"
          : "Restrict this page?"
      : t.after === null
        ? "Remove direct access?"
        : t.before
          ? "Change this member’s role?"
          : "Give this member access?";
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "access",
    id: newId(),
    question,
  });
}
export function trashBinding(
  actorId: string,
  input: Omit<z.infer<typeof trashPayload>, "id" | "source" | "question">,
  now = Date.now(),
) {
  const { target } = input;
  const deadline =
    target.deletedAt === null ? Infinity : purgeTime(target.deletedAt);
  if (deadline <= now) throw new ApiError("conflict", "Restore window closed.");
  return binding(actorId, now, Math.min(now + 15 * 60000, deadline), {
    ...input,
    source: "trash",
    id: newId(),
    question:
      target.deletedAt === null
        ? `Move this ${target.kind} to Trash?`
        : `Restore this ${target.kind}?`,
  });
}
export function signatureBinding(
  actorId: string,
  input: Omit<
    z.infer<typeof signaturePayload>,
    "id" | "source" | "question" | "requestId"
  >,
  now = Date.now(),
) {
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "signature",
    id: newId(),
    requestId:
      input.target.operation.name === "request_signatures"
        ? newId()
        : input.target.operation.requestId,
    question:
      input.target.operation.name === "request_signatures"
        ? "Create this signature request?"
        : "Withdraw this pending request?",
  });
}
export function attachmentBinding(
  actorId: string,
  input: Omit<z.infer<typeof attachmentPayload>, "id" | "source" | "question">,
  now = Date.now(),
) {
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "attachment",
    id: newId(),
    question: !input.target.before
      ? "Link this existing page?"
      : input.target.after
        ? input.target.after.label === null
          ? "Clear this link’s label?"
          : "Change this link’s label?"
        : "Remove this link?",
  });
}
export function askChangeBinding(
  actorId: string,
  input: Omit<z.infer<typeof askChangePayload>, "id" | "source" | "question">,
  now = Date.now(),
) {
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "ask_change",
    id: newId(),
    question:
      input.target.operation.name === "withdraw_ask"
        ? "Withdraw this Ask?"
        : "Remove this placement?",
  });
}
export function recordBinding(
  actorId: string,
  input: Omit<z.infer<typeof recordPayload>, "id" | "source" | "question">,
  now = Date.now(),
) {
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "record",
    id: newId(),
    question: "Delete this record?",
  });
}
export function undoBinding(
  actorId: string,
  input: Omit<z.infer<typeof undoPayload>, "id" | "source" | "question">,
  now = Date.now(),
) {
  const count = input.fields.length;
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "undo",
    id: newId(),
    question: `Undo ${count === 1 ? "the label change" : count + " label changes"} from v${input.changeVersion}?`,
  });
}

export function restoreBinding(
  actorId: string,
  input: Omit<z.infer<typeof restorePayload>, "id" | "source" | "question">,
  now = Date.now(),
) {
  return binding(actorId, now, now + 15 * 60_000, {
    ...input,
    source: "restore",
    id: newId(),
    question: `Restore version ${input.sourceVersion}?`,
  });
}

export function payloadOf(row: SystemRow): Payload {
  const parsed = payloadSchema.safeParse(JSON.parse(row.payloadJson));
  if (!parsed.success) throw new ApiError("conflict", "Invalid system Ask.");
  const p = parsed.data;
  const { kind, confirm, cancel } = options[p.source];
  if (
    (p.source === "trash" &&
      p.target.deletedAt !== null &&
      row.expiresAt > purgeTime(p.target.deletedAt)) ||
    row.id !== systemId(p) ||
    row.askRef !== systemRef(row.id) ||
    row.askArtifactId !== null ||
    row.targetArtifactId !==
      (p.source === "restore" ||
      p.source === "undo" ||
      p.source === "record" ||
      p.source === "watch" ||
      p.source === "access" ||
      p.source === "trash" ||
      p.source === "signature" ||
      p.source === "attachment" ||
      p.source === "ask_change"
        ? p.pageId
        : p.source === "held"
          ? p.artifactId
          : p.source === "forget"
            ? p.noteId
            : null) ||
    row.kind !== kind ||
    row.confirmOptionId !== confirm ||
    row.cancelOptionId !== cancel ||
    !row.requireUnedited
  )
    throw new ApiError("conflict", "Invalid system Ask.");
  return p;
}

function receiptResult(row: SystemRow) {
  try {
    return JSON.parse(row.resultJson ?? "null")?.result;
  } catch {
    return undefined;
  }
}
function reviewState(
  row: SystemRow,
): NonNullable<SystemAsk["memoryReview"]>["state"] {
  if (row.status === "cancelled") return "cancelled";
  if (
    row.status === "expired" ||
    (row.status === "pending" && row.expiresAt <= Date.now())
  )
    return "expired";
  if (row.status === "pending") return "proposal";
  if (row.status !== "committed" || !row.resultJson || !row.decidedAt)
    return "unknown";
  const parsed = MemoryReviewStateSchema.safeParse(receiptResult(row)?.state);
  if (!parsed.success) return "unknown";
  switch (parsed.data) {
    case "applying":
      // A worker that lost the final receipt must never encourage a retry.
      return Date.now() >= Math.min(row.expiresAt, row.decidedAt + 120_000)
        ? "unknown"
        : "applying";
    case "changed":
    case "failed":
    case "completed":
      return parsed.data;
    default:
      return "unknown";
  }
}

function restoreReview(
  p: z.infer<typeof restorePayload>,
  row: SystemRow,
): NonNullable<SystemAsk["restoreReview"]> {
  const { pageId, title, workspace, currentVersion, sourceVersion, sourceAt } =
    p;
  const fields = {
    pageId,
    title,
    workspace,
    currentVersion,
    sourceVersion,
    sourceAt,
  };
  return { ...fields, ...versionOutcome(row, currentVersion) };
}

function versionOutcome(row: SystemRow, currentVersion: number) {
  const state = reviewState(row);
  if (state !== "completed") return { state };
  const resultVersion = receiptResult(row)?.version;
  return Number.isSafeInteger(resultVersion) &&
    resultVersion === currentVersion + 1
    ? { state, resultVersion }
    : { state: "unknown" as const };
}

function undoReview(
  p: z.infer<typeof undoPayload>,
  row: SystemRow,
): NonNullable<SystemAsk["undoReview"]> {
  const { pageId, title, workspace, currentVersion, changeVersion } = p;
  return {
    pageId,
    title,
    workspace,
    currentVersion,
    changeVersion,
    fields: p.fields.map(({ revision: _, ...field }) => field),
    ...versionOutcome(row, currentVersion),
  };
}

function watchReviewCard(
  p: z.infer<typeof watchPayload>,
  row: SystemRow,
): NonNullable<SystemAsk["watchReview"]> {
  const { request: _, ...target } = p.target;
  const receipt = receiptResult(row);
  const state = reviewState(row);
  const selection = WatchChoiceSchema.safeParse(receipt?.selection).data;
  const watch = WatchReceiptSchema.safeParse(receipt?.watch).data;
  return {
    ...target,
    workspace: p.workspace,
    destination: p.pageId,
    state:
      state === "completed" &&
      (!watch || (target.name === "follow" && !selection))
        ? "unknown"
        : state,
    watch: watch ?? target.watch,
    ...(selection ? { selection } : {}),
  };
}
function accessReview(
  p: z.infer<typeof accessPayload>,
  row: SystemRow,
): NonNullable<SystemAsk["accessReview"]> {
  const { target: t } = p;
  const { id, title, version } = t.page;
  return {
    page: { id, title, version },
    workspace: p.workspace,
    state: reviewState(row),
    change:
      t.operation === "set_visibility"
        ? { kind: "visibility", before: t.before, after: t.after }
        : {
            kind: "member",
            email: t.recipient.email,
            before: t.before?.grantRole ?? null,
            after: t.after,
          },
  };
}
function trashReview(
  p: z.infer<typeof trashPayload>,
  row: SystemRow,
): NonNullable<SystemAsk["trashReview"]> {
  const { target: t } = p;
  const state = reviewState(row);
  const receipt =
    state === "completed"
      ? z.iso.datetime().safeParse(receiptResult(row)?.purgeAt)
      : null;
  const purgeAt =
    t.deletedAt === null
      ? (receipt?.data ?? null)
      : new Date(purgeTime(t.deletedAt)).toISOString();
  return {
    operation: t.operation,
    id: t.id,
    title: t.title,
    version: t.kind === "page" ? t.version : null,
    workspace: p.workspace,
    retentionDays: LIMITS.softDeleteDays,
    purgeAt,
    state: state === "completed" && !purgeAt ? "unknown" : state,
  };
}
export function systemCard(row: SystemRow, actor: Member): SystemAsk {
  if (row.actorId !== actor.id) throw new ApiError("not_found", "Not found");
  const p = payloadOf(row);
  const { kind, confirm, label, cancel, cancelLabel } = options[p.source];
  const decider = {
    kind: "user" as const,
    id: actor.id,
    name: actor.name || "You",
    me: true,
  };
  const action: AskAction =
    p.source === "trash"
      ? p.target.deletedAt === null
        ? "delete"
        : "command"
      : p.source === "signature"
        ? p.target.operation.name === "request_signatures"
          ? "command"
          : "delete"
        : p.source === "attachment"
          ? p.target.after
            ? "command"
            : "delete"
          : p.source === "forget" ||
              p.source === "record" ||
              p.source === "ask_change"
            ? "delete"
            : p.source === "watch" ||
                p.source === "config" ||
                p.source === "restore" ||
                p.source === "undo"
              ? "command"
              : "action" in p && (p.action === "clear" || p.action === "unlink")
                ? "delete"
                : "share";
  const answered = row.status === "committed" || row.status === "cancelled";
  const pick =
    answered && row.decidedAt !== null
      ? {
          by: decider,
          typed: true,
          at: new Date(row.decidedAt).toISOString(),
          optionId: row.status === "committed" ? confirm : cancel,
        }
      : undefined;
  return {
    id: row.id,
    kind,
    artifactId: null,
    createdAt: new Date(row.createdAt).toISOString(),
    ...(p.source === "config" ? { diff: p.diff } : {}),
    ...(p.source === "restore" ? { restoreReview: restoreReview(p, row) } : {}),
    ...(p.source === "watch" ? { watchReview: watchReviewCard(p, row) } : {}),
    ...(p.source === "access" ? { accessReview: accessReview(p, row) } : {}),
    ...(p.source === "trash" ? { trashReview: trashReview(p, row) } : {}),
    ...(p.source === "signature"
      ? {
          signatureReview: {
            page: {
              id: p.pageId,
              title: p.target.page.title,
              version: p.target.page.version,
            },
            requestId:
              p.target.operation.name === "withdraw_signature_request"
                ? p.target.operation.requestId
                : null,
            title: p.target.title,
            message: p.target.message,
            parties: p.target.parties,
            workspace: p.workspace,
            state: reviewState(row),
          },
        }
      : {}),
    ...(p.source === "attachment"
      ? {
          attachmentReview: {
            parent: p.target.parent,
            child: p.target.child,
            before: p.target.before ? { label: p.target.before.label } : null,
            after: p.target.after,
            workspace: p.workspace,
            state: reviewState(row),
          },
        }
      : {}),
    ...(p.source === "ask_change"
      ? {
          askReview: {
            ...p.target,
            pageId: p.pageId,
            title: p.title,
            workspace: p.workspace,
            currentVersion: p.currentVersion,
            state: reviewState(row),
          },
        }
      : {}),
    ...(p.source === "record"
      ? {
          recordReview: {
            ...p.record,
            pageId: p.pageId,
            title: p.title,
            workspace: p.workspace,
            currentVersion: p.currentVersion,
            state: reviewState(row),
          },
        }
      : {}),
    ...(p.source === "undo" ? { undoReview: undoReview(p, row) } : {}),
    ...(p.source === "forget"
      ? {
          memoryReview: {
            noteId: p.noteId,
            version: p.version,
            title: p.title,
            scope: p.scope,
            state: reviewState(row),
          },
        }
      : {}),
    ask: {
      question: p.question,
      irreversible: true,
      decider,
      role: "decide",
      to: [decider],
      expiresAt: new Date(row.expiresAt).toISOString(),
      ...(p.source === "config" ||
      ((p.source === "forget" ||
        p.source === "restore" ||
        p.source === "undo" ||
        p.source === "record" ||
        p.source === "watch" ||
        p.source === "access" ||
        p.source === "trash" ||
        p.source === "signature" ||
        p.source === "attachment" ||
        p.source === "ask_change") &&
        p.passkey)
        ? { confirm: "passkey" as const }
        : {}),
      options: [
        { id: confirm, label, action },
        { id: cancel, label: cancelLabel },
      ],
      closed:
        row.status !== "pending" ||
        ((p.source === "forget" ||
          p.source === "restore" ||
          p.source === "undo" ||
          p.source === "record" ||
          p.source === "watch" ||
          p.source === "access" ||
          p.source === "trash" ||
          p.source === "signature" ||
          p.source === "attachment" ||
          p.source === "ask_change") &&
          row.expiresAt <= Date.now()),
      ...(pick
        ? {
            picks: [pick],
            answer: { ...pick, yes: row.status === "committed" },
          }
        : {}),
    },
  };
}

/** Compare the immutable server-owned parts of a binding on adoption,
 * before executing, and when replaying a receipt. A changed request cannot
 * inherit a pick, even if a stale worker still lists the original source. */
export function sameCard(row: SystemRow, live: SystemRow | undefined): boolean {
  return (
    !!live &&
    row.id === live.id &&
    row.actorId === live.actorId &&
    row.askRef === live.askRef &&
    row.askArtifactId === null &&
    row.targetArtifactId === live.targetArtifactId &&
    row.requireUnedited === 1 &&
    row.kind === live.kind &&
    row.confirmOptionId === live.confirmOptionId &&
    row.cancelOptionId === live.cancelOptionId &&
    row.createdAt === live.createdAt &&
    row.expiresAt === live.expiresAt &&
    row.payloadJson === live.payloadJson
  );
}

/** Adopt pending pre-upgrade rows in one batch, never revive a closed card.
 * The current source, not a client-supplied payload, determines the binding. */
export async function pendingBindings(
  env: Env,
  actorId: string,
  sources: SystemRow[],
) {
  const rows = await systemRows(
    env,
    actorId,
    sources.map((s) => s.id),
  );
  const missing = sources.filter((s) => !rows.has(s.id));
  if (missing.length) {
    await insertSystemAsks(env, missing).run();
    for (const [id, row] of await systemRows(
      env,
      actorId,
      missing.map((s) => s.id),
    ))
      rows.set(id, row);
  }
  const valid = new Map<string, SystemRow>();
  for (const s of sources) {
    const row = rows.get(s.id);
    if (row?.status === "pending" && !row.resultJson && sameCard(row, s))
      valid.set(s.id, row);
  }
  return valid;
}

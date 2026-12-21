import { normalizeEmail } from "@oa/auth-core";
import {
  ESIGNING_FLAG,
  RequestSignaturesToolInputSchema,
  type RuntimeFlags,
  SignaturePartyInputSchema,
  WithdrawSignatureRequestToolInputSchema,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { canReviewSignatureWithdrawal, capOfCaller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { confirmationBody, partiesFromVersion } from "../esigning/parties.js";
import {
  computeVersionContentHash,
  readSignatureRequest,
} from "../esigning/service.js";
import { runtimeFlags } from "../flags/index.js";
import {
  assistantPrivateRecordPage,
  authorizePage,
  mintHostedAiJobCaller,
} from "../page-reads/index.js";
import { sha256Hex } from "../util/crypto.js";
import { type SignatureTarget, signatureTarget } from "./signature-target.js";

export function signatureAvailable(flags: RuntimeFlags) {
  return (
    flags["agents.hosted_ai"] &&
    flags["ai.tool_search"] &&
    flags["ai.guarded_authoring"] &&
    flags["ai.workspace_reads"] &&
    flags["asks.system"] &&
    flags[ESIGNING_FLAG]
  );
}
type Scope = { owner: string; epoch: number; pageId: string };
type Name = SignatureTarget["operation"]["name"];
const createInput = RequestSignaturesToolInputSchema.strict().extend({
  parties: SignaturePartyInputSchema.strict().array().min(1).max(25).optional(),
});
const withdrawInput = WithdrawSignatureRequestToolInputSchema.strict();

export async function signatureAccess(env: Env, scope: Scope, name: Name) {
  const { owner, epoch, pageId } = scope;
  const actor = await mintHostedAiJobCaller(env, owner);
  if (
    !actor ||
    actor.sessionEpoch !== epoch ||
    !canConnect(actor.user) ||
    capOfCaller(actor.caller) !== null
  )
    return;
  const flags = await runtimeFlags(env, actor.user, undefined, {
    allowStale: false,
  });
  if (!signatureAvailable(flags)) return;
  const { caller } = actor;
  const publish = await authorizePage(env, caller, pageId, "publish");
  const { artifact } = publish;
  if (
    artifact.folderId !== null ||
    artifact.archived !== 0 ||
    artifact.currentVersion < 1
  )
    return;
  if (name === "request_signatures") {
    if (artifact.comments !== 1) return;
    await authorizePage(env, caller, pageId, "comments.moderate");
  }
  const proof = await authorizePage(env, caller, pageId, "view");
  if (
    proof.artifact.currentVersion !== artifact.currentVersion ||
    proof.artifact.title !== artifact.title ||
    !(await assistantPrivateRecordPage(env, proof))
  )
    return;
  return {
    caller,
    flags,
    user: actor.user,
    publish,
    version: artifact.currentVersion,
    title: artifact.title,
  };
}

// This is an owner-only snapshot. Never include it in a tool result, a page
// comment or push delivery. Creation and sending require separate decisions.
export async function signaturePreview(
  env: Env,
  scope: Scope,
  name: Name,
  raw: unknown,
): Promise<SignatureTarget | undefined> {
  try {
    const parsed =
      name === "request_signatures"
        ? createInput.safeParse(raw)
        : withdrawInput.safeParse(raw);
    if (!parsed.success) return;
    const input = parsed.data;
    const { id } = input;
    if (id !== scope.pageId) return;
    const actor = await signatureAccess(env, scope, name);
    if (!actor) return;
    const { caller, version, title } = actor;
    if (
      "version" in input &&
      input.version !== undefined &&
      input.version !== version
    )
      return;
    const budget = { files: 64, bytes: 8 * 1024 * 1024 };
    const { contentHash } = await computeVersionContentHash(
      env,
      caller,
      id,
      version,
      budget,
    );
    const page = { id, version, title, contentHash };
    let result: SignatureTarget;
    if ("requestId" in input) {
      const request = await readSignatureRequest(
        env,
        caller,
        id,
        input.requestId,
      );
      if (
        !canReviewSignatureWithdrawal(caller, request) ||
        request.version !== version ||
        request.contentHash !== contentHash
      )
        return;
      const valid = signatureTarget.safeParse({
        page,
        title: request.title,
        message: request.message,
        parties: request.parties.map(({ name, email, role, org }) => ({
          name,
          email,
          role,
          org,
        })),
        operation: {
          name,
          requestId: request.id,
          snapshot: await sha256Hex(JSON.stringify(request)),
        },
      });
      if (!valid.success) return;
      result = valid.data;
    } else {
      const parties =
        input.parties ??
        (await partiesFromVersion({ env, caller }, id, version)).parties;
      const unique = new Set<string>();
      const normalized = parties.map((p) => {
        const email = normalizeEmail(p.email);
        if (!email || unique.has(email)) return null;
        unique.add(email);
        return { ...p, email, org: p.org || null };
      });
      if (normalized.includes(null)) return;
      const valid = signatureTarget.safeParse({
        page,
        title: input.title ?? null,
        message: input.message || null,
        parties: normalized,
        operation: { name, inferred: !input.parties },
      });
      if (!valid.success) return;
      result = valid.data;
      confirmationBody(result.parties);
      // Coalesced HTML edits can replace the entry without a version bump.
      if (
        !input.parties &&
        (await computeVersionContentHash(env, caller, id, version, budget))
          .contentHash !== contentHash
      )
        return;
    }
    const current = await signatureAccess(env, scope, name);
    if (current?.version !== version || current.title !== title) return;
    return result;
  } catch {
    return undefined;
  }
}

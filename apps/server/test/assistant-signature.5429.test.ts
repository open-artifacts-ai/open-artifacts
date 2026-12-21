import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it, vi } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { signaturePreview } from "../src/ai/signature-preview.js";
import { canReviewSignatureWithdrawal } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import {
  computeVersionContentHash,
  createSignatureRequest,
  listSignatureRequests,
  withdrawSignatureRequest,
} from "../src/esigning/service.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { login } from "./helpers.js";

const flags =
  "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,ai.workspace_reads=true,asks.system=true,artifacts.esigning=true";
const markup =
  '<p data-oa-sign data-sign-name="Alex &amp; Pat" data-sign-email="Alex@example.com"></p><p data-oa-sign data-sign-name="Bob" data-sign-email="bob@example.com" data-sign-role="witness" data-sign-org="Group"></p>';
const party = { name: "Alex", email: "Alex@example.com", role: "signer" };
async function fixture(hosted = false, comments = true) {
  const send = vi.fn();
  const e = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
    PLAN: "paid",
    EMAIL: { send },
  } as Env;
  const session = await login(`sign-${newId()}@example.com`, "member");
  const actor = await mintHostedAiJobCaller(e, session.userId);
  if (!actor) throw Error();
  const { user, caller, sessionEpoch } = actor;
  const { id } = await publish(
    e,
    user,
    {
      title: "Private page",
      visibility: "private",
      format: "html",
      content: markup,
      comments,
    },
    null,
  );
  const scope = { owner: user.id, epoch: sessionEpoch, pageId: id };
  const review = (args: Record<string, unknown> = {}) =>
    signaturePreview(e, scope, "request_signatures", { id, ...args });
  const withdraw = (requestId: string) =>
    signaturePreview(e, scope, "withdraw_signature_request", { id, requestId });
  const codes: string[] = [];
  const unbound = async (name: string, args: Record<string, unknown> = {}) =>
    callRegisteredTool(
      createServer({
        env: e,
        user,
        agent: hostedAiAgentAttr(),
        sessionEpoch,
        flags: await runtimeFlags(e, user),
      }),
      name,
      { id, ...args },
      (code) => codes.push(code),
    );
  return { e, user, caller, send, id, scope, review, withdraw, unbound, codes };
}
it.each([true, false])(
  "previews all recipients in order without creating a signing request (hosted=%s)",
  async (hosted) => {
    const f = await fixture(hosted);
    const preview = await f.review();
    expect(preview).toEqual({
      operation: { name: "request_signatures", inferred: true },
      page: {
        id: f.id,
        title: "Private page",
        version: 1,
        contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      title: null,
      message: null,
      parties: [
        {
          name: "Alex & Pat",
          email: "alex@example.com",
          role: "signer",
          org: null,
        },
        {
          name: "Bob",
          email: "bob@example.com",
          role: "witness",
          org: "Group",
        },
      ],
    });
    const parties = Array.from({ length: 25 }, (_, i) => ({
      ...party,
      email: `User${i}@example.com`,
    }));
    const explicit = await f.review({
      parties,
      title: "Contract",
      message: "Line one\nLine two",
    });
    expect(explicit?.parties.map((p) => p.email)).toEqual(
      parties.map((p) => p.email.toLowerCase()),
    );
    expect(explicit).toMatchObject({
      operation: { inferred: false },
      title: "Contract",
      message: "Line one\nLine two",
    });
    expect(await f.unbound("request_signatures")).toBeNull();
    expect(f.codes).toEqual(["not_found"]);
    expect(
      (await listSignatureRequests(f.e, f.caller, f.id, 1)).requests,
    ).toEqual([]);
    const comments = await f.unbound("list_comments");
    expect(comments?.structuredContent).toMatchObject({ threads: [] });
    expect(f.send).not.toHaveBeenCalled();
  },
);
it.each([true, false])(
  "binds only the owner's pending request, with no silent withdrawal (hosted=%s)",
  async (hosted) => {
    const f = await fixture(hosted);
    const request = await createSignatureRequest(f.e, f.user, f.id, {
      parties: [party],
      title: "Contract",
    });
    const preview = await f.withdraw(request.id);
    expect(preview).toMatchObject({
      page: { id: f.id, version: 1, contentHash: request.contentHash },
      title: "Contract",
      operation: { name: "withdraw_signature_request", requestId: request.id },
      parties: [
        { name: "Alex", email: "alex@example.com", role: "signer", org: null },
      ],
    });
    expect(
      await f.unbound("withdraw_signature_request", { requestId: request.id }),
    ).toBeNull();
    expect(f.codes).toEqual(["not_found"]);
    expect(
      canReviewSignatureWithdrawal(
        { kind: "user", user: f.user, cap: "plan" },
        request,
      ),
    ).toBe(false);
    expect(await f.withdraw(request.id)).toEqual(preview);
    expect(
      canReviewSignatureWithdrawal(f.caller, { ...request, ownerId: newId() }),
    ).toBe(false);
    await withdrawSignatureRequest(f.e, f.user, f.id, request.id);
    expect(await f.withdraw(request.id)).toBeUndefined();
    expect(f.send).not.toHaveBeenCalled();
  },
);
it("refuses other pages, stale epochs, versions, duplicate parties and hidden operations", async () => {
  const f = await fixture();
  expect(await f.review({ id: newId() })).toBeUndefined();
  expect(await f.review({ version: 2 })).toBeUndefined();
  expect(
    await f.review({
      parties: [party, { ...party, email: "alex@example.com" }],
    }),
  ).toBeUndefined();
  expect(await f.review({ supersedesRequestId: newId() })).toBeUndefined();
  expect(
    await f.review({ parties: [{ ...party, unreviewed: true }] }),
  ).toBeUndefined();
  expect(await f.withdraw(newId())).toBeUndefined();
  expect(
    await signaturePreview(f.e, f.scope, "withdraw_signature_request", {
      id: f.id,
    }),
  ).toBeUndefined();
  expect(
    await signaturePreview(
      f.e,
      { ...f.scope, epoch: f.scope.epoch + 1 },
      "request_signatures",
      { id: f.id },
    ),
  ).toBeUndefined();
  await putShare(f.e, f.user, f.id, {
    email: "viewer@example.com",
    role: "viewer",
  });
  expect(await f.review()).toBeUndefined();
});
it("requires every flag, comments and bounded file reads", async () => {
  const f = await fixture();
  for (const gate of flags.split(",")) {
    const off = {
      ...f.e,
      FLAG_OVERRIDES: flags.replace(gate, gate.replace("true", "false")),
    };
    expect(
      await signaturePreview(off, f.scope, "request_signatures", { id: f.id }),
      gate,
    ).toBeUndefined();
  }
  const disabled = await fixture(false, false);
  expect(await disabled.review()).toBeUndefined();
  for (const budget of [
    { files: 0, bytes: 1024 },
    { files: 1, bytes: 1 },
  ])
    await expect(
      computeVersionContentHash(f.e, f.caller, f.id, 1, budget),
    ).rejects.toThrow("too large");
});
it("returns no preview on malformed manifests, over-budget snapshots or understated file sizes", async () => {
  const f = await fixture();
  const original = await f.e.DB.prepare(
    "select manifest from versions where artifact_id=?",
  )
    .bind(f.id)
    .first<string>("manifest");
  const [file] = JSON.parse(original ?? "[]");
  for (const value of [
    "[null]",
    JSON.stringify([{ ...file, size: 8388609 }]),
    JSON.stringify(Array(65).fill(file)),
  ]) {
    await f.e.DB.prepare("update versions set manifest=? where artifact_id=?")
      .bind(value, f.id)
      .run();
    expect(await f.review()).toBeUndefined();
  }
  await f.e.DB.prepare("update versions set manifest=? where artifact_id=?")
    .bind(JSON.stringify([{ ...file, size: 1 }]), f.id)
    .run();
  await expect(
    computeVersionContentHash(f.e, f.caller, f.id, 1, { bytes: 1, files: 1 }),
  ).rejects.toThrow("too large");
  expect(f.send).not.toHaveBeenCalled();
});
it("suppresses preview errors on another owner's page or after losing eligibility", async () => {
  const f = await fixture();
  const other = await fixture();
  expect(
    await signaturePreview(
      f.e,
      { ...other.scope, pageId: f.id },
      "request_signatures",
      { id: f.id },
    ),
  ).toBeUndefined();
  expect(
    await signaturePreview(
      { ...f.e, AUTH_DOMAINS: "unrelated.example" },
      f.scope,
      "request_signatures",
      { id: f.id },
    ),
  ).toBeUndefined();
  await f.e.DB.prepare("update users set restricted_manual=1 where id=?")
    .bind(f.user.id)
    .run();
  expect(await f.review()).toBeUndefined();
});

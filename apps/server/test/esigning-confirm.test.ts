import { env } from "cloudflare:workers";
import { type CommentList, newId, R } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { close, connect, E, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
const clients: Awaited<ReturnType<typeof connect>>[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map(close));
});

async function fixture() {
  const who = await login(`sign-owner-${newId()}@example.com`);
  const member = await getUser(env, who.userId);
  if (!member) throw new Error("Missing test member");
  const email = `signer-${newId().toLowerCase()}@outside.test`;
  const signer = await login(email);
  const send = vi.fn(async (_message: { to: string }) => ({
    messageId: "test-message",
  }));
  const signerMail = () =>
    send.mock.calls.filter(([message]) => message.to === email);
  const withFlag = (enabled: boolean) =>
    E({
      ENVIRONMENT: "dev",
      PLAN: "free",
      FLAG_OVERRIDES: `artifacts.esigning=${enabled}`,
      EMAIL_FROM: "sender@example.com",
      EMAIL: { send },
    });
  const on = withFlag(true);
  const off = withFlag(false);
  const id = (
    await publish(
      on,
      member,
      {
        title: "Test agreement",
        format: "html",
        content: `<p data-oa-sign data-sign-name="Alex" data-sign-email="${email}">Sign here</p>`,
        comments: true,
      },
      null,
    )
  ).id;
  await putShare(env, member, id, { email, role: "viewer" });
  const { token } = await createPat(env, member.id, "signing agent");
  const client = await connect(token, { env: on });
  clients.push(client);
  const createRequest = async () => {
    const made = await tool(client, "request_signatures", { id });
    expect(made.isError, textOf(made)).toBeFalsy();
    const card = made.structuredContent as {
      request: { id: string; version: number; parties: { email: string }[] };
      threadId: string;
      commentId: string;
    };
    expect(card.request.parties.map((p) => p.email)).toEqual([email]);
    const read = await tool(client, "list_comments", {
      id,
      threadId: card.threadId,
    });
    expect(read.isError, textOf(read)).toBeFalsy();
    const comment = (
      read.structuredContent as CommentList
    ).threads[0]?.comments.find((c) => c.id === card.commentId);
    expect(comment?.body).toContain(email);
    const option = comment?.ask?.options.find(
      (o) => o.label === "Send invitations",
    );
    if (!option) throw new Error("Missing confirmation option");
    const path = R.commentAnswer(id, card.threadId, card.commentId);
    return { ...card, optionId: option.id, path };
  };
  return {
    who,
    signer,
    token,
    id,
    on,
    off,
    email,
    signerMail,
    client,
    createRequest,
  };
}

function pick(
  path: string,
  optionId: string,
  credential: string,
  bindings: unknown,
) {
  return api(
    app,
    path,
    credential,
    { method: "POST", body: { optionId } },
    bindings,
  );
}

describe("MCP signing confirmation", () => {
  it("requires the bound card and a human pick while enabled, and delivers once on retries", async () => {
    const f = await fixture();
    const card = await f.createRequest();
    expect(f.signerMail()).toHaveLength(0);
    const beforeApproval = await api(
      app,
      `/api/v1/artifacts/${f.id}/signatures/${card.request.id}/sign`,
      f.signer.cookie,
      {
        method: "POST",
        body: { consentAccepted: true, typedLegalName: "Alex" },
      },
      f.on,
    );
    expect(beforeApproval.status).toBe(409);
    expect(await beforeApproval.text()).toContain("not been confirmed");
    expect(
      await env.DB.prepare(
        "SELECT status FROM signature_parties WHERE request_id = ?",
      )
        .bind(card.request.id)
        .first("status"),
    ).toBe("pending");
    const disabled = await pick(card.path, card.optionId, f.who.cookie, f.off);
    expect(disabled.status).toBe(404);
    const tokenPick = await pick(card.path, card.optionId, f.token, f.on);
    expect(tokenPick.status).toBe(403);
    const copied = await tool(f.client, "add_comment", {
      id: f.id,
      body: "Another question",
      ask: {
        question: "Send invitations?",
        options: [
          { id: card.optionId, label: "Send invitations" },
          { id: "cancel", label: "Cancel" },
        ],
        to: [{ key: f.who.userId }],
      },
    });
    expect(copied.isError, textOf(copied)).toBeFalsy();
    const other = copied.structuredContent as {
      threadId: string;
      commentId: string;
    };
    const copiedPick = await pick(
      R.commentAnswer(f.id, other.threadId, other.commentId),
      card.optionId,
      f.who.cookie,
      f.on,
    );
    expect(copiedPick.status).toBe(409);
    expect(f.signerMail()).toHaveLength(0);
    const no = await pick(card.path, "keep_unsent", f.who.cookie, f.on);
    expect(no.status).toBe(200);
    expect(f.signerMail()).toHaveLength(0);
    const tooNew = await pick(card.path, card.optionId, f.who.cookie, f.on);
    expect(tooNew.status).toBe(403);
    expect(await tooNew.text()).toContain("24 hours");
    expect(f.signerMail()).toHaveLength(0);
    await env.DB.prepare("UPDATE users SET created_at = ? WHERE id = ?")
      .bind(Date.now() - 2 * 86400000, f.who.userId)
      .run();
    for (let i = 0; i < 2; i++) {
      const confirmed = await pick(
        card.path,
        card.optionId,
        f.who.cookie,
        f.on,
      );
      expect(confirmed.status, await confirmed.clone().text()).toBe(200);
      expect(await confirmed.json()).toMatchObject({
        ask: { irreversible: true },
        invitations: { sent: 1, skipped: 0 },
      });
    }
    expect(f.signerMail()).toHaveLength(1);
  });

  it("refuses an edited recipient list before recording approval or sending", async () => {
    const f = await fixture();
    const card = await f.createRequest();
    await env.DB.prepare("UPDATE users SET created_at=? WHERE id=?")
      .bind(Date.now() - 2 * 86400000, f.who.userId)
      .run();
    const edited = await tool(f.client, "edit_comment", {
      id: f.id,
      threadId: card.threadId,
      commentId: card.commentId,
      body: "A different list",
    });
    expect(edited.isError, textOf(edited)).toBeFalsy();
    const response = await pick(card.path, card.optionId, f.who.cookie, f.on);
    expect(response.status).toBe(409);
    expect(f.signerMail()).toHaveLength(0);
    expect(
      await env.DB.prepare(
        "select status,ask_artifact_id from ask_effects where id=?",
      )
        .bind(card.request.id)
        .first(),
    ).toEqual({ status: "pending", ask_artifact_id: f.id });
    const read = await tool(f.client, "list_comments", {
      id: f.id,
      threadId: card.threadId,
    });
    const ask = (read.structuredContent as CommentList).threads[0]?.comments[0]
      ?.ask;
    expect(ask?.irreversible).toBe(true);
    expect(ask?.answer).toBeUndefined();
  });

  it("withdraws idempotently and prevents a stale confirmation from sending", async () => {
    const f = await fixture();
    const card = await f.createRequest();
    for (let i = 0; i < 2; i++) {
      const result = await tool(f.client, "withdraw_signature_request", {
        id: f.id,
        requestId: card.request.id,
      });
      expect(result.isError, textOf(result)).toBeFalsy();
    }
    const stale = await pick(card.path, card.optionId, f.who.cookie, f.on);
    expect(stale.status).toBe(409);
    expect(
      await env.DB.prepare(
        "SELECT count(*) FROM signature_events WHERE request_id = ? AND event_type = 'request.withdrawn'",
      )
        .bind(card.request.id)
        .first("count(*)"),
    ).toBe(1);
    expect(f.signerMail()).toHaveLength(0);
  });
});

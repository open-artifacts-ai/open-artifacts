import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
} from "@oa/bus-protocol";
import {
  type BusNotice,
  ChatMessageSchema,
  R,
  UNREAD_AFTER_MS,
} from "@oa/shared";
import { afterAll, assert, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { callerOf } from "../../src/auth/authz.js";
import { createPat } from "../../src/auth/pat.js";
import { mintRequestCaller } from "../../src/page-reads/caller.js";
import { authorizePage } from "../../src/page-reads/index.js";
import { listBusAgents } from "../../src/services/bus.js";
import {
  installDelivery,
  type NoticeDelivery,
} from "../../src/services/bus-delivery.js";
import {
  chatNoticeText,
  listChat,
  NO_LIST_CHAT_FALLBACK,
  postChat,
} from "../../src/services/chat.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api } from "../helpers.js";
import { close, connect, textOf, tool } from "../mcp-helpers.js";
import {
  daemon,
  e,
  hello,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

async function chatProof(userId: string, id: string) {
  const user = await getUser(e, userId);
  assert.isNotNull(user);
  return authorizePage(
    e,
    mintRequestCaller(callerOf(user)),
    id,
    "comments.read",
  );
}

describe("#3822: a chat message the agent never reads", () => {
  it("words the notice for a session with no list_chat tool, without user text", () => {
    const text = chatNoticeText("art1", "msg1");
    expect(text).toContain('list_chat({"id":"art1","messageId":"msg1"})');
    expect(text).toContain(
      "If you have no list_chat tool, your session started before page chat. Do not stay silent: post a comment on this page with add_comment saying your session cannot read chat and needs a restart, and tell your user the same.",
    );
  });

  it("says unread after 60 s, and clears on the agent's list_chat or reply, not another identity's", async () => {
    const owner = await member();
    const mach = await machine("Chat 3822", owner.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(),
      caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.noticeMeta],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    d.send(up("open", "publisher", "Coach", ns("chat3822")));
    await waitFor(d, "agent_ok");
    const proof = `${crypto.randomUUID().replaceAll("-", "")}abcdefghijk`;
    d.send({
      v: 1,
      type: "link_bind",
      id: "bind",
      agent_ref: "publisher",
      hash: await sha256Hex(proof),
    });
    await waitFor(d, "link_bound");
    const client = await connect(
      (await createPat(e, owner.userId, "Chat")).token,
      { headers: { [LINK_PROOF_HEADER]: proof } },
    );
    const other = await connect(
      (await createPat(e, owner.userId, "Other")).token,
    );
    try {
      const pub = await tool(client, "publish_artifact", {
        title: "Plan",
        format: "markdown",
        content: "# Plan",
      });
      const id = String(pub.structuredContent?.id);
      const unreadAt = async (afterMs: number) =>
        (
          await listChat(
            e,
            await chatProof(owner.userId, id),
            undefined,
            Date.now() + afterMs,
          )
        ).unread;
      const post = async (text: string) => {
        const res = await api(createApp(), R.chat(id), owner.cookie, {
          method: "POST",
          body: { text },
        });
        expect(res.status).toBe(201);
        const message = ChatMessageSchema.parse(await res.json());
        const notice = await waitFor(d, "deliver");
        expect(notice.body).toBe(chatNoticeText(id, message.id));
        expect(notice.body).not.toContain(text);
        return message;
      };

      const first = await post("one");
      expect(await unreadAt(0)).toBeNull();
      expect(await unreadAt(UNREAD_AFTER_MS - 1000)).toBeNull();
      expect(await unreadAt(UNREAD_AFTER_MS + 1000)).toMatchObject({
        messageId: first.id,
      });
      // #3913: when page_chat is off, unread stays gated off too.
      expect(
        await listChat(
          { ...e, FEATURES: undefined },
          await chatProof(owner.userId, id),
          undefined,
          Date.now() + UNREAD_AFTER_MS + 1000,
        ),
      ).toEqual({ messages: [], agent: null, answering: false, unread: null });
      // Another identity's list_chat changes nothing.
      expect((await tool(other, "list_chat", { id })).isError).toBeFalsy();
      expect(await unreadAt(UNREAD_AFTER_MS + 1000)).toMatchObject({
        messageId: first.id,
      });
      // The linked agent's list_chat clears it.
      const read = await tool(client, "list_chat", {
        id,
        messageId: first.id,
      });
      expect(read.isError, textOf(read)).toBeFalsy();
      expect(await unreadAt(UNREAD_AFTER_MS + 1000)).toBeNull();

      // A reply clears it without a read.
      const second = await post("two");
      expect(await unreadAt(UNREAD_AFTER_MS + 1000)).toMatchObject({
        messageId: second.id,
      });
      const sent = await tool(client, "post_chat", {
        id,
        text: "Hi",
        inReplyTo: second.id,
      });
      expect(sent.isError, textOf(sent)).toBeFalsy();
      expect(await unreadAt(UNREAD_AFTER_MS + 1000)).toBeNull();

      // A notice that was held or dropped is the offline case, not this one.
      for (const outcome of ["held", "dropped", null]) {
        const third = await post(`three ${outcome}`);
        await e.DB.prepare(
          "update chat_messages set notice_outcome = ? where id = ?",
        )
          .bind(outcome, third.id)
          .run();
        expect(await unreadAt(UNREAD_AFTER_MS + 1000)).toBeNull();
        await e.DB.prepare("delete from chat_messages where id = ?")
          .bind(third.id)
          .run();
      }
    } finally {
      await close(client);
      await close(other);
    }
  });

  it("keeps the owner's warning while only another person or a page event is answered, on a pinned clock", async () => {
    const owner = await member();
    const guest = await member();
    const mach = await machine("Chat 3822 pinned", owner.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(),
      caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.noticeMeta],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    d.send(up("open", "publisher", "Coach", ns("chat3822pin")));
    await waitFor(d, "agent_ok");
    const proof = `${crypto.randomUUID().replaceAll("-", "")}abcdefghijk`;
    d.send({
      v: 1,
      type: "link_bind",
      id: "bind",
      agent_ref: "publisher",
      hash: await sha256Hex(proof),
    });
    await waitFor(d, "link_bound");
    const client = await connect(
      (await createPat(e, owner.userId, "Pinned")).token,
      { headers: { [LINK_PROOF_HEADER]: proof } },
    );
    try {
      const pub = await tool(client, "publish_artifact", {
        title: "Pinned",
        format: "markdown",
        content: "# Pinned",
      });
      const id = String(pub.structuredContent?.id);
      const T0 = 1_800_000_000_000;
      const late = T0 + UNREAD_AFTER_MS + 1000;
      let seq = 0;
      const add = async (
        key: string,
        kind: "user" | "agent" | "page",
        ref: string | null,
        extra: { inReplyTo?: string; notice?: string } = {},
      ) => {
        seq += 1;
        await e.DB.prepare(
          `insert into chat_messages
          (id, artifact_id, seq, author_kind, author_ref, author_name, text, in_reply_to, notice_outcome, created_at)
          values (?, ?, ?, ?, ?, 'n', 't', ?, ?, ?)`,
        )
          .bind(
            `${id}-${key}`,
            id,
            seq,
            kind,
            ref,
            extra.inReplyTo ? `${id}-${extra.inReplyTo}` : null,
            extra.notice ?? null,
            T0 + seq,
          )
          .run();
      };
      const unread = async () =>
        (await listChat(e, await chatProof(owner.userId, id), undefined, late))
          .unread;

      // (a) A member's message after the overdue owner message changes nothing.
      await add("owner1", "user", owner.userId, { notice: "delivered" });
      expect(await unread()).toMatchObject({ messageId: `${id}-owner1` });
      await add("guest1", "user", guest.userId);
      expect(await unread()).toMatchObject({ messageId: `${id}-owner1` });

      // (b) An agent reply to a page event does not answer the owner message.
      await add("event1", "page", null);
      await add("agent1", "agent", "agent-id", { inReplyTo: "event1" });
      expect(await unread()).toMatchObject({ messageId: `${id}-owner1` });

      // (c) A reply to the owner message clears it.
      await add("agent2", "agent", "agent-id", { inReplyTo: "owner1" });
      expect(await unread()).toBeNull();

      // The newest eligible owner message is reported when an older one is answered.
      await add("owner2", "user", owner.userId, { notice: "delivered" });
      expect(await unread()).toMatchObject({ messageId: `${id}-owner2` });
    } finally {
      await close(client);
    }
  });

  it("advertises no tools list_changed push, as the server is stateless", async () => {
    const owner = await member();
    const client = await connect(
      (await createPat(e, owner.userId, "Caps")).token,
    );
    try {
      expect(client.getServerCapabilities()?.tools).toEqual({
        listChanged: false,
      });
    } finally {
      await close(client);
    }
  });
});

// A recording delivery stands in for the notice transport and reports delivered.
const sentNotices: BusNotice[] = [];
const recorder: NoticeDelivery = {
  async deliver(_env, _user, n) {
    sentNotices.push(n);
    return "delivered";
  },
};
let prevDelivery: NoticeDelivery;

describe("#3822: a message sent before the agent was picked", () => {
  beforeAll(() => {
    prevDelivery = installDelivery(recorder);
  });
  afterAll(() => {
    installDelivery(prevDelivery);
  });

  /** An owner with a page, an old message sent with no agent picked, then the pick. */
  async function delayedPick() {
    sentNotices.length = 0;
    const owner = await member();
    const mach = await machine("Chat 3822 delayed", owner.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(),
      caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.noticeMeta],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    d.send(up("open", "late", "Late", ns("chat3822late")));
    const { bus_name: busName } = await waitFor(d, "agent_ok");
    const proof = `${crypto.randomUUID().replaceAll("-", "")}abcdefghijk`;
    d.send({
      v: 1,
      type: "link_bind",
      id: "bind",
      agent_ref: "late",
      hash: await sha256Hex(proof),
    });
    await waitFor(d, "link_bound");
    const agentId = (await listBusAgents(e, owner.userId)).agents.find(
      (a) => a.name === busName,
    )?.id;
    assert.isDefined(agentId);
    const plain = await connect(
      (await createPat(e, owner.userId, "Plain")).token,
    );
    const agent = await connect(
      (await createPat(e, owner.userId, "Agent")).token,
      { headers: { [LINK_PROOF_HEADER]: proof } },
    );
    const pub = await tool(plain, "publish_artifact", {
      title: "Delayed",
      format: "markdown",
      content: "# d",
      comments: true,
    });
    const id = String(pub.structuredContent?.id);
    const page = { id, chat: 1, comments: 1 };
    // The message is sent 5 minutes before the pick.
    const sentAt = Date.now() - 5 * 60_000;
    const message = await postChat(
      e,
      page,
      { id: owner.userId, name: "Owner", guest: false },
      { text: "hello" },
      sentAt,
    );
    assert.isTrue("id" in message);
    const messageId = "id" in message ? message.id : "";
    const pick = await api(createApp(), R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { chatAgent: agentId },
    });
    expect(pick.status).toBe(200);
    expect(sentNotices).toHaveLength(1);
    const row = await e.DB.prepare(
      "select notice_outcome, delivered_at from chat_messages where id = ?",
    )
      .bind(messageId)
      .first<{ notice_outcome: string | null; delivered_at: number | null }>();
    assert.isNotNull(row);
    const deliveredAt = Number(row.delivered_at);
    const unreadAt = async (t: number) =>
      (await listChat(e, await chatProof(owner.userId, id), undefined, t))
        .unread;
    return { id, messageId, agent, plain, row, sentAt, deliveredAt, unreadAt };
  }

  it("counts the grace from the delivery at the pick, not from the old message", async () => {
    const s = await delayedPick();
    try {
      expect(s.row.notice_outcome).toBe("delivered");
      expect(s.deliveredAt).toBeGreaterThan(s.sentAt + 60_000);
      expect(await s.unreadAt(s.deliveredAt)).toBeNull();
      expect(
        await s.unreadAt(s.deliveredAt + UNREAD_AFTER_MS - 1000),
      ).toBeNull();
      expect(
        await s.unreadAt(s.deliveredAt + UNREAD_AFTER_MS + 1000),
      ).toMatchObject({ messageId: s.messageId });
    } finally {
      await close(s.agent);
      await close(s.plain);
    }
  });

  it("stays quiet when the picked agent reads it with list_chat in time", async () => {
    const s = await delayedPick();
    try {
      const read = await tool(s.agent, "list_chat", {
        id: s.id,
        messageId: s.messageId,
      });
      expect(read.isError, textOf(read)).toBeFalsy();
      expect(
        await s.unreadAt(s.deliveredAt + UNREAD_AFTER_MS + 1000),
      ).toBeNull();
    } finally {
      await close(s.agent);
      await close(s.plain);
    }
  });

  it("gives the bulk notice the same fallback as the single-message notice", async () => {
    const s = await delayedPick();
    try {
      expect(sentNotices[0]?.text).toContain(NO_LIST_CHAT_FALLBACK);
      expect(chatNoticeText("a", "b")).toContain(NO_LIST_CHAT_FALLBACK);
      expect(NO_LIST_CHAT_FALLBACK).toContain(
        "If you have no list_chat tool, your session started before page chat.",
      );
    } finally {
      await close(s.agent);
      await close(s.plain);
    }
  });
});

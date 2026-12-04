import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
} from "@oa/bus-protocol";
import { ChatMessageSchema, R, UNREAD_AFTER_MS } from "@oa/shared";
import { assert, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { chatNoticeText, listChat } from "../../src/services/chat.js";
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
      const page = async () => {
        const row = await e.DB.prepare(
          "select id, chat, comments from artifacts where id = ?",
        )
          .bind(id)
          .first<{ id: string; chat: number | null; comments: number }>();
        assert.isNotNull(row);
        return row;
      };
      const unreadAt = async (afterMs: number) =>
        (await listChat(e, await page(), undefined, Date.now() + afterMs))
          .unread;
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

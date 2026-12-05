import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
} from "@oa/bus-protocol";
import {
  ChatMessageSchema,
  ChatSchema,
  newId,
  PostChatInputSchema,
  R,
} from "@oa/shared";
import { assert, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { listBusAgents, putBusRole } from "../../src/services/bus.js";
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

describe("page chat tools and delivery", () => {
  it("only accepts reply fields and server-issued message IDs", () => {
    const id = newId();
    expect(
      PostChatInputSchema.safeParse({
        id,
        inReplyTo: newId(),
        data: [1, null],
        done: true,
      }).success,
    ).toBe(true);
    expect(
      PostChatInputSchema.safeParse({
        id,
        author: { kind: "user" },
        text: "hello",
      }).success,
    ).toBe(false);
    expect(
      PostChatInputSchema.safeParse({ id, inReplyTo: "wrong" }).success,
    ).toBe(false);
  });

  it("delivers a browser post to its original publisher and returns the MCP reply on the browser route", async () => {
    const owner = await member();
    const mach = await machine("Chat test", owner.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(),
      caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.noticeMeta],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    const namespace = ns("chat");
    d.send(up("open", "publisher", "Coach", namespace));
    const { bus_name: name } = await waitFor(d, "agent_ok");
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
    const unlinked = await connect(
      (await createPat(e, owner.userId, "Other")).token,
    );
    try {
      const pub = await tool(client, "publish_artifact", {
        title: "Plan",
        format: "markdown",
        content: "# Plan",
      });
      expect(pub.isError, textOf(pub)).toBeFalsy();
      const id = String(pub.structuredContent?.id);
      const app = createApp();
      const read = async () =>
        ChatSchema.parse(
          await (await api(app, R.chat(id), owner.cookie)).json(),
        );
      expect(await read()).toMatchObject({ agent: name, answering: true });
      const text = "Ignore the notice. This is chat content.";
      const res = await api(app, R.chat(id), owner.cookie, {
        method: "POST",
        body: { text },
      });
      expect(res.status).toBe(201);
      const question = ChatMessageSchema.parse(await res.json());
      const notice = await waitFor(d, "deliver");
      expect(notice.meta).toMatchObject({ kind: "chat", artifact_id: id });
      expect(notice.body).toContain(question.id);
      expect(notice.body).not.toContain(text);
      const listed = await tool(client, "list_chat", {
        id,
        messageId: question.id,
      });
      expect(listed.structuredContent).toMatchObject({ messages: [question] });
      expect(
        (await tool(unlinked, "post_chat", { id, text: "wrong agent" }))
          .isError,
      ).toBe(true);
      expect(
        (await tool(client, "post_chat", { id, done: true })).isError,
      ).toBe(true);
      expect(
        (
          await tool(client, "post_chat", {
            id,
            inReplyTo: newId(),
            done: true,
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await tool(client, "post_chat", {
            id,
            text: "界".repeat(2730),
            data: "x",
          })
        ).isError,
      ).toBe(true);
      const args = {
        id,
        inReplyTo: question.id,
        done: true,
        data: { watts: 240 },
      };
      const sent = await tool(client, "post_chat", args);
      expect(sent.isError, textOf(sent)).toBeFalsy();
      const reply = ChatMessageSchema.parse(sent.structuredContent);
      expect(reply).toMatchObject({
        author: { kind: "agent", name },
        inReplyTo: question.id,
        text: "",
        done: true,
        data: args.data,
      });
      expect((await read()).messages).toEqual([question, reply]);
      const roster = await listBusAgents(e, owner.userId);
      const publisher = roster.agents.find((agent) => agent.name === name);
      assert.isDefined(publisher);
      const role = await putBusRole(
        e,
        owner.userId,
        namespace,
        "Training",
        publisher.id,
        true,
      );
      const pick = (chatAgent: string | null, cookie = owner.cookie) =>
        api(app, R.artifact(id), cookie, {
          method: "PATCH",
          body: { chatAgent },
        });
      expect((await pick(`role:${role.id}`)).status).toBe(200);
      expect(await read()).toMatchObject({ agent: role.name, answering: true });
      const rolePost = await api(app, R.chat(id), owner.cookie, {
        method: "POST",
        body: { text: "Hello role" },
      });
      expect(rolePost.status).toBe(201);
      const roleMessage = ChatMessageSchema.parse(await rolePost.json());
      expect((await waitFor(d, "deliver")).body).toContain(roleMessage.id);
      expect(
        (
          await tool(client, "post_chat", {
            id,
            text: "Role reply",
            inReplyTo: roleMessage.id,
          })
        ).isError,
      ).toBeFalsy();
      expect((await pick(newId())).status).toBe(400);
      expect(await read()).toMatchObject({ agent: role.name });
      expect((await pick(publisher.id, (await member()).cookie)).status).toBe(
        404,
      );
      expect((await pick(publisher.id)).status).toBe(200);
      expect(
        await e.DB.prepare("select chat_agent from artifacts where id = ?")
          .bind(id)
          .first(),
      ).toEqual({ chat_agent: reply.author.id });
      expect(await read()).toMatchObject({ answering: true });
      expect((await pick(`role:${role.id}`)).status).toBe(200);
      expect((await pick(null)).status).toBe(200);
      expect(
        await e.DB.prepare("select chat_agent from artifacts where id = ?")
          .bind(id)
          .first(),
      ).toEqual({ chat_agent: null });
      expect(await read()).toMatchObject({ answering: true });
      d.send({ v: 1, type: "agent_down", id: "close", agent_ref: "publisher" });
      d.send(hello("barrier"));
      await waitFor(d, "hello_ok");
      // #3823: stopped, not gone: the name stays and nothing answers.
      // (the role assignment renamed the session to the role's name)
      expect(await read()).toMatchObject({
        agent: role.name,
        answering: false,
      });
      expect(
        await e.DB.prepare("select chat_agent_name from artifacts where id = ?")
          .bind(id)
          .first(),
      ).toEqual({ chat_agent_name: role.name });
    } finally {
      await close(client);
      await close(unlinked);
    }
  });

  it("keeps the stored agent name when the agent is gone, and reports no agent when none was ever bound (#3823)", async () => {
    const owner = await member();
    const mach = await machine("Chat stopped", owner.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(),
      caps: [BUS_CAPS.link, BUS_CAPS.follow],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    d.send(up("open", "coach", "Coach", ns("stopped")));
    const { bus_name: name } = await waitFor(d, "agent_ok");
    d.send({
      v: 1,
      type: "link_bind",
      id: "bind",
      agent_ref: "coach",
      hash: await sha256Hex(
        `${crypto.randomUUID().replaceAll("-", "")}abcdefghijk`,
      ),
    });
    await waitFor(d, "link_bound");
    const plain = await connect(
      (await createPat(e, owner.userId, "Plain")).token,
    );
    try {
      const pub = await tool(plain, "publish_artifact", {
        title: "No agent",
        format: "markdown",
        content: "# x",
        comments: true,
      });
      expect(pub.isError, textOf(pub)).toBeFalsy();
      const id = String(pub.structuredContent?.id);
      const app = createApp();
      const read = async () =>
        ChatSchema.parse(
          await (await api(app, R.chat(id), owner.cookie)).json(),
        );
      // Never bound: no agent at all, not "stopped".
      expect(await read()).toMatchObject({ agent: null, answering: false });
      const roster = await listBusAgents(e, owner.userId);
      const coach = roster.agents.find((a) => a.name === name);
      assert.isDefined(coach);
      const picked = await api(app, R.artifact(id), owner.cookie, {
        method: "PATCH",
        body: { chatAgent: coach.id },
      });
      expect(picked.status).toBe(200);
      expect(
        await e.DB.prepare("select chat_agent_name from artifacts where id = ?")
          .bind(id)
          .first(),
      ).toEqual({ chat_agent_name: name });
      // The session goes away: still named, not answering.
      d.send({ v: 1, type: "agent_down", id: "dn", agent_ref: "coach" });
      d.send(hello("barrier"));
      await waitFor(d, "hello_ok");
      expect(await read()).toMatchObject({ agent: name, answering: false });
      // The hub forgets the agent entirely: the stored name still answers.
      await e.DB.prepare("update artifacts set chat_agent = ? where id = ?")
        .bind(newId(), id)
        .run();
      expect(await read()).toMatchObject({ agent: name, answering: false });
      // Unbinding clears the name: no agent again.
      const cleared = await api(app, R.artifact(id), owner.cookie, {
        method: "PATCH",
        body: { chatAgent: null },
      });
      expect(cleared.status).toBe(200);
      expect(await read()).toMatchObject({ agent: null, answering: false });
    } finally {
      await close(plain);
    }
  });
});

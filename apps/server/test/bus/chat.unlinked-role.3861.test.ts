import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
} from "@oa/bus-protocol";
import { BusRolesSchema, ChatSchema, R } from "@oa/shared";
import { assert, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { listBusAgents, putBusRole } from "../../src/services/bus.js";
import { UNLINKED_CHAT_AGENT_ERROR } from "../../src/services/chat.js";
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

describe("page chat unlinked role guard (#3861)", () => {
  it("marks unlinked role holders as holderLinked=false, rejects saving them with an actionable error, and accepts linked role holders", async () => {
    const owner = await member();
    const mach = await machine("Chat 3861", owner.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(),
      caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.noticeMeta],
    } as ClientFrame);
    await waitFor(d, "hello_ok");

    const namespace = ns("chat3861");

    // 1. Unlinked session on the bus (no link_bind proof)
    d.send(up("open-unlinked", "unlinked-ref", "Unlinked 3861", namespace));
    const { bus_name: unlinkedName } = await waitFor(d, "agent_ok");

    // 2. Linked session on the bus (with link_bind proof)
    d.send(up("open-linked", "linked-ref", "Linked 3861", namespace));
    const { bus_name: linkedName } = await waitFor(d, "agent_ok");
    const proof = `${crypto.randomUUID().replaceAll("-", "")}abcdefghijk`;
    d.send({
      v: 1,
      type: "link_bind",
      id: "bind-linked",
      agent_ref: "linked-ref",
      hash: await sha256Hex(proof),
    });
    await waitFor(d, "link_bound");

    const plain = await connect(
      (await createPat(e, owner.userId, "Plain")).token,
    );
    const linkedClient = await connect(
      (await createPat(e, owner.userId, "Linked")).token,
      { headers: { [LINK_PROOF_HEADER]: proof } },
    );

    try {
      const pub = await tool(plain, "publish_artifact", {
        title: "Chat 3861 page",
        format: "markdown",
        content: "# Hello",
        comments: true,
      });
      expect(pub.isError, textOf(pub)).toBeFalsy();
      const id = String(pub.structuredContent?.id);

      const roster = await listBusAgents(e, owner.userId);
      const unlinkedAgent = roster.agents.find((a) => a.name === unlinkedName);
      const linkedAgent = roster.agents.find((a) => a.name === linkedName);
      assert.isDefined(unlinkedAgent);
      assert.isDefined(linkedAgent);
      expect(unlinkedAgent.linked).toBeFalsy();
      expect(linkedAgent.linked).toBe(true);

      const unlinkedRole = await putBusRole(
        e,
        owner.userId,
        namespace,
        "UnlinkedRole",
        unlinkedAgent.id,
        true,
      );
      const linkedRole = await putBusRole(
        e,
        owner.userId,
        namespace,
        "LinkedRole",
        linkedAgent.id,
        true,
      );

      const app = createApp();

      // GET /api/v1/bus/roles exposes holderLinked accurately for both roles
      const rolesRes = await api(app, R.busRoles, owner.cookie);
      expect(rolesRes.status).toBe(200);
      const { roles } = BusRolesSchema.parse(await rolesRes.json());
      expect(roles.find((r) => r.id === unlinkedRole.id)?.holderLinked).toBe(
        false,
      );
      expect(roles.find((r) => r.id === linkedRole.id)?.holderLinked).toBe(
        true,
      );

      const pick = (chatAgent: string | null) =>
        api(app, R.artifact(id), owner.cookie, {
          method: "PATCH",
          body: { chatAgent },
        });
      const readChat = async () =>
        ChatSchema.parse(
          await (await api(app, R.chat(id), owner.cookie)).json(),
        );

      // Reject saving a role held by an unlinked session
      const badRole = await pick(`role:${unlinkedRole.id}`);
      expect(badRole.status).toBe(400);
      const badRoleBody = (await badRole.json()) as {
        error: { message: string };
      };
      expect(badRoleBody.error.message).toBe(UNLINKED_CHAT_AGENT_ERROR);
      expect(badRoleBody.error.message).toContain("/mcp");
      expect(badRoleBody.error.message).toContain("Reconnect");
      expect(await readChat()).toMatchObject({ agent: null, answering: false });

      // Reject saving an unlinked agent id directly as well
      const badAgent = await pick(unlinkedAgent.id);
      expect(badAgent.status).toBe(400);
      const badAgentBody = (await badAgent.json()) as {
        error: { message: string };
      };
      expect(badAgentBody.error.message).toBe(UNLINKED_CHAT_AGENT_ERROR);
      expect(await readChat()).toMatchObject({ agent: null, answering: false });

      // Accept saving a role held by a linked session and resolve in GET /chat
      const goodRole = await pick(`role:${linkedRole.id}`);
      expect(goodRole.status).toBe(200);
      expect(await readChat()).toMatchObject({
        agent: linkedRole.name,
        answering: true,
      });

      // Verify messages actually deliver to the linked role holder
      const post = await api(app, R.chat(id), owner.cookie, {
        method: "POST",
        body: { text: "Can you see this?" },
      });
      expect(post.status).toBe(201);
      const notice = await waitFor(d, "deliver");
      expect(notice.meta).toMatchObject({ kind: "chat", artifact_id: id });
    } finally {
      await close(plain);
      await close(linkedClient);
      d.close();
    }
  });
});

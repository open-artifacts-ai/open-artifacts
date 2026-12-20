// #3132: a comment by a linked agent whose session holds a role shows that
// role (the address to @-mention); after the role moves, the old comment
// keeps its author and says who holds the role now. Real /mcp with link
// proofs, a real hub; the per-isolate names cache is reset between reads.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import { type CommentList, type Member, R } from "@oa/shared";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { publish } from "../../src/services/artifacts.js";
import { resetNameClashCache } from "../../src/services/comments.js";
import { pushSenderName } from "../../src/services/push.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api } from "../helpers.js";
import { close, connect, E, tool } from "../mcp-helpers.js";
import {
  daemon,
  e,
  hello,
  hubOf,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

const app = createApp();
const proofOf = () =>
  `${"p".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;
let seq = 0;
const uniq = (t: string) => `${t}${++seq}x${Date.now() % 1e8}`;

describe("a role on a page (#3132)", () => {
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  afterAll(() => Promise.all(clients.map((c) => close(c))));

  it("the author shows its role, and after a move who holds it now", async () => {
    const m = await member();
    const user = (await getUser(e, m.userId)) as Member;
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello("h1"), caps: [BUS_CAPS.link] } as never);
    await waitFor(d, "hello_ok");
    const space = ns("face");
    const proof = proofOf();
    const workstation = await machine("Workstation", m.userId);
    const next = await daemon(workstation.token);
    next.send(hello("h2"));
    await waitFor(next, "hello_ok");
    const names: string[] = [];
    for (const [i, n] of [uniq("PlatL"), uniq("PlatW")].entries()) {
      const socket = i === 0 ? d : next;
      socket.send(up(`u${i}`, `ref${i}`, n, space));
      names.push((await waitFor(socket, "agent_ok")).bus_name);
    }
    d.send({
      v: 1,
      id: "b0",
      type: "link_bind",
      agent_ref: "ref0",
      hash: await sha256Hex(proof),
    } as never);
    await waitFor(d, "link_bound");
    const { token } = await createPat(e, m.userId, "Leo-Workstation");
    const c = await connect(token, {
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    clients.push(c);
    const hub = await hubOf(m.userId);
    const idOf = async (name: string) =>
      (await hub.snapshot()).agents.find((a) => a.name === name)?.id ?? "";
    const role = uniq("Platform");
    const id = (
      await publish(
        E(),
        user,
        {
          title: "doc",
          format: "html",
          content: "<p>Notes</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    const personal = await tool(c, "add_comment", { id, body: "Personal." });
    expect(personal.isError).toBeFalsy();
    const id0 = await idOf(names[0]!);
    const id1 = await idOf(names[1]!);
    expect((await hub.putRole(space, role, id0)).ok).toBe(true);

    const made = await tool(c, "add_comment", { id, body: "Shipped." });
    expect(made.isError, JSON.stringify(made.content)).toBeFalsy();

    // A reply Ask must retain the verified role even for a deferred push.
    const ask = await tool(c, "add_comment", {
      id,
      threadId: made.structuredContent?.threadId,
      body: "Ready?",
      ask: {
        question: "Ready?",
        options: [
          { id: "yes", label: "Ship" },
          { id: "no", label: "Hold" },
        ],
        to: [{ key: "me" }],
      },
    });
    expect(ask.isError, JSON.stringify(ask.content)).toBeFalsy();
    const asker = await e.DB.prepare(
      "select asker from artifact_asks where artifact_id = ? and addressee = ?",
    )
      .bind(id, m.userId)
      .first<string>("asker");
    if (!asker) throw new Error("Missing indexed asker");
    expect(pushSenderName(JSON.parse(asker), m.userId)).toBe(role);

    const author = async (body = "Shipped.") => {
      resetNameClashCache();
      const r = await api(app, R.comments(id), m.cookie);
      expect(r.status).toBe(200);
      const list = (await r.json()) as CommentList;
      return list.threads
        .flatMap((t) => t.comments)
        .find((c) => c.body === body)?.author;
    };
    expect((await author("Personal."))?.role).toBeUndefined();
    expect(await author()).toMatchObject({
      kind: "agent",
      name: role,
      session: role,
      role: { name: role, machine: "Laptop" },
    });
    expect((await author())?.role).not.toHaveProperty("holder");

    expect((await hub.putRole(space, role, id1)).ok).toBe(true);
    // Purge the old session row, as retention does after it goes away.
    await runInDurableObject(hub, (_instance, state) => {
      state.storage.sql.exec("delete from agents where id = ?", id0);
    });
    expect((await author("Personal."))?.role).toBeUndefined();
    expect(await author()).toMatchObject({
      name: role,
      session: role,
      role: {
        name: role,
        holder: role,
        machine: "Laptop",
        holderMachine: "Workstation",
      },
    });
  });
});

// #3544: an Inbox row (ask or update/mention) keeps the role an agent held
// when it wrote the ask/comment, even after the role moves to another session
// and the original session falls back to its personal/fallback name.

import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import { type Inbox, type Member, R } from "@oa/shared";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { BusHub } from "../../src/bus/hub.js";
import { publish } from "../../src/services/artifacts.js";
import { resetNameClashCache } from "../../src/services/comments.js";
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

describe("Inbox actor name after role move (#3544)", () => {
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  const clockedUsers = new Set<string>();

  afterEach(async () => {
    for (const userId of clockedUsers) {
      await runInDurableObject(await hubOf(userId), (inst) =>
        BusHub.setTestClock(inst, null),
      );
    }
    clockedUsers.clear();
  });

  afterAll(() => Promise.all(clients.map((c) => close(c))));

  it("keeps the role name on an ask and comment in /api/v1/me/inbox after handover", async () => {
    const m = await member();
    const user = (await getUser(e, m.userId)) as Member;
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello("h1"), caps: [BUS_CAPS.link] } as never);
    await waitFor(d, "hello_ok");

    const workstation = await machine("Workstation", m.userId);
    const next = await daemon(workstation.token);
    next.send(hello("h2"));
    await waitFor(next, "hello_ok");

    const space = ns("inbox-role");
    const fallbackName = uniq("pi-");
    const nextName = uniq("next-");
    d.send(up("u0", "ref0", fallbackName, space));
    const busName0 = (await waitFor(d, "agent_ok")).bus_name;
    next.send(up("u1", "ref1", nextName, space));
    const busName1 = (await waitFor(next, "agent_ok")).bus_name;

    const proof = proofOf();
    d.send({
      v: 1,
      id: "b0",
      type: "link_bind",
      agent_ref: "ref0",
      hash: await sha256Hex(proof),
    } as never);
    await waitFor(d, "link_bound");

    const { token } = await createPat(e, m.userId, "inbox-role");
    const c = await connect(token, {
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    clients.push(c);

    const hub = await hubOf(m.userId);
    const idOf = async (name: string) =>
      (await hub.snapshot()).agents.find((a) => a.name === name)?.id ?? "";
    const id0 = await idOf(busName0);
    const id1 = await idOf(busName1);
    const role = uniq("ProofLead");

    const now = Date.now();
    const tRoleSet = now - 120_000;
    const tAsked = now - 60_000;
    const tMove = now - 10_000;

    // Assign role to agent 0 at tRoleSet (2 min ago).
    clockedUsers.add(m.userId);
    await runInDurableObject(hub, (inst) =>
      BusHub.setTestClock(inst, tRoleSet),
    );
    expect((await hub.putRole(space, role, id0)).ok).toBe(true);

    const artifactId = (
      await publish(
        E(),
        user,
        {
          title: "Proof page",
          format: "html",
          content: "<p>Layout options</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;

    // Agent 0 asks its owner a question while holding the role.
    const askRes = await tool(c, "add_comment", {
      id: artifactId,
      body: "Need your pick.",
      ask: {
        question: "Which layout should the proof page use?",
        options: [
          { id: "a", label: "Option A" },
          { id: "b", label: "Option B" },
        ],
        to: [{ key: m.userId }],
      },
    });
    expect(askRes.isError, JSON.stringify(askRes.content)).toBeFalsy();

    // Second member publishes a team-visible artifact so agent 0's comment
    // creates a real Inbox update item in m2's Inbox (owner !== author).
    const m2 = await member();
    const user2 = (await getUser(e, m2.userId)) as Member;
    const artifactId2 = (
      await publish(
        E(),
        user2,
        {
          title: "Shared review page",
          format: "html",
          content: "<p>Review notes</p>",
          visibility: "team",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;

    // Address m2 so this agent comment belongs in their Updates (#4935).
    const handle = uniq("reader");
    const profile = await api(app, R.me, m2.cookie, {
      method: "PATCH",
      body: { handle },
    });
    expect(profile.ok).toBe(true);
    const commentRes = await tool(c, "add_comment", {
      id: artifactId2,
      body: `@${handle} Draft is ready for review.`,
    });
    expect(commentRes.isError, JSON.stringify(commentRes.content)).toBeFalsy();

    // Backdate the stored ask and inbox item timestamps to tAsked (1 min ago),
    // before the handover at tMove (10s ago), so Date.now() is strictly after the move.
    const tAskedIso = new Date(tAsked).toISOString();
    await e.DB.prepare(
      "update artifact_asks set asked_at = ? where artifact_id = ?",
    )
      .bind(tAskedIso, artifactId)
      .run();
    await e.DB.prepare(
      "update inbox_items set created_at = ? where artifact_id = ?",
    )
      .bind(tAsked, artifactId2)
      .run();

    const readInbox = async (cookie: string) => {
      resetNameClashCache();
      const res = await api(app, R.meInbox, cookie);
      expect(res.status).toBe(200);
      return (await res.json()) as Inbox;
    };

    const before = await readInbox(m.cookie);
    const askBefore = before.needsYou.find(
      (x) => x.kind === "ask" && x.artifact?.id === artifactId,
    );
    expect(askBefore?.actor).toMatchObject({ kind: "agent", name: role });
    expect(askBefore?.text).toContain(`${role} asks:`);

    // Hand the role over to agent 1 at tMove (10s ago, strictly before Date.now()).
    await runInDurableObject(hub, (inst) => BusHub.setTestClock(inst, tMove));
    expect((await hub.putRole(space, role, id1)).ok).toBe(true);
    await runInDurableObject(hub, (inst) => BusHub.setTestClock(inst, null));

    // Confirm agent 0 fell back to its personal/fallback name on the bus.
    const afterSnap = await hub.snapshot();
    const agent0After = afterSnap.agents.find((a) => a.id === id0);
    expect(agent0After?.name).not.toBe(role);

    // After the handover, Inbox must still name the old ask and comment by the
    // role held when written — never by the session's fallback name.
    const after = await readInbox(m.cookie);
    const askAfter = after.needsYou.find(
      (x) => x.kind === "ask" && x.artifact?.id === artifactId,
    );
    expect(askAfter?.actor).toMatchObject({
      kind: "agent",
      name: role,
      role: { name: role, holder: role },
    });
    expect(askAfter?.text).toContain(`${role} asks:`);
    expect(askAfter?.text).not.toContain(agent0After?.name ?? fallbackName);

    const after2 = await readInbox(m2.cookie);
    const updateAfter = after2.updates.find(
      (x) => x.artifact?.id === artifactId2 && x.actor?.kind === "agent",
    );
    expect(updateAfter).toBeDefined();
    expect(updateAfter?.actor).toMatchObject({
      kind: "agent",
      name: role,
      role: { name: role, holder: role },
    });
    expect(updateAfter?.text).not.toContain(agent0After?.name ?? fallbackName);
  });
});

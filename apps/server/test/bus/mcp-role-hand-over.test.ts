// #3393: role handover over /mcp (bus_role_propose) always requires browser
// confirmation — even when called by the role's live linked holder. Once the
// member opens and confirms the returned link in their browser, the role moves
// and the old session's open ask answer reaches the new holder.
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import { type Member, R } from "@oa/shared";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { sessionCookieName, signSession } from "../../src/auth/session.js";
import { publish } from "../../src/services/artifacts.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api } from "../helpers.js";
import { close, connect, E, tool } from "../mcp-helpers.js";
import { confirmBrowser } from "./confirm-browser.js";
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
const APP = "http://app.localhost";
const browser = confirmBrowser(app, APP, "/bus/roles/confirm");
const proofOf = () =>
  `${"p".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;
let seq = 0;
const uniq = (t: string) => `${t}${++seq}x${Date.now() % 1e8}`;

async function freshCookie(uid: string): Promise<string> {
  const row = await e.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(uid)
    .first<{ e: number }>();
  const now = Date.now();
  return `${sessionCookieName(e)}=${await signSession(e, uid, now, {
    provider: "access",
    epoch: row?.e ?? 0,
    authAt: now,
  })}`;
}

const csrfOf = (body: string) => {
  const m = /name="csrf" value="([^"]+)"/.exec(body);
  if (!m?.[1]) throw new Error("no csrf field on the page");
  return m[1];
};

const secretOf = (confirmUrl: string) => {
  const m = /\/bus\/roles\/confirm#([A-Za-z0-9_-]{43})$/.exec(confirmUrl);
  if (!m?.[1]) throw new Error(`no confirm link: ${confirmUrl}`);
  return m[1];
};

type Clients = Awaited<ReturnType<typeof connect>>[];

/** A member, one daemon, agents `Old` and `New` linked over MCP, and an unlinked client. */
async function setup(clients: Clients) {
  const m = await member();
  const user = (await getUser(e, m.userId)) as Member;
  const mach = await machine("Laptop", m.userId);
  const d = await daemon(mach.token);
  d.send({
    ...hello("h1"),
    caps: [BUS_CAPS.link, BUS_CAPS.follow],
  } as never);
  await waitFor(d, "hello_ok");
  const space = ns("hand");
  const names = [uniq("Old"), uniq("New")];
  const proofs = [proofOf(), proofOf()];
  const agents: { ref: string; name: string }[] = [];
  for (const [i, proof] of proofs.entries()) {
    d.send(up(`u${i}`, `ref${i}`, names[i] as string, space));
    const name = (await waitFor(d, "agent_ok")).bus_name;
    d.send({
      v: 1,
      id: `b${i}`,
      type: "link_bind",
      agent_ref: `ref${i}`,
      hash: await sha256Hex(proof),
    } as never);
    await waitFor(d, "link_bound");
    agents.push({ ref: `ref${i}`, name });
  }
  const { token } = await createPat(e, m.userId, "hand");
  const linked = await Promise.all(
    proofs.map((p) => connect(token, { headers: { [LINK_PROOF_HEADER]: p } })),
  );
  // A PAT that never linked (#3593: the linked PAT's proof-less writes are refused).
  const unlinked = await connect(
    (await createPat(e, m.userId, "hand-anon")).token,
  );
  clients.push(...linked, unlinked);
  const hub = await hubOf(m.userId);
  const agentId = async (name: string) => {
    const a = (await hub.snapshot()).agents.find((x) => x.name === name);
    if (!a) throw new Error(`no open agent ${name}`);
    return a.id;
  };
  const role = uniq("platform");
  const set = await hub.putRole(space, role, await agentId(agents[0]!.name));
  if (!set.ok) throw new Error(set.reason);
  return {
    m,
    user,
    d,
    hub,
    space,
    role,
    agents,
    old: linked[0]!,
    next: linked[1]!,
    unlinked,
  };
}

const audits = async (uid: string) =>
  (
    await e.DB.prepare(
      "select action from audit_events where target_id = ? and action like 'bus.role.%' order by at",
    )
      .bind(uid)
      .all<{ action: string }>()
  ).results.map((r) => r.action);

describe("role handover over /mcp always requires browser confirmation (#3393)", () => {
  const clients: Clients = [];
  afterAll(() => Promise.all(clients.map((c) => close(c))));

  it("even the live linked holder only proposes; the role moves only after browser confirmation", async () => {
    const s = await setup(clients);
    const [old, next] = s.agents;
    const id = (
      await publish(
        E(),
        s.user,
        {
          title: "doc",
          format: "html",
          content: "<p>Roll the host?</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    const made = await tool(s.old, "add_comment", {
      id,
      body: "Ready to roll?",
      ask: {
        question: "Roll the PostHog host?",
        options: [
          { id: "roll", label: "Roll it" },
          { id: "wait", label: "Not yet" },
        ],
        to: [{ key: s.m.userId }],
      },
    });
    expect(made.isError, JSON.stringify(made.content)).toBeFalsy();

    // The live linked holder calls bus_role_propose: must propose, never move at once.
    const r = await tool(s.old, "bus_role_propose", {
      action: "set",
      namespace: s.space,
      name: s.role,
      agent: next!.name,
    });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(r.structuredContent).toHaveProperty("confirmUrl");
    const text = JSON.stringify(r.content);
    expect(text).toContain("directly to the user in chat");
    expect(text).toContain(
      "Never publish it in an artifact, comment, or Ask card",
    );
    expect(text).toContain("never claims or transfers roles");
    expect(r.structuredContent).not.toHaveProperty("handedOver");
    const confirmUrl = (r.structuredContent as { confirmUrl: string })
      .confirmUrl;
    const secret = secretOf(confirmUrl);

    // Role has NOT moved yet (still held by old, whose bus name is the role).
    const [before] = (await s.hub.listRoles()).filter((x) => x.name === s.role);
    expect(before?.holderName).toBe(s.role);
    expect(await audits(s.m.userId)).toEqual(["bus.role.proposed"]);

    // Member confirms the returned link in their browser -> role moves now.
    const cookie = await freshCookie(s.m.userId);
    const page = await browser.get(secret, { cookie }, e);
    expect(page.status).toBe(200);
    const confirm = await browser.post(
      secret,
      { cookie },
      [
        ["csrf", csrfOf(await page.text())],
        ["decision", "confirm"],
      ],
      e,
    );
    expect(confirm.status).toBe(200);
    const [after] = (await s.hub.listRoles()).filter((x) => x.name === s.role);
    expect(after?.holderName).toBe(s.role);
    expect(await audits(s.m.userId)).toEqual([
      "bus.role.proposed",
      "bus.role.confirmed",
      "bus.role.moved",
    ]);
    const movedRow = await e.DB.prepare(
      "select actor_cred_kind as cred, detail from audit_events where target_id = ? and action = 'bus.role.moved'",
    )
      .bind(s.m.userId)
      .first<{ cred: string; detail: string }>();
    expect(movedRow?.cred).toBe("session");
    expect(JSON.parse(movedRow?.detail ?? "{}")).toMatchObject({
      by: "member",
    });

    // The old session closes; the member answers its ask -> answer reaches the new holder.
    s.d.send({ v: 1, id: "down", type: "agent_down", agent_ref: old!.ref });
    const t = made.structuredContent as { threadId: string; commentId: string };
    const res = await api(
      app,
      R.commentAnswer(id, t.threadId, t.commentId),
      s.m.cookie,
      { method: "POST", body: { optionId: "roll" } },
    );
    expect(res.status).toBe(200);
    let moved = "";
    for (;;) {
      const f = await s.d.next();
      if (f.type !== "deliver") continue;
      if (f.body?.startsWith("A proposal would move your role ")) continue;
      if (f.body?.startsWith("You now hold ")) continue;
      if (f.body?.startsWith("Your role ")) {
        expect(f.to_ref).toBe(old!.ref);
        moved = f.body;
        continue;
      }
      expect(f.to_ref).toBe(next!.ref);
      break;
    }
    expect(moved).toContain(`moved to ${next!.name}`);
  });

  it("any non-holder session also only proposes, linked or not", async () => {
    const s = await setup(clients);
    const [old, next] = s.agents;
    for (const c of [s.next, s.unlinked]) {
      const r = await tool(c, "bus_role_propose", {
        action: "set",
        namespace: s.space,
        name: s.role,
        agent: next!.name,
      });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      expect(r.structuredContent).toHaveProperty("confirmUrl");
      expect(r.structuredContent).not.toHaveProperty("handedOver");
    }
    const [role] = (await s.hub.listRoles()).filter((x) => x.name === s.role);
    expect(role?.holderName).toBe(s.role);
    expect(await audits(s.m.userId)).toEqual([
      "bus.role.proposed",
      "bus.role.proposed",
    ]);
  });

  it("the holder naming itself, or no open agent, changes nothing", async () => {
    const s = await setup(clients);
    const self = await tool(s.old, "bus_role_propose", {
      action: "set",
      namespace: s.space,
      name: s.role,
      agent: s.role,
    });
    expect(self.isError).toBe(true);
    const none = await tool(s.old, "bus_role_propose", {
      action: "set",
      namespace: s.space,
      name: s.role,
      agent: uniq("nobody"),
    });
    expect(none.isError).toBe(true);
    const [role] = (await s.hub.listRoles()).filter((x) => x.name === s.role);
    expect(role?.holderName).toBe(s.role);
    expect(await audits(s.m.userId)).toEqual([]);
  });
});

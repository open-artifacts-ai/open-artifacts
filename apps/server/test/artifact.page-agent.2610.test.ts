import { env } from "cloudflare:workers";
import {
  type ArtifactSummary,
  type BusNotice,
  type Member,
  newId,
  R,
  type CommentThread as Thread,
  type VersionInfo,
} from "@oa/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { faceOf } from "../src/services/agent-display.js";
import type { AgentAttr } from "../src/services/agent-usage.js";
import { list, publish } from "../src/services/artifacts.js";
import {
  installDelivery,
  type NoticeDelivery,
} from "../src/services/bus-delivery.js";
import {
  addThread,
  artifactAgents,
  type CommentWho,
} from "../src/services/comments.js";
import { follow } from "../src/services/follows.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { connectBusAgents } from "./bus/helpers.js";
import { listenEachOther } from "./held-listens.js";
import { api, login } from "./helpers.js";

// #2610 (server half): GET R.artifact carries `pageAgent` for members only; a
// guest and a signed-out visitor get the person (by public name) and no agent
// anywhere; a new thread notifies the page's agent unless `notifyPageAgent: false`.

const E = env as unknown as Env;
const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

class FakeBus implements NoticeDelivery {
  sent: { userId: string; notice: BusNotice }[] = [];
  async deliver(_e: Env, userId: string, notice: BusNotice) {
    this.sent.push({ userId, notice });
    return "delivered" as const;
  }
}
const bus = new FakeBus();
let prev: NoticeDelivery;
beforeAll(() => {
  prev = installDelivery(bus);
});
afterAll(() => installDelivery(prev));
beforeEach(async () => {
  bus.sent = [];
  await E.DB.prepare(
    "delete from counters where key like 'notice:mention:%'",
  ).run();
});

type U = { userId: string; member: Member; email: string; cookie: string };
async function mk(prefix: string, role: "member" | "guest" = "member") {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  return {
    ...l,
    email,
    member: (await getUser(E, l.userId)) as Member,
  } as U;
}
let owner: U;
let editor: U;
let guest: U;
beforeAll(async () => {
  owner = await mk("pa-owner");
  editor = await mk("pa-editor");
  guest = await mk("pa-guest", "guest");
  await E.DB.prepare(
    "update users set display_name = 'Olive Owner' where id = ?",
  )
    .bind(owner.userId)
    .run();
  await listenEachOther(E, [owner.userId, editor.userId]);
  await connectBusAgents(owner.userId, [
    { identityId: "id-pub-pa-1", namespace: "ns-o", name: "Design" },
    { identityId: "id-pi-pa-1", namespace: "ns-o", name: "Pi" },
  ]);
  await connectBusAgents(editor.userId, [
    { identityId: "id-pub-pa-2", namespace: "ns-o", name: "Design" },
  ]);
});

const LINKED: AgentAttr = {
  name: "Design",
  version: null,
  identity: {
    identityId: "id-pub-pa-1",
    namespace: "ns-o",
    name: "Design",
    kind: "claude-code",
  },
};
async function page(
  over: {
    publisher?: AgentAttr | null;
    visibility?: string;
    image?: boolean;
  } = {},
) {
  const a = await publish(
    E,
    owner.member,
    (over.image
      ? {
          title: "img",
          format: "image",
          entry: "a.svg",
          files: {
            "a.svg":
              '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>',
          },
          visibility: over.visibility ?? "private",
        }
      : {
          title: "doc",
          format: "html",
          content: "<p>x</p>",
          visibility: over.visibility ?? "private",
        }) as never,
    over.publisher === undefined ? LINKED : over.publisher,
    undefined,
    "create",
  );
  await putShare(E, owner.member, a.id, {
    email: editor.email,
    role: "editor",
  });
  return a.id;
}
const get = async (id: string, u: U | null) => {
  const r = await api(app, R.artifact(id), u?.cookie ?? null);
  expect(r.status).toBe(200);
  return (await r.json()) as ArtifactSummary & Record<string, unknown>;
};
const versions = async (id: string, u: U | null) =>
  (await (
    await api(app, R.versions(id), u?.cookie ?? null)
  ).json()) as VersionInfo[];

describe("GET artifact: pageAgent", () => {
  it("a member sees { key, name, for, me, linked, product, animal }; me is true only for the agent's own person", async () => {
    const id = await page();
    const o = await get(id, owner);
    expect(o.pageAgent).toEqual({
      key: expect.stringMatching(/^agent:[0-9a-f]{32}$/),
      name: "Design",
      for: "Olive Owner",
      me: true,
      linked: true,
      product: "OpenCode",
      animal: faceOf("id-pub-pa-1"),
    });
    const e = await get(id, editor);
    expect(e.pageAgent).toEqual({ ...o.pageAgent, me: false });
    expect(JSON.stringify(e.pageAgent)).not.toContain("@");
  });

  it("absent for a page a person published, and for a web publish with no linked agent", async () => {
    const id = await page({ publisher: null });
    expect(await get(id, owner)).not.toHaveProperty("pageAgent");
    const unlinked = await page({
      publisher: { name: "Claude", version: null },
    });
    expect(await get(unlinked, owner)).not.toHaveProperty("pageAgent");
  });

  it("absent when the publishing agent's person can no longer open the page", async () => {
    const id = await page({ publisher: null });
    // The editor's agent publishes version 2.
    await publish(
      E,
      editor.member,
      { id, content: "<p>y</p>", format: "html" } as never,
      {
        ...LINKED,
        identity: { ...LINKED.identity, identityId: "id-pub-pa-2" },
      } as AgentAttr,
      undefined,
      "version",
    );
    expect((await get(id, owner)).pageAgent).toMatchObject({
      name: "Design",
      me: false,
    });
    await E.DB.prepare(
      "delete from shares where artifact_id = ?1 and email = ?2",
    )
      .bind(id, editor.email)
      .run();
    expect(await get(id, owner)).not.toHaveProperty("pageAgent");
  });

  it("absent for a teammate when the owner turned off outside agent requests (#2577 S2), kept when held", async () => {
    const id = await page();
    // Another teammate NOT on owner's listen list (held): still sees pageAgent.
    const unlisted = await mk("pa-unlisted");
    await putShare(E, owner.member, id, {
      email: unlisted.email,
      role: "editor",
    });
    expect((await get(id, unlisted)).pageAgent).toMatchObject({
      name: "Design",
      for: "Olive Owner",
      me: false,
    });
    // Owner turns off outside requests: owner still sees pageAgent, teammates do not.
    await E.DB.prepare(
      `insert into notification_prefs (user_id, agent_requests_off, updated_at)
       values (?1, 1, ?2)
       on conflict (user_id) do update set agent_requests_off = 1, updated_at = excluded.updated_at`,
    )
      .bind(owner.userId, Date.now())
      .run();
    try {
      expect((await get(id, owner)).pageAgent).toMatchObject({
        name: "Design",
        me: true,
      });
      expect(await get(id, editor)).not.toHaveProperty("pageAgent");
      expect(await get(id, unlisted)).not.toHaveProperty("pageAgent");
    } finally {
      await E.DB.prepare(
        "update notification_prefs set agent_requests_off = 0 where user_id = ?1",
      )
        .bind(owner.userId)
        .run();
    }
  });

  it("a guest and a signed-out visitor get no agent anywhere, and the person by public name only", async () => {
    const id = await page({ visibility: "public" });
    for (const who of [guest, null]) {
      const a = await get(id, who);
      expect(a).not.toHaveProperty("pageAgent");
      expect(a.lastAgent).toBeNull();
      const v = await versions(id, who);
      expect(v.length).toBeGreaterThan(0);
      for (const x of v) expect(x.agent).toBeNull();
      const raw = JSON.stringify([a, v]);
      expect(raw).not.toContain("Design");
      expect(raw).not.toContain("id-pub-pa-1");
      expect(raw).not.toContain("animal");
    }
    // Signed out: the publisher's real name, never an email.
    const out = await versions(id, null);
    expect(out[0]?.createdBy).toMatchObject({
      name: "Olive Owner",
      email: null,
    });
    expect(JSON.stringify(out)).not.toContain(owner.email);
    // A member still sees the agent in the versions list.
    expect((await versions(id, editor))[0]?.agent?.name).toBeTruthy();
  });

  it("a signed-out visitor never gets the publisher's name when it is an address or empty", async () => {
    const id = await page({ visibility: "public" });
    await E.DB.prepare(
      "update users set display_name = null, name = ?1 where id = ?2",
    )
      .bind(owner.email, owner.userId)
      .run();
    try {
      const out = await versions(id, null);
      expect(out[0]?.createdBy.email).toBeNull();
      expect(out[0]?.createdBy.name).toBeNull();
      expect(JSON.stringify(out)).not.toContain(owner.email);
    } finally {
      await E.DB.prepare(
        "update users set display_name = 'Olive Owner' where id = ?",
      )
        .bind(owner.userId)
        .run();
    }
  });

  it("a token of a member and a capped caller: a restricted member gets none", async () => {
    const id = await page();
    const pat = (await createPat(E, owner.userId, "pa")).token;
    const t = await api(app, R.artifact(id), pat);
    expect(((await t.json()) as ArtifactSummary).pageAgent?.name).toBe(
      "Design",
    );
    const r = await mk("pa-restricted");
    await putShare(E, owner.member, id, { email: r.email, role: "viewer" });
    await E.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(r.userId)
      .run();
    const a = await get(id, r);
    expect(a).not.toHaveProperty("pageAgent");
    expect(a.lastAgent).toBeNull();
  });
});

describe("the ?agent= filter is no oracle for outsiders (#2610)", () => {
  it("a guest, a restricted member and an anonymous caller get nothing for a real or a fake agent name; the publisher gets the hit", async () => {
    const id = await page({ visibility: "public" });
    const r = await mk("pa-oracle-restricted");
    await E.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(r.userId)
      .run();
    const callers = [
      { kind: "user" as const, user: guest.member },
      { kind: "user" as const, user: r.member, cap: "restricted" as const },
      { kind: "anonymous" as const },
    ];
    const q = (agent: string) => ({ scope: "all", agent, limit: 50 }) as never;
    for (const c of callers) {
      const real = await list(E, c as never, q("Design")).catch(() => null);
      const fake = await list(E, c as never, q("No Such Agent")).catch(
        () => null,
      );
      expect(JSON.stringify(real)).toEqual(JSON.stringify(fake));
      expect(JSON.stringify(real)).not.toContain(id);
    }
    const member = await list(
      E,
      { kind: "user", user: owner.member } as never,
      q("Design"),
    );
    expect(JSON.stringify(member)).toContain(id);
  });
});

describe("a new thread notifies the page's agent by default", () => {
  const typed = (u: U): CommentWho => ({
    kind: "user",
    id: u.userId,
    typed: true,
  });
  const view = (u: U) => ({ userId: u.userId, short: null, moderator: true });
  const post = (
    id: string,
    who: CommentWho,
    u: U,
    anchor: unknown,
    extra: Record<string, unknown> = {},
  ) =>
    addThread(
      E,
      { id, format: "html", currentVersion: 1 } as never,
      who,
      view(u),
      { anchor, body: "look", ...extra },
      { moderator: true },
    ) as Promise<Thread>;
  const toAgent = (id: string) =>
    bus.sent.filter(
      (x) => x.userId === owner.userId && x.notice.artifactId === id,
    );
  const ANCHORS = {
    note: { kind: "note" },
    text: { kind: "text", exact: "x", prefix: "", suffix: "" },
    pin: { kind: "pin", x: 0.5, y: 0.5 },
  } as const;

  it.each(Object.entries(ANCHORS))(
    "a %s thread notifies the agent and lists it as a participant",
    async (_k, anchor) => {
      const id = await page({ image: _k === "pin" });
      const t = await post(id, typed(editor), editor, anchor);
      expect(toAgent(id)).toHaveLength(1);
      expect(t.agents?.some((p) => p.name === "Design")).toBe(true);
    },
  );

  it.each(Object.entries(ANCHORS))(
    "notifyPageAgent: false on a %s thread notifies nobody and adds no participant",
    async (_k, anchor) => {
      const id = await page({ image: _k === "pin" });
      const t = await post(id, typed(editor), editor, anchor, {
        notifyPageAgent: false,
      });
      expect(toAgent(id)).toHaveLength(0);
      expect(t.agents?.some((p) => p.name === "Design") ?? false).toBe(false);
      expect(t.comments[0]?.body).toBe("look");
    },
  );

  it("an @mention of another agent still works with the chip removed", async () => {
    const id = await page();
    await follow(E, owner.userId, { namespace: "ns-o", name: "Pi" }, id);
    const pi = (await artifactAgents(E, id, owner.userId)).find((x) =>
      x.name.startsWith("Pi"),
    )?.key as string;
    const t = await post(id, typed(owner), owner, ANCHORS.note, {
      notifyPageAgent: false,
      mentions: [{ key: pi }],
    });
    expect(t.comments[0]?.body).toBe("look");
    const got = bus.sent
      .filter((x) => x.notice.artifactId === id)
      .map((x) => x.notice.to.name);
    // Pi is told; the page's agent (Design) is not.
    expect(got).toEqual(["Pi"]);
  });

  it("an agent's or a token's comment never wakes another person's page agent; a person's own note does", async () => {
    const id = await page();
    await post(id, { kind: "user", id: editor.userId }, editor, ANCHORS.note);
    expect(toAgent(id)).toHaveLength(0);
    await post(id, typed(owner), owner, ANCHORS.note);
    expect(toAgent(id)).toHaveLength(1);
  });

  it("the REST body takes notifyPageAgent and refuses a non-boolean", async () => {
    const id = await page();
    const send = (body: unknown) =>
      api(app, R.comments(id), owner.cookie, { method: "POST", body });
    const ok = await send({
      anchor: ANCHORS.note,
      body: "x",
      notifyPageAgent: false,
    });
    expect(ok.status).toBe(201);
    expect(toAgent(id)).toHaveLength(0);
    expect(
      (await send({ anchor: ANCHORS.note, body: "x", notifyPageAgent: "no" }))
        .status,
    ).toBe(400);
  });
});

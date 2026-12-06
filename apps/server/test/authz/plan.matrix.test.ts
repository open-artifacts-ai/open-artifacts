// Self-serve billing: every caller on every write surface under each plan
// state, against a hand-written table. No lock (a paid or trial tier) is
// today's behaviour; under a lock (free and solo, or read-only) everyone but
// the org owner is read-only (403 plan_required / plan_read_only), the owner
// keeps their own personal artifacts and loses the team features, removals
// still pass, sharing (share, unshare, visibility) is free for everyone, and anonymous data writes stop only while read-only. Reads
// pass in every state. Writes carry the CSRF header (cookie sessions), so a
// refusal is the plan's, never csrf.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { completeCutoffRequestFixture } from "../auth-helpers.js";
import {
  type BillingRow,
  cachePlan,
  clearBilling,
  DAY,
  fakeBilling,
  H,
  send,
} from "../billing-helpers.js";
import { login } from "../helpers.js";
import { pinMiddayUtc } from "../midday.js";

const tag = newId().slice(0, 6).toLowerCase();
const { props } = fakeBilling();

/** guest: only the billing and admin-read checks (EXEMPT_CALLERS). */
type Who = "owner" | "admin" | "member" | "guest" | "anonymous";
type State = "none" | "solo" | "readOnly";
type U = { cookie: string; userId: string };
const users: Partial<Record<Exclude<Who, "anonymous">, U>> = {};
/** Each signed-in caller's own personal artifact (db, public, viewers write). */
const own: Partial<Record<Who, string>> = {};
let spaceId = "";
/** #682: an artifact in the shared space, and a thread on each commented artifact (made before any lock). */
let spaceArt = "";
const thread = { own: "", space: "" };
const comment = { own: "", space: "" };
let departedId = "";
let seq = 0;
const uniq = () => `${tag}${++seq}`;

const ROWS: Record<State, BillingRow> = {
  none: {
    tier: "business",
    status: "active",
    trialEndsAt: null,
    graceUntil: null,
    version: 1,
  },
  // The trial already ran: a free instance is solo, invites need a plan.
  solo: {
    tier: "free",
    status: "active",
    trialEndsAt: 1,
    graceUntil: null,
    version: 2,
  },
  readOnly: {
    tier: "team",
    status: "lapsed",
    trialEndsAt: 1,
    graceUntil: null,
    version: 3,
  },
};
const CODE: Record<Exclude<State, "none">, string> = {
  solo: "plan_required",
  readOnly: "plan_read_only",
};

/** One write: the request for `who`. "team" marks a team feature. */
type Surface = {
  name: string;
  /** Who may do it with no lock (their role). */
  base: readonly Who[];
  /** A team feature: refused even for the owner under a lock. */
  team?: true;
  /** A removal: never refused by a lock. */
  removal?: true;
  /** Sharing is free: never refused by a lock, for anyone who could do it. */
  sharing?: true;
  /** Anonymous data write: refused only while read-only. */
  anonWrite?: true;
  run: (who: Who) => Promise<Response>;
};

const cred = (who: Who) =>
  who === "anonymous" ? null : (users[who] as U).cookie;
const art = (who: Who) => own[who === "anonymous" ? "owner" : who] as string;
const html = { format: "html", content: "<p>x</p>" };

const SURFACES: Surface[] = [
  {
    name: "publish a personal artifact",
    base: ["owner", "admin", "member"],
    run: (w) =>
      send(props, R.artifacts, cred(w), {
        method: "POST",
        body: { title: "t", ...html },
      }),
  },
  {
    name: "publish a version (own)",
    base: ["owner", "admin", "member"],
    run: (w) =>
      send(props, R.versions(art(w)), cred(w), { method: "POST", body: html }),
  },
  {
    name: "rename (own)",
    base: ["owner", "admin", "member"],
    run: (w) =>
      send(props, R.artifact(art(w)), cred(w), {
        method: "PATCH",
        body: { title: uniq() },
      }),
  },
  {
    name: "live-data write (own)",
    base: ["owner", "admin", "member"],
    run: (w) =>
      send(props, R.dataDoc(art(w), "c", "d"), cred(w), {
        method: "PUT",
        raw: '{"v":1}',
      }),
  },
  {
    name: "create an upload (own)",
    base: ["owner", "admin", "member"],
    run: (w) =>
      send(props, R.uploads, cred(w), {
        method: "POST",
        body: {
          artifactId: art(w),
          path: `${uniq()}.png`,
          size: 3,
          contentType: "image/png",
        },
      }),
  },
  {
    name: "create a token",
    base: ["owner", "admin", "member"],
    run: (w) =>
      send(props, R.tokens, cred(w), {
        method: "POST",
        body: { label: uniq() },
      }),
  },
  {
    name: "share with someone (own)",
    base: ["owner", "admin", "member"],
    sharing: true,
    run: (w) =>
      send(props, R.shares(art(w)), cred(w), {
        method: "PUT",
        body: { email: `s-${uniq()}@a.com`, role: "viewer" },
      }),
  },
  {
    name: "remove a share (own)",
    base: ["owner", "admin", "member"],
    sharing: true,
    run: async (w) => {
      const email = `r-${uniq()}@a.com`;
      await env.DB.prepare(
        "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, 'viewer', ?, 1)",
      )
        .bind(art(w), email, users.owner?.userId)
        .run();
      return send(props, R.share(art(w), email), cred(w), { method: "DELETE" });
    },
  },
  {
    name: "change visibility (own)",
    base: ["owner", "admin", "member"],
    sharing: true,
    run: (w) =>
      send(props, R.artifact(art(w)), cred(w), {
        method: "PATCH",
        body: { visibility: "public" },
      }),
  },
  {
    name: "invite",
    base: ["owner", "admin"],
    team: true,
    run: (w) =>
      send(props, R.members, cred(w), {
        method: "POST",
        body: { email: `i-${uniq()}@a.com`, role: "member" },
      }),
  },
  {
    name: "remove a member",
    base: ["owner", "admin"],
    removal: true,
    run: async (w) => {
      const gone = await login(`g-${uniq()}@a.com`, "member");
      return completeCutoffRequestFixture(H, gone.userId, "status", () =>
        send(props, R.member(gone.userId), cred(w), { method: "DELETE" }),
      );
    },
  },
  {
    name: "restore a removed member",
    base: ["owner", "admin"],
    team: true,
    run: async (w) => {
      const gone = await login(`rs-${uniq()}@a.com`, "member");
      await env.DB.prepare("update users set status = 'removed' where id = ?")
        .bind(gone.userId)
        .run();
      return send(props, R.memberRestore(gone.userId), cred(w), {
        method: "POST",
      });
    },
  },
  {
    name: "lift a manual restriction",
    base: ["owner", "admin"],
    team: true,
    run: async (w) => {
      const m = await login(`rx-${uniq()}@a.com`, "member");
      return send(props, R.memberRestricted(m.userId), cred(w), {
        method: "DELETE",
      });
    },
  },
  {
    name: "create a shared space",
    base: ["owner", "admin"],
    team: true,
    run: (w) =>
      send(props, R.spaces, cred(w), {
        method: "POST",
        body: { name: `S ${uniq()}` },
      }),
  },
  {
    name: "publish into a shared space",
    base: ["owner", "admin", "member"],
    team: true,
    run: (w) =>
      send(props, R.artifacts, cred(w), {
        method: "POST",
        body: { title: "t", ...html, spaceId },
      }),
  },
  // #682 comments: on the owner's own page a comment is the owner's own write
  // (kept); in a shared space it is a team write (refused for the owner too).
  ...(["own", "space"] as const).flatMap((k): Surface[] => {
    const aid = () => (k === "own" ? (own.owner as string) : spaceArt);
    const t = k === "space" ? { team: true as const } : {};
    const n = k === "own" ? "the owner's page" : "a shared-space page";
    const who3: readonly Who[] = ["owner", "admin", "member"];
    return [
      {
        name: `post a comment on ${n}`,
        base: who3,
        ...t,
        run: (w) =>
          send(props, R.comments(aid()), cred(w), {
            method: "POST",
            body: { anchor: { kind: "note" }, body: "hi" },
          }),
      },
      {
        name: `reply to a thread on ${n}`,
        base: who3,
        ...t,
        run: (w) =>
          send(props, R.commentReplies(aid(), thread[k]), cred(w), {
            method: "POST",
            body: { body: "again" },
          }),
      },
      {
        name: `resolve a thread on ${n}`,
        base: who3,
        ...t,
        run: (w) =>
          send(props, R.commentThread(aid(), thread[k]), cred(w), {
            method: "PATCH",
            body: { status: "resolved" },
          }),
      },
      {
        name: `edit a comment on ${n}`,
        base: ["owner"],
        ...t,
        run: (w) =>
          send(props, R.comment(aid(), thread[k], comment[k]), cred(w), {
            method: "PATCH",
            body: { body: uniq() },
          }),
      },
    ];
  }),
  {
    name: "live-data write on the owner's public page (viewers write)",
    base: ["owner", "admin", "member", "anonymous"],
    anonWrite: true,
    run: (w) =>
      send(props, R.dataDoc(own.owner as string, "votes", newId()), cred(w), {
        method: "PUT",
        raw: '{"v":1}',
        headers: { "cf-connecting-ip": `198.51.100.${(seq++ % 200) + 1}` },
      }),
  },
];

const CALLERS: readonly Who[] = ["owner", "admin", "member", "anonymous"];

/** The expected outcome: "allow", or the refusal code ("deny": any non-2xx). */
function expected(
  s: Surface,
  who: Who,
  state: State,
): "allow" | "deny" | string {
  if (!s.base.includes(who)) return "deny";
  if (state === "none") return "allow";
  // Anonymous visitors aren't capped: only read-only stops their data writes.
  if (s.anonWrite && who === "anonymous")
    return state === "readOnly" ? CODE.readOnly : "allow";
  // Sharing is free: no plan lock touches it, for anyone.
  if (s.sharing) return "allow";
  // Everyone but the owner is read-only, removals included.
  if (who !== "owner") return CODE[state];
  if (s.removal) return "allow";
  return s.team ? CODE[state] : "allow";
}

beforeAll(async () => {
  // This matrix is about payment plans, not the owner's outside-sharing
  // switch (#2590, off by default on Business): the switch is on throughout.
  await env.DB.prepare(
    "insert into settings (key, value) values ('outside_sharing', 'true') on conflict (key) do update set value = 'true'",
  ).run();
  pinMiddayUtc();
  await clearBilling();
  await cachePlan(ROWS.none);
  users.owner = await login(`owner-${tag}@a.com`, "owner");
  users.admin = await login(`admin-${tag}@a.com`, "admin");
  users.member = await login(`member-${tag}@a.com`, "member");
  users.guest = await login(`guest-${tag}@a.com`, "guest");
  for (const w of ["owner", "admin", "member"] as const) {
    const r = await send(props, R.artifacts, cred(w), {
      method: "POST",
      body: {
        title: `own ${w}`,
        ...html,
        visibility: "public",
        dataWriters: "viewers",
        capabilities: { db: true, viewer: false, storage: false },
      },
    });
    expect(r.status).toBe(201);
    own[w] = ((await r.json()) as { id: string }).id;
  }
  departedId = (await login(`departed-${tag}@a.com`, "member")).userId;
  await env.DB.prepare("update users set status = 'removed' where id = ?")
    .bind(departedId)
    .run();
  const sp = await send(props, R.spaces, cred("owner"), {
    method: "POST",
    body: { name: `Matrix ${tag}` },
  });
  expect(sp.status).toBe(201);
  spaceId = ((await sp.json()) as { id: string }).id;
  const sa = await send(props, R.artifacts, cred("owner"), {
    method: "POST",
    body: { title: "in space", ...html, visibility: "team", spaceId },
  });
  expect(sa.status).toBe(201);
  spaceArt = ((await sa.json()) as { id: string }).id;
  for (const k of ["own", "space"] as const) {
    const r = await send(
      props,
      R.comments(k === "own" ? (own.owner as string) : spaceArt),
      cred("owner"),
      { method: "POST", body: { anchor: { kind: "note" }, body: "seed" } },
    );
    expect(r.status).toBe(201);
    const j = (await r.json()) as { id: string; comments: { id: string }[] };
    thread[k] = j.id;
    comment[k] = j.comments[0]?.id as string;
  }
  for (const w of ["admin", "member"] as const)
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'editor', 'manual', 1)",
    )
      .bind(spaceId, users[w]?.userId)
      .run();
}, 60_000);
afterAll(async () => {
  vi.useRealTimers();
  await clearBilling();
  await env.DB.prepare(
    "delete from settings where key = 'outside_sharing'",
  ).run();
});

describe.each(["none", "solo", "readOnly"] as const)("plan %s", (state) => {
  beforeAll(async () => {
    await clearBilling();
    await cachePlan(ROWS[state]);
  });

  it.each(
    SURFACES.flatMap((s) => CALLERS.map((who) => [s.name, who] as const)),
  )("%s as %s", async (name, who) => {
    const s = SURFACES.find((x) => x.name === name) as Surface;
    const want = expected(s, who, state);
    const r = await s.run(who);
    const text = await r.text();
    if (want === "allow")
      expect([r.status, text]).toEqual([
        expect.toSatisfy((n: number) => n >= 200 && n < 300),
        text,
      ]);
    else if (want === "deny") expect(r.status).toBeGreaterThanOrEqual(400);
    else {
      expect(r.status).toBe(403);
      expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
        want,
      );
    }
  });

  it("reads pass for everyone who could read", async () => {
    for (const w of ["owner", "admin", "member"] as const) {
      expect(
        (await send(props, R.artifact(own.owner as string), cred(w))).status,
      ).toBe(200);
      expect((await send(props, R.me, cred(w))).status).toBe(200);
    }
    expect(
      (await send(props, R.artifact(own.owner as string), null)).status,
    ).toBe(200);
  });
});

it("the expected table refuses every non-owner write and every owner team write under a lock", () => {
  for (const state of ["solo", "readOnly"] as const)
    for (const s of SURFACES)
      for (const who of ["admin", "member"] as const)
        if (s.base.includes(who) && !s.sharing)
          expect(expected(s, who, state)).toBe(CODE[state]);
  void DAY;
});

// S4: under a lock, the owner and admins can still pay and still see their
// instance (billing actions and admin READS); a member of a locked team is
// read-only with no billing access. Writes stay capped (the table above).
type Exempt = {
  name: string;
  run: (who: Who) => Promise<Response>;
  /** Who passes, in every state. */
  ok: readonly Who[];
};
const EXEMPT: Exempt[] = [
  {
    name: "billing checkout",
    ok: ["owner", "admin"],
    run: (w) =>
      send(props, R.billingCheckout, cred(w), {
        method: "POST",
        body: { tier: "team" },
      }),
  },
  {
    name: "billing portal",
    ok: ["owner", "admin"],
    run: (w) =>
      send(props, R.billingPortal, cred(w), { method: "POST", body: {} }),
  },
  {
    name: "billing usage report",
    ok: ["owner", "admin"],
    run: (w) =>
      send(props, R.billingUsage, cred(w), { method: "POST", body: {} }),
  },
  {
    name: "list members",
    ok: ["owner", "admin"],
    run: (w) => send(props, R.members, cred(w)),
  },
  // The reads a locked admin still needs to see the team they would keep or drop.
  {
    name: "a departed member's transfer summary",
    ok: ["owner", "admin"],
    run: (w) => send(props, R.memberTransfer(departedId), cred(w)),
  },
  {
    name: "list Every-space mappings",
    ok: ["owner", "admin"],
    run: (w) => send(props, R.orgMappings, cred(w)),
  },
  {
    name: "list restricted groups",
    ok: ["owner", "admin"],
    run: (w) => send(props, R.restrictedGroups, cred(w)),
  },
  {
    name: "a shared space's add-people candidates",
    ok: ["owner", "admin"],
    run: (w) => send(props, R.spaceCandidates(spaceId), cred(w)),
  },
];

/** The billing and admin-read callers: CALLERS plus a guest. */
const EXEMPT_CALLERS: readonly Who[] = [...CALLERS, "guest"];

describe.each(["none", "solo", "readOnly"] as const)(
  "plan %s: billing and admin reads",
  (state) => {
    beforeAll(async () => {
      await clearBilling();
      await cachePlan(ROWS[state]);
    });

    it.each(
      EXEMPT.flatMap((s) =>
        EXEMPT_CALLERS.map((who) => [s.name, who] as const),
      ),
    )("%s as %s", async (name, who) => {
      const s = EXEMPT.find((x) => x.name === name) as Exempt;
      const r = await s.run(who);
      const text = await r.text();
      if (s.ok.includes(who))
        expect([r.status, text]).toEqual([
          expect.toSatisfy((n: number) => n >= 200 && n < 300),
          text,
        ]);
      else if (who === "anonymous") expect(r.status).toBe(401);
      // A member or a guest: no billing access, ever (404, or the plan's 403
      // on a POST).
      else expect([403, 404]).toContain(r.status);
    });

    it("Me's billing details: the owner and admins, never a member", async () => {
      for (const w of ["owner", "admin", "member"] as const) {
        const r = await send(props, R.me, cred(w));
        const me = (await r.json()) as {
          instance: { billing?: { status: string | null } };
        };
        expect(me.instance.billing?.status ?? null).toBe(
          w === "member" ? null : ROWS[state].status,
        );
      }
    });

    it("an admin's writes stay capped under a lock (settings)", async () => {
      const patch = (w: Who) =>
        send(props, R.settings, cred(w), {
          method: "PATCH",
          body: { name: `M ${uniq()}` },
        });
      const a = await patch("admin");
      if (state === "none") expect(a.status).toBe(200);
      else {
        expect(a.status).toBe(403);
        expect(
          ((await a.json()) as { error: { code: string } }).error.code,
        ).toBe(CODE[state]);
      }
      expect((await patch("owner")).status).toBe(200);
    });
  },
);

// The mapping picker's group lookup: a locked admin reaches the lookup itself
// (403 plan_required: Solo and Team (read-only) are not Business, which
// alone has Directory sync), never the cap's 404; a member is still refused
// with 404, before the plan is mentioned.
describe.each(["solo", "readOnly"] as const)(
  "plan %s: directory group lookup",
  (state) => {
    beforeAll(async () => {
      await clearBilling();
      await cachePlan(ROWS[state]);
    });
    it("an admin passes the cap; a member is 404", async () => {
      const a = await send(props, R.directoryGroups, cred("admin"));
      expect(a.status).toBe(403);
      expect(((await a.json()) as { error: { code: string } }).error.code).toBe(
        "plan_required",
      );
      expect(
        (await send(props, R.directoryGroups, cred("member"))).status,
      ).toBe(404);
    });
  },
);

// #2458: the audit log on hosted: Business reads all, Team the last 30 days
// (audit.plan.test.ts), Solo and free are refused 403 plan_required (a
// member is still 404 first).
describe.each(["none", "solo", "readOnly"] as const)(
  "plan %s: the audit log",
  (state) => {
    beforeAll(async () => {
      await clearBilling();
      await cachePlan(ROWS[state]);
    });
    it.each([
      ["read", R.audit],
      ["export", R.auditExport],
    ] as const)(
      "%s: Solo refused, Team and Business read",
      async (_n, route) => {
        for (const w of ["owner", "admin"] as const) {
          const r = await send(props, route, cred(w));
          // Business and Team (here lapsed) read; only Solo is refused.
          if (state !== "solo") expect(r.status).toBe(200);
          else {
            expect(r.status).toBe(403);
            const e = ((await r.json()) as { error: { code: string } }).error;
            expect(e.code).toBe("plan_required");
          }
        }
        expect((await send(props, route, cred("member"))).status).toBe(404);
      },
    );
  },
);

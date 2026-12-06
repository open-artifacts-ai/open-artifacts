import { env } from "cloudflare:workers";
import {
  AUDIT_CSV_MAX_ROWS,
  AUDIT_WINDOW_HEADER,
  type AuditEvent,
  formatAuditCsvHeader,
  formatAuditSentence,
  newId,
  R,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { audit, userActor } from "../src/services/audit.js";
import { addThread } from "../src/services/comments.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import { getUser } from "../src/services/users.js";
import {
  type BillingRow,
  cachePlan,
  clearBilling,
  DAY,
  fakeBilling,
  send,
} from "./billing-helpers.js";
import { api, errOf, login } from "./helpers.js";
import { connect, oauthToken, tool } from "./mcp-helpers.js";
import { pinMiddayUtc } from "./midday.js";

// #2458: server-side audit log filters, display enrichment, CSV export, and
// configurable Team window (AUDIT_TEAM_WINDOW_DAYS).

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

let owner: { cookie: string; userId: string };
let alice: { cookie: string; userId: string };
let alicePat: { id: string; token: string };
let aliceOAuth: Awaited<ReturnType<typeof oauthToken>>;
let artId: string;
let spaceId: string;
let baseAt: number;

async function publish(auth: string, title: string): Promise<string> {
  const r = await api(app, R.artifacts, auth, {
    method: "POST",
    body: { title, format: "markdown", content: "# hi" },
  });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

beforeAll(async () => {
  owner = await login(`af-owner-${tag}@a.com`, "owner");
  alice = await login(`af-alice-${tag}@a.com`, "member");
  await env.DB.prepare("update users set display_name = ? where id = ?")
    .bind("Maya Owner", owner.userId)
    .run();
  await env.DB.prepare("update users set display_name = ? where id = ?")
    .bind("Alice Maker", alice.userId)
    .run();

  alicePat = await createPat(env, alice.userId, `ci-${tag}`);
  aliceOAuth = await oauthToken(`af-agent-${tag}@a.com`, "Claude Code");
  await env.DB.prepare("update users set display_name = ? where id = ?")
    .bind("Agent Owner", aliceOAuth.member.userId)
    .run();
  const grantId = aliceOAuth.accessToken.split(":")[1] ?? "";
  await env.DB.prepare(
    "insert into agent_grants (grant_id, user_id, label) values (?, ?, ?) on conflict (grant_id) do update set label = excluded.label",
  )
    .bind(grantId, aliceOAuth.member.userId, "OA Design")
    .run();

  artId = await publish(alice.cookie, `Pricing table ${tag}`);
  // Share via browser session (hand)
  expect(
    (
      await api(app, R.shares(artId), alice.cookie, {
        method: "PUT",
        body: { email: `guest-${tag}@out.test`, role: "editor" },
      })
    ).status,
  ).toBe(200);
  // Visibility via PAT (token)
  expect(
    (
      await api(app, R.artifact(artId), alicePat.token, {
        method: "PATCH",
        body: { visibility: "team" },
      })
    ).status,
  ).toBe(200);
  // Agent action via OAuth grant (agent)
  const agentArt = await publish(aliceOAuth.member.cookie, `Agent plan ${tag}`);
  const client = await connect(aliceOAuth.accessToken);
  const res = await tool(client, "set_visibility", {
    id: agentArt,
    visibility: "public",
  });
  expect(res.isError).toBeFalsy();
  await client.close();

  // Create a shared space & seed sync + system events at known future timestamps
  // so they sit cleanly at the top for deterministic filter assertions.
  spaceId = newId();
  await env.DB.prepare(
    "insert into spaces (id, kind, name, public_links, created_at) values (?, 'shared', ?, 1, ?)",
  )
    .bind(spaceId, `Design ${tag}`, Date.now())
    .run();
  baseAt = Date.now() + 50_000_000;
  await env.DB.batch([
    env.DB.prepare(
      "insert into audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail) values (?, ?, 'user', ?, 'session', 'google:1', 'space.create', 'space', ?, ?, '{}')",
    ).bind(newId(), baseAt + 1000, owner.userId, spaceId, spaceId),
    env.DB.prepare(
      "insert into audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail) values (?, ?, 'sync', null, 'system', null, 'directory.sync', 'directory', 'google', null, '{}')",
    ).bind(newId(), baseAt + 2000),
    env.DB.prepare(
      "insert into audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail) values (?, ?, 'system', null, 'system', null, 'plan.change', 'settings', 'billing', null, ?)",
    ).bind(
      newId(),
      baseAt + 3000,
      JSON.stringify({ from: "solo", to: "team" }),
    ),
    env.DB.prepare(
      "insert into audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail) values (?, ?, 'user', ?, 'session', 'google:1', 'user.role', 'user', ?, null, ?)",
    ).bind(
      newId(),
      baseAt + 4000,
      owner.userId,
      alice.userId,
      JSON.stringify({ from: "member", to: "admin" }),
    ),
  ]);
});

describe("GET /api/v1/audit filters and display enrichment", () => {
  it("enriches actor name, credential label/client, target name, and space name without mutating actor.cred", async () => {
    const r = await api(
      app,
      `${R.audit}?target=artifact:${artId}&limit=50`,
      owner.cookie,
    );
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      items: AuditEvent[];
      total: number;
      totalCapped: boolean;
    };
    expect(body.total).toBe(2);
    expect(body.totalCapped).toBe(false);
    const patRow = body.items.find((x) => x.action === "artifact.visibility");
    expect(patRow?.actor.cred).toEqual({ kind: "pat", id: alicePat.id });
    expect(patRow?.display?.actorName).toBe("Alice Maker");
    expect(patRow?.display?.credLabel).toBe(`ci-${tag}`);
    expect(patRow?.display?.targetName).toBe(`Pricing table ${tag}`);

    const agentRes = await api(
      app,
      `${R.audit}?actor=${aliceOAuth.member.userId}&via=agent&limit=50`,
      owner.cookie,
    );
    expect(agentRes.status).toBe(200);
    const agentBody = (await agentRes.json()) as { items: AuditEvent[] };
    const agentRow = agentBody.items.find(
      (x) => x.action === "artifact.visibility",
    );
    expect(agentRow?.display?.actorName).toBe("Agent Owner");
    expect(agentRow?.display?.credLabel).toBe("OA Design");
    expect(agentRow?.display?.credClient).toBe("Claude Code");
    expect(agentRow?.display?.targetName).toBe(`Agent plan ${tag}`);
  });

  it("filters by actor (userId, sync, system)", async () => {
    const syncR = await api(
      app,
      `${R.audit}?actor=sync&from=${encodeURIComponent(new Date(baseAt).toISOString())}`,
      owner.cookie,
    );
    expect(syncR.status).toBe(200);
    const syncB = (await syncR.json()) as {
      items: AuditEvent[];
      total: number;
    };
    expect(syncB.items.every((x) => x.actor.kind === "sync")).toBe(true);
    expect(syncB.items.some((x) => x.action === "directory.sync")).toBe(true);
    expect(syncB.total).toBe(syncB.items.length);

    const sysR = await api(
      app,
      `${R.audit}?actor=system&from=${encodeURIComponent(new Date(baseAt).toISOString())}`,
      owner.cookie,
    );
    expect(sysR.status).toBe(200);
    const sysB = (await sysR.json()) as { items: AuditEvent[] };
    expect(sysB.items.every((x) => x.actor.kind === "system")).toBe(true);
    expect(sysB.items.some((x) => x.action === "plan.change")).toBe(true);
  });

  it("filters by category, via (hand/agent/token), target (space/user), and date range", async () => {
    const catR = await api(
      app,
      `${R.audit}?category=plan&from=${encodeURIComponent(new Date(baseAt).toISOString())}`,
      owner.cookie,
    );
    expect(catR.status).toBe(200);
    const catB = (await catR.json()) as { items: AuditEvent[] };
    expect(catB.items.map((x) => x.action)).toEqual(["plan.change"]);

    const tokR = await api(
      app,
      `${R.audit}?target=artifact:${artId}&via=token`,
      owner.cookie,
    );
    const tokB = (await tokR.json()) as { items: AuditEvent[] };
    expect(tokB.items.map((x) => x.action)).toEqual(["artifact.visibility"]);

    const handR = await api(
      app,
      `${R.audit}?target=artifact:${artId}&via=hand`,
      owner.cookie,
    );
    const handB = (await handR.json()) as { items: AuditEvent[] };
    expect(handB.items.map((x) => x.action)).toEqual(["artifact.share"]);

    const spR = await api(
      app,
      `${R.audit}?target=space:${spaceId}`,
      owner.cookie,
    );
    const spB = (await spR.json()) as { items: AuditEvent[] };
    expect(spB.items).toHaveLength(1);
    expect(spB.items[0]?.display?.targetName).toBe(`Design ${tag}`);

    const userR = await api(
      app,
      `${R.audit}?target=user:${alice.userId}&category=members`,
      owner.cookie,
    );
    const userB = (await userR.json()) as { items: AuditEvent[] };
    expect(userB.items.some((x) => x.action === "user.role")).toBe(true);
    expect(
      userB.items.find((x) => x.action === "user.role")?.display?.targetName,
    ).toBe("Alice Maker");

    // Date range narrow: only baseAt+2000..baseAt+3000
    const from = new Date(baseAt + 2000).toISOString();
    const to = new Date(baseAt + 3000).toISOString();
    const rangeR = await api(
      app,
      `${R.audit}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      owner.cookie,
    );
    const rangeB = (await rangeR.json()) as { items: AuditEvent[] };
    expect(rangeB.items.map((x) => x.action)).toEqual([
      "plan.change",
      "directory.sync",
    ]);
  });

  it("rejects invalid filter values and binds cursors to filter scope", async () => {
    for (const bad of [
      "actor=not-an-id!",
      "category=bogus",
      "via=magic",
      "target=bogus:123",
      "target=artifact:bad!",
      "from=not-a-date",
      "to=not-a-date",
      `from=${encodeURIComponent(new Date(baseAt + 5000).toISOString())}&to=${encodeURIComponent(new Date(baseAt + 1000).toISOString())}`,
    ]) {
      const r = await api(app, `${R.audit}?${bad}`, owner.cookie);
      expect(r.status, bad).toBe(400);
    }

    const p1 = await api(
      app,
      `${R.audit}?target=artifact:${artId}&limit=1`,
      owner.cookie,
    );
    const { nextCursor } = (await p1.json()) as { nextCursor: string | null };
    expect(nextCursor).toBeTruthy();
    // Swapping any filter with the same cursor -> 400
    const swapped = await api(
      app,
      `${R.audit}?target=artifact:${artId}&via=token&limit=1&cursor=${nextCursor}`,
      owner.cookie,
    );
    expect(swapped.status).toBe(400);
  });
});

describe("GET /api/v1/audit/export?format=csv", () => {
  it("exports filtered CSV with UTC times, exact screen sentences, and records audit.export", async () => {
    const q = `target=artifact:${artId}`;
    const listRes = await api(app, `${R.audit}?${q}&limit=50`, owner.cookie);
    const listBody = (await listRes.json()) as { items: AuditEvent[] };
    expect(listBody.items).toHaveLength(2);

    const beforeExports =
      (
        await env.DB.prepare(
          "select count(*) n from audit_events where action = 'audit.export'",
        ).first<{ n: number }>()
      )?.n ?? 0;

    const csvRes = await api(
      app,
      `${R.auditExport}?format=csv&${q}`,
      owner.cookie,
    );
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toContain("text/csv");
    const csvText = await csvRes.text();
    const lines = csvText.trimEnd().split("\n");
    expect(`${lines[0]}\n`).toBe(formatAuditCsvHeader());
    // Exact 2 rows matching screen (CSV excludes its own audit.export row).
    expect(lines).toHaveLength(3);
    const first = listBody.items[0];
    const second = listBody.items[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first) expect(lines[1]).toContain(formatAuditSentence(first));
    if (second) expect(lines[2]).toContain(formatAuditSentence(second));
    expect(lines[1]).toContain("UTC");

    const afterExports =
      (
        await env.DB.prepare(
          "select count(*) n from audit_events where action = 'audit.export'",
        ).first<{ n: number }>()
      )?.n ?? 0;
    expect(afterExports).toBe(beforeExports + 1);
    const latest = await env.DB.prepare(
      "select detail from audit_events where action = 'audit.export' order by at desc, id desc limit 1",
    ).first<{ detail: string }>();
    expect(JSON.parse(latest?.detail ?? "{}")).toMatchObject({
      rows: 2,
      format: "csv",
    });

    // Reject unknown format
    expect(
      (await api(app, `${R.auditExport}?format=xml`, owner.cookie)).status,
    ).toBe(400);
  });

  it("rejects non-interactive credentials (PAT, OAuth agent) and non-admins (member, guest) with 404 on read and export", async () => {
    const admin = await login(`af-admin-${tag}@a.com`, "admin");
    const guest = await login(`af-guest-${tag}@out.test`, "guest");
    const ownerPat = await createPat(env, owner.userId, `owner-pat-${tag}`);
    const adminPat = await createPat(env, admin.userId, `admin-pat-${tag}`);
    const ownerOAuth = await oauthToken(`af-own-ag-${tag}@a.com`, "Agent CLI");
    await env.DB.prepare("update users set role = 'owner' where id = ?")
      .bind(ownerOAuth.member.userId)
      .run();

    const routes = [R.audit, R.auditExport, `${R.auditExport}?format=csv`];
    for (const auth of [
      alice.cookie,
      guest.cookie,
      ownerPat.token,
      adminPat.token,
    ]) {
      for (const route of routes) {
        const res = await api(app, route, auth);
        expect(res.status, `${route}`).toBe(404);
      }
    }
    // OAuth agent Bearer tokens are only valid on /mcp and are rejected at /api/v1/audit*.
    for (const route of routes) {
      const res = await api(app, route, ownerOAuth.accessToken);
      expect(res.status, `oauth ${route}`).toBe(401);
    }
    // Interactive browser session of owner and admin still succeeds.
    expect((await api(app, `${R.audit}?limit=1`, owner.cookie)).status).toBe(
      200,
    );
    expect((await api(app, `${R.audit}?limit=1`, admin.cookie)).status).toBe(
      200,
    );
  });

  it("resolves share grantees (member and outside) without storing emails, and finds shares via ?target=user:", async () => {
    const bob = await login(`af-bob-${tag}@a.com`, "member");
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Bob Grantee", bob.userId)
      .run();
    const shareArt = await publish(owner.cookie, `Share target ${tag}`);

    // Share with existing member, then unshare; also share with an outside address.
    expect(
      (
        await api(app, R.shares(shareArt), owner.cookie, {
          method: "PUT",
          body: { email: `af-bob-${tag}@a.com`, role: "editor" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(app, R.share(shareArt, `af-bob-${tag}@a.com`), owner.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await api(app, R.shares(shareArt), owner.cookie, {
          method: "PUT",
          body: { email: `outsider-${tag}@partner.test`, role: "viewer" },
        })
      ).status,
    ).toBe(200);

    // Raw D1 rows never store an "@" address.
    const raw = (
      await env.DB.prepare(
        "select detail from audit_events where target_id = ?",
      )
        .bind(shareArt)
        .all<{ detail: string }>()
    ).results;
    expect(raw.length).toBe(3);
    for (const r of raw) expect(r.detail).not.toContain("@");

    // Read-time enrichment resolves both member display name and outside share email.
    const listR = await api(
      app,
      `${R.audit}?target=artifact:${shareArt}&limit=20`,
      owner.cookie,
    );
    const listB = (await listR.json()) as { items: AuditEvent[] };
    const outsideRow = listB.items.find(
      (x) =>
        x.action === "artifact.share" &&
        x.display?.refs?.grantee === `outsider-${tag}@partner.test`,
    );
    expect(outsideRow).toBeDefined();
    if (outsideRow)
      expect(formatAuditSentence(outsideRow)).toBe(
        `Shared Share target ${tag} with outsider-${tag}@partner.test as a viewer`,
      );

    // Person filter (?target=user:<bob>) finds both share and unshare rows.
    const bobR = await api(
      app,
      `${R.audit}?target=user:${bob.userId}&category=sharing&limit=20`,
      owner.cookie,
    );
    const bobB = (await bobR.json()) as { items: AuditEvent[] };
    expect(bobB.items.map((x) => x.action).sort()).toEqual([
      "artifact.share",
      "artifact.unshare",
    ]);
    for (const row of bobB.items) {
      expect(row.display?.refs?.grantee).toBe("Bob Grantee");
    }
  });

  it("does not rewrite an older share's recipient when a deleted outside share's rowid is reused (read, CSV, person filter)", async () => {
    const proofArt = await publish(owner.cookie, `Proof page ${tag}`);
    const firstEmail = `first-${tag}@example.test`;
    const secondEmail = `second-${tag}@example.test`;

    // 1. Grant viewer share to first@example.test (no user row); verify read + CSV show first.
    expect(
      (
        await api(app, R.shares(proofArt), owner.cookie, {
          method: "PUT",
          body: { email: firstEmail, role: "viewer" },
        })
      ).status,
    ).toBe(200);
    const firstRow = await env.DB.prepare(
      "select rowid, share_id as shareId from shares where artifact_id = ? and email = ?",
    )
      .bind(proofArt, firstEmail)
      .first<{ rowid: number; shareId: string }>();
    expect(firstRow?.shareId).toBeTruthy();

    const beforeList = (await (
      await api(
        app,
        `${R.audit}?target=artifact:${proofArt}&limit=10`,
        owner.cookie,
      )
    ).json()) as { items: AuditEvent[] };
    expect(beforeList.items).toHaveLength(1);
    expect(beforeList.items[0]?.display?.refs?.grantee).toBe(firstEmail);
    const beforeCsv = await (
      await api(
        app,
        `${R.auditExport}?format=csv&target=artifact:${proofArt}`,
        owner.cookie,
      )
    ).text();
    expect(beforeCsv).toContain(
      `Shared Proof page ${tag} with ${firstEmail} as a viewer`,
    );

    // 2. Remove first share and grant viewer share to second@example.test (reusing SQLite rowid).
    expect(
      (
        await api(app, R.share(proofArt, firstEmail), owner.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await api(app, R.shares(proofArt), owner.cookie, {
          method: "PUT",
          body: { email: secondEmail, role: "viewer" },
        })
      ).status,
    ).toBe(200);
    const secondRow = await env.DB.prepare(
      "select rowid, share_id as shareId from shares where artifact_id = ? and email = ?",
    )
      .bind(proofArt, secondEmail)
      .first<{ rowid: number; shareId: string }>();
    // Confirm the exact SQLite rowid reuse condition occurred, with a distinct share_id.
    expect(secondRow?.rowid).toBe(firstRow?.rowid);
    expect(secondRow?.shareId).toBeTruthy();
    expect(secondRow?.shareId).not.toBe(firstRow?.shareId);

    // 3. Read: only the second share names second@example.test; the older share falls back to generic wording.
    const afterList = (await (
      await api(
        app,
        `${R.audit}?target=artifact:${proofArt}&limit=10`,
        owner.cookie,
      )
    ).json()) as { items: AuditEvent[] };
    const shares = afterList.items.filter((x) => x.action === "artifact.share");
    expect(shares).toHaveLength(2);
    const [newer, older] = shares;
    expect(newer?.display?.refs?.grantee).toBe(secondEmail);
    expect(newer ? formatAuditSentence(newer) : "").toBe(
      `Shared Proof page ${tag} with ${secondEmail} as a viewer`,
    );
    expect(older?.display?.refs?.grantee).toBeUndefined();
    expect(older ? formatAuditSentence(older) : "").toBe(
      `Shared Proof page ${tag} as a viewer`,
    );

    // 4. CSV export matches screen word-for-word: exactly one row names second@example.test.
    const afterCsv = await (
      await api(
        app,
        `${R.auditExport}?format=csv&target=artifact:${proofArt}`,
        owner.cookie,
      )
    ).text();
    const secondMatches = afterCsv.match(
      new RegExp(
        `Shared Proof page ${tag} with ${secondEmail} as a viewer`,
        "g",
      ),
    );
    expect(secondMatches).toHaveLength(1);
    expect(afterCsv).toContain(`,Shared Proof page ${tag} as a viewer,`);

    // 5. Person filter after second@example.test signs in as a guest matches ONLY the replacement share.
    const secondGuest = await login(secondEmail, "guest");
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Second Guest", secondGuest.userId)
      .run();
    const personList = (await (
      await api(
        app,
        `${R.audit}?target=user:${secondGuest.userId}&category=sharing&limit=20`,
        owner.cookie,
      )
    ).json()) as { items: AuditEvent[] };
    const matchedShares = personList.items.filter(
      (x) => x.action === "artifact.share" && x.target.id === proofArt,
    );
    expect(matchedShares).toHaveLength(1);
    expect(matchedShares[0]?.id).toBe(newer?.id);
    expect(matchedShares[0]?.display?.refs?.grantee).toBe("Second Guest");
  });

  it("never leaks group emails or email local parts for nameless invites, and resolves user.status groupId", async () => {
    const grpNamed = `grp-named-${tag}`;
    const grpEmailOnly = `grp-email-${tag}`;
    await env.DB.batch([
      env.DB.prepare(
        "insert into directory_groups (group_id, email, name) values (?, ?, ?)",
      ).bind(grpNamed, `eng-${tag}@acme.test`, "Engineering"),
      env.DB.prepare(
        "insert into directory_groups (group_id, email, name) values (?, ?, null)",
      ).bind(grpEmailOnly, `secret-${tag}@acme.test`),
    ]);

    // Nameless invited member: must render "Invited member · <tag>", never "jdoe-...".
    const inviteRes = await api(app, R.members, owner.cookie, {
      method: "POST",
      body: { email: `jdoe-${tag}@a.com`, role: "member" },
    });
    expect(inviteRes.status).toBe(201);
    const inviteeId = ((await inviteRes.json()) as { id: string }).id;

    // user.status removal carrying groupId resolves Engineering from directory_groups.name.
    const victim = await login(`af-victim-${tag}@a.com`, "member");
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Priya Shah", victim.userId)
      .run();
    await setUserStatus(
      env,
      victim.userId,
      "removed",
      "directory_delete",
      SYSTEM_ACTOR,
      undefined,
      { groupId: grpNamed },
    );

    const t = Date.now() + 60_000_000;
    await env.DB.batch([
      env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail) values (?, ?, 'user', ?, 'session', 's1', 'mapping.set', 'mapping', ?, ?, ?)",
      ).bind(
        newId(),
        t + 1,
        owner.userId,
        grpNamed,
        spaceId,
        JSON.stringify({ role: "editor" }),
      ),
      env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail) values (?, ?, 'user', ?, 'session', 's1', 'mapping.set', 'mapping', ?, ?, ?)",
      ).bind(
        newId(),
        t + 2,
        owner.userId,
        grpEmailOnly,
        spaceId,
        JSON.stringify({ role: "viewer" }),
      ),
      // User row with null credential still matches via=hand.
      env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail) values (?, ?, 'user', ?, null, null, 'space.create', 'space', ?, ?, '{}')",
      ).bind(newId(), t + 3, owner.userId, spaceId, spaceId),
    ]);

    const invR = await api(
      app,
      `${R.audit}?target=user:${inviteeId}&limit=10`,
      owner.cookie,
    );
    const invB = (await invR.json()) as { items: AuditEvent[] };
    const invRow = invB.items.find((x) => x.action === "invite.create");
    expect(invRow?.display?.targetName).toMatch(
      /^Invited member · [0-9a-f]{6}$/,
    );
    expect(JSON.stringify(invRow?.display ?? {})).not.toContain(`jdoe-${tag}`);

    const vicR = await api(
      app,
      `${R.audit}?target=user:${victim.userId}&category=members&limit=10`,
      owner.cookie,
    );
    const vicB = (await vicR.json()) as { items: AuditEvent[] };
    const statusRow = vicB.items.find((x) => x.action === "user.status");
    expect(statusRow?.display?.refs?.group).toBe("Engineering");
    if (statusRow)
      expect(formatAuditSentence(statusRow)).toBe(
        'Removed Priya Shah: no longer in the Google group "Engineering"',
      );

    const mapR = await api(
      app,
      `${R.audit}?from=${encodeURIComponent(new Date(t).toISOString())}&to=${encodeURIComponent(new Date(t + 5).toISOString())}&limit=10`,
      owner.cookie,
    );
    const mapB = (await mapR.json()) as { items: AuditEvent[] };
    const namedMap = mapB.items.find((x) => x.target.id === grpNamed);
    const emailOnlyMap = mapB.items.find((x) => x.target.id === grpEmailOnly);
    expect(namedMap?.display?.targetName).toBe("Engineering");
    expect(emailOnlyMap?.display?.targetName).toBeUndefined();
    expect(JSON.stringify(mapB.items)).not.toContain(`secret-${tag}@acme.test`);
    expect(JSON.stringify(mapB.items)).not.toContain(`eng-${tag}@acme.test`);

    const handNullR = await api(
      app,
      `${R.audit}?via=hand&from=${encodeURIComponent(new Date(t + 3).toISOString())}&to=${encodeURIComponent(new Date(t + 3).toISOString())}`,
      owner.cookie,
    );
    const handNullB = (await handNullR.json()) as { items: AuditEvent[] };
    expect(handNullB.items.map((x) => x.action)).toEqual(["space.create"]);
  });

  it("omits total on cursor page 2 and returns hasAny for empty filtered windows", async () => {
    const p1R = await api(
      app,
      `${R.audit}?target=artifact:${artId}&limit=1`,
      owner.cookie,
    );
    const p1 = (await p1R.json()) as {
      items: AuditEvent[];
      nextCursor: string | null;
      total?: number;
      totalCapped?: boolean;
      hasAny?: boolean;
    };
    expect(p1.total).toBe(2);
    expect(p1.hasAny).toBe(true);
    expect(p1.nextCursor).toBeTruthy();

    const p2R = await api(
      app,
      `${R.audit}?target=artifact:${artId}&limit=1&cursor=${p1.nextCursor}`,
      owner.cookie,
    );
    const p2 = (await p2R.json()) as Record<string, unknown>;
    expect(p2.total).toBeUndefined();
    expect(p2.totalCapped).toBeUndefined();
    expect(p2.hasAny).toBeUndefined();

    // A future window with zero matching rows still sets hasAny=true because older rows exist.
    const emptyFuture = await api(
      app,
      `${R.audit}?from=${encodeURIComponent(new Date(Date.now() + 900_000_000).toISOString())}`,
      owner.cookie,
    );
    const emptyB = (await emptyFuture.json()) as {
      items: AuditEvent[];
      total: number;
      hasAny: boolean;
    };
    expect(emptyB.items).toHaveLength(0);
    expect(emptyB.total).toBe(0);
    expect(emptyB.hasAny).toBe(true);
  });

  it("resolves ask.approve option label from the artifact DO at read time", async () => {
    const askArt = await publish(owner.cookie, `Ask doc ${tag}`);
    const ownerMember = await getUser(env, owner.userId);
    if (!ownerMember) throw new Error("missing owner");
    const thread = await addThread(
      env,
      { id: askArt, format: "markdown", currentVersion: 1 } as never,
      { kind: "user", id: owner.userId, agent: null, typed: true } as never,
      { userId: owner.userId, short: null, moderator: true },
      {
        anchor: { kind: "note" } as never,
        body: "Share externally?",
        ask: {
          question: "Share externally?",
          options: [
            { id: "yes", label: "Yes, share", action: "share" as const },
            { id: "no", label: "Not now" },
          ] as never,
          to: [{ key: owner.userId }],
        },
      },
      { moderator: true },
    );
    const commentId = thread.comments[0]?.id;
    expect(commentId).toBeTruthy();
    if (!commentId) throw new Error("missing comment");
    const ans = await api(
      app,
      R.commentAnswer(askArt, thread.id, commentId),
      owner.cookie,
      { method: "POST", body: { optionId: "yes" } },
    );
    expect(ans.status).toBe(200);

    // D1 row does not store the option label, yet GET /api/v1/audit resolves it.
    const raw = await env.DB.prepare(
      "select detail from audit_events where action = 'ask.approve' and target_id = ?",
    )
      .bind(commentId)
      .first<{ detail: string }>();
    expect(raw?.detail).not.toContain("Yes, share");

    const r = await api(
      app,
      `${R.audit}?target=artifact:${askArt}&category=agents&limit=10`,
      owner.cookie,
    );
    const b = (await r.json()) as { items: AuditEvent[] };
    const row = b.items.find((x) => x.action === "ask.approve");
    expect(row?.display?.refs?.optionLabel).toBe("Yes, share");
  });

  it("neutralizes spreadsheet formulas (= + - @) in CSV export and counts only emitted rows", async () => {
    const winStart = Date.now() + 120_000_000;
    const formulaArts: string[] = [];
    for (const prefix of ["=SUM(A1)", "+1+1", "-2+3", "@cmd"]) {
      const id = await publish(owner.cookie, `${prefix} ${tag}`);
      formulaArts.push(id);
      await env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, detail) values (?, ?, 'user', ?, 'session', 's1', 'artifact.visibility', 'artifact', ?, ?)",
      )
        .bind(
          newId(),
          winStart + formulaArts.length * 100,
          owner.userId,
          id,
          JSON.stringify({ from: "private", to: "public" }),
        )
        .run();
    }
    // Insert non-contract rows inside the exact same window that toEvent drops:
    // unknown action, unknown target_type, null target_id, and test_hook actor_kind.
    await env.DB.batch([
      env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, detail) values (?, ?, 'system', null, 'bogus.unknown', 'settings', 'x', '{}')",
      ).bind(newId(), winStart + 500),
      env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, detail) values (?, ?, 'system', null, 'directory.sync', 'bogus_target', 'x', '{}')",
      ).bind(newId(), winStart + 600),
      env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, detail) values (?, ?, 'system', null, 'directory.sync', 'directory', null, '{}')",
      ).bind(newId(), winStart + 700),
      env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, detail) values (?, ?, 'test_hook', null, 'directory.sync', 'directory', 'x', '{}')",
      ).bind(newId(), winStart + 800),
    ]);

    const from = new Date(winStart).toISOString();
    const to = new Date(winStart + 1000).toISOString();
    const csvRes = await api(
      app,
      `${R.auditExport}?format=csv&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      owner.cookie,
    );
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    const lines = csvText.trimEnd().split("\n");
    // Header + 4 valid rows (the 4 dropped rows are excluded).
    expect(lines).toHaveLength(5);
    expect(csvText).toContain(`,'=SUM(A1) ${tag},`);
    expect(csvText).toContain(`,'+1+1 ${tag},`);
    expect(csvText).toContain(`,'-2+3 ${tag},`);
    expect(csvText).toContain(`,'@cmd ${tag},`);

    const latestCsv = await env.DB.prepare(
      "select detail from audit_events where action = 'audit.export' order by at desc, id desc limit 1",
    ).first<{ detail: string }>();
    expect(JSON.parse(latestCsv?.detail ?? "{}")).toMatchObject({
      format: "csv",
      rows: 4,
    });

    // NDJSON export count also matches exact emitted rows (4, ignoring dropped rows).
    const ndRes = await api(
      app,
      `${R.auditExport}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      owner.cookie,
    );
    expect(ndRes.status).toBe(200);
    const ndLines = (await ndRes.text()).split("\n").filter(Boolean);
    expect(ndLines).toHaveLength(4);
    const latestNd = await env.DB.prepare(
      "select detail from audit_events where action = 'audit.export' order by at desc, id desc limit 1",
    ).first<{ detail: string }>();
    expect(JSON.parse(latestNd?.detail ?? "{}")).toMatchObject({ rows: 4 });
  });

  it("refuses CSV export over AUDIT_CSV_MAX_ROWS without recording audit.export", async () => {
    // Seed AUDIT_CSV_MAX_ROWS + 1 rows in a dedicated future window so we can target them cleanly.
    const burstStart = Date.now() + 200_000_000;
    const total = AUDIT_CSV_MAX_ROWS + 1;
    await env.DB.prepare(
      `with recursive n(x) as (select 1 union all select x + 1 from n where x < ?1)
       insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, detail)
       select 'CsvMx' || replace(printf('%011d', x), '0', 'q'), ?2 + x, 'system', null,
         'directory.sync', 'directory', 'csvcap-' || x, '{}' from n`,
    )
      .bind(total, burstStart)
      .run();

    const from = new Date(burstStart).toISOString();
    const listR = await api(
      app,
      `${R.audit}?from=${encodeURIComponent(from)}&limit=1`,
      owner.cookie,
    );
    expect(listR.status).toBe(200);
    const listB = (await listR.json()) as {
      total: number;
      totalCapped: boolean;
    };
    expect(listB.totalCapped).toBe(true);
    expect(listB.total).toBe(AUDIT_CSV_MAX_ROWS);

    const beforeExports =
      (
        await env.DB.prepare(
          "select count(*) n from audit_events where action = 'audit.export'",
        ).first<{ n: number }>()
      )?.n ?? 0;
    const expR = await api(
      app,
      `${R.auditExport}?format=csv&from=${encodeURIComponent(from)}`,
      owner.cookie,
    );
    expect(expR.status).toBe(400);
    const err = await errOf(expR);
    expect(err.code).toBe("bad_request");
    expect(err.details).toMatchObject({ reason: "too_many_rows" });

    const afterExports =
      (
        await env.DB.prepare(
          "select count(*) n from audit_events where action = 'audit.export'",
        ).first<{ n: number }>()
      )?.n ?? 0;
    expect(afterExports).toBe(beforeExports);
  });
});

describe("configurable Team audit window setting (AUDIT_TEAM_WINDOW_DAYS)", () => {
  const { props } = fakeBilling();
  let mid: number;
  const row = (r: Partial<BillingRow>): BillingRow => ({
    tier: "team",
    status: "active",
    trialEndsAt: null,
    graceUntil: null,
    version: 1,
    ...r,
  });

  beforeAll(async () => {
    mid = pinMiddayUtc();
    const mk = (id: string, ageDays: number) =>
      env.DB.prepare(
        "insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, detail) values (?, ?, 'user', ?, 'space.create', 'space', ?, '{}')",
      ).bind(newId(), Date.now() - ageDays * DAY, owner.userId, id);
    await env.DB.batch([
      mk(`win-5-${tag}`, 5),
      mk(`win-10-${tag}`, 10),
      mk(`win-40-${tag}`, 40),
    ]);
  });
  afterAll(clearBilling);

  it("AUDIT_TEAM_WINDOW_DAYS=0 refuses Team on both read and CSV export", async () => {
    await clearBilling();
    await cachePlan(row({ tier: "team", version: 20 }), mid);
    const e0 = {
      ...(env as object),
      HOSTED: "1",
      AUDIT_TEAM_WINDOW_DAYS: "0",
    } as Env;
    for (const p of [R.audit, `${R.auditExport}?format=csv`]) {
      const r = await send(props, p, owner.cookie, { e: e0 });
      expect(r.status).toBe(403);
      expect((await errOf(r)).code).toBe("plan_required");
    }
  });

  it("AUDIT_TEAM_WINDOW_DAYS=7 clamps an older ?from= filter on both read and CSV export", async () => {
    await clearBilling();
    await cachePlan(row({ tier: "team", version: 21 }), mid);
    const e7 = {
      ...(env as object),
      HOSTED: "1",
      AUDIT_TEAM_WINDOW_DAYS: "7",
    } as Env;
    const from90 = new Date(Date.now() - 90 * DAY).toISOString();
    const r = await send(
      props,
      `${R.audit}?category=spaces&from=${encodeURIComponent(from90)}&limit=100`,
      owner.cookie,
      { e: e7 },
    );
    expect(r.status).toBe(200);
    expect(r.headers.get(AUDIT_WINDOW_HEADER)).toBe("7");
    const ids = ((await r.json()) as { items: AuditEvent[] }).items.map(
      (x) => x.target.id,
    );
    expect(ids).toContain(`win-5-${tag}`);
    expect(ids).not.toContain(`win-10-${tag}`);
    expect(ids).not.toContain(`win-40-${tag}`);

    const csv = await send(
      props,
      `${R.auditExport}?format=csv&category=spaces&from=${encodeURIComponent(from90)}`,
      owner.cookie,
      { e: e7 },
    );
    expect(csv.status).toBe(200);
    expect(csv.headers.get(AUDIT_WINDOW_HEADER)).toBe("7");
    const text = await csv.text();
    expect(text).toContain("Created the space");
    // Ensure the 10-day and 40-day events were excluded from CSV
    expect(text).not.toContain(`win-10-${tag}`);
    expect(text).not.toContain(`win-40-${tag}`);
  });
});

// Touch audit/userActor import check (sanity unused guard)
void audit;
void userActor;

import { establishStatusCutoff as setUserStatus } from "./auth-helpers.js";

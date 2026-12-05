import { env } from "cloudflare:workers";
import { newId, type ShareRole } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  accessLevel,
  authorize,
  callerOf,
  firstThumbnailEligible,
  withPlan,
} from "../src/auth/authz.js";
import type { EffectivePlan } from "../src/billing/plan.js";
import {
  artifactMoveEffectSql,
  folderMoveEffectSql,
  folderShareEffectSql,
  PAGE_EFFECT_ACTIONS,
  runEffectParts,
} from "../src/page-reads/confirm-effect.js";
import { makeFolder } from "../src/page-reads/folders-lifecycle.js";
import { decide as decideAgentRequest } from "../src/services/agent-requests.js";
import { getUser, upsertWithRole } from "../src/services/users.js";

const tag = newId().slice(0, 6).toLowerCase();
const SPACES_ON = { ...env, FEATURES: "spaces" } as typeof env;

async function makeUser(email: string, role: "owner" | "member" | "guest") {
  const m = await upsertWithRole(env, email, role);
  return { id: m.id, email: m.email };
}

async function makeArtifact(opts: {
  id: string;
  ownerId: string;
  spaceId: string;
  visibility?: "private" | "team" | "public";
}) {
  const now = Date.now();
  await env.DB.prepare(
    `insert into artifacts (id, owner_id, space_id, title, format, visibility, capabilities, created_at, updated_at)
     values (?, ?, ?, 'Parity Page', 'html', ?, '{"db":true,"viewer":false,"storage":false}', ?, ?)`,
  )
    .bind(
      opts.id,
      opts.ownerId,
      opts.spaceId,
      opts.visibility ?? "private",
      now,
      now,
    )
    .run();
}

const makePlan = (
  mode: "solo" | "readOnly" | "viewOnly",
  suspended = false,
): EffectivePlan =>
  ({
    tier: "solo",
    status: suspended ? "suspended" : "active",
    trialEndsAt: null,
    graceUntil: null,
    readOnly: mode === "readOnly",
    lock: { mode, tier: "solo", reason: suspended ? "suspended" : "solo" },
    trialEligible: false,
  }) as EffectivePlan;

async function authorizeBits(
  e: typeof env,
  userId: string,
  artifactId: string,
  plan: EffectivePlan | null,
): Promise<string> {
  const u = await getUser(e, userId);
  if (!u) throw new Error(`missing user ${userId}`);
  const planned = plan ? withPlan(u, plan) : u;
  const who = callerOf(planned);
  const acc = await accessLevel(e, who, artifactId);
  let bits = "";
  for (const action of PAGE_EFFECT_ACTIONS) {
    try {
      await authorize(
        e,
        who,
        artifactId,
        action,
        action === "thumbnail.write" && acc
          ? {
              ctx: {
                firstThumbnail: firstThumbnailEligible(
                  who,
                  acc.artifact,
                  acc.shareRole !== null,
                ),
              },
            }
          : undefined,
      );
      bits += "1";
    } catch {
      bits += "0";
    }
  }
  return bits;
}

describe("confirm-effect parity with authorize() and agent-requests decide()", () => {
  it("preserves legacy_viewer_comments on direct page shares (acts matches authorize())", async () => {
    const owner = await makeUser(`ce-own-${tag}@x.com`, "owner");
    const grantee = await makeUser(`ce-gr-${tag}@x.com`, "member");
    const ownerUser = await getUser(env, owner.id);
    if (!ownerUser) throw new Error("owner missing");

    const f = await makeFolder(env, ownerUser, { name: `leg-${tag}` });
    const artId = newId();
    await makeArtifact({
      id: artId,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(f.id, artId)
      .run();

    // Direct viewer share WITH a preserved legacy_viewer_comments row.
    await env.DB.prepare(
      "insert into shares (artifact_id, email, role, can_comment, created_by, created_at) values (?, ?, 'viewer', 0, ?, ?)",
    )
      .bind(artId, grantee.email, owner.id, Date.now())
      .run();
    await env.DB.prepare(
      "insert into legacy_viewer_comments (artifact_id, email, can_comment) values (?, ?, 1)",
    )
      .bind(artId, grantee.email)
      .run();

    // Preview sharing the folder as 'editor' (upgrading grantee from legacy viewer/commenter to editor).
    const parts = folderShareEffectSql({
      env,
      folderId: f.id,
      spaceId: owner.id,
      email: grantee.email,
      nextRole: "editor",
      plan: null,
    });
    const rows = await runEffectParts(env, parts);
    const artRow = rows.find(
      (r) => r.resource_kind === "artifact" && r.resource_id === artId,
    );
    expect(artRow).toBeTruthy();
    if (!artRow) throw new Error("artRow missing");

    const before = JSON.parse(artRow.before) as {
      r: number;
      c: number;
      acts: string;
    };
    const after = JSON.parse(artRow.after) as {
      r: number;
      c: number;
      acts: string;
    };

    // Before: legacy_viewer_comments makes direct share rank=2 (commenter) & c=1!
    expect(before.r).toBe(2);
    expect(before.c).toBe(1);
    const actualBeforeBits = await authorizeBits(env, grantee.id, artId, null);
    expect(before.acts).toBe(actualBeforeBits);
    // comments.write (index 1) MUST be '1' before (never dropped!).
    expect(before.acts[1]).toBe("1");

    // Apply the folder share and verify `after.acts` matches live `authorize()`.
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), f.id, grantee.email, owner.id, Date.now())
      .run();
    const actualAfterBits = await authorizeBits(env, grantee.id, artId, null);
    expect(after.acts).toBe(actualAfterBits);
  });

  it("matches authorize() across plan locks (solo, readOnly, viewOnly), suspension, sharingCaller, and space roles", async () => {
    const owner = await makeUser(`ce-pl-own-${tag}@x.com`, "owner");
    const mgr = await makeUser(`ce-pl-mgr-${tag}@x.com`, "member");
    const guest = await makeUser(`ce-pl-gst-${tag}@x.com`, "guest");
    const ownerUser = await getUser(env, owner.id);
    if (!ownerUser) throw new Error("owner missing");

    const spaceId = newId();
    await env.DB.prepare(
      "insert into spaces (id, name, kind, created_at) values (?, ?, 'shared', ?)",
    )
      .bind(spaceId, `ce-sp-${tag}`, Date.now())
      .run();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    )
      .bind(spaceId, owner.id, Date.now())
      .run();
    // mgr is a manager of the shared space — under plan lock they get cap='plan',
    // and sharingCaller lifts cap='plan' for share/unshare/visibility (except suspended!).
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    )
      .bind(spaceId, mgr.id, Date.now())
      .run();

    const f1 = await makeFolder(SPACES_ON, ownerUser, {
      name: `pl-f1-${tag}`,
      spaceId,
    });
    const f2 = await makeFolder(SPACES_ON, ownerUser, {
      name: `pl-f2-${tag}`,
      spaceId,
    });
    const artId = newId();
    await makeArtifact({
      id: artId,
      ownerId: owner.id,
      spaceId,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(f1.id, artId)
      .run();

    // Share f2 with mgr (viewer) and guest (commenter) so moving artId f1 -> f2 affects both.
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
    )
      .bind(newId(), f2.id, mgr.email, owner.id, Date.now())
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'commenter', ?, ?)",
    )
      .bind(newId(), f2.id, guest.email, owner.id, Date.now())
      .run();

    const planCases: Array<{
      name: string;
      plan: EffectivePlan | null;
      stored?: string;
    }> = [
      { name: "unlocked", plan: null },
      { name: "solo-lock", plan: makePlan("solo", false) },
      { name: "readOnly-lock", plan: makePlan("readOnly", false) },
      { name: "viewOnly-lock", plan: makePlan("viewOnly", false) },
      { name: "suspended-lock", plan: makePlan("readOnly", true) },
    ];

    // Configure hosted billing env so getUser() computes the same plan cap for mgr.
    const hostedEnv = {
      ...env,
      HOSTED: "1",
      OWNER_EMAIL: owner.email,
      BILLING_API_URL: "https://billing.invalid",
    } as typeof env;

    for (const pc of planCases) {
      // Seed billing.plan in settings so getUser(hostedEnv, ...) loads the matching EffectivePlan.
      if (pc.plan) {
        const stored = JSON.stringify({
          version: 1,
          tier: pc.plan.tier,
          status: pc.plan.status,
          trialEndsAt: null,
          graceUntil: null,
          asOf: Date.now(),
        });
        await env.DB.prepare(
          "insert or replace into settings (key, value) values ('billing.plan', ?)",
        )
          .bind(stored)
          .run();
      } else {
        await env.DB.prepare(
          "delete from settings where key = 'billing.plan'",
        ).run();
      }

      const parts = artifactMoveEffectSql({
        env: hostedEnv,
        artifactId: artId,
        spaceId,
        oldFolderId: f1.id,
        newFolderId: f2.id,
        plan: pc.plan,
      });
      const rows = await runEffectParts(hostedEnv, parts);

      // Check mgr (manager in shared space): r_b=0 -> r_a=1, so row is emitted.
      const mgrRow = rows.find(
        (r) =>
          r.resource_kind === "artifact" &&
          r.resource_id === artId &&
          r.principal === `u:${mgr.id}`,
      );
      expect(mgrRow, `${pc.name}: mgr row`).toBeTruthy();
      if (!mgrRow) throw new Error("mgrRow missing");
      const mgrBefore = JSON.parse(mgrRow.before) as {
        acts: string;
        cap: string | null;
      };
      // Build exact caller with the same cap & plan as authorize() sees.
      const mgrUser = await getUser(env, mgr.id);
      if (!mgrUser) throw new Error("mgrUser missing");
      const mgrCap = pc.plan?.lock ? ("plan" as const) : null;
      const mgrCaller = {
        kind: "user" as const,
        user: pc.plan ? withPlan(mgrUser, pc.plan) : mgrUser,
        cap: mgrCap,
      };
      let expectedMgrBits = "";
      for (const action of PAGE_EFFECT_ACTIONS) {
        try {
          await authorize(hostedEnv, mgrCaller, artId, action);
          expectedMgrBits += "1";
        } catch {
          expectedMgrBits += "0";
        }
      }
      expect(mgrBefore.acts, `${pc.name}: mgr acts parity`).toBe(
        expectedMgrBits,
      );

      // Verify sharingCaller lifting specifically:
      const shareIdx = PAGE_EFFECT_ACTIONS.indexOf("share");
      const unshareIdx = PAGE_EFFECT_ACTIONS.indexOf("unshare");
      const visIdx = PAGE_EFFECT_ACTIONS.indexOf("visibility");
      if (pc.name === "solo-lock") {
        // Plan-capped manager keeps share, unshare, visibility!
        expect(mgrBefore.acts[shareIdx]).toBe("1");
        expect(mgrBefore.acts[unshareIdx]).toBe("1");
        expect(mgrBefore.acts[visIdx]).toBe("1");
      } else if (pc.name === "suspended-lock") {
        // Under suspension, plan-capped manager loses share & visibility, keeps unshare!
        expect(mgrBefore.acts[shareIdx]).toBe("0");
        expect(mgrBefore.acts[unshareIdx]).toBe("1");
        expect(mgrBefore.acts[visIdx]).toBe("0");
      }

      // Check guest (commenter on f2): before has no access, after has read + comment.
      const gstRow = rows.find(
        (r) =>
          r.resource_kind === "artifact" &&
          r.resource_id === artId &&
          r.principal === `u:${guest.id}`,
      );
      expect(gstRow, `${pc.name}: guest row`).toBeTruthy();
    }

    await env.DB.prepare(
      "delete from settings where key = 'billing.plan'",
    ).run();
  });

  it("matches agent-requests decide() for delivery effect rows (folder share & folder move)", async () => {
    const owner = await makeUser(`ce-dl-own-${tag}@x.com`, "owner");
    const sender = await makeUser(`ce-dl-snd-${tag}@x.com`, "member");
    const ownerUser = await getUser(env, owner.id);
    if (!ownerUser) throw new Error("owner missing");

    const f1 = await makeFolder(env, ownerUser, { name: `dl-f1-${tag}` });
    const f2 = await makeFolder(env, ownerUser, { name: `dl-f2-${tag}` });
    const artId = newId();
    await makeArtifact({
      id: artId,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(f1.id, artId)
      .run();

    // Owner listens to sender for all pages.
    const now = Date.now();
    await env.DB.prepare(
      "insert into agent_listens (id, owner_id, member_id, scope, until, created_at, created_via) values (?, ?, ?, 'all', ?, ?, 'settings')",
    )
      .bind(newId(), owner.id, sender.id, now + 3_600_000, now)
      .run();

    // Before: sender cannot edit artId -> decide() returns 'hold'.
    expect(await decideAgentRequest(env, sender.id, owner.id, artId)).toBe(
      "hold",
    );

    // Preview sharing f1 with sender as 'editor' -> delivery row hold -> deliver.
    const shareParts = folderShareEffectSql({
      env,
      folderId: f1.id,
      spaceId: owner.id,
      email: sender.email,
      nextRole: "editor" as ShareRole,
      now,
      plan: null,
    });
    const shareRows = await runEffectParts(env, shareParts);
    const dlShare = shareRows.find(
      (r) =>
        r.resource_kind === "delivery" &&
        r.resource_id === `${sender.id}/${artId}`,
    );
    expect(dlShare).toMatchObject({
      principal: `u:${owner.id}`,
      before: "hold",
      after: "deliver",
    });

    // Apply share and verify live decide() matches 'after'.
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), f1.id, sender.email, owner.id, now)
      .run();
    expect(await decideAgentRequest(env, sender.id, owner.id, artId)).toBe(
      "deliver",
    );

    // Now share f2 with a guest and preview moving f1 under f2 -> delivery row deliver -> hold!
    const guest = await makeUser(`ce-dl-gst-${tag}@x.com`, "guest");
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
    )
      .bind(newId(), f2.id, guest.email, owner.id, now)
      .run();
    const moveParts = folderMoveEffectSql({
      env,
      folderId: f1.id,
      spaceId: owner.id,
      oldParentId: null,
      newParentId: f2.id,
      now,
      plan: null,
    });
    const moveRows = await runEffectParts(env, moveParts);
    const dlMove = moveRows.find(
      (r) =>
        r.resource_kind === "delivery" &&
        r.resource_id === `${sender.id}/${artId}`,
    );
    expect(dlMove).toMatchObject({
      principal: `u:${owner.id}`,
      before: "deliver",
      after: "hold",
    });
  });
});

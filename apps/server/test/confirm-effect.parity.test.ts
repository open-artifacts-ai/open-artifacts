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
import type { PolicyAction } from "../src/auth/policy.js";
import type { EffectivePlan } from "../src/billing/plan.js";
import {
  artifactMoveEffectSql,
  folderMoveEffectSql,
  folderShareEffectSql,
  PAGE_EFFECT_ACTIONS,
  runEffectParts,
  summarizeEffect,
} from "../src/page-reads/confirm-effect.js";
import { folderLevel } from "../src/page-reads/folders.js";
import {
  makeFolder,
  restoreFolder,
  trashFolder,
} from "../src/page-reads/folders-lifecycle.js";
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
  it("covers every PolicyAction exhaustively (including undelete)", () => {
    // Compile-time exhaustiveness guard: adding a PolicyAction without updating
    // PAGE_EFFECT_ACTIONS and this map fails TypeScript compilation.
    const exhaustive: Record<PolicyAction, true> = {
      view: true,
      "comments.write": true,
      "data.write": true,
      publish: true,
      versions: true,
      "version.file": true,
      "thumbnail.read": true,
      "content.mint": true,
      "data.read": true,
      events: true,
      subscribe: true,
      "comments.read": true,
      "comments.moderate": true,
      "version.text": true,
      restore: true,
      upload: true,
      "thumbnail.write": true,
      storage: true,
      copy: true,
      share: true,
      unshare: true,
      visibility: true,
      delete: true,
      undelete: true,
      "data.reset": true,
      move: true,
      transfer: true,
      "data.seed": true,
      anonId: true,
      "presenter.notes": true,
    };
    const expected = Object.keys(exhaustive).sort();
    expect([...PAGE_EFFECT_ACTIONS].sort()).toEqual(expected);
    expect(PAGE_EFFECT_ACTIONS).toContain("undelete");
  });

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
    const notesBit = PAGE_EFFECT_ACTIONS.indexOf("presenter.notes");
    expect(before.acts[notesBit]).toBe("0");

    // Apply the folder share and verify `after.acts` matches live `authorize()`.
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), f.id, grantee.email, owner.id, Date.now())
      .run();
    const actualAfterBits = await authorizeBits(env, grantee.id, artId, null);
    expect(after.acts).toBe(actualAfterBits);
    expect(after.acts[notesBit]).toBe("1");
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

  it("matches Trash / undelete authority and as-if-restored acts for trashed pages and trashed folders", async () => {
    const owner = await makeUser(`ce-tr-own-${tag}@x.com`, "owner");
    const mgr = await makeUser(`ce-tr-mgr-${tag}@x.com`, "member");
    const grantee = await makeUser(`ce-tr-gr-${tag}@x.com`, "member");
    const guest = await makeUser(`ce-tr-gst-${tag}@x.com`, "guest");
    const ownerUser = await getUser(env, owner.id);
    if (!ownerUser) throw new Error("owner missing");

    const spaceId = newId();
    const now = Date.now();
    await env.DB.prepare(
      "insert into spaces (id, name, kind, created_at) values (?, ?, 'shared', ?)",
    )
      .bind(spaceId, `ce-tr-sp-${tag}`, now)
      .run();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    )
      .bind(spaceId, owner.id, now)
      .run();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    )
      .bind(spaceId, mgr.id, now)
      .run();

    // Live parent folder holding a trashed subfolder and a trashed page.
    const parentF = await makeFolder(SPACES_ON, ownerUser, {
      name: `tr-par-${tag}`,
      spaceId,
    });
    const trashedF = await makeFolder(SPACES_ON, ownerUser, {
      name: `tr-sub-${tag}`,
      parentId: parentF.id,
      spaceId,
    });
    const trashedArtId = newId();
    await makeArtifact({
      id: trashedArtId,
      ownerId: owner.id,
      spaceId,
      visibility: "private",
    });
    await env.DB.prepare(
      "update artifacts set folder_id = ?, deleted_at = ?, deleted_via = ? where id = ?",
    )
      .bind(trashedF.id, now, trashedF.id, trashedArtId)
      .run();
    await env.DB.prepare("update folders set deleted_at = ? where id = ?")
      .bind(now, trashedF.id)
      .run();

    // Personal-space trashed page + trashed subfolder (owner keeps undelete even under plan lock).
    const pParent = await makeFolder(env, ownerUser, {
      name: `tr-ppar-${tag}`,
    });
    const pTrashedF = await makeFolder(env, ownerUser, {
      name: `tr-psub-${tag}`,
      parentId: pParent.id,
    });
    const pTrashedArtId = newId();
    await makeArtifact({
      id: pTrashedArtId,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare(
      "update artifacts set folder_id = ?, deleted_at = ?, deleted_via = ? where id = ?",
    )
      .bind(pTrashedF.id, now, pTrashedF.id, pTrashedArtId)
      .run();
    await env.DB.prepare("update folders set deleted_at = ? where id = ?")
      .bind(now, pTrashedF.id)
      .run();

    const hostedEnv = {
      ...env,
      HOSTED: "1",
      OWNER_EMAIL: owner.email,
      BILLING_API_URL: "https://billing.invalid",
    } as typeof env;

    const undeleteIdx = PAGE_EFFECT_ACTIONS.indexOf("undelete");
    expect(undeleteIdx).toBeGreaterThanOrEqual(0);

    // 1. Shared space: share parentF with grantee (member), guest (guest), and mgr (manager)
    // across unlocked and solo-lock plans.
    for (const plan of [
      null,
      makePlan("solo", false),
      makePlan("readOnly", true),
    ]) {
      if (plan) {
        await env.DB.prepare(
          "insert or replace into settings (key, value) values ('billing.plan', ?)",
        )
          .bind(
            JSON.stringify({
              version: 1,
              tier: plan.tier,
              status: plan.status,
              trialEndsAt: null,
              graceUntil: null,
              asOf: now,
            }),
          )
          .run();
      } else {
        await env.DB.prepare(
          "delete from settings where key = 'billing.plan'",
        ).run();
      }

      for (const target of [mgr, grantee, guest]) {
        const parts = folderShareEffectSql({
          env: hostedEnv,
          folderId: parentF.id,
          spaceId,
          email: target.email,
          nextRole: "editor",
          now,
          plan,
        });
        const rows = await runEffectParts(hostedEnv, parts);

        const artRow = rows.find(
          (r) =>
            r.resource_kind === "artifact" && r.resource_id === trashedArtId,
        );
        const fRow = rows.find(
          (r) => r.resource_kind === "folder" && r.resource_id === trashedF.id,
        );
        expect(artRow, `trashed art row for ${target.email}`).toBeTruthy();
        expect(fRow, `trashed folder row for ${target.email}`).toBeTruthy();
        if (!artRow || !fRow) throw new Error("missing trashed effect row");

        const artBefore = JSON.parse(artRow.before) as {
          d: number;
          tlvl: string | null;
          acts: string;
        };
        const fBefore = JSON.parse(fRow.before) as {
          d: number;
          tlvl: string | null;
        };
        expect(artBefore.d).toBe(1);
        expect(fBefore.d).toBe(1);

        const u = await getUser(env, target.id);
        if (!u) throw new Error("missing target user");
        const cap =
          target.id === guest.id
            ? ("guest" as const)
            : plan?.lock
              ? ("plan" as const)
              : null;
        const caller = {
          kind: "user" as const,
          user: plan ? withPlan(u, plan) : u,
          cap,
        };

        // Trash level parity on trashed page and trashed folder.
        const accTrash = await accessLevel(hostedEnv, caller, trashedArtId, {
          allowDeleted: true,
        });
        expect(artBefore.tlvl).toBe(accTrash?.level ?? null);

        const fTrash = await folderLevel(hostedEnv, caller, trashedF.id, {
          allowDeleted: true,
        });
        expect(fBefore.tlvl).toBe(fTrash?.level ?? null);

        // Undelete bit parity on trashed page with allowDeleted: true.
        let canUndelete = false;
        try {
          await authorize(hostedEnv, caller, trashedArtId, "undelete", {
            allowDeleted: true,
          });
          canUndelete = true;
        } catch {
          canUndelete = false;
        }
        expect(artBefore.acts[undeleteIdx]).toBe(canUndelete ? "1" : "0");

        // Manager unlocked can undelete; manager under plan lock or non-manager cannot.
        if (target.id === mgr.id && plan === null) {
          expect(artBefore.tlvl).toBe("manager");
          expect(fBefore.tlvl).toBe("manager");
          expect(artBefore.acts[undeleteIdx]).toBe("1");
        } else {
          expect(artBefore.tlvl).toBeNull();
          expect(fBefore.tlvl).toBeNull();
          expect(artBefore.acts[undeleteIdx]).toBe("0");
        }

        // Summarize counts trashedOpens for non-manager gaining access on restore.
        if (target.id === grantee.id && plan === null) {
          const summary = summarizeEffect(rows, {
            confirmToken: null,
            expiresAt: null,
          });
          expect(summary.trashedOpens.pages).toBe(1);
          expect(summary.trashedOpens.folders).toBe(1);
          expect(summary.trashedOpens.people).toBe(1);
        }
      }
    }

    // 2. Verify as-if-restored `after.acts` matches live `authorize()` once restored.
    await env.DB.prepare(
      "delete from settings where key = 'billing.plan'",
    ).run();
    const previewRows = await runEffectParts(
      env,
      folderShareEffectSql({
        env,
        folderId: pParent.id,
        spaceId: owner.id,
        email: grantee.email,
        nextRole: "commenter",
        now,
        plan: null,
      }),
    );
    const pArtRow = previewRows.find(
      (r) => r.resource_kind === "artifact" && r.resource_id === pTrashedArtId,
    );
    expect(pArtRow).toBeTruthy();
    if (!pArtRow) throw new Error("pArtRow missing");
    const pAfter = JSON.parse(pArtRow.after) as {
      d: number;
      acts: string;
      tlvl: string | null;
    };
    expect(pAfter.d).toBe(1);
    expect(pAfter.tlvl).toBeNull();
    expect(pAfter.acts[undeleteIdx]).toBe("0");

    // Apply share and restore the page + folder, then verify live authorizeBits === after.acts!
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'commenter', ?, ?)",
    )
      .bind(newId(), pParent.id, grantee.email, owner.id, now)
      .run();
    await env.DB.prepare("update folders set deleted_at = null where id = ?")
      .bind(pTrashedF.id)
      .run();
    await env.DB.prepare(
      "update artifacts set deleted_at = null, deleted_via = null where id = ?",
    )
      .bind(pTrashedArtId)
      .run();
    const restoredBits = await authorizeBits(
      env,
      grantee.id,
      pTrashedArtId,
      null,
    );
    expect(pAfter.acts).toBe(restoredBits);
  });

  it("includes grants on trashed folders in as-if-restored before/after parity (share + nested + move)", async () => {
    const owner = await makeUser(`ce-tg-own-${tag}@x.com`, "owner");
    const grantee = await makeUser(`ce-tg-gr-${tag}@x.com`, "member");
    const ownerUser = await getUser(env, owner.id);
    const granteeUser = await getUser(env, grantee.id);
    if (!ownerUser || !granteeUser) throw new Error("missing users");
    const granteeCaller = callerOf(granteeUser);
    const now = Date.now();

    // --- Case 1: Member has direct Editor on trashed child C under live parent P (with trashed page A).
    // Granting Viewer on P changes nothing on restore: zero trashedOpens, zero widening on C and A.
    const p1 = await makeFolder(env, ownerUser, { name: `tg-p1-${tag}` });
    const c1 = await makeFolder(env, ownerUser, {
      name: `tg-c1-${tag}`,
      parentId: p1.id,
    });
    const a1 = newId();
    await makeArtifact({
      id: a1,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(c1.id, a1)
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), c1.id, grantee.email, owner.id, now)
      .run();
    await trashFolder(env, ownerUser, c1.id);

    const shareViewerRows = await runEffectParts(
      env,
      folderShareEffectSql({
        env,
        folderId: p1.id,
        spaceId: owner.id,
        email: grantee.email,
        nextRole: "viewer",
        now,
        plan: null,
      }),
    );
    expect(
      shareViewerRows.find(
        (r) => r.resource_kind === "folder" && r.resource_id === c1.id,
      ),
    ).toBeUndefined();
    expect(
      shareViewerRows.find(
        (r) => r.resource_kind === "artifact" && r.resource_id === a1,
      ),
    ).toBeUndefined();
    const shareViewerSummary = summarizeEffect(shareViewerRows, {
      confirmToken: null,
      expiresAt: null,
    });
    expect(shareViewerSummary.trashedOpens).toEqual({
      people: 0,
      pages: 0,
      folders: 0,
    });

    // Real restore verification for Case 1: restoring C1 reactivates its Editor grant,
    // so adding Viewer on P1 does not change live authorizeBits or folderLevel.
    await restoreFolder(env, ownerUser, c1.id);
    const c1LevelBefore = await folderLevel(env, granteeCaller, c1.id);
    const a1BitsBefore = await authorizeBits(env, grantee.id, a1, null);
    expect(c1LevelBefore?.level).toBe("editor");

    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
    )
      .bind(newId(), p1.id, grantee.email, owner.id, now)
      .run();
    const c1LevelAfter = await folderLevel(env, granteeCaller, c1.id);
    const a1BitsAfter = await authorizeBits(env, grantee.id, a1, null);
    expect(c1LevelAfter?.level).toBe("editor");
    expect(a1BitsAfter).toBe(a1BitsBefore);

    // --- Case 2: Member has direct Viewer on trashed child C2 under live parent P2 (with trashed page A2).
    // Granting Editor on P2 MUST show before = Viewer (not null!) and after = Editor.
    const p2 = await makeFolder(env, ownerUser, { name: `tg-p2-${tag}` });
    const c2 = await makeFolder(env, ownerUser, {
      name: `tg-c2-${tag}`,
      parentId: p2.id,
    });
    const a2 = newId();
    await makeArtifact({
      id: a2,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(c2.id, a2)
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
    )
      .bind(newId(), c2.id, grantee.email, owner.id, now)
      .run();
    await trashFolder(env, ownerUser, c2.id);

    const shareEditorRows = await runEffectParts(
      env,
      folderShareEffectSql({
        env,
        folderId: p2.id,
        spaceId: owner.id,
        email: grantee.email,
        nextRole: "editor",
        now,
        plan: null,
      }),
    );
    const c2Row = shareEditorRows.find(
      (r) => r.resource_kind === "folder" && r.resource_id === c2.id,
    );
    const a2Row = shareEditorRows.find(
      (r) => r.resource_kind === "artifact" && r.resource_id === a2,
    );
    expect(c2Row).toBeTruthy();
    expect(a2Row).toBeTruthy();
    if (!c2Row || !a2Row) throw new Error("missing c2/a2 effect rows");

    const c2Before = JSON.parse(c2Row.before) as {
      d: number;
      r: number;
      lvl: string | null;
    };
    const c2After = JSON.parse(c2Row.after) as {
      d: number;
      r: number;
      lvl: string | null;
    };
    const a2Before = JSON.parse(a2Row.before) as {
      d: number;
      r: number;
      lvl: string | null;
      acts: string;
    };
    const a2After = JSON.parse(a2Row.after) as {
      d: number;
      r: number;
      lvl: string | null;
      acts: string;
    };

    expect(c2Before).toMatchObject({ d: 1, r: 1, lvl: "viewer" });
    expect(c2After).toMatchObject({ d: 1, r: 3, lvl: "editor" });
    expect(a2Before).toMatchObject({ d: 1, r: 1, lvl: "viewer" });
    expect(a2After).toMatchObject({ d: 1, r: 3, lvl: "editor" });
    expect(
      summarizeEffect(shareEditorRows, { confirmToken: null, expiresAt: null })
        .trashedOpens,
    ).toEqual({ people: 1, pages: 1, folders: 1 });

    // Real restore verification for Case 2: before matches restored C2 without P2 share;
    // after matches restored C2 with P2 Editor share.
    await restoreFolder(env, ownerUser, c2.id);
    expect((await folderLevel(env, granteeCaller, c2.id))?.level).toBe(
      c2Before.lvl,
    );
    expect(await authorizeBits(env, grantee.id, a2, null)).toBe(a2Before.acts);

    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), p2.id, grantee.email, owner.id, now)
      .run();
    expect((await folderLevel(env, granteeCaller, c2.id))?.level).toBe(
      c2After.lvl,
    );
    expect(await authorizeBits(env, grantee.id, a2, null)).toBe(a2After.acts);

    // --- Case 3: Nested trashed folders (live P3 -> trashed N1 with Viewer -> trashed N2 with page A3).
    const p3 = await makeFolder(env, ownerUser, { name: `tg-p3-${tag}` });
    const n1 = await makeFolder(env, ownerUser, {
      name: `tg-n1-${tag}`,
      parentId: p3.id,
    });
    const n2 = await makeFolder(env, ownerUser, {
      name: `tg-n2-${tag}`,
      parentId: n1.id,
    });
    const a3 = newId();
    await makeArtifact({
      id: a3,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(n2.id, a3)
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
    )
      .bind(newId(), n1.id, grantee.email, owner.id, now)
      .run();
    await trashFolder(env, ownerUser, n1.id);

    // Granting Viewer on P3 changes nothing for N1, N2, or A3 on restore.
    const nestedViewerRows = await runEffectParts(
      env,
      folderShareEffectSql({
        env,
        folderId: p3.id,
        spaceId: owner.id,
        email: grantee.email,
        nextRole: "viewer",
        now,
        plan: null,
      }),
    );
    expect(
      summarizeEffect(nestedViewerRows, { confirmToken: null, expiresAt: null })
        .trashedOpens,
    ).toEqual({ people: 0, pages: 0, folders: 0 });

    // Granting Editor on P3 widens N1, N2, and A3 from Viewer -> Editor (not null -> Editor).
    const nestedEditorRows = await runEffectParts(
      env,
      folderShareEffectSql({
        env,
        folderId: p3.id,
        spaceId: owner.id,
        email: grantee.email,
        nextRole: "editor",
        now,
        plan: null,
      }),
    );
    const n2Row = nestedEditorRows.find(
      (r) => r.resource_kind === "folder" && r.resource_id === n2.id,
    );
    const a3Row = nestedEditorRows.find(
      (r) => r.resource_kind === "artifact" && r.resource_id === a3,
    );
    expect(n2Row).toBeTruthy();
    expect(a3Row).toBeTruthy();
    if (!n2Row || !a3Row) throw new Error("missing n2/a3 effect rows");

    const n2Before = JSON.parse(n2Row.before) as { r: number; lvl: string };
    const n2After = JSON.parse(n2Row.after) as { r: number; lvl: string };
    const a3Before = JSON.parse(a3Row.before) as {
      r: number;
      lvl: string;
      acts: string;
    };
    const a3After = JSON.parse(a3Row.after) as {
      r: number;
      lvl: string;
      acts: string;
    };
    expect(n2Before).toMatchObject({ r: 1, lvl: "viewer" });
    expect(n2After).toMatchObject({ r: 3, lvl: "editor" });
    expect(a3Before).toMatchObject({ r: 1, lvl: "viewer" });
    expect(a3After).toMatchObject({ r: 3, lvl: "editor" });

    await restoreFolder(env, ownerUser, n1.id);
    expect((await folderLevel(env, granteeCaller, n2.id))?.level).toBe(
      n2Before.lvl,
    );
    expect(await authorizeBits(env, grantee.id, a3, null)).toBe(a3Before.acts);
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), p3.id, grantee.email, owner.id, now)
      .run();
    expect((await folderLevel(env, granteeCaller, n2.id))?.level).toBe(
      n2After.lvl,
    );
    expect(await authorizeBits(env, grantee.id, a3, null)).toBe(a3After.acts);

    // --- Case 4: Move effect parity (folderMoveEffectSql) when moved live folder M holds
    // a trashed child with direct Editor (moving under Viewer dest -> zero trashedOpens)
    // and a trashed child with direct Viewer (moving under Editor dest -> Viewer -> Editor).
    const destViewer = await makeFolder(env, ownerUser, {
      name: `tg-dv-${tag}`,
    });
    const destEditor = await makeFolder(env, ownerUser, {
      name: `tg-de-${tag}`,
    });
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
    )
      .bind(newId(), destViewer.id, grantee.email, owner.id, now)
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), destEditor.id, grantee.email, owner.id, now)
      .run();

    const mFolder = await makeFolder(env, ownerUser, { name: `tg-m-${tag}` });
    const mLiveArt = newId();
    await makeArtifact({
      id: mLiveArt,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(mFolder.id, mLiveArt)
      .run();
    const mTrashedEd = await makeFolder(env, ownerUser, {
      name: `tg-mte-${tag}`,
      parentId: mFolder.id,
    });
    const mTrashedEdArt = newId();
    await makeArtifact({
      id: mTrashedEdArt,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(mTrashedEd.id, mTrashedEdArt)
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), mTrashedEd.id, grantee.email, owner.id, now)
      .run();
    await trashFolder(env, ownerUser, mTrashedEd.id);

    // Move M under destViewer: live M + live page gain Viewer, but trashed mTrashedEd + its page
    // already have Editor on restore -> zero trashedOpens!
    const moveToViewerRows = await runEffectParts(
      env,
      folderMoveEffectSql({
        env,
        folderId: mFolder.id,
        spaceId: owner.id,
        oldParentId: null,
        newParentId: destViewer.id,
        now,
        plan: null,
      }),
    );
    expect(
      moveToViewerRows.find(
        (r) => r.resource_kind === "folder" && r.resource_id === mTrashedEd.id,
      ),
    ).toBeUndefined();
    expect(
      moveToViewerRows.find(
        (r) =>
          r.resource_kind === "artifact" && r.resource_id === mTrashedEdArt,
      ),
    ).toBeUndefined();
    const mLiveRow = moveToViewerRows.find(
      (r) => r.resource_kind === "artifact" && r.resource_id === mLiveArt,
    );
    expect(mLiveRow).toBeTruthy();
    if (!mLiveRow) throw new Error("missing mLiveRow");
    // Live page in M does NOT leak any grant from trashed mTrashedEd.
    expect(JSON.parse(mLiveRow.before)).toMatchObject({
      d: 0,
      r: 0,
      lvl: null,
    });
    expect(JSON.parse(mLiveRow.after)).toMatchObject({
      d: 0,
      r: 1,
      lvl: "viewer",
    });
    expect(
      summarizeEffect(moveToViewerRows, {
        confirmToken: null,
        expiresAt: null,
      }).trashedOpens,
    ).toEqual({ people: 0, pages: 0, folders: 0 });

    // Now add a trashed child with Viewer and move M under destEditor:
    // trashed Viewer child widens Viewer -> Editor (not null -> Editor); trashed Editor child unchanged!
    const mTrashedVw = await makeFolder(env, ownerUser, {
      name: `tg-mtv-${tag}`,
      parentId: mFolder.id,
    });
    const mTrashedVwArt = newId();
    await makeArtifact({
      id: mTrashedVwArt,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(mTrashedVw.id, mTrashedVwArt)
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
    )
      .bind(newId(), mTrashedVw.id, grantee.email, owner.id, now)
      .run();
    await trashFolder(env, ownerUser, mTrashedVw.id);

    const moveToEditorRows = await runEffectParts(
      env,
      folderMoveEffectSql({
        env,
        folderId: mFolder.id,
        spaceId: owner.id,
        oldParentId: null,
        newParentId: destEditor.id,
        now,
        plan: null,
      }),
    );
    expect(
      moveToEditorRows.find(
        (r) => r.resource_kind === "folder" && r.resource_id === mTrashedEd.id,
      ),
    ).toBeUndefined();
    const mvVwFRow = moveToEditorRows.find(
      (r) => r.resource_kind === "folder" && r.resource_id === mTrashedVw.id,
    );
    const mvVwARow = moveToEditorRows.find(
      (r) => r.resource_kind === "artifact" && r.resource_id === mTrashedVwArt,
    );
    expect(mvVwFRow).toBeTruthy();
    expect(mvVwARow).toBeTruthy();
    if (!mvVwFRow || !mvVwARow) throw new Error("missing mvVw rows");
    expect(JSON.parse(mvVwFRow.before)).toMatchObject({
      d: 1,
      r: 1,
      lvl: "viewer",
    });
    expect(JSON.parse(mvVwFRow.after)).toMatchObject({
      d: 1,
      r: 3,
      lvl: "editor",
    });
    expect(JSON.parse(mvVwARow.before)).toMatchObject({
      d: 1,
      r: 1,
      lvl: "viewer",
    });
    expect(JSON.parse(mvVwARow.after)).toMatchObject({
      d: 1,
      r: 3,
      lvl: "editor",
    });
    expect(
      summarizeEffect(moveToEditorRows, {
        confirmToken: null,
        expiresAt: null,
      }).trashedOpens,
    ).toEqual({ people: 1, pages: 1, folders: 1 });

    // Case 5: artifactMoveEffectSql includes principals whose only grant is on a trashed source ancestor.
    const aTrashedSrc = await makeFolder(env, ownerUser, {
      spaceId: owner.id,
      parentId: null,
      name: `art-trashed-src-${tag}`,
    });
    const aTrashedPage = newId();
    await makeArtifact({
      id: aTrashedPage,
      ownerId: owner.id,
      spaceId: owner.id,
      visibility: "private",
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(aTrashedSrc.id, aTrashedPage)
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), aTrashedSrc.id, grantee.email, owner.id, now)
      .run();
    await trashFolder(env, ownerUser, aTrashedSrc.id);

    const artMoveOutRows = await runEffectParts(
      env,
      artifactMoveEffectSql({
        env,
        artifactId: aTrashedPage,
        spaceId: owner.id,
        oldFolderId: aTrashedSrc.id,
        newFolderId: null,
        now,
        plan: null,
      }),
    );
    const artMoveOutRow = artMoveOutRows.find(
      (r) =>
        r.principal === `u:${grantee.id}` &&
        r.resource_kind === "artifact" &&
        r.resource_id === aTrashedPage,
    );
    expect(artMoveOutRow).toBeTruthy();
    if (!artMoveOutRow) throw new Error("missing artMoveOutRow");
    expect(JSON.parse(artMoveOutRow.before)).toMatchObject({
      d: 1,
      r: 3,
      lvl: "editor",
    });
    expect(JSON.parse(artMoveOutRow.after)).toMatchObject({
      d: 1,
      r: 0,
      lvl: null,
    });
    expect(
      summarizeEffect(artMoveOutRows, {
        confirmToken: null,
        expiresAt: null,
      }).trashedOpens,
    ).toEqual({ people: 0, pages: 0, folders: 0 });
  });
});

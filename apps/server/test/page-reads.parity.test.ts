import { env } from "cloudflare:workers";
import { type Member, newId, type Role, type Visibility } from "@oa/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  authorize,
  type Caller,
  callerOf,
  withCap,
} from "../src/auth/authz.js";
import type { PolicyAction } from "../src/auth/policy.js";
import { getDb } from "../src/db/client.js";
import { artifacts, shares, spaceMembers, spaces } from "../src/db/schema.js";
import { storedShare } from "../src/db/share-role.js";
import type { Env } from "../src/env.js";
import { pageDb } from "../src/page-reads/db.js";
import { callerShareOn, readableSql } from "../src/page-reads/guard.js";
import { readableTitles } from "../src/page-reads/index.js";
import { getUser } from "../src/services/users.js";
import { login, requestCallerFor } from "./helpers.js";

// readableSql (the single predicate inside src/page-reads/) and readableTitles
// must agree with authorize() for every read action across every caller kind
// and every page kind.

const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

const READ_ACTIONS: readonly PolicyAction[] = [
  "view",
  "versions",
  "version.file",
  "thumbnail.read",
  "content.mint",
  "data.read",
  "events",
  "subscribe",
  "comments.read",
];

type U = { userId: string; member: Member; email: string };
const mk = async (prefix: string, role: Role = "member"): Promise<U> => {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  return {
    userId: l.userId,
    member: (await getUser(E, l.userId)) as Member,
    email,
  };
};

const pageIds: Record<string, string> = {};
const callers: Record<string, Caller> = {};

beforeAll(async () => {
  const db = getDb(E);
  const now = Date.now();

  const owner = await mk("prp-owner");
  const viewer = await mk("prp-viewer");
  const commenter = await mk("prp-commenter");
  const editor = await mk("prp-editor");
  const none = await mk("prp-none");
  const restrictedShared = await mk("prp-restr-s");
  const restrictedNone = await mk("prp-restr-n");
  const guestShare = await mk("prp-guest-s", "guest");
  const guestNone = await mk("prp-guest-n", "guest");
  const codeGuest = await mk("prp-codeguest");
  const spaceViewer = await mk("prp-sviewer");
  const spaceEditor = await mk("prp-seditor");
  const spaceManager = await mk("prp-smanager");
  const orgAdmin = await mk("prp-admin", "admin");
  const allMembersEditor = await mk("prp-allmem");

  for (const r of [restrictedShared, restrictedNone]) {
    await db.run(
      sql`update users set restricted_sync = 1 where id = ${r.userId}`,
    );
    r.member = (await getUser(E, r.userId)) as Member;
  }

  const mkSpace = async (
    name: string,
    allMembersRole: "viewer" | "editor" | "manager" | null,
    publicLinks: 0 | 1,
  ) => {
    const id = newId();
    await db.insert(spaces).values({
      id,
      kind: "shared",
      name: `${name}-${tag}`,
      allMembersRole,
      publicLinks,
      createdAt: now,
    });
    return id;
  };

  const closedSpace = await mkSpace("closed", null, 1);
  const noPublicLinksSpace = await mkSpace("nopub", null, 0);
  const allEditorSpace = await mkSpace("alledit", "editor", 1);

  const addRole = (
    spaceId: string,
    userId: string,
    role: "viewer" | "editor" | "manager",
  ) =>
    db.insert(spaceMembers).values({
      spaceId,
      userId,
      role,
      source: "manual",
      createdAt: now,
    });

  for (const sp of [closedSpace, noPublicLinksSpace]) {
    await addRole(sp, spaceViewer.userId, "viewer");
    await addRole(sp, spaceEditor.userId, "editor");
    await addRole(sp, spaceManager.userId, "manager");
    await addRole(sp, restrictedNone.userId, "viewer");
    await addRole(sp, guestNone.userId, "viewer");
  }

  const mkPage = async (
    name: string,
    visibility: Visibility,
    spaceId: string = owner.userId,
    deleted = false,
  ) => {
    const id = newId();
    await db.insert(artifacts).values({
      id,
      ownerId: owner.userId,
      spaceId,
      title: name,
      format: "html",
      visibility,
      createdAt: now,
      updatedAt: now,
      deletedAt: deleted ? now : null,
    });
    pageIds[name] = id;
  };

  await mkPage("private", "private");
  await mkPage("team", "team");
  await mkPage("public", "public");
  await mkPage("trashed", "private", owner.userId, true);
  await mkPage("trashedPublic", "public", owner.userId, true);
  await mkPage("spaceClosed", "private", closedSpace);
  await mkPage("spaceClosedPublic", "public", closedSpace);
  await mkPage("spacePublicLinksOff", "public", noPublicLinksSpace);
  await mkPage("spaceAllMembersEditor", "private", allEditorSpace);
  await mkPage("spaceTrashed", "private", closedSpace, true);

  const addShare = (
    pageName: string,
    u: U,
    r: "viewer" | "commenter" | "editor",
  ) => {
    const stored = storedShare(r);
    return db.insert(shares).values({
      artifactId: pageIds[pageName] as string,
      email: u.email,
      role: stored.role,
      canComment: stored.canComment,
      createdBy: owner.userId,
      createdAt: now,
    });
  };

  for (const p of ["private", "trashed", "spaceClosed"]) {
    await addShare(p, viewer, "viewer");
    await addShare(p, commenter, "commenter");
    await addShare(p, editor, "editor");
    await addShare(p, restrictedShared, "viewer");
    await addShare(p, guestShare, "commenter");
    await addShare(p, codeGuest, "viewer");
  }

  Object.assign(callers, {
    owner: callerOf(owner.member),
    viewerShare: callerOf(viewer.member),
    commenterShare: callerOf(commenter.member),
    editorShare: callerOf(editor.member),
    noAccessMember: callerOf(none.member),
    restrictedWithShare: callerOf(restrictedShared.member),
    restrictedNoShare: callerOf(restrictedNone.member),
    guestWithShare: callerOf(guestShare.member),
    guestNoShare: callerOf(guestNone.member),
    codeSessionGuest: callerOf(withCap(codeGuest.member, "guest")),
    spaceViewer: callerOf(spaceViewer.member),
    spaceEditor: callerOf(spaceEditor.member),
    spaceManager: callerOf(spaceManager.member),
    orgAdmin: callerOf(orgAdmin.member),
    planCappedOwner: callerOf(withCap(owner.member, "plan")),
    restrictedCappedOwner: callerOf(withCap(owner.member, "restricted")),
    allMembersEditor: callerOf(allMembersEditor.member),
    signedOut: { kind: "anonymous" } as Caller,
  });
});

async function canAuthorize(
  c: Caller,
  id: string,
  action: PolicyAction,
): Promise<boolean> {
  try {
    await authorize(E, c, id, action);
    return true;
  } catch {
    return false;
  }
}

async function readableBySql(
  c: Caller,
  ids: readonly string[],
): Promise<Set<string>> {
  const rows = await pageDb(E)
    .select({ id: artifacts.id })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(and(inArray(artifacts.id, [...ids]), readableSql(c)));
  return new Set(rows.map((r) => r.id));
}

describe("readableSql parity with authorize()", () => {
  it("matches authorize() for every caller, every page kind, and every read action", async () => {
    const ids = Object.values(pageIds);
    let allowed = 0;
    let refused = 0;

    for (const [who, c] of Object.entries(callers)) {
      const gotSql = await readableBySql(c, ids);
      const gotTitles = await readableTitles(E, requestCallerFor(c), ids);

      for (const [pageName, id] of Object.entries(pageIds)) {
        const expected = await canAuthorize(c, id, "view");
        if (expected) allowed++;
        else refused++;

        // readableSql and readableTitles agree with authorize(view).
        expect([who, pageName, gotSql.has(id)]).toEqual([
          who,
          pageName,
          expected,
        ]);
        expect([who, pageName, gotTitles.has(id)]).toEqual([
          who,
          pageName,
          expected,
        ]);
        if (expected) expect(gotTitles.get(id)).toBe(pageName);

        // Every read action agrees with authorize(view) and readableSql.
        for (const action of READ_ACTIONS) {
          if (action === "view") continue;
          const actOk = await canAuthorize(c, id, action);
          expect([who, pageName, action, gotSql.has(id)]).toEqual([
            who,
            pageName,
            action,
            actOk,
          ]);
        }
      }
    }

    // Matrix is non-vacuous and exercises both allowed and refused cells.
    expect(allowed).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(50);

    // Spot-check key policy boundaries.
    const check = async (who: string, page: string, want: boolean) => {
      const got = await readableBySql(callers[who] as Caller, [
        pageIds[page] as string,
      ]);
      expect([who, page, got.has(pageIds[page] as string)]).toEqual([
        who,
        page,
        want,
      ]);
    };
    await check("owner", "private", true);
    await check("owner", "trashed", false);
    await check("commenterShare", "private", true);
    await check("noAccessMember", "private", false);
    await check("noAccessMember", "team", true);
    await check("restrictedWithShare", "private", true);
    await check("restrictedWithShare", "team", false);
    await check("restrictedNoShare", "spaceClosed", true);
    await check("guestWithShare", "private", true);
    await check("guestWithShare", "team", false);
    await check("guestNoShare", "private", false);
    await check("guestNoShare", "spaceClosed", true);
    await check("codeSessionGuest", "private", true);
    await check("codeSessionGuest", "team", false);
    await check("orgAdmin", "private", false);
    await check("orgAdmin", "spaceClosed", false);
    await check("planCappedOwner", "private", true);
    await check("restrictedCappedOwner", "private", true);
    await check("allMembersEditor", "spaceAllMembersEditor", true);
    await check("signedOut", "public", true);
    await check("signedOut", "spacePublicLinksOff", true);
    await check("signedOut", "private", false);
    await check("signedOut", "trashedPublic", false);
  }, 120_000);
});

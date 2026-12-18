import { env } from "cloudflare:workers";
import { type Member, newId, type Visibility } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { authorize, type Caller, callerOf } from "../src/auth/authz.js";
import { getDb } from "../src/db/client.js";
import { artifacts } from "../src/db/schema.js";
import { storedShare } from "../src/db/share-role.js";
import type { Env } from "../src/env.js";
import { readableTitles } from "../src/page-reads/index.js";
import { getUser } from "../src/services/users.js";
import { login, requestCallerFor } from "./helpers.js";

// readableTitles (the replaced-ask ref, the listens title) decides exactly
// what authorize(view) decides: the same page set for every kind of caller,
// including a commenter share (stored as role 'viewer' with can_comment = 1).

const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
type U = { member: Member; email: string };
const mk = async (prefix: string, role: "member" | "guest" = "member") => {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  return { member: (await getUser(E, l.userId)) as Member, email } as U;
};
const asCaller = (u: U): Caller => callerOf(u.member);
const capped = (u: U): Caller =>
  ({ ...asCaller(u), cap: "restricted" }) as Caller;

const pageIds: Record<string, string> = {};
const callers: Record<string, Caller> = {};

beforeAll(async () => {
  const owner = await mk("pt-owner");
  const u = {
    viewer: await mk("pt-viewer"),
    commenter: await mk("pt-commenter"),
    editor: await mk("pt-editor"),
    none: await mk("pt-none"),
    guestShare: await mk("pt-guestc", "guest"),
    guestNone: await mk("pt-guestn", "guest"),
    sViewer: await mk("pt-sviewer"),
    sEditor: await mk("pt-seditor"),
    sManager: await mk("pt-smanager"),
    sCommenter: await mk("pt-scommenter"),
    everyone: await mk("pt-everyone"),
  };
  const now = Date.now();
  const page = async (
    name: string,
    visibility: Visibility,
    spaceId: string = owner.member.id,
    deleted = false,
  ) => {
    pageIds[name] = newId();
    await getDb(E)
      .insert(artifacts)
      .values({
        id: pageIds[name] as string,
        ownerId: owner.member.id,
        spaceId,
        title: name,
        format: "html",
        visibility,
        createdAt: now,
        updatedAt: now,
        deletedAt: deleted ? now : null,
      });
  };
  const space = async (name: string, allMembersRole: string | null) => {
    const id = newId();
    await E.DB.prepare(
      "insert into spaces (id, kind, name, all_members_role, public_links, created_at) values (?1, 'shared', ?2, ?3, 0, ?4)",
    )
      .bind(id, name, allMembersRole, now)
      .run();
    return id;
  };
  const role = (spaceId: string, userId: string, r: string) =>
    E.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?1, ?2, ?3, 'manual', ?4)",
    )
      .bind(spaceId, userId, r, now)
      .run();

  await page("private", "private");
  await page("team", "team");
  await page("public", "public");
  await page("trashed", "private", owner.member.id, true);
  const closed = await space("closed", null);
  const open = await space("open", "viewer");
  await page("spacePrivate", "private", closed);
  await page("spaceOpen", "private", open);
  await role(closed, u.sViewer.member.id, "viewer");
  await role(closed, u.sEditor.member.id, "editor");
  await role(closed, u.sManager.member.id, "manager");

  const share = (
    name: string,
    who: U,
    r: "viewer" | "commenter" | "editor",
  ) => {
    const stored = storedShare(r);
    return E.DB.prepare(
      "insert into shares (artifact_id, email, role, can_comment, created_by, created_at) values (?1, ?2, ?3, ?4, ?5, ?6)",
    )
      .bind(
        pageIds[name],
        who.email,
        stored.role,
        stored.canComment,
        owner.member.id,
        now,
      )
      .run();
  };
  for (const n of ["private", "trashed"]) {
    await share(n, u.viewer, "viewer");
    await share(n, u.commenter, "commenter");
    await share(n, u.editor, "editor");
    await share(n, u.guestShare, "commenter");
  }
  await share("spacePrivate", u.sCommenter, "commenter");
  await share("spacePrivate", u.guestShare, "viewer");

  Object.assign(callers, {
    owner: asCaller(owner),
    viewerShare: asCaller(u.viewer),
    commenterShare: asCaller(u.commenter),
    editorShare: asCaller(u.editor),
    noAccessMember: asCaller(u.none),
    restrictedCommenter: capped(u.commenter),
    restrictedViewer: capped(u.viewer),
    restrictedNone: capped(u.none),
    guestWithShare: asCaller(u.guestShare),
    guestNoShare: asCaller(u.guestNone),
    spaceViewer: asCaller(u.sViewer),
    spaceEditor: asCaller(u.sEditor),
    spaceManager: asCaller(u.sManager),
    spaceCommenterShare: asCaller(u.sCommenter),
    everyMember: asCaller(u.everyone),
    signedOut: { kind: "anonymous" } as Caller,
  });
});

const canView = async (c: Caller, id: string) => {
  try {
    await authorize(E, c, id, "view");
    return true;
  } catch {
    return false;
  }
};

describe("readableTitles parity with authorize(view)", () => {
  it("includes a page iff authorize(view) allows it, for every caller over every page", async () => {
    const ids = Object.values(pageIds);
    let allowed = 0;
    for (const [who, c] of Object.entries(callers)) {
      const titles = await readableTitles(E, requestCallerFor(c), ids);
      for (const [name, id] of Object.entries(pageIds)) {
        const ok = await canView(c, id);
        if (ok) allowed++;
        expect([who, name, titles.has(id)]).toEqual([who, name, ok]);
        if (ok) expect(titles.get(id)).toBe(name);
      }
    }
    // Not vacuous: the matrix has allowed and refused cells, a commenter among them.
    expect(allowed).toBeGreaterThan(20);
    expect(
      (
        await readableTitles(
          E,
          requestCallerFor(callers.commenterShare as Caller),
          ids,
        )
      ).has(pageIds.private as string),
    ).toBe(true);
    expect(
      (
        await readableTitles(
          E,
          requestCallerFor(callers.guestWithShare as Caller),
          ids,
        )
      ).has(pageIds.private as string),
    ).toBe(true);
    expect(
      (
        await readableTitles(
          E,
          requestCallerFor(callers.noAccessMember as Caller),
          ids,
        )
      ).has(pageIds.private as string),
    ).toBe(false);
  });
});

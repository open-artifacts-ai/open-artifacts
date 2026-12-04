import { env } from "cloudflare:workers";
import {
  type AccessLevel,
  type Member,
  newId,
  type Role,
  type SpaceRole,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import {
  accessLevel,
  type Caller,
  callerOf,
  withCap,
} from "../src/auth/authz.js";
import { type DecisionInput, decide } from "../src/auth/policy.js";
import { getDb } from "../src/db/client.js";
import { artifacts, shares, spaceMembers, spaces } from "../src/db/schema.js";
import { list } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

// #1499 slice 1: pages with no folder (folder_id null, no share_rows) resolve
// exactly as before folders. The reference is the pure decide() over the
// page's own share row and space role; the subject is the real merged level
// SQL (accessLevel) and the list filter (listQuery), for every caller and page.
// The pre-migration check in test/node/migration-0070.test.ts proves the
// migration adds no rows; this proves the new SQL reads none of it.

const tag = newId().slice(0, 6).toLowerCase();
const emailOf = (n: string) => `${n}-${tag}@x.test`;
const db = () => getDb(env);

type Who = {
  id: string;
  email: string;
  role: Role;
  caller: Caller;
};
const people: Record<string, Who> = {};
const ROLES: [string, Role][] = [
  ["admin", "admin"],
  ["member", "member"],
  ["guest", "guest"],
  ["sp-viewer", "member"],
  ["sp-editor", "member"],
  ["sp-manager", "member"],
  ["sh-viewer", "member"],
  ["sh-editor", "member"],
  ["sh-commenter", "member"],
  ["sh-guest", "guest"],
  ["none", "member"],
];
const SPACE_ROLE: Record<string, SpaceRole> = {
  "sp-viewer": "viewer",
  "sp-editor": "editor",
  "sp-manager": "manager",
};
const VISIBILITIES = ["private", "team", "public"] as const;

type Page = {
  id: string;
  spaceId: string;
  spaceKind: "personal" | "shared";
  allMembersRole: SpaceRole | null;
  visibility: (typeof VISIBILITIES)[number];
  deleted: boolean;
};
const pages: Page[] = [];
let owner: Who;

beforeAll(async () => {
  for (const [name, role] of [["owner", "member"], ...ROLES] as [
    string,
    Role,
  ][]) {
    const { userId } = await login(emailOf(name), role);
    const m = (await getUser(env, userId)) as Member;
    people[name] = {
      id: userId,
      email: emailOf(name),
      role,
      caller: callerOf(role === "guest" ? withCap(m, "guest") : m),
    };
  }
  owner = people.owner as Who;
  const closed = `sp-closed-${tag}`;
  const open = `sp-open-${tag}`;
  const now = Date.now();
  for (const [id, allMembersRole] of [
    [closed, null],
    [open, "viewer"],
  ] as const)
    await db().insert(spaces).values({
      id,
      kind: "shared",
      name: id,
      allMembersRole,
      publicLinks: 1,
      createdAt: now,
    });
  for (const sp of [closed, open])
    for (const [name, role] of Object.entries(SPACE_ROLE))
      await db()
        .insert(spaceMembers)
        .values({
          spaceId: sp,
          userId: (people[name] as Who).id,
          role,
          source: "manual",
          createdAt: now,
        });
  const homes = [
    { spaceId: owner.id, spaceKind: "personal", allMembersRole: null },
    { spaceId: closed, spaceKind: "shared", allMembersRole: null },
    { spaceId: open, spaceKind: "shared", allMembersRole: "viewer" },
  ] as const;
  for (const h of homes)
    for (const visibility of VISIBILITIES)
      for (const deleted of [false, true]) {
        const id = newId();
        pages.push({ id, ...h, visibility, deleted });
        await db()
          .insert(artifacts)
          .values({
            id,
            ownerId: owner.id,
            spaceId: h.spaceId,
            folderId: null,
            title: `legacy-${id}`,
            format: "html",
            visibility,
            createdAt: now,
            updatedAt: now,
            deletedAt: deleted ? now : null,
          });
        for (const [who, role, canComment] of [
          ["sh-viewer", "viewer", 0],
          ["sh-editor", "editor", 0],
          ["sh-commenter", "viewer", 1],
          ["sh-guest", "viewer", 1],
        ] as const)
          await db()
            .insert(shares)
            .values({
              artifactId: id,
              email: (people[who] as Who).email,
              role,
              canComment,
              createdBy: owner.id,
              createdAt: now,
            });
      }
});

const SHARE_WORD: Record<string, DecisionInput["shareRole"]> = {
  "sh-viewer": "viewer",
  "sh-editor": "editor",
  "sh-commenter": "commenter",
  "sh-guest": "commenter",
};

/** The pre-folders answer: decide() over the page's own row and the space role. */
function reference(
  name: string | null,
  p: Page,
  allowDeleted: boolean,
): AccessLevel | null {
  const w = name ? (people[name] as Who) : null;
  return decide({
    caller: w ? { id: w.id, orgRole: w.role } : null,
    cap: w?.role === "guest" ? "guest" : null,
    artifact: {
      spaceId: p.spaceId,
      spaceKind: p.spaceKind,
      visibility: p.visibility,
      deleted: p.deleted,
    },
    space: { publicLinks: true, allMembersRole: p.allMembersRole },
    spaceRole:
      p.spaceKind === "shared" && name ? (SPACE_ROLE[name] ?? null) : null,
    shareRole: name ? (SHARE_WORD[name] ?? null) : null,
    allowDeleted,
  });
}

const names = [null, "owner", ...ROLES.map(([n]) => n)];

describe("a page with no folder resolves as it did before folders", () => {
  it("the merged level SQL gives every caller the decide() level on every page", async () => {
    const diffs: string[] = [];
    const levels = new Set<string | null>();
    for (const p of pages)
      for (const name of names)
        for (const allowDeleted of [false, true]) {
          const caller = name ? (people[name] as Who).caller : callerOf(null);
          const got =
            (await accessLevel(env, caller, p.id, { allowDeleted }))?.level ??
            null;
          const want = reference(name, p, allowDeleted);
          levels.add(want);
          if (got !== want)
            diffs.push(
              `${name ?? "anon"} ${p.spaceKind}/${p.visibility}${p.deleted ? "/trash" : ""} del=${allowDeleted}: ${got} != ${want}`,
            );
        }
    expect(diffs).toEqual([]);
    // The seed reaches real levels, not only refusals.
    expect(levels).toEqual(
      new Set(["owner", "manager", "editor", "viewer", null]),
    );
  });

  it("the list filter returns exactly the live pages the reference reads", async () => {
    const diffs: string[] = [];
    for (const name of ["owner", ...ROLES.map(([n]) => n)]) {
      const w = people[name] as Who;
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await list(env, w.caller, {
          scope: "all",
          limit: 100,
          includeDeleted: false,
          ...(cursor ? { cursor } : {}),
        });
        for (const i of page.items) seen.add(i.id);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      for (const p of pages) {
        // A capped guest is listed the pages it holds a grant on or a space role
        // for; a page that is only public stays reachable by link, never listed.
        const listed =
          w.role === "guest" ? { ...p, visibility: "private" as const } : p;
        const want = !p.deleted && reference(name, listed, false) !== null;
        if (seen.has(p.id) !== want)
          diffs.push(
            `${name} ${p.spaceKind}/${p.visibility}: listed=${seen.has(p.id)} want=${want}`,
          );
      }
    }
    expect(diffs).toEqual([]);
  });
});

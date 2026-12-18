import { env } from "cloudflare:workers";
import {
  type AccessLevel,
  type CapReason,
  type ListQueryInput,
  ListQuerySchema,
  type Member,
  newId,
  type Role,
} from "@oa/shared";
import { and, eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  accessCtx,
  accessLevel,
  actionCtx,
  authorize,
  type Caller,
  callerOf,
  capOfCaller,
  firstThumbnailEligible,
  withCap,
} from "../src/auth/authz.js";
import {
  type CapsRowSql,
  capsActionSql,
  capsAllows,
  capsInputsSql,
  capsStaticOf,
  capsVector,
  capsVectorSql,
  SQL_ACTIONS,
} from "../src/auth/caps.js";
import {
  folderLevel,
  folderRefs,
  pageFolderRefs,
} from "../src/auth/folders.js";
import {
  holdsLiveGrantRaw,
  holdsLiveGrantSql,
  mergeShares,
} from "../src/auth/grants.js";
import { can, dataWritersOf } from "../src/auth/policy.js";
import { getDb } from "../src/db/client.js";
import {
  artifacts,
  folders,
  shareRows,
  shares,
  spaces,
} from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { getSummary, list, patch, publish } from "../src/services/artifacts.js";
import { mentionCandidates } from "../src/services/mention-candidates.js";
import { getUser } from "../src/services/users.js";
import {
  closureProblems,
  insertFolder,
  insertShareRow,
  strayOnSealed,
} from "./folder-fixtures.js";
import { login } from "./helpers.js";

// #1499 slice 1, stage B: access resolves through share rows on folders. The
// contract is "How access resolves" in the share-row contract (PR #3815).
// There is no folder service yet: folders and rows are inserted directly.

const tag = newId().slice(0, 6).toLowerCase();
const emailOf = (n: string) => `${n}-${tag}@x.com`;

type Who = "own" | "vw" | "cm" | "ed" | "gst" | "rst" | "other";
const ROLE: Record<Who, Role> = {
  own: "member",
  vw: "member",
  cm: "member",
  ed: "member",
  gst: "guest",
  rst: "member",
  other: "member",
};
const CAP: Partial<Record<Who, CapReason>> = {
  gst: "guest",
  rst: "restricted",
};
const who = {} as Record<Who, { caller: Caller; id: string; email: string }>;
const anon = callerOf(null);
const db = () => getDb(env);

let sp: string; // a shared space nobody holds a role in
const chain: string[] = []; // f1 .. f20, nested, in own's personal space
let sib: string; // a top folder beside f1
let kid: string; // a child of f2 beside f3
const page: Record<string, string> = {};

async function mkPage(
  folderId: string | null,
  o: { spaceId?: string; visibility?: string; deletedAt?: number | null } = {},
): Promise<string> {
  const id = newId();
  const now = Date.now();
  await db()
    .insert(artifacts)
    .values({
      id,
      ownerId: who.own.id,
      spaceId: o.spaceId ?? who.own.id,
      folderId,
      title: `page-${id}`,
      format: "html",
      visibility: o.visibility ?? "private",
      createdAt: now,
      updatedAt: now,
      deletedAt: o.deletedAt ?? null,
    });
  return id;
}
const row = (
  resourceId: string,
  w: Who,
  role: "viewer" | "commenter" | "editor",
  extra: Parameters<typeof insertShareRow>[0] extends infer T
    ? Partial<T>
    : never = {},
) =>
  insertShareRow({
    resourceId,
    granteeId: who[w].email,
    role,
    createdBy: who.own.id,
    ...extra,
  });
/**
 * A page share, written as putShare does: an explicit assignment clears the
 * legacy comment row the migration trigger writes for a stored Viewer
 * (`legacy: true` keeps it, a preserved pre-#3269 Viewer).
 */
async function pageShare(
  artifactId: string,
  w: Who,
  role: "viewer" | "editor",
  canComment = 0,
  legacy = false,
) {
  await db().insert(shares).values({
    artifactId,
    email: who[w].email,
    role,
    canComment,
    createdBy: who.own.id,
    createdAt: Date.now(),
  });
  if (!legacy)
    await env.DB.prepare(
      "delete from legacy_viewer_comments where artifact_id = ? and email = ?",
    )
      .bind(artifactId, who[w].email)
      .run();
}
const mkFolder = (
  parentId: string | null,
  o: { kind?: "sealed"; deletedAt?: number } = {},
) =>
  insertFolder({ spaceId: who.own.id, parentId, createdBy: who.own.id, ...o });

/** The owner's one Memory root (a unique index allows one per space). */
let sealed: string | undefined;
const sealedRoot = async () => {
  sealed ??= await mkFolder(null, { kind: "sealed" });
  return sealed;
};

const level = async (
  w: Who | "anon",
  id: string,
): Promise<AccessLevel | null> =>
  (await accessLevel(env, w === "anon" ? anon : who[w].caller, id))?.level ??
  null;
const accessOf = (w: Who, id: string) => accessLevel(env, who[w].caller, id);
const commentsOf = async (w: Who, id: string) => {
  const a = await accessOf(w, id);
  return a ? can(a.level, "comments.write", accessCtx(who[w].caller, a)) : null;
};

beforeAll(async () => {
  for (const w of Object.keys(ROLE) as Who[]) {
    const { userId } = await login(emailOf(w), ROLE[w]);
    const m = (await getUser(env, userId)) as Member;
    const cap = CAP[w];
    who[w] = {
      id: userId,
      email: emailOf(w),
      caller: callerOf(cap ? withCap(m, cap) : m),
    };
  }
  sp = newId();
  await db()
    .insert(spaces)
    .values({
      id: sp,
      kind: "shared",
      name: `sp-${tag}`,
      allMembersRole: null,
      publicLinks: 1,
      createdAt: Date.now(),
    });
  for (let i = 0; i < 20; i++) chain.push(await mkFolder(chain[i - 1] ?? null));
  sib = await mkFolder(null);
  kid = await mkFolder(chain[1] ?? null);
  const f = (n: number) => chain[n - 1] as string;
  page.top = await mkPage(null);
  page.p1 = await mkPage(f(1));
  page.p2 = await mkPage(f(2));
  page.p20 = await mkPage(f(20));
  page.kid = await mkPage(kid);
  page.sib = await mkPage(sib);
});

describe("folder fixtures", () => {
  it("keep folder_paths the closure of parent_id", async () => {
    expect(await closureProblems()).toEqual([]);
    const d = await db()
      .select()
      .from(folders)
      .where(eq(folders.id, chain[19] as string));
    expect(d[0]?.depth).toBe(20);
  });
});

describe("inherited rows (rule 1)", () => {
  it("a row at depth 1, 2 and 20 grants down the tree and no further", async () => {
    await row(chain[0] as string, "ed", "editor");
    await row(chain[1] as string, "vw", "viewer");
    await row(chain[19] as string, "cm", "commenter");
    // depth 1: everything below f1, 19 levels down included.
    for (const k of ["p1", "p2", "p20", "kid"])
      expect(await level("ed", page[k] as string)).toBe("editor");
    // Not above, not beside.
    for (const k of ["top", "sib"])
      expect(await level("ed", page[k] as string)).toBeNull();
    // depth 2: f2 and below, not f1.
    for (const k of ["p2", "p20", "kid"])
      expect(await level("vw", page[k] as string)).toBe("viewer");
    for (const k of ["top", "p1", "sib"])
      expect(await level("vw", page[k] as string)).toBeNull();
    // depth 20: the folder itself, nothing above it, and the child does not leak up.
    expect(await level("cm", page.p20 as string)).toBe("viewer");
    for (const k of ["top", "p1", "p2", "kid", "sib"])
      expect(await level("cm", page[k] as string)).toBeNull();
  });

  it("a row on a child folder grants nothing on the parent's page", async () => {
    const parent = await mkFolder(null);
    const child = await mkFolder(parent);
    const inParent = await mkPage(parent);
    const inChild = await mkPage(child);
    await row(child, "other", "editor");
    expect(await level("other", inChild)).toBe("editor");
    expect(await level("other", inParent)).toBeNull();
  });

  it("a trashed folder grants nothing, and neither does a page below a trashed row folder", async () => {
    const top = await mkFolder(null);
    const below = await mkFolder(top);
    const p = await mkPage(below);
    await row(top, "other", "viewer");
    expect(await level("other", p)).toBe("viewer");
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, top));
    expect(await level("other", p)).toBeNull();
    await db()
      .update(folders)
      .set({ deletedAt: null })
      .where(eq(folders.id, top));
    // The page's own folder trashed (an invariant breach) grants nothing either.
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, below));
    expect(await level("other", p)).toBeNull();
  });

  it("a stale folder_id into another space grants nothing", async () => {
    const f = await mkFolder(null);
    await row(f, "other", "editor");
    const stale = await mkPage(f, { spaceId: sp, visibility: "private" });
    expect(await level("other", stale)).toBeNull();
    expect(await level("own", stale)).toBeNull();
    const ok = await mkPage(f);
    expect(await level("other", ok)).toBe("editor");
    // The list says the same.
    const got = await list(
      env,
      who.other.caller,
      ListQuerySchema.parse({ scope: "all", limit: 100 }),
    );
    const ids = got.items.map((i) => i.id);
    expect(ids).toContain(ok);
    expect(ids).not.toContain(stale);
  });

  it("a trashed page grants nothing through rows", async () => {
    const f = await mkFolder(null);
    await row(f, "other", "editor");
    const p = await mkPage(f, { deletedAt: Date.now() });
    expect(await level("other", p)).toBeNull();
  });
});

describe("merging a page row and a folder row (rule 2)", () => {
  const merged = async (w: Who, id: string) => {
    const a = await accessOf(w, id);
    return (
      a && {
        level: a.level,
        shareRole: a.shareRole,
        commenterPath: a.commenterPath,
      }
    );
  };

  it("page Viewer plus folder Commenter gives Commenter, in both orders", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await pageShare(p, "vw", "viewer");
    await row(f, "vw", "commenter");
    expect(await merged("vw", p)).toEqual({
      level: "viewer",
      shareRole: "commenter",
      commenterPath: true,
    });
    expect(await commentsOf("vw", p)).toBe(true);
    // The reverse: page Commenter, folder Viewer.
    const f2 = await mkFolder(null);
    const p2 = await mkPage(f2);
    await pageShare(p2, "vw", "viewer", 1);
    await row(f2, "vw", "viewer");
    expect(await merged("vw", p2)).toEqual({
      level: "viewer",
      shareRole: "commenter",
      commenterPath: true,
    });
    expect(await commentsOf("vw", p2)).toBe(true);
  });

  it("page Editor plus folder Viewer gives Editor, and the reverse", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await pageShare(p, "ed", "editor");
    await row(f, "ed", "viewer");
    expect((await merged("ed", p))?.level).toBe("editor");
    const f2 = await mkFolder(null);
    const p2 = await mkPage(f2);
    await pageShare(p2, "ed", "viewer");
    await row(f2, "ed", "editor");
    expect((await merged("ed", p2))?.level).toBe("editor");
  });

  it("a preserved legacy Viewer share plus a folder Viewer row still comments", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await pageShare(p, "cm", "viewer", 0, true);
    await row(f, "cm", "viewer");
    expect(await merged("cm", p)).toEqual({
      level: "viewer",
      shareRole: "commenter",
      commenterPath: true,
    });
    expect(await commentsOf("cm", p)).toBe(true);
  });

  it("an explicit Viewer on the page and on its folder cannot comment on a private page", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await pageShare(p, "vw", "viewer");
    await row(f, "vw", "viewer");
    expect(await merged("vw", p)).toEqual({
      level: "viewer",
      shareRole: "viewer",
      commenterPath: false,
    });
    expect(await commentsOf("vw", p)).toBe(false);
  });

  it("a folder Commenter alone is viewer level, in authorize and in list", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await row(f, "cm", "commenter");
    expect(await level("cm", p)).toBe("viewer");
    expect(await commentsOf("cm", p)).toBe(true);
    const listed = await list(
      env,
      who.cm.caller,
      ListQuerySchema.parse({ scope: "shared", limit: 100 }),
    );
    expect(listed.items.find((i) => i.id === p)?.access).toBe("viewer");
  });
});

describe("caps apply after combining (rule 5)", () => {
  it("a guest and a restricted member with a folder Editor row are viewers", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await row(f, "gst", "editor");
    await row(f, "rst", "editor");
    expect(await level("gst", p)).toBe("viewer");
    expect(await level("rst", p)).toBe("viewer");
    // Neither comments through an Editor path alone.
    expect(await commentsOf("gst", p)).toBe(false);
    expect(await commentsOf("rst", p)).toBe(false);
  });

  it("a guest with a direct Commenter and an inherited Editor keeps commenting, in both orders", async () => {
    // Direct Commenter, inherited Editor.
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await pageShare(p, "gst", "viewer", 1);
    await row(f, "gst", "editor");
    const a = await accessOf("gst", p);
    expect(a?.shareRole).toBe("editor");
    expect(a?.commenterPath).toBe(true);
    expect(a?.level).toBe("viewer");
    expect(await commentsOf("gst", p)).toBe(true);
    // Inherited Commenter, direct Editor.
    const f2 = await mkFolder(null);
    const p2 = await mkPage(f2);
    await pageShare(p2, "gst", "editor");
    await row(f2, "gst", "commenter");
    const b = await accessOf("gst", p2);
    expect(b?.shareRole).toBe("editor");
    expect(b?.commenterPath).toBe(true);
    expect(await commentsOf("gst", p2)).toBe(true);
  });

  it("a guest whose only paths are Editor cannot comment", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await pageShare(p, "gst", "editor");
    await row(f, "gst", "editor");
    expect((await accessOf("gst", p))?.commenterPath).toBe(false);
    expect(await commentsOf("gst", p)).toBe(false);
  });

  it("a restricted member stays a Viewer without comments through every path", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await pageShare(p, "rst", "viewer", 1);
    await row(f, "rst", "commenter");
    expect(await level("rst", p)).toBe("viewer");
    expect(await commentsOf("rst", p)).toBe(false);
  });
});

describe("anonymous callers, embeds and unknown kinds get nothing from rows (rules 7 and 'unknown kinds')", () => {
  it("anonymous gets nothing on a private page whatever its folder rows say", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await row(f, "ed", "editor");
    expect(await level("anon", p)).toBeNull();
    // A public page in the folder: the public link alone, no share word.
    const pub = await mkPage(f, { visibility: "public" });
    const a = await accessLevel(env, anon, pub);
    expect(a?.level).toBe("viewer");
    expect(a?.shareRole).toBeNull();
    expect(a?.commenterPath).toBe(false);
  });

  it("group, remote and artifact rows grant nothing and list nothing", async () => {
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await row(f, "other", "editor", { granteeKind: "group" });
    await row(f, "other", "editor", { granteeKind: "remote" });
    // An artifact-kind row on the page itself, and one on the folder.
    await row(p, "other", "editor", { resourceKind: "artifact" });
    await row(f, "other", "editor", { resourceKind: "artifact" });
    expect(await level("other", p)).toBeNull();
    const got = await list(
      env,
      who.other.caller,
      ListQuerySchema.parse({ scope: "all", limit: 100 }),
    );
    expect(got.items.map((i) => i.id)).not.toContain(p);
  });
});

describe("sealed folders refuse their pages' ways out (code sealed_folder)", () => {
  const code = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e) => (e instanceof ApiError ? e.code : String(e)),
    );
  it("share, unshare, visibility, move, copy and transfer refuse the owner; reads, edits and trash stay", async () => {
    const sealed = await sealedRoot();
    const p = await mkPage(sealed);
    for (const action of [
      "share",
      "unshare",
      "visibility",
      "move",
      "copy",
      "transfer",
    ] as const)
      expect(await code(authorize(env, who.own.caller, p, action))).toBe(
        "sealed_folder",
      );
    for (const action of [
      "view",
      "publish",
      "restore",
      "delete",
      "data.reset",
      "comments.write",
    ] as const)
      expect(await code(authorize(env, who.own.caller, p, action))).toBeNull();
    // A page below a sealed folder's child is sealed too: the kind is on the folder holding it.
    const inner = await mkFolder(sealed, { kind: "sealed" });
    const q = await mkPage(inner);
    expect(await code(authorize(env, who.own.caller, q, "share"))).toBe(
      "sealed_folder",
    );
    // A page outside a sealed folder is unaffected.
    expect(
      await code(authorize(env, who.own.caller, page.top as string, "share")),
    ).toBeNull();
  });

  it("a sealed page stays private: publish and PATCH refuse team and public, private passes", async () => {
    const sealed = await sealedRoot();
    const p = await mkPage(sealed);
    const me = (await getUser(env, who.own.id)) as Member;
    for (const visibility of ["team", "public"] as const) {
      expect(await code(patch(env, me, p, { visibility } as never))).toBe(
        "sealed_folder",
      );
      expect(
        await code(
          publish(
            env,
            me,
            {
              id: p,
              title: "t",
              format: "html",
              content: "<p>x</p>",
              visibility,
            } as never,
            null,
            undefined,
            "version",
          ),
        ),
      ).toBe("sealed_folder");
    }
    expect(
      await code(patch(env, me, p, { visibility: "private" } as never)),
    ).toBeNull();
    // A page outside a sealed folder is unaffected.
    expect(
      await code(
        patch(env, me, page.top as string, { visibility: "team" } as never),
      ),
    ).toBeNull();
  });

  it("names its reason only to someone who holds access; anyone else gets the 404", async () => {
    const sealed = await sealedRoot();
    const p = await mkPage(sealed);
    expect(await code(authorize(env, who.other.caller, p, "share"))).toBe(
      "not_found",
    );
    // The owner of Memory still reads and edits.
    expect(await code(authorize(env, who.own.caller, p, "view"))).toBeNull();
  });

  it("inconsistent Memory data fails closed: a row on a sealed folder, a page share or a visibility opens nothing to a non-owner", async () => {
    const sealed = await sealedRoot();
    const p = await mkPage(sealed);
    // No writer makes these states (a sealed folder takes no row, a sealed page
    // no share or visibility); a stray one still must not open Memory.
    await strayOnSealed({
      sealedId: sealed,
      pageId: p,
      ownerId: who.own.id,
      folderEditor: who.ed.email,
      folderViewer: who.vw.email,
      pageEditor: who.cm.email,
    });
    for (const w of ["ed", "vw", "cm", "other"] as const) {
      expect(await level(w, p)).toBeNull();
      expect(await code(authorize(env, who[w].caller, p, "view"))).toBe(
        "not_found",
      );
      expect(await code(authorize(env, who[w].caller, p, "publish"))).toBe(
        "not_found",
      );
      expect(await folderLevel(env, who[w].caller, sealed)).toBeNull();
      expect(await folderRefs(env, who[w].caller, sealed)).toBeNull();
    }
    expect(await level("anon", p)).toBeNull();
    // The list does not carry it either, and the owner keeps everything.
    const ed = await list(
      env,
      who.ed.caller,
      ListQuerySchema.parse({ scope: "all", limit: 100 }),
    );
    expect(ed.items.map((i) => i.id)).not.toContain(p);
    expect(await level("own", p)).toBe("owner");
    expect(await code(authorize(env, who.own.caller, p, "publish"))).toBeNull();
    // Ordinary inheritance outside Memory is untouched: a row on a normal
    // folder still reaches the pages inside it.
    const n = await mkFolder(null);
    await row(n, "ed", "editor");
    const q = await mkPage(n);
    expect(await level("ed", q)).toBe("editor");
    expect(await code(authorize(env, who.ed.caller, q, "publish"))).toBeNull();
  });
});

describe("readers of is this shared (the merged grant)", () => {
  const audience = async (w: Who, audience: "only_me" | "shared") =>
    (
      await list(
        env,
        who[w].caller,
        ListQuerySchema.parse({
          scope: "mine",
          audience,
          limit: 100,
        } satisfies ListQueryInput),
      )
    ).items.map((i) => i.id);

  it("a page in a shared folder is shared, never only_me", async () => {
    const f = await mkFolder(null);
    const inside = await mkPage(f);
    const outside = await mkPage(null);
    await row(f, "ed", "viewer");
    expect(await audience("own", "shared")).toContain(inside);
    expect(await audience("own", "only_me")).not.toContain(inside);
    expect(await audience("own", "only_me")).toContain(outside);
    // A row of a kind this release does not build does not make it shared.
    const g = await mkFolder(null);
    const gp = await mkPage(g);
    await row(g, "ed", "viewer", { granteeKind: "group" });
    expect(await audience("own", "only_me")).toContain(gp);
    // A trashed folder's rows count for nothing.
    const t = await mkFolder(null);
    const tp = await mkPage(t);
    await row(t, "ed", "viewer");
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, t));
    expect(await audience("own", "only_me")).toContain(tp);
  });

  it("shareCount counts distinct grantees across the page and every folder above", async () => {
    const top = await mkFolder(null);
    const mid = await mkFolder(top);
    const p = await mkPage(mid);
    await row(top, "ed", "viewer");
    await row(mid, "ed", "editor"); // the same person twice above
    await row(mid, "vw", "viewer");
    await pageShare(p, "vw", "viewer"); // and on the page itself
    await pageShare(p, "cm", "viewer");
    const s = await getSummary(env, who.own.caller, p);
    expect(s.shareCount).toBe(3); // ed, vw, cm
    const listed = await list(
      env,
      who.own.caller,
      ListQuerySchema.parse({ scope: "mine", limit: 100 }),
    );
    expect(listed.items.find((i) => i.id === p)?.shareCount).toBe(3);
  });

  it("scope=shared and all list pages reached only through folder rows, none beside them", async () => {
    const f = await mkFolder(null);
    const inF = await mkPage(f);
    const beside = await mkPage(await mkFolder(null));
    await row(f, "other", "viewer");
    for (const scope of ["shared", "all"] as const) {
      const ids = (
        await list(
          env,
          who.other.caller,
          ListQuerySchema.parse({ scope, limit: 100 }),
        )
      ).items.map((i) => i.id);
      expect(ids).toContain(inF);
      expect(ids).not.toContain(beside);
    }
  });
});

describe("folder level (rule 9) and folder references (rule 10)", () => {
  it("is the owner, a space role, or the highest row on the folder or a live folder above", async () => {
    const top = await mkFolder(null);
    const mid = await mkFolder(top);
    const bottom = await mkFolder(mid);
    await row(top, "vw", "viewer");
    await row(mid, "ed", "editor");
    await row(bottom, "cm", "commenter");
    expect((await folderLevel(env, who.own.caller, bottom))?.level).toBe(
      "owner",
    );
    expect((await folderLevel(env, who.vw.caller, bottom))?.level).toBe(
      "viewer",
    );
    expect(await folderLevel(env, who.vw.caller, sib)).toBeNull();
    expect((await folderLevel(env, who.ed.caller, bottom))?.level).toBe(
      "editor",
    );
    expect(await folderLevel(env, who.ed.caller, top)).toBeNull();
    expect((await folderLevel(env, who.cm.caller, bottom))?.level).toBe(
      "viewer",
    );
    expect(await folderLevel(env, who.cm.caller, mid)).toBeNull();
    expect(await folderLevel(env, who.other.caller, bottom)).toBeNull();
    expect(await folderLevel(env, anon, bottom)).toBeNull();
    // Caps lower a row to viewer.
    await row(top, "gst", "editor");
    expect((await folderLevel(env, who.gst.caller, bottom))?.level).toBe(
      "viewer",
    );
    // A trashed folder grants nothing, to a row holder or another's owner.
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, bottom));
    expect(await folderLevel(env, who.vw.caller, bottom)).toBeNull();
    expect(
      (await folderLevel(env, who.own.caller, bottom, { allowDeleted: true }))
        ?.level,
    ).toBe("owner");
    expect(
      await folderLevel(env, who.vw.caller, bottom, { allowDeleted: true }),
    ).toBeNull();
  });

  it("a shared-space role and a row combine: a space Viewer with a folder Editor row is an Editor there", async () => {
    const shared = newId();
    await db()
      .insert(spaces)
      .values({
        id: shared,
        kind: "shared",
        name: `fs-${tag}`,
        allMembersRole: null,
        publicLinks: 1,
        createdAt: Date.now(),
      });
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'manual', 1)",
    )
      .bind(shared, who.vw.id)
      .run();
    const f = await insertFolder({ spaceId: shared, createdBy: who.own.id });
    const p = await mkPage(f, { spaceId: shared });
    expect((await folderLevel(env, who.vw.caller, f))?.level).toBe("viewer");
    expect(await level("vw", p)).toBe("viewer");
    await row(f, "vw", "editor");
    expect((await folderLevel(env, who.vw.caller, f))?.level).toBe("editor");
    // The same answer on the folder and its pages.
    expect(await level("vw", p)).toBe("editor");
  });

  it("shows ids and names only to a caller with a level; a row-only caller's trail starts at their highest folder", async () => {
    const top = await mkFolder(null);
    const mid = await mkFolder(top);
    const bottom = await mkFolder(mid);
    await db().update(folders).set({ name: "Top" }).where(eq(folders.id, top));
    await db().update(folders).set({ name: "Mid" }).where(eq(folders.id, mid));
    await db()
      .update(folders)
      .set({ name: "Bottom" })
      .where(eq(folders.id, bottom));
    await row(mid, "ed", "viewer");
    const p = await mkPage(bottom);
    // The owner sees the whole trail.
    const own = await folderRefs(env, who.own.caller, bottom);
    expect(own?.trail.map((r) => r.name)).toEqual(["Top", "Mid", "Bottom"]);
    expect(own?.trail[0]?.parentId).toBeNull();
    // A row on Mid: the trail starts at Mid, and Mid's parent is hidden.
    const ed = await folderRefs(env, who.ed.caller, bottom);
    expect(ed?.trail.map((r) => r.name)).toEqual(["Mid", "Bottom"]);
    expect(ed?.trail[0]?.parentId).toBeNull();
    expect(ed?.ref).toEqual({ id: bottom, name: "Bottom", parentId: mid });
    expect(JSON.stringify(ed)).not.toContain(top);
    expect(JSON.stringify(ed)).not.toContain("Top");
    // No level: nothing, the same as for a missing folder.
    expect(await folderRefs(env, who.other.caller, bottom)).toBeNull();
    expect(await folderRefs(env, anon, bottom)).toBeNull();
    expect(await folderRefs(env, who.ed.caller, top)).toBeNull();
    // A direct page-share holder, a team reader and a public reader get no folder reference.
    await pageShare(p, "vw", "viewer");
    const art = await db()
      .select({ folderId: artifacts.folderId, spaceId: artifacts.spaceId })
      .from(artifacts)
      .where(eq(artifacts.id, p))
      .get();
    if (!art) throw new Error("Missing shared page");
    expect(await pageFolderRefs(env, who.vw.caller, art)).toBeNull();
    expect(await pageFolderRefs(env, anon, art)).toBeNull();
    expect((await pageFolderRefs(env, who.ed.caller, art))?.ref.name).toBe(
      "Bottom",
    );
    // A stale folder_id (the page sits in another space) shows nothing.
    expect(
      await pageFolderRefs(env, who.own.caller, {
        folderId: bottom,
        spaceId: sp,
      }),
    ).toBeNull();
  });
});

describe("revocation never widens a reference (rule 10, one snapshot)", () => {
  it("a revoked folder row leaves no reference and no name, never the whole trail", async () => {
    const top = await mkFolder(null);
    const mid = await mkFolder(top);
    const bottom = await mkFolder(mid);
    await db().update(folders).set({ name: "TopR" }).where(eq(folders.id, top));
    await db().update(folders).set({ name: "MidR" }).where(eq(folders.id, mid));
    const rowId = await row(mid, "ed", "viewer");
    expect(
      (await folderRefs(env, who.ed.caller, bottom))?.trail.map((r) => r.name),
    ).toEqual(["MidR", expect.any(String)]);
    await db().delete(shareRows).where(eq(shareRows.id, rowId));
    // The grant is gone: no reference, so no ancestor name can reach the reader.
    expect(await folderRefs(env, who.ed.caller, bottom)).toBeNull();
    expect(await folderLevel(env, who.ed.caller, bottom)).toBeNull();
    // A target that is gone answers the same.
    expect(await folderRefs(env, who.ed.caller, newId())).toBeNull();
  });

  it("a revoked space role leaves no stale viaSpace: the trail shrinks to the row or vanishes", async () => {
    const shared = newId();
    await db()
      .insert(spaces)
      .values({
        id: shared,
        kind: "shared",
        name: `rv-${tag}`,
        allMembersRole: null,
        publicLinks: 1,
        createdAt: Date.now(),
      });
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'manual', 1)",
    )
      .bind(shared, who.vw.id)
      .run();
    const top = await insertFolder({
      spaceId: shared,
      createdBy: who.own.id,
      name: "SpTop",
    });
    const mid = await insertFolder({
      spaceId: shared,
      parentId: top,
      createdBy: who.own.id,
      name: "SpMid",
    });
    const viaRole = await folderRefs(env, who.vw.caller, mid);
    expect(viaRole?.trail.map((r) => r.name)).toEqual(["SpTop", "SpMid"]);
    await row(mid, "vw", "viewer");
    await env.DB.prepare(
      "delete from space_members where space_id = ? and user_id = ?",
    )
      .bind(shared, who.vw.id)
      .run();
    // Only the row remains: the trail starts at the row's folder, the top is hidden.
    const viaRow = await folderRefs(env, who.vw.caller, mid);
    expect(viaRow?.trail.map((r) => r.name)).toEqual(["SpMid"]);
    expect(viaRow?.trail[0]?.parentId).toBeNull();
    expect(JSON.stringify(viaRow)).not.toContain("SpTop");
    expect((await folderLevel(env, who.vw.caller, mid))?.viaSpace).toBe(false);
    await db().delete(shareRows).where(eq(shareRows.resourceId, mid));
    expect(await folderRefs(env, who.vw.caller, mid)).toBeNull();
  });
});

describe("response capability flags come from the request's own access context", () => {
  const ON = { ...(env as object), FEATURES: "spaces" } as unknown as Env;
  const FLAGS = {
    edit: "publish",
    share: "share",
    setVisibility: "visibility",
    delete: "delete",
    transfer: "transfer",
    move: "move",
    dataWrite: "data.write",
  } as const;

  it("a sealed page's owner is offered no share, visibility, transfer or move; edit and delete stay", async () => {
    const sealed = await sealedRoot();
    const p = await mkPage(sealed);
    for (const e of [env, ON]) {
      const s = await getSummary(e, who.own.caller, p);
      expect(s.can).toMatchObject({
        edit: true,
        delete: true,
        share: false,
        setVisibility: false,
        transfer: false,
        move: false,
      });
    }
    const l = await list(
      ON,
      who.own.caller,
      ListQuerySchema.parse({ scope: "all", limit: 100 }),
    );
    expect(l.items.find((i) => i.id === p)?.can).toMatchObject({
      share: false,
      setVisibility: false,
      transfer: false,
      move: false,
    });
    // Its neighbour outside Memory keeps them.
    const q = await getSummary(ON, who.own.caller, page.top as string);
    expect(q.can).toMatchObject({ share: true, transfer: true, move: true });
  });

  it("a capped Commenter guest's live-data flag is the runtime's answer, per grant path", async () => {
    const viewersWrite = async (id: string) => {
      await db()
        .update(artifacts)
        .set({ dataWriters: "viewers", allowAnonymousWrites: 1 })
        .where(eq(artifacts.id, id));
      return id;
    };
    const viaFolder = await mkFolder(null);
    await row(viaFolder, "gst", "commenter");
    const pf = await viewersWrite(await mkPage(viaFolder));
    const viaPage = await viewersWrite(await mkPage(null));
    await pageShare(viaPage, "gst", "viewer", 1);
    const viewerOnly = await viewersWrite(await mkPage(null));
    await pageShare(viewerOnly, "gst", "viewer", 0);
    const editorsOnly = await mkPage(null);
    await pageShare(editorsOnly, "gst", "viewer", 1);
    const want = {
      [pf]: true,
      [viaPage]: true,
      [viewerOnly]: false,
      [editorsOnly]: false,
    };
    for (const [id, expected] of Object.entries(want)) {
      const a = await accessOf("gst", id);
      expect(a, id).not.toBeNull();
      const runtime = can(
        (a as NonNullable<typeof a>).level,
        "data.write",
        actionCtx(who.gst.caller, a as NonNullable<typeof a>),
      );
      expect(runtime, `runtime ${id}`).toBe(expected);
      for (const e of [env, ON])
        expect(
          (await getSummary(e, who.gst.caller, id)).can?.dataWrite,
          `flag ${id}`,
        ).toBe(runtime);
    }
  });

  it("every caller on every page: each flag equals can() over the access the request builds", async () => {
    const sealed = await sealedRoot();
    const sealedPage = await mkPage(sealed);
    const ids = [...Object.values(page), sealedPage];
    for (const [name, c] of Object.entries(who) as [Who, (typeof who)[Who]][])
      for (const id of ids) {
        const a = await accessLevel(env, c.caller, id);
        if (!a) continue;
        const ctx = actionCtx(c.caller, a);
        for (const e of [env, ON]) {
          const got = (await getSummary(e, c.caller, id)).can;
          for (const [flag, action] of Object.entries(FLAGS)) {
            // `move` and `transfer` are the spaces feature's: off without it.
            if (e === env && (flag === "move" || flag === "transfer")) continue;
            expect(
              { name, id, flag, v: got?.[flag as keyof typeof FLAGS] },
              "summary flag",
            ).toEqual({
              name,
              id,
              flag,
              v: can(a.level, action, ctx),
            });
          }
        }
      }
  });
});

describe("capsSql over real rows equals can() over authorize()'s access", () => {
  it("every caller on every page of this file", async () => {
    const all = await db()
      .select({
        id: artifacts.id,
        dataWriters: artifacts.dataWriters,
        allowAnonymousWrites: artifacts.allowAnonymousWrites,
      })
      .from(artifacts)
      .where(eq(artifacts.ownerId, who.own.id));
    expect(all.length).toBeGreaterThan(30);
    const ids = all.map((a) => a.id);
    const callers: [string, Caller][] = [
      ...(Object.keys(who) as Who[]).map((w): [string, Caller] => [
        w,
        who[w].caller,
      ]),
      ["anon", anon],
    ];
    for (const [name, c] of callers) {
      const inp = capsInputsSql(c);
      const col = (n: string) => sql.raw(`i.${n}`);
      const rowSql: CapsRowSql = {
        level: col("level"),
        sharingLevel: col("sl"),
        sealed: col("se"),
        shareRole: col("sh"),
        commenterPath: col("cp"),
        inheritedCommentAccess: col("ic"),
        dataWriters: col("dw"),
        personal: col("pe"),
        firstThumbnail: col("ft"),
      };
      const v = capsVectorSql(capsStaticOf(c), rowSql);
      const email = c.kind === "user" ? c.user.email.trim().toLowerCase() : "";
      const inner = db()
        .select({
          id: artifacts.id,
          level: inp.level.as("level"),
          sl: inp.sharingLevel.as("sl"),
          se: inp.sealed.as("se"),
          sh: inp.shareRole.as("sh"),
          cp: inp.commenterPath.as("cp"),
          ic: inp.inheritedCommentAccess.as("ic"),
          dw: inp.dataWriters.as("dw"),
          pe: inp.personal.as("pe"),
          ft: inp.firstThumbnail.as("ft"),
        })
        .from(artifacts)
        .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
        .leftJoin(
          shares,
          and(
            eq(shares.artifactId, artifacts.id),
            email ? eq(shares.email, email) : sql`0`,
          ),
        )
        .where(eq(artifacts.ownerId, who.own.id))
        .as("i");
      const rows = await db()
        .select({
          id: inner.id,
          level: sql<AccessLevel | null>`${v.level}`,
          read: sql<number>`${v.read}`,
          comment: sql<number>`${v.comment}`,
          liveWrite: sql<number>`${v.liveWrite}`,
          edit: sql<number>`${v.edit}`,
          manage: sql<number>`${v.manage}`,
        })
        .from(inner);
      // Every PolicyAction, not only the five of the vector: one query each,
      // as the derived table inlines the row expressions into every term.
      const everyAction = new Map<string, Record<string, number>>();
      for (const action of SQL_ACTIONS) {
        const per = await db()
          .select({
            id: inner.id,
            ok: sql<number>`${capsActionSql(action, capsStaticOf(c), rowSql)}`,
          })
          .from(inner);
        for (const x of per)
          everyAction.set(x.id, { ...everyAction.get(x.id), [action]: x.ok });
      }
      expect(rows.length).toBe(ids.length);
      for (const r of rows) {
        const a = await accessLevel(env, c, r.id);
        const art = all.find((x) => x.id === r.id) as (typeof all)[number];
        const want = capsVector({
          level: a?.level ?? null,
          sharingLevel: a?.level ?? null,
          sealed: a?.sealed ?? false,
          shareRole: a?.shareRole ?? null,
          commenterPath: a?.commenterPath ?? false,
          inheritedCommentAccess:
            a !== null && accessCtx(c, a).inheritedCommentAccess === true,
          dataWriters: dataWritersOf(art),
          personal: a?.personal ?? true,
          firstThumbnail:
            a !== null &&
            firstThumbnailEligible(c, a.artifact, a.shareRole !== null),
          anonymous: c.kind !== "user",
          cap: capOfCaller(c),
          plan: null,
          suspended: false,
        });
        // Each action's SQL form equals can() over the same access.
        const every = everyAction.get(r.id) ?? {};
        for (const action of SQL_ACTIONS)
          expect(
            { name, id: r.id, action, sql: every[action] === 1 },
            "capsActionSql over a real row",
          ).toEqual({
            name,
            id: r.id,
            action,
            sql: capsAllows(
              {
                level: a?.level ?? null,
                sharingLevel: a?.level ?? null,
                sealed: a?.sealed ?? false,
                shareRole: a?.shareRole ?? null,
                commenterPath: a?.commenterPath ?? false,
                inheritedCommentAccess:
                  a !== null && accessCtx(c, a).inheritedCommentAccess === true,
                dataWriters: dataWritersOf(art),
                personal: a?.personal ?? true,
                firstThumbnail:
                  a !== null &&
                  firstThumbnailEligible(c, a.artifact, a.shareRole !== null),
                anonymous: c.kind !== "user",
                cap: capOfCaller(c),
                plan: null,
                suspended: false,
              },
              action,
            ),
          });
        expect({
          name,
          id: r.id,
          got: {
            level: r.level,
            read: r.read === 1,
            comment: r.comment === 1,
            liveWrite: r.liveWrite === 1,
            edit: r.edit === 1,
            manage: r.manage === 1,
          },
        }).toEqual({ name, id: r.id, got: want });
      }
    }
  });
});

describe("mention candidates (the page tier reads folder rows)", () => {
  it("lists a person reached only through a folder row ahead of other members", async () => {
    const a = await login(`aaa-nopath-${tag}@x.com`, "member");
    const z = await login(`zzz-folderrow-${tag}@x.com`, "member");
    const f = await mkFolder(null);
    const p = await mkPage(f);
    await insertShareRow({
      resourceId: f,
      granteeId: `zzz-folderrow-${tag}@x.com`,
      role: "viewer",
      createdBy: who.own.id,
    });
    const me = (await getUser(env, who.own.id)) as Member;
    const out = await mentionCandidates(
      env,
      p,
      me,
      {
        userId: me.id,
        short: null,
        moderator: true,
      } as never,
      "",
    );
    const ids = out.items.map((i) => i.id);
    expect(ids).toContain(z.userId);
    // Names sort a before z: only the page tier puts z first.
    expect(ids).toContain(a.userId);
    expect(ids.indexOf(z.userId)).toBeLessThan(ids.indexOf(a.userId));
  });
});

describe("holds a live grant (the one fragment the guest rules read)", () => {
  const holds = async (email: string) => {
    const raw = await env.DB.prepare(`select ${holdsLiveGrantRaw("?1")} as h`)
      .bind(email)
      .first<{ h: number }>();
    const [viaDrizzle] = await db().all<{ h: number }>(
      sql`select ${holdsLiveGrantSql(sql`${email}`)} as h`,
    );
    // Both forms are the same text: they cannot disagree.
    expect(raw?.h).toBe(viaDrizzle?.h);
    return raw?.h === 1;
  };
  const addr = (n: string) => `hold-${n}-${tag}@x.com`;

  it("is a shares row on a live page, or an email row on a live folder", async () => {
    const live = await mkPage(null);
    const dead = await mkPage(null, { deletedAt: Date.now() });
    await db()
      .insert(shares)
      .values({
        artifactId: live,
        email: addr("page"),
        role: "viewer",
        createdBy: who.own.id,
        createdAt: 1,
      });
    await db()
      .insert(shares)
      .values({
        artifactId: dead,
        email: addr("trashed"),
        role: "viewer",
        createdBy: who.own.id,
        createdAt: 1,
      });
    const f = await mkFolder(null);
    const t = await mkFolder(null, { deletedAt: Date.now() });
    await insertShareRow({
      resourceId: f,
      granteeId: addr("folder"),
      role: "viewer",
      createdBy: who.own.id,
    });
    await insertShareRow({
      resourceId: t,
      granteeId: addr("trashfolder"),
      role: "editor",
      createdBy: who.own.id,
    });
    await insertShareRow({
      resourceId: f,
      granteeId: addr("group"),
      role: "viewer",
      granteeKind: "group",
      createdBy: who.own.id,
    });
    await insertShareRow({
      resourceId: live,
      granteeId: addr("artifactrow"),
      role: "viewer",
      resourceKind: "artifact",
      createdBy: who.own.id,
    });
    expect(await holds(addr("page"))).toBe(true);
    expect(await holds(addr("folder"))).toBe(true);
    // The probe side is canonicalized: a stray case or space still finds the row.
    expect(await holds(`  ${addr("folder").toUpperCase()} `)).toBe(true);
    expect(await holds(addr("trashed"))).toBe(false);
    expect(await holds(addr("trashfolder"))).toBe(false);
    // Kinds this release does not build grant nothing.
    expect(await holds(addr("group"))).toBe(false);
    expect(await holds(addr("artifactrow"))).toBe(false);
    expect(await holds(addr("nobody"))).toBe(false);
  });
});

describe("mergeShares (the pure form of the per-capability combine)", () => {
  it("takes the highest word and remembers any Commenter path", () => {
    expect(mergeShares([])).toEqual({ shareRole: null, commenterPath: false });
    expect(mergeShares(["viewer", null])).toEqual({
      shareRole: "viewer",
      commenterPath: false,
    });
    expect(mergeShares(["viewer", "commenter"])).toEqual({
      shareRole: "commenter",
      commenterPath: true,
    });
    expect(mergeShares(["commenter", "editor"])).toEqual({
      shareRole: "editor",
      commenterPath: true,
    });
    expect(mergeShares(["editor", "commenter"])).toEqual({
      shareRole: "editor",
      commenterPath: true,
    });
    expect(mergeShares(["editor", "viewer"])).toEqual({
      shareRole: "editor",
      commenterPath: false,
    });
    // An unknown word ranks 0 and never wins.
    expect(mergeShares(["owner", "viewer"])).toEqual({
      shareRole: "viewer",
      commenterPath: false,
    });
  });
});

describe("sharedBy for a guest let in by a folder row", () => {
  it("names the creator of the nearest folder row; a direct row wins", async () => {
    const top = await mkFolder(null);
    const mid = await mkFolder(top);
    const p = await mkPage(mid);
    const creator = (suffix: string) =>
      login(`creator-${suffix}-${tag}@x.com`, "member");
    const farther = await creator("far");
    const nearer = await creator("near");
    await insertShareRow({
      resourceId: top,
      granteeId: who.gst.email,
      role: "viewer",
      createdBy: farther.userId,
    });
    await insertShareRow({
      resourceId: mid,
      granteeId: who.gst.email,
      role: "viewer",
      createdBy: nearer.userId,
    });
    const s = await getSummary(env, who.gst.caller, p);
    expect(s.sharedBy?.name).toBe(`creator-near-${tag}@x.com`);
    // A page row of its own names its own sharer.
    await pageShare(p, "gst", "viewer");
    const t = await getSummary(env, who.gst.caller, p);
    expect(t.sharedBy?.name).toBe(who.own.email);
  });
});

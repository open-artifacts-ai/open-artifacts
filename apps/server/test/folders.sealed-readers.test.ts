import { env } from "cloudflare:workers";
import {
  type ListQueryInput,
  ListQuerySchema,
  type Member,
  newId,
  TrashQuerySchema,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { callerOf } from "../src/auth/authz.js";
import { anyOutsideGrantRaw, holdsLiveGrantRaw } from "../src/auth/grants.js";
import { getDb } from "../src/db/client.js";
import { artifacts, shares, spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { decodeCursor, list, publish } from "../src/services/artifacts.js";
import { addThread, type CommentWho } from "../src/services/comments.js";
import {
  heldRequestItems,
  needsYou,
  needsYouCount,
} from "../src/services/inbox.js";
import { search } from "../src/services/search.js";
import { listTrash } from "../src/services/trash.js";
import { getUser } from "../src/services/users.js";
import { insertFolder, strayOnSealed } from "./folder-fixtures.js";
import { login, requestCallerFor, runIndex } from "./helpers.js";

// #1499, the security review's second BLOCK, item 1: a page in a sealed folder
// (memory) lists only for the owner of its personal space, in EVERY list
// reader. The fixture is the one the point-read test uses (strayOnSealed): a
// row on the sealed folder, a page share and a public visibility. Each reader
// is pinned against it, the owner as the positive control.

const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase().replace(/\d/g, "z");
const word = `sealedword${tag}`;
const addr = (n: string) => `sr-${n}-${tag}@x.com`;
type U = { id: string; email: string; member: Member };
const mk = async (n: string, role: Member["role"] = "member"): Promise<U> => {
  const { userId } = await login(addr(n), role);
  const member = (await getUser(E, userId)) as Member;
  return { id: userId, email: addr(n), member };
};

let own: U;
let ed: U;
let vw: U;
let cm: U;
let sealedId: string;
let sealedPage: string;
const open: string[] = []; // team pages that bracket the sealed one in the list

beforeAll(async () => {
  own = await mk("own");
  ed = await mk("ed");
  vw = await mk("vw");
  cm = await mk("cm");
  sealedId = await insertFolder({
    spaceId: own.id,
    createdBy: own.id,
    kind: "sealed",
  });
  const pub = async (title: string, visibility: string) => {
    const r = await publish(
      E,
      own.member,
      { title, visibility, format: "markdown", content: word } as never,
      null,
    );
    await runIndex(r.id);
    return r.id;
  };
  // Newest first: open[0], the sealed page, open[1], open[2].
  open.push(await pub("open-0", "team"));
  // Team while the ask is written (the ask needs its addressee to read the
  // page); the stray fixture below then makes it sealed and public.
  sealedPage = await pub("memory", "team");
  open.push(await pub("open-1", "team"));
  open.push(await pub("open-2", "team"));
  const ask = (id: string, to: U) =>
    addThread(
      E,
      { id, format: "markdown", currentVersion: 1 } as never,
      { kind: "user", id: own.id } as CommentWho,
      { userId: own.id, short: null, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Which one?",
        ask: {
          question: "Which one do we ship?",
          options: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          to: [{ key: to.id }],
        },
      },
      { moderator: true },
    );
  await ask(sealedPage, ed);
  await ask(open[0], ed);
  const now = Date.now();
  const at = [now + 4000, now + 3000, now + 2000, now + 1000];
  for (const [id, t] of [
    [open[0], at[0]],
    [sealedPage, at[1]],
    [open[1], at[2]],
    [open[2], at[3]],
  ] as const)
    await getDb(E)
      .update(artifacts)
      .set({ updatedAt: t })
      .where(eq(artifacts.id, id));
  await getDb(E)
    .update(artifacts)
    .set({ folderId: sealedId })
    .where(eq(artifacts.id, sealedPage));
  await strayOnSealed({
    sealedId,
    pageId: sealedPage,
    ownerId: own.id,
    folderEditor: ed.email,
    folderViewer: vw.email,
    pageEditor: cm.email,
  });
});

const q = (o: ListQueryInput) => ListQuerySchema.parse(o);

describe("the library list and its cursor", () => {
  it("never lists the sealed page to a non-owner, in any scope, and no skipped id reaches the cursor", async () => {
    for (const scope of ["all", "shared", "team", "spaces"] as const)
      for (const u of [ed, vw, cm]) {
        const r = await list(E, callerOf(u.member), q({ scope, limit: 100 }));
        expect(r.items.map((i) => i.id)).not.toContain(sealedPage);
      }
    // One at a time: the page after open[0] is open[1], never the sealed page,
    // and no cursor names it.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const r = await list(
        E,
        callerOf(ed.member),
        q({ scope: "team", limit: 1, cursor }),
      );
      seen.push(...r.items.map((x) => x.id));
      if (r.nextCursor)
        expect(decodeCursor(r.nextCursor).i).not.toBe(sealedPage);
      cursor = r.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(seen.filter((id) => open.includes(id))).toEqual(open);
    expect(seen).not.toContain(sealedPage);
  });

  it("lists it to the owner", async () => {
    const r = await list(
      E,
      callerOf(own.member),
      q({ scope: "all", limit: 100 }),
    );
    expect(r.items.map((i) => i.id)).toContain(sealedPage);
  });
});

describe("search", () => {
  const hits = async (u: U) =>
    (await search(E, callerOf(u.member), word, undefined, 100)).items.map(
      (h) => h.id,
    );
  it("never returns the sealed page to a non-owner; the owner finds it", async () => {
    for (const u of [ed, vw, cm]) {
      const h = await hits(u);
      expect(h).not.toContain(sealedPage);
      expect(h).toEqual(expect.arrayContaining(open));
    }
    expect(await hits(own)).toContain(sealedPage);
  });
});

describe("the inbox", () => {
  it("an ask addressed to a non-owner on the sealed page is neither listed nor counted; the same ask on an open page is", async () => {
    const items = await needsYou(
      E,
      requestCallerFor(callerOf(ed.member)) as never,
    );
    const ids = items.map((i) => i.artifact?.id);
    expect(ids).toContain(open[0]);
    expect(ids).not.toContain(sealedPage);
    expect(JSON.stringify(items)).not.toContain("memory");
    // The count reads the same filter: only the open page's ask.
    expect(
      (await needsYouCount(E, requestCallerFor(callerOf(ed.member)) as never))
        .needsYou,
    ).toBe(1);
    // The owner's own Memory is still theirs: an ask to the owner would list.
  });
});

describe("held agent requests and the shared-space trash", () => {
  it("a held request on the sealed page names no title to a receiver who is not its owner; the owner's own still lists", async () => {
    const seed = async (receiver: U, artifactId: string) => {
      const id = newId();
      await E.DB.batch([
        E.DB.prepare(
          "insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at) values (?, ?, ?, ?, 1, 1)",
        ).bind(id, receiver.id, own.id, artifactId),
        E.DB.prepare(
          "insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, state, created_at, expires_at) values (?, ?, 't', ?, 'k', 'page', 'held', 1, ?)",
        ).bind(newId(), id, newId(), Date.now() + 3_600_000),
      ]);
    };
    await seed(ed, sealedPage);
    await seed(own, sealedPage);
    const titled = (items: { artifact?: { title: string } | null }[]) =>
      items.map((i) => i.artifact?.title);
    expect(
      titled(
        await heldRequestItems(
          E,
          requestCallerFor(callerOf(ed.member)) as never,
        ),
      ),
    ).not.toContain("memory");
    expect(
      titled(
        await heldRequestItems(
          E,
          requestCallerFor(callerOf(own.member)) as never,
        ),
      ),
    ).toContain("memory");
  });

  it("the trash of a shared space never lists a sealed page, whatever its space_id says", async () => {
    const sp = newId();
    await getDb(E)
      .insert(spaces)
      .values({
        id: sp,
        kind: "shared",
        name: `sr-${tag}`,
        allMembersRole: null,
        publicLinks: 1,
        createdAt: Date.now(),
      });
    await getDb(E).insert(spaceMembers).values({
      spaceId: sp,
      userId: ed.id,
      role: "manager",
      source: "manual",
      createdAt: Date.now(),
    });
    // Inconsistent data: a sealed page in a shared space, trashed.
    const stray = await publish(
      E,
      own.member,
      { title: "stray", format: "markdown", content: "x" } as never,
      null,
    );
    await getDb(E)
      .update(artifacts)
      .set({ spaceId: sp, folderId: sealedId, deletedAt: Date.now() })
      .where(eq(artifacts.id, stray.id));
    const ON = { ...(E as object), FEATURES: "spaces" } as unknown as Env;
    const r = await listTrash(
      ON,
      callerOf(ed.member),
      TrashQuerySchema.parse({ spaceId: sp }),
    );
    expect(r.items.map((i) => i.id)).not.toContain(stray.id);
  });
});

describe("the guest rules", () => {
  const holds = async (email: string, trashedPages = false) => {
    const r = await E.DB.prepare(
      `select ${holdsLiveGrantRaw("?1", { trashedPages })} as h`,
    )
      .bind(email)
      .first<{ h: number }>();
    return r?.h === 1;
  };
  it("a grant on a sealed page or folder counts for nothing: sign-in, lapse, outside default", async () => {
    const g = addr("guest-sealed");
    const g2 = addr("guest-open");
    await getDb(E)
      .insert(shares)
      .values([
        {
          artifactId: sealedPage,
          email: g,
          role: "viewer",
          createdBy: own.id,
          createdAt: 1,
        },
        {
          artifactId: open[0],
          email: g2,
          role: "viewer",
          createdBy: own.id,
          createdAt: 1,
        },
      ]);
    expect(await holds(g)).toBe(false);
    expect(await holds(g, true)).toBe(false); // the lapse reads trashed pages too
    expect(await holds(g2)).toBe(true);
    // The stray folder rows on the sealed folder admit nobody either.
    expect(await holds(ed.email)).toBe(false);
    expect(await holds(vw.email, true)).toBe(false);
    // Outside default: with only sealed grants to outsiders, none counts.
    const outside = await E.DB.prepare(anyOutsideGrantRaw("?1"))
      .bind(JSON.stringify(["only-this-domain.invalid"]))
      .all();
    // The open page's grant (x.com) is outside this domain list: it counts.
    expect(outside.results.length).toBe(1);
    await getDb(E).delete(shares).where(eq(shares.artifactId, open[0]));
    expect(
      (
        await E.DB.prepare(anyOutsideGrantRaw("?1"))
          .bind(JSON.stringify(["only-this-domain.invalid"]))
          .all()
      ).results.length,
    ).toBe(0);
  });
});

import { env } from "cloudflare:workers";
import { MEMORY_LIMITS, type Member, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import {
  publish,
  restoreVersion,
  undelete,
} from "../src/services/artifacts.js";
import { folderName, makeFolder } from "../src/services/folders.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import {
  ensureMemoryRoot,
  forgetMemory,
  loadMemory,
  projectFolderNames,
  saveMemory,
} from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { completeErasedCutoffFixture } from "./auth-helpers.js";
import { api, login } from "./helpers.js";

// #1218: the memory store over sealed folders. No sleeps: races run with
// Promise.all and the title match needs no wait (the title is seeded into FTS
// in the publish batch).

const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
} as unknown as Env;
const AGENT = { name: "Scout", version: "1.0" } as never;

async function person(name: string): Promise<Member> {
  const { userId } = await login(`${name}-${tag}@x.com`, "member");
  return (await getUser(env, userId)) as Member;
}

async function err(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error("expected an ApiError");
}

const n = async (sql: string, ...args: unknown[]) =>
  (
    await env.DB.prepare(`select count(*) as n from (${sql})`)
      .bind(...args)
      .first<{ n: number }>()
  )?.n as number;

const save = (
  u: Member,
  o: {
    title: string;
    summary?: string;
    body?: string;
    project?: string;
    id?: string;
    expectedVersion?: number;
    confirmNew?: boolean;
  },
) =>
  saveMemory(
    ON,
    u,
    {
      summary: "a summary",
      body: "body",
      ...o,
    } as never,
    AGENT,
  );

// Words that do not overlap between titles, so a save never trips similar_exists by accident.
const WORDS = [
  "alpha",
  "bravo",
  "charlie",
  "delta",
  "echo",
  "foxtrot",
  "golf",
  "hotel",
  "india",
  "juliet",
  "kilo",
  "lima",
  "mike",
  "november",
  "oscar",
  "papa",
];
const uniq = (i: number) => ({
  title: `${WORDS[i % WORDS.length]}${i}x`,
  summary: `${WORDS[(i + 5) % WORDS.length]}${i}y`,
});

describe("first saves make the folders", () => {
  it("a first global save makes one sealed root in the personal space and one private page, no shares", async () => {
    const u = await person("g1");
    const r = await save(u, { title: "Prefers tabs" });
    expect(r).toMatchObject({ version: 1, scope: "global" });
    const roots = await env.DB.prepare(
      "select name, kind, depth from folders where space_id = ? and parent_id is null",
    )
      .bind(u.id)
      .all();
    expect(roots.results).toEqual([
      { name: "Memory", kind: "sealed", depth: 1 },
    ]);
    const page = await env.DB.prepare(
      "select visibility v, space_id s, owner_id o from artifacts where id = ?",
    )
      .bind(r.id)
      .first();
    expect(page).toEqual({ v: "private", s: u.id, o: u.id });
    expect(
      await n(
        "select 1 from shares where artifact_id = ?1 union all select 1 from share_rows where resource_id = ?1",
        r.id,
      ),
    ).toBe(0);
  });

  it("a first project save makes Memory > name (sealed, depth 2) and one memory_projects row; a second save reuses it", async () => {
    const u = await person("p1");
    const key = "github.com/acme/widgets";
    await save(u, { project: key, ...uniq(1) });
    await save(u, { project: key, ...uniq(2) });
    const f = await env.DB.prepare(
      `select f.name, f.kind, f.depth, p.name as parent from memory_projects mp
         join folders f on f.id = mp.folder_id join folders p on p.id = f.parent_id
        where mp.user_id = ?`,
    )
      .bind(u.id)
      .all();
    expect(f.results).toEqual([
      { name: "widgets", kind: "sealed", depth: 2, parent: "Memory" },
    ]);
    expect(
      await n("select 1 from memory_projects where user_id = ?", u.id),
    ).toBe(1);
  });

  it("two concurrent first saves of one key give one folder and one row", async () => {
    const u = await person("race");
    const key = "github.com/acme/race";
    const rs = await Promise.all([
      save(u, { project: key, ...uniq(1) }),
      save(u, { project: key, ...uniq(2) }),
    ]);
    expect(rs.map((r) => r.scope)).toEqual([key, key]);
    expect(
      await n("select 1 from memory_projects where user_id = ?", u.id),
    ).toBe(1);
    expect(
      await n(
        "select 1 from folders where space_id = ? and parent_id is not null",
        u.id,
      ),
    ).toBe(1);
  });

  it("two keys with the same last segment get distinct folders", async () => {
    const u = await person("same");
    await save(u, { project: "github.com/acme/app", ...uniq(1) });
    await save(u, { project: "github.com/beta/app", ...uniq(2) });
    await save(u, { project: "gitlab.com/beta/app", ...uniq(3) });
    const rows = await env.DB.prepare(
      `select mp.key, f.name from memory_projects mp join folders f on f.id = mp.folder_id
        where mp.user_id = ? order by mp.created_at, mp.key`,
    )
      .bind(u.id)
      .all<{ key: string; name: string }>();
    const names = rows.results.map((r) => r.name);
    expect(new Set(names).size).toBe(3);
    expect(names).toContain("app");
    expect(names).toContain("app (beta)");
    expect(names).toContain("app (beta, gitlab.com)");
  });

  it("projectFolderNames: every candidate passes folderName, is deterministic, has no slash", () => {
    for (const key of [
      "a",
      "github.com/acme/widgets",
      "h/o/r",
      `${"x".repeat(60)}.com/${"y".repeat(60)}/${"z".repeat(60)}`,
    ]) {
      const names = projectFolderNames(key);
      expect(names).toEqual(projectFolderNames(key));
      expect(names.length).toBeGreaterThan(3);
      for (const name of names) {
        expect(name).not.toContain("/");
        expect(folderName(name)).toBe(name);
      }
    }
    expect(projectFolderNames("github.com/acme/widgets").slice(0, 3)).toEqual([
      "widgets",
      "widgets (acme)",
      "widgets (acme, github.com)",
    ]);
  });

  it("a normal top folder named Memory refuses the first save and creates nothing", async () => {
    const u = await person("taken");
    await makeFolder(ON, u, { name: "Memory" });
    const e = await err(ensureMemoryRoot(ON, u.id));
    expect(e.code).toBe("folder_name_taken");
    expect(e.message).toMatch(/folder named "Memory" already exists/);
    expect(e.message).toMatch(/cannot be saved/);
    const rows = await ON.DB.prepare(
      "select kind from folders where space_id = ?1",
    )
      .bind(u.id)
      .all<{ kind: string }>();
    expect(rows.results.map((r) => r.kind)).toEqual(["normal"]);
    const saved = await err(save(u, { ...uniq(9) }));
    expect(saved.code).toBe("folder_name_taken");
  });
});

describe("update and its refusals", () => {
  it("another member's id, a normal page and another scope's item are all not_found", async () => {
    const a = await person("ua");
    const b = await person("ub");
    const mine = await save(a, {
      title: "Mine one",
      project: "github.com/o/r",
    });
    const glob = await save(a, { ...uniq(3) });
    // b has its own item under the same key, so the refusal comes from the item lookup.
    await save(b, { title: "Theirs one", project: "github.com/o/r" });
    expect(
      (
        await err(
          save(b, {
            id: mine.id,
            expectedVersion: 1,
            ...uniq(4),
            project: "github.com/o/r",
          }),
        )
      ).code,
    ).toBe("not_found");
    const normal = await publish(
      ON,
      a,
      { title: "plain", format: "html", content: "<p>x</p>" } as never,
      null,
    );
    expect(
      (await err(save(a, { id: normal.id, expectedVersion: 1, ...uniq(5) })))
        .code,
    ).toBe("not_found");
    // Global item named under a project scope, and a project item named as global.
    expect(
      (
        await err(
          save(a, {
            id: glob.id,
            expectedVersion: 1,
            ...uniq(6),
            project: "github.com/o/r",
          }),
        )
      ).code,
    ).toBe("not_found");
    expect(
      (await err(save(a, { id: mine.id, expectedVersion: 1, ...uniq(7) })))
        .code,
    ).toBe("not_found");
  });

  it("a stale expectedVersion is version_conflict with the current text; content is unchanged", async () => {
    const u = await person("stale");
    const r = await save(u, {
      title: "Editing",
      summary: "first",
      body: "one",
    });
    const v2 = await save(u, {
      id: r.id,
      expectedVersion: 1,
      title: "Editing",
      summary: "second",
      body: "two",
    });
    expect(v2.version).toBe(2);
    const e = await err(
      save(u, {
        id: r.id,
        expectedVersion: 1,
        title: "Editing",
        summary: "third",
        body: "three",
      }),
    );
    expect(e.code).toBe("version_conflict");
    expect(e.details).toEqual({
      currentVersion: 2,
      title: "Editing",
      summary: "second",
      body: "two",
    });
    const p = await env.DB.prepare(
      "select current_version v, description d from artifacts where id = ?",
    )
      .bind(r.id)
      .first();
    expect(p).toEqual({ v: 2, d: "second" });
  });

  it("id without expectedVersion, and expectedVersion without id, are bad_request", async () => {
    const u = await person("pair");
    const r = await save(u, { ...uniq(1) });
    expect((await err(save(u, { id: r.id, ...uniq(2) }))).code).toBe(
      "bad_request",
    );
    expect((await err(save(u, { expectedVersion: 1, ...uniq(3) }))).code).toBe(
      "bad_request",
    );
  });

  it("two concurrent updates at one expectedVersion: one wins, one gets version_conflict", async () => {
    const u = await person("cas");
    const r = await save(u, { ...uniq(1) });
    const out = await Promise.allSettled([
      save(u, {
        id: r.id,
        expectedVersion: 1,
        title: "Left",
        summary: "l",
        body: "l",
      }),
      save(u, {
        id: r.id,
        expectedVersion: 1,
        title: "Right",
        summary: "r",
        body: "r",
      }),
    ]);
    const ok = out.filter((o) => o.status === "fulfilled");
    const lost = out.filter((o) => o.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(((lost[0] as PromiseRejectedResult).reason as ApiError).code).toBe(
      "version_conflict",
    );
  });

  it("alwaysOn with a project is bad_request; global alwaysOn creates a pending confirmation proposal and stays off until confirmed", async () => {
    const u = await person("always");
    for (const alwaysOn of [true, false])
      expect(
        (
          await err(
            save(u, {
              ...uniq(1),
              project: "github.com/o/r",
              alwaysOn,
            } as never),
          )
        ).code,
      ).toBe("bad_request");
    expect(await n("select 1 from folders where space_id = ?", u.id)).toBe(0);
    const saved = await save(u, { ...uniq(2), alwaysOn: true } as never);
    expect(saved.alwaysOnProposal?.status).toBe("pending");
    expect(saved.alwaysOnProposal?.artifactId).toBe(saved.id);
    const loaded = await loadMemory(ON, u, {});
    expect(loaded.global.alwaysOn).toEqual([]);
    expect(loaded.global.index[0]?.alwaysOnPending).toBe(true);
  });

  it("the version message is save_memory and the agent is on the version", async () => {
    const u = await person("msg");
    const r = await save(u, { ...uniq(1) });
    const v = await env.DB.prepare(
      "select message m, agent_name a from versions where artifact_id = ? and version = 1",
    )
      .bind(r.id)
      .first();
    expect(v).toEqual({ m: "save_memory", a: "Scout" });
  });
});

describe("close matches", () => {
  it("a near-duplicate gives similar_exists, at most 3 matches, found with no wait", async () => {
    const u = await person("dup");
    for (let i = 0; i < 4; i++)
      await save(u, {
        title: `Deploy staging flow`,
        summary: `staging deploy steps ${i}`,
        confirmNew: true,
      });
    const e = await err(
      save(u, {
        title: "Deploy staging flow",
        summary: "staging deploy steps",
      }),
    );
    expect(e.code).toBe("similar_exists");
    const m = (e.details as { closeMatches: unknown[] }).closeMatches;
    expect(m.length).toBeGreaterThan(0);
    expect(m.length).toBeLessThanOrEqual(3);
  });

  it("never matches another scope, another member's memory or a normal page", async () => {
    const a = await person("scopeA");
    const b = await person("scopeB");
    const aFirst = await save(a, {
      title: "Quokka habitat notes",
      summary: "quokka habitat",
    });
    await save(b, { title: "Quokka habitat notes", summary: "quokka habitat" });
    await save(a, {
      title: "Quokka habitat notes",
      summary: "quokka habitat",
      project: "github.com/o/r",
    });
    await publish(
      ON,
      a,
      {
        title: "Quokka habitat notes",
        description: "quokka habitat",
        format: "html",
        content: "<p>x</p>",
      } as never,
      null,
    );
    // Fresh project scope: nothing in it, though everything else matches.
    const r = await save(a, {
      title: "Quokka habitat notes",
      summary: "quokka habitat",
      project: "github.com/o/other",
    });
    expect(r.closeMatches).toEqual([]);
    // Same global scope as a's first item: only that one matches, never b's or the page.
    const e = await err(
      save(a, { title: "Quokka habitat notes", summary: "quokka habitat" }),
    );
    const ids = (e.details as { closeMatches: { id: string }[] }).closeMatches;
    expect(ids.map((i) => i.id)).toEqual([aFirst.id]);
  });

  it("confirmNew creates the item and still returns closeMatches; stop words only matches nothing", async () => {
    const u = await person("confirm");
    const first = await save(u, {
      title: "Zebra stripes",
      summary: "zebra stripes",
    });
    const second = await save(u, {
      title: "Zebra stripes",
      summary: "zebra stripes",
      confirmNew: true,
    });
    expect(second.closeMatches.map((m) => m.id)).toEqual([first.id]);
    const stop = await save(u, { title: "the and of", summary: "to be or" });
    expect(stop.closeMatches).toEqual([]);
  });
});

describe("size caps", () => {
  it("an item over 16 KB (multibyte counted as bytes) is too_large; nothing is written", async () => {
    const u = await person("big");
    expect(MEMORY_LIMITS.itemBytes).toBe(16_384);
    const body = "é".repeat(8300); // 16,600 bytes
    const e = await err(
      save(u, { ...uniq(1), body, project: "github.com/o/big" }),
    );
    expect(e.code).toBe("too_large");
    expect((e.details as { limit: number }).limit).toBe(
      MEMORY_LIMITS.itemBytes,
    );
    expect((e.details as { bytes: number }).bytes).toBeGreaterThan(
      MEMORY_LIMITS.itemBytes,
    );
    expect(await n("select 1 from folders where space_id = ?", u.id)).toBe(0);
    expect(
      await n("select 1 from memory_projects where user_id = ?", u.id),
    ).toBe(0);
  });

  it("an item past the old 4 KB cap and up to 16 KB saves", async () => {
    const u = await person("mid");
    // 4,200 bytes: too_large under the old 4,096 cap.
    const mid = await save(u, { ...uniq(1), body: "é".repeat(2100) });
    expect(mid.version).toBe(1);
    // Exactly the item cap, counting title and summary.
    const t = uniq(2);
    const exact = await save(u, {
      ...t,
      body: "x".repeat(
        MEMORY_LIMITS.itemBytes - utf8(t.title) - utf8(t.summary),
      ),
    });
    expect(exact.version).toBe(1);
  });

  it("a scope over 256 KB is memory_full with the 3 largest; an update counts in place; scopes are independent", async () => {
    const u = await person("full");
    expect(MEMORY_LIMITS.globalBytes).toBe(262_144);
    const { ids, next, body } = await fillScope(u, 100);
    // Past the old 25,600 cap by a wide margin, and still saving.
    expect(ids.length).toBeGreaterThan(10);
    const e = await err(save(u, { ...uniq(next), body, confirmNew: true }));
    expect(e.code).toBe("memory_full");
    const d = e.details as {
      totalBytes: number;
      limit: number;
      largest: { id: string; bytes: number }[];
    };
    expect(d.limit).toBe(MEMORY_LIMITS.globalBytes);
    expect(d.totalBytes).toBeGreaterThan(MEMORY_LIMITS.globalBytes);
    expect(d.largest).toHaveLength(3);
    // Largest by bytes then id: check the order is non-increasing.
    const bytes = d.largest.map((l) => l.bytes);
    expect([...bytes].sort((x, y) => y - x)).toEqual(bytes);
    // An in-place update of an existing item to the same size still fits.
    const first = ids[0] as string;
    const u2 = await save(u, {
      ...uniq(0),
      id: first,
      expectedVersion: 1,
      body,
    });
    expect(u2.version).toBe(2);
    // The project scope is separate and still empty.
    const p = await save(u, {
      ...uniq(next + 1),
      body,
      project: "github.com/o/free",
    });
    expect(p.scope).toBe("github.com/o/free");
  });
});

describe("forget", () => {
  it("trashes with the matching version and undelete brings it back; the reason is kept in memory_forgets, never in the audit log", async () => {
    const u = await person("fg");
    const key = "github.com/o/fg";
    const r = await save(u, { ...uniq(1), project: key });
    const out = await forgetMemory(ON, u, {
      id: r.id,
      expectedVersion: 1,
      reason: "outdated",
    });
    expect(out).toEqual({ id: r.id, deleted: true });
    expect((await loadMemory(ON, u, { project: key })).project?.items).toEqual(
      [],
    );
    expect(
      await n(
        "select 1 from audit_events where target_id = ? and action = 'artifact.delete' and detail not like '%outdated%'",
        r.id,
      ),
    ).toBe(1);
    expect(
      await env.DB.prepare(
        "select user_id u, reason r from memory_forgets where artifact_id = ?",
      )
        .bind(r.id)
        .all(),
    ).toMatchObject({ results: [{ u: u.id, r: "outdated" }] });
    await undelete(ON, u, r.id);
    expect(
      (await loadMemory(ON, u, { project: key })).project?.items.map(
        (i) => i.id,
      ),
    ).toEqual([r.id]);
  });

  it("a stale version is version_conflict; others' items, normal pages and trashed items are not_found", async () => {
    const a = await person("fa");
    const b = await person("fb");
    const r = await save(a, { ...uniq(1) });
    await save(a, { id: r.id, expectedVersion: 1, ...uniq(2) });
    expect(
      (await err(forgetMemory(ON, a, { id: r.id, expectedVersion: 1 }))).code,
    ).toBe("version_conflict");
    expect(
      (await err(forgetMemory(ON, b, { id: r.id, expectedVersion: 2 }))).code,
    ).toBe("not_found");
    const normal = await publish(
      ON,
      a,
      { title: "plain", format: "html", content: "<p>x</p>" } as never,
      null,
    );
    expect(
      (await err(forgetMemory(ON, a, { id: normal.id, expectedVersion: 1 })))
        .code,
    ).toBe("not_found");
    await forgetMemory(ON, a, { id: r.id, expectedVersion: 2 });
    expect(
      (await err(forgetMemory(ON, a, { id: r.id, expectedVersion: 2 }))).code,
    ).toBe("not_found");
  });
});

describe("load", () => {
  it("an unknown key gives project null plus the note and writes nothing; load count any save writes nothing", async () => {
    const u = await person("ld0");
    const count = () =>
      n(
        "select 1 from folders where space_id = ?1 union all select 1 from memory_projects where user_id = ?1",
        u.id,
      );
    const empty = await loadMemory(ON, u, {});
    expect(empty).toMatchObject({
      project: null,
      global: { alwaysOn: [], index: [] },
    });
    const r = await loadMemory(ON, u, { project: "github.com/o/none" });
    expect(r.project).toBeNull();
    expect(r.note).toBe("No project memory for github.com/o/none yet.");
    expect(await count()).toBe(0);
    await save(u, { ...uniq(1) });
    const c = await count();
    await loadMemory(ON, u, { project: "github.com/o/none" });
    expect(await count()).toBe(c);
  });

  it("a bad key is bad_request", async () => {
    const u = await person("ld1");
    expect((await err(loadMemory(ON, u, { project: "Bad Key" }))).code).toBe(
      "bad_request",
    );
  });

  it("project items come in full with body and agent, global as an index only, trashed items left out", async () => {
    const u = await person("ld2");
    const key = "github.com/o/ld2";
    const p = await save(u, { ...uniq(1), project: key, body: "project body" });
    const gone = await save(u, { ...uniq(2), project: key });
    const g = await save(u, { ...uniq(3), body: "global body" });
    await forgetMemory(ON, u, { id: gone.id, expectedVersion: 1 });
    const r = await loadMemory(ON, u, { project: key });
    expect(r.project?.folder).toBe("Memory > ld2");
    expect(r.project?.items).toHaveLength(1);
    expect(r.project?.items[0]).toMatchObject({
      id: p.id,
      version: 1,
      body: "project body",
      agent: "Scout",
    });
    expect(r.global.alwaysOn).toEqual([]);
    expect(r.global.index.map((i) => i.id)).toEqual([g.id]);
    expect(Object.keys(r.global.index[0] as object).sort()).toEqual([
      "id",
      "summary",
      "title",
      "updatedAt",
      "version",
    ]);
  });

  it("a version with no agent loads as dashboard; the global index is newest first", async () => {
    const u = await person("ld4");
    const key = "github.com/o/ld4";
    const p = await save(u, { ...uniq(1), project: key });
    await env.DB.prepare(
      "update versions set agent_name = null where artifact_id = ?",
    )
      .bind(p.id)
      .run();
    const old = await save(u, { ...uniq(2) });
    const mid = await save(u, { ...uniq(3) });
    const fresh = await save(u, { ...uniq(4) });
    for (const [id, at] of [
      [old.id, 1000],
      [mid.id, 2000],
      [fresh.id, 3000],
    ] as const)
      await env.DB.prepare("update artifacts set updated_at = ? where id = ?")
        .bind(at, id)
        .run();
    const r = await loadMemory(ON, u, { project: key });
    expect(r.project?.items[0]?.agent).toBe("dashboard");
    expect(r.global.index.map((i) => i.id)).toEqual([fresh.id, mid.id, old.id]);
  });

  it("lastChanged moves on save and on forget", async () => {
    const u = await person("ld3");
    const a = await save(u, { ...uniq(1) });
    const t1 = (await loadMemory(ON, u, {})).lastChanged;
    // Pin the stored times so the next change is strictly later without a sleep.
    await env.DB.prepare(
      "update artifacts set updated_at = 1000 where space_id = ?",
    )
      .bind(u.id)
      .run();
    const t0 = (await loadMemory(ON, u, {})).lastChanged;
    expect(t0 < t1).toBe(true);
    const b = await save(u, { ...uniq(2) });
    const t2 = (await loadMemory(ON, u, {})).lastChanged;
    expect(t2 > t0).toBe(true);
    await env.DB.prepare(
      "update artifacts set updated_at = 1000 where space_id = ?",
    )
      .bind(u.id)
      .run();
    await forgetMemory(ON, u, { id: b.id, expectedVersion: 1 });
    const t3 = (await loadMemory(ON, u, {})).lastChanged;
    expect(t3 > t0).toBe(true);
    expect(a.id).not.toBe(b.id);
  });
});

describe("erase", () => {
  it("erasing a person removes memory pages, folders and memory_projects rows", async () => {
    const u = await person("erase");
    await save(u, { ...uniq(1) });
    await save(u, { ...uniq(2), project: "github.com/o/er" });
    expect(
      await n("select 1 from memory_projects where user_id = ?", u.id),
    ).toBe(1);
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(u.id)
      .run();
    await completeErasedCutoffFixture(ON, u.id, SYSTEM_ACTOR);
    expect(await n("select 1 from artifacts where space_id = ?", u.id)).toBe(0);
    expect(await n("select 1 from folders where space_id = ?", u.id)).toBe(0);
    expect(
      await n("select 1 from memory_projects where user_id = ?", u.id),
    ).toBe(0);
  });
});

// ----------------------------------------------------- cap at commit

/**
 * An env whose R2 puts wait until `want` puts have arrived: every save made
 * with it holds at the same point (its file written, its batch not yet sent)
 * until all of them are there. No timers: a deferred promise opens the gate.
 */
function gated(want: number): Env {
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const files = new Proxy(env.FILES, {
    get(t, k) {
      const v = Reflect.get(t, k) as unknown;
      if (k === "put")
        return async (...a: Parameters<R2Bucket["put"]>) => {
          if (++arrived === want) open();
          await gate;
          return t.put(...a);
        };
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ...(ON as object), FILES: files } as unknown as Env;
}

/** Exactly one of the settled saves won; returns the other's ApiError. */
function oneLoses(out: PromiseSettledResult<unknown>[]): ApiError {
  const won = out.filter((o) => o.status === "fulfilled");
  const lost = out.flatMap((o) => (o.status === "rejected" ? [o.reason] : []));
  expect(won).toHaveLength(1);
  expect(lost).toHaveLength(1);
  expect(lost[0]).toBeInstanceOf(ApiError);
  return lost[0] as ApiError;
}

const scopeBytes = async (folderId: string) =>
  (
    await env.DB.prepare("select bytes from memory_scopes where folder_id = ?")
      .bind(folderId)
      .first<{ bytes: number }>()
  )?.bytes as number;

const liveBytes = async (folderId: string) =>
  (
    await env.DB.prepare(
      `select sum(length(cast(a.title as blob)) + length(cast(coalesce(a.description, '') as blob))
              + (select sum(json_extract(e.value, '$.size')) from json_each(v.manifest) e)) as b
         from artifacts a join versions v on v.artifact_id = a.id and v.version = a.current_version
        where a.folder_id = ? and a.deleted_at is null`,
    )
      .bind(folderId)
      .first<{ b: number }>()
  )?.b as number;

const utf8 = (t: string) => new TextEncoder().encode(t).length;

/**
 * Fills a member's global memory scope until exactly `room` bytes are left
 * under `MEMORY_LIMITS.globalBytes`: items of `body`, then one filler item.
 * Returns the ids in save order, the root folder and the next free uniq index.
 */
async function fillScope(u: Member, room: number, body = "x".repeat(15_000)) {
  const cap = MEMORY_LIMITS.globalBytes;
  const ids: string[] = [];
  let i = 0;
  const one = async (b: string) => {
    const t = uniq(i++);
    ids.push((await save(u, { ...t, body: b, confirmNew: true })).id);
  };
  await one(body);
  const f = (await ensureMemoryRoot(ON, u.id)).id as string;
  // Stop once one filler (1 KB to body + 1 KB, always within the item cap)
  // brings the scope to exactly `room` bytes under the cap.
  while (cap - (await liveBytes(f)) - room > body.length + 1064)
    await one(body);
  const t = uniq(i);
  const filler =
    cap - (await liveBytes(f)) - room - utf8(t.title) - utf8(t.summary);
  expect(filler).toBeGreaterThan(0);
  expect(filler).toBeLessThanOrEqual(MEMORY_LIMITS.itemBytes);
  await one("f".repeat(filler));
  expect(cap - (await liveBytes(f))).toBe(room);
  return { ids, f, next: i, body };
}

describe("scope cap at commit", () => {
  const CAP = MEMORY_LIMITS.globalBytes;
  const root = async (u: Member) =>
    (await ensureMemoryRoot(ON, u.id)).id as string;

  it("two creates that each fit but not together: one saves, one is memory_full, the total stays within the cap", async () => {
    const u = await person("race-new");
    // 12,000 bytes left: one 8 KB item fits, two do not.
    const { ids, f } = await fillScope(u, 12_000);
    const body = "x".repeat(8_000);
    const held = gated(2);
    const out = await Promise.allSettled(
      [40, 41].map((i) =>
        saveMemory(
          held,
          u,
          { ...uniq(i), summary: "a summary", body, confirmNew: true } as never,
          AGENT,
        ),
      ),
    );
    const lost = oneLoses(out);
    expect(lost.code).toBe("memory_full");
    expect(lost.details).toMatchObject({ limit: CAP });
    expect(await n("select 1 from artifacts where folder_id = ?", f)).toBe(
      ids.length + 1,
    );
    expect(await liveBytes(f)).toBeLessThanOrEqual(CAP);
    expect(await scopeBytes(f)).toBe(await liveBytes(f));
    // The lost save left no page, version or file behind.
    expect(
      await n(
        "select 1 from versions where artifact_id in (select id from artifacts where folder_id = ?)",
        f,
      ),
    ).toBe(ids.length + 1);
  });

  it("two updates that each fit but together grow past the cap: one wins, one is memory_full", async () => {
    const u = await person("race-grow");
    // 1,000 bytes left: each item may grow by 700, not both.
    const { ids, f } = await fillScope(u, 1_000);
    const held = gated(2);
    const out = await Promise.allSettled(
      [0, 1].map((i) =>
        saveMemory(
          held,
          u,
          {
            ...uniq(i),
            body: "y".repeat(15_700),
            id: ids[i],
            expectedVersion: 1,
          } as never,
          AGENT,
        ),
      ),
    );
    const lost = oneLoses(out);
    expect(lost.code).toBe("memory_full");
    expect(await liveBytes(f)).toBeLessThanOrEqual(CAP);
    expect(await scopeBytes(f)).toBe(await liveBytes(f));
    // The loser's version was never written.
    expect(
      await n(
        "select 1 from artifacts where folder_id = ? and current_version = 2",
        f,
      ),
    ).toBe(1);
  });

  it("a single update that grows the scope past the cap is memory_full and changes nothing", async () => {
    const u = await person("grow-one");
    // 500 bytes left: one 15,000-byte item growing to 16,000 passes the cap.
    const { ids, f } = await fillScope(u, 500);
    const e = await err(
      save(u, {
        ...uniq(0),
        id: ids[0],
        expectedVersion: 1,
        body: "z".repeat(16_000),
      }),
    );
    expect(e.code).toBe("memory_full");
    expect(
      await n(
        "select 1 from artifacts where folder_id = ? and current_version > 1",
        f,
      ),
    ).toBe(0);
    expect(await scopeBytes(f)).toBe(await liveBytes(f));
  });

  it("a forgotten item frees its bytes for the next save", async () => {
    const u = await person("free");
    const { ids, next, body } = await fillScope(u, 100);
    expect(
      (await err(save(u, { ...uniq(next), body, confirmNew: true }))).code,
    ).toBe("memory_full");
    await forgetMemory(ON, u, { id: ids[0] as string, expectedVersion: 1 });
    await save(u, { ...uniq(next), body, confirmNew: true });
    expect(await scopeBytes(await root(u))).toBeLessThanOrEqual(CAP);
  });
});

// ------------------------------------------- the cap on every write path

describe("the scope cap holds on every write path", () => {
  const app = createApp();
  const body = "x".repeat(3000);
  const CAP = MEMORY_LIMITS.globalBytes;
  const root = async (u: Member) =>
    (await ensureMemoryRoot(ON, u.id)).id as string;
  const live = (id: string) =>
    n("select 1 from artifacts where id = ? and deleted_at is null", id);

  it("undelete of a forgotten item into a scope that filled up is refused, and the item stays in the trash", async () => {
    const u = await person("undel");
    const { ids, f, next, body: full } = await fillScope(u, 100);
    await forgetMemory(ON, u, { id: ids[0] as string, expectedVersion: 1 });
    await save(u, { ...uniq(next), body: full, confirmNew: true });
    const e = await err(undelete(ON, u, ids[0] as string));
    expect(e.code).toBe("memory_full");
    expect(await live(ids[0] as string)).toBe(0);
    expect(await scopeBytes(f)).toBe(await liveBytes(f));
    expect(await scopeBytes(f)).toBeLessThanOrEqual(CAP);
    // With room again, the same undelete works.
    await forgetMemory(ON, u, { id: ids[1] as string, expectedVersion: 1 });
    await undelete(ON, u, ids[0] as string);
    expect(await live(ids[0] as string)).toBe(1);
    expect(await scopeBytes(f)).toBe(await liveBytes(f));
  });

  it("restoring a larger old version past the cap is refused and adds no version", async () => {
    const u = await person("restore");
    const { ids, f } = await fillScope(u, 500);
    const big = ids[0] as string;
    // Shrink the first item, then take the room it freed (less 500 bytes).
    await save(u, { ...uniq(0), id: big, expectedVersion: 1, body: "tiny" });
    const t = uniq(60);
    const room = CAP - (await liveBytes(f)) - 500;
    await save(u, {
      ...t,
      body: "r".repeat(room - utf8(t.title) - utf8(t.summary)),
      confirmNew: true,
    });
    const before = await scopeBytes(f);
    const e = await err(
      restoreVersion(ON, mintRequestCaller(callerOf(u)), big, 1, null),
    );
    expect(e.code).toBe("memory_full");
    expect(await n("select 1 from versions where artifact_id = ?", big)).toBe(
      2,
    );
    expect(await scopeBytes(f)).toBe(before);
    expect(await scopeBytes(f)).toBe(await liveBytes(f));
  });

  it("every path that can grow a scope recomputes its scope row in its own batch", async () => {
    const { cookie, userId } = await login(`paths-${tag}@x.com`, "member");
    const u = (await getUser(env, userId)) as Member;
    const first = await save(u, { ...uniq(0), body });
    const second = await save(u, { ...uniq(1), body });
    const f = await root(u);
    // Zero the row, run one write, and the write must have restored it.
    const stale = () =>
      env.DB.prepare("update memory_scopes set bytes = 0 where folder_id = ?")
        .bind(f)
        .run();
    const recomputed = async (what: string) => {
      expect(await liveBytes(f), what).toBeGreaterThan(0);
      expect(await scopeBytes(f), what).toBe(await liveBytes(f));
    };
    await stale();
    await save(u, { ...uniq(2), body });
    await recomputed("save: create");
    await stale();
    await save(u, {
      ...uniq(0),
      id: first.id,
      expectedVersion: 1,
      body: "changed",
    });
    await recomputed("save: update");
    await stale();
    const v = await api(
      app,
      R.versions(second.id),
      cookie,
      { method: "POST", body: { files: { "memory.md": "rest" } } },
      ON,
    );
    expect(v.status).toBe(201);
    await recomputed("REST version write");
    await stale();
    const p = await api(
      app,
      R.artifact(second.id),
      cookie,
      { method: "PATCH", body: { description: "patched" } },
      ON,
    );
    expect(p.status).toBe(200);
    await recomputed("PATCH");
    await stale();
    await restoreVersion(
      ON,
      mintRequestCaller(callerOf(u)),
      second.id,
      1,
      null,
    );
    await recomputed("restore version");
    await forgetMemory(ON, u, { id: first.id, expectedVersion: 2 });
    await stale();
    await undelete(ON, u, first.id);
    await recomputed("undelete");
  });

  it("a session REST version write and a PATCH on a memory page past the cap are refused", async () => {
    const { cookie, userId } = await login(`rest-${tag}@x.com`, "member");
    const u = (await getUser(env, userId)) as Member;
    // 300 bytes left: a 15,000-byte item growing to 16,000 passes the cap.
    const { ids, f } = await fillScope(u, 300);
    const before = await scopeBytes(f);
    const v = await api(
      app,
      R.versions(ids[0] as string),
      cookie,
      {
        method: "POST",
        body: { files: { "memory.md": "z".repeat(16_000) } },
      },
      ON,
    );
    expect(v.status).toBe(409);
    expect(((await v.json()) as { error: { code: string } }).error.code).toBe(
      "memory_full",
    );
    expect(
      await n("select 1 from versions where artifact_id = ?", ids[0]),
    ).toBe(1);
    const p = await api(
      app,
      R.artifact(ids[0] as string),
      cookie,
      { method: "PATCH", body: { description: "d".repeat(400) } },
      ON,
    );
    expect(p.status).toBe(409);
    expect(await scopeBytes(f)).toBe(before);
    expect(await scopeBytes(f)).toBe(await liveBytes(f));
  });
});

// ------------------------------------------------------ forget privacy

describe("forget reason privacy", () => {
  const app = createApp();
  // The org audit readers show nothing about Memory (folders, #1499), so a
  // second admin sees neither the event nor the reason; the owner keeps it.
  it("neither the org audit list nor the NDJSON export carries the reason, for a second admin", async () => {
    const u = await person("priv");
    const admin = await login(`admin2-${tag}@x.com`, "admin");
    const secret = `never-tell-${newId().slice(0, 8)}`;
    const r = await save(u, { ...uniq(1) });
    await forgetMemory(ON, u, {
      id: r.id,
      expectedVersion: 1,
      reason: `rule about ${secret}`,
    });
    const q = `?target=artifact:${r.id}`;
    const list = await api(app, `${R.audit}${q}`, admin.cookie);
    expect(list.status).toBe(200);
    const listText = await list.text();
    expect(listText).not.toContain(r.id);
    expect(listText).not.toContain(secret);
    const exp = await api(app, `${R.auditExport}${q}`, admin.cookie);
    expect(exp.status).toBe(200);
    const expText = await exp.text();
    expect(expText).not.toContain(r.id);
    expect(expText).not.toContain(secret);
    expect(
      await n("select 1 from audit_events where detail like ?", `%${secret}%`),
    ).toBe(0);
    // The owner's record is kept.
    const row = await env.DB.prepare(
      "select reason from memory_forgets where artifact_id = ? and user_id = ?",
    )
      .bind(r.id, u.id)
      .first<{ reason: string }>();
    expect(row?.reason).toContain(secret);
  });

  it("no reason writes no row; a refused forget writes none either", async () => {
    const u = await person("priv2");
    const r = await save(u, { ...uniq(2) });
    await err(
      forgetMemory(ON, u, { id: r.id, expectedVersion: 9, reason: "nope" }),
    );
    await forgetMemory(ON, u, { id: r.id, expectedVersion: 1 });
    expect(
      await n("select 1 from memory_forgets where artifact_id = ?", r.id),
    ).toBe(0);
  });

  it("erasing the member removes their forget reasons", async () => {
    const u = await person("priv3");
    const r = await save(u, { ...uniq(3) });
    await forgetMemory(ON, u, { id: r.id, expectedVersion: 1, reason: "x y" });
    expect(
      await n("select 1 from memory_forgets where user_id = ?", u.id),
    ).toBe(1);
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(u.id)
      .run();
    await completeErasedCutoffFixture(ON, u.id, SYSTEM_ACTOR);
    expect(
      await n("select 1 from memory_forgets where user_id = ?", u.id),
    ).toBe(0);
  });
});

// ------------------------------------------------------------ integrity

describe("damaged storage is an integrity error, not an empty rule", () => {
  const key = "github.com/o/damaged";
  const keyOf = async (id: string) =>
    (
      JSON.parse(
        (
          (await env.DB.prepare(
            `select v.manifest m from versions v join artifacts a
              on a.id = v.artifact_id and v.version = a.current_version
              where a.id = ?`,
          )
            .bind(id)
            .first<{ m: string }>()) as { m: string }
        ).m,
      ) as { key: string }[]
    )[0]?.key as string;

  it("load: a manifest without memory.md, and a missing R2 object, are internal", async () => {
    const u = await person("dmg1");
    const a = await save(u, { ...uniq(1), project: key });
    await env.DB.prepare(
      "update versions set manifest = '[]' where artifact_id = ?",
    )
      .bind(a.id)
      .run();
    const e1 = await err(loadMemory(ON, u, { project: key }));
    expect(e1.code).toBe("internal");
    const u2 = await person("dmg2");
    const b = await save(u2, { ...uniq(2), project: key });
    await env.FILES.delete(await keyOf(b.id));
    const e2 = await err(loadMemory(ON, u2, { project: key }));
    expect(e2.code).toBe("internal");
  });

  it("version_conflict's current-text read: the same two cases are internal", async () => {
    const u = await person("dmg3");
    const a = await save(u, { ...uniq(3), project: key });
    await save(u, { ...uniq(3), project: key, id: a.id, expectedVersion: 1 });
    await env.FILES.delete(await keyOf(a.id));
    const stale = await err(
      save(u, { ...uniq(3), project: key, id: a.id, expectedVersion: 1 }),
    );
    expect(stale.code).toBe("internal");
    const u2 = await person("dmg4");
    const b = await save(u2, { ...uniq(4), project: key });
    await save(u2, { ...uniq(4), project: key, id: b.id, expectedVersion: 1 });
    await env.DB.prepare(
      "update versions set manifest = '[]' where artifact_id = ? and version = 2",
    )
      .bind(b.id)
      .run();
    const stale2 = await err(
      save(u2, { ...uniq(4), project: key, id: b.id, expectedVersion: 1 }),
    );
    expect(stale2.code).toBe("internal");
  });

  it("a present zero-byte file still reads as empty", async () => {
    const u = await person("dmg5");
    const a = await save(u, { ...uniq(5), project: key });
    await env.FILES.put(await keyOf(a.id), "");
    const out = await loadMemory(ON, u, { project: key });
    expect(out.project?.items[0]?.body).toBe("");
  });
});

// ---------------------------------------------------------- create gate

describe("a restricted member's first save", () => {
  it("is refused before any root, mapping or page exists", async () => {
    for (const project of [undefined, "github.com/o/restricted"]) {
      const u = await person(`rs${project ? "p" : "g"}`);
      await env.DB.prepare(
        "update users set restricted_manual = 1 where id = ?",
      )
        .bind(u.id)
        .run();
      const capped = (await getUser(env, u.id)) as Member;
      const e = await err(
        save(capped, { ...uniq(1), ...(project && { project }) }),
      );
      expect(e.code).toBe("space_forbidden");
      expect(await n("select 1 from folders where space_id = ?", u.id)).toBe(0);
      expect(
        await n("select 1 from memory_projects where user_id = ?", u.id),
      ).toBe(0);
      expect(await n("select 1 from artifacts where space_id = ?", u.id)).toBe(
        0,
      );
    }
  });
});

import { env } from "cloudflare:workers";
import { MEMORY_LIMITS, type Member, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { publish, undelete } from "../src/services/artifacts.js";
import { folderName, makeFolder } from "../src/services/folders.js";
import { eraseMember, SYSTEM_ACTOR } from "../src/services/members.js";
import {
  ensureMemoryRoot,
  forgetMemory,
  loadMemory,
  projectFolderNames,
  saveMemory,
} from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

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

  it("alwaysOn, true or false, is bad_request", async () => {
    const u = await person("always");
    for (const alwaysOn of [true, false])
      expect((await err(save(u, { ...uniq(1), alwaysOn } as never))).code).toBe(
        "bad_request",
      );
    expect(await n("select 1 from folders where space_id = ?", u.id)).toBe(0);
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
  it("an item over 4096 bytes (multibyte counted as bytes) is too_large; nothing is written", async () => {
    const u = await person("big");
    const body = "é".repeat(2100); // 4200 bytes
    const e = await err(
      save(u, { ...uniq(1), body, project: "github.com/o/big" }),
    );
    expect(e.code).toBe("too_large");
    expect((e.details as { limit: number }).limit).toBe(
      MEMORY_LIMITS.itemBytes,
    );
    expect((e.details as { bytes: number }).bytes).toBeGreaterThan(4096);
    expect(await n("select 1 from folders where space_id = ?", u.id)).toBe(0);
    expect(
      await n("select 1 from memory_projects where user_id = ?", u.id),
    ).toBe(0);
  });

  it("a scope over 25600 is memory_full with the 3 largest; an update counts in place; scopes are independent", async () => {
    const u = await person("full");
    const body = "x".repeat(3000);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++)
      ids.push((await save(u, { ...uniq(i), body })).id);
    // 8 * ~3030 = ~24240 of 25600. A ninth does not fit.
    const e = await err(save(u, { ...uniq(9), body }));
    expect(e.code).toBe("memory_full");
    const d = e.details as {
      totalBytes: number;
      limit: number;
      largest: { id: string; bytes: number }[];
    };
    expect(d.limit).toBe(25600);
    expect(d.totalBytes).toBeGreaterThan(25600);
    expect(d.largest).toHaveLength(3);
    // Largest by bytes then id: all equal-ish here, so check the order is non-increasing.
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
      ...uniq(10),
      body,
      project: "github.com/o/free",
    });
    expect(p.scope).toBe("github.com/o/free");
  });
});

describe("forget", () => {
  it("trashes with the matching version; undelete brings it back; the reason is in the audit note", async () => {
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
    const note = await env.DB.prepare(
      "select json_extract(detail, '$.note') as note from audit_events where target_id = ? and json_extract(detail, '$.note') is not null",
    )
      .bind(r.id)
      .first<{ note: string }>();
    expect(note?.note).toBe("outdated");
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
    await eraseMember(ON, u.id, SYSTEM_ACTOR);
    expect(await n("select 1 from artifacts where space_id = ?", u.id)).toBe(0);
    expect(await n("select 1 from folders where space_id = ?", u.id)).toBe(0);
    expect(
      await n("select 1 from memory_projects where user_id = ?", u.id),
    ).toBe(0);
  });
});

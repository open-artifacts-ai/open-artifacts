import { env } from "cloudflare:workers";
import { type Member, newId, PageSchema, R, SearchHitSchema } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login, runIndex } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase().replace(/\d/g, "q");
const Hits = PageSchema(SearchHitSchema);
type U = { cookie: string; userId: string; member: Member };
let o: U;

async function mk(prefix: string, role: Member["role"] = "member"): Promise<U> {
  const l = await login(`${prefix}-${tag}@x.com`, role);
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m };
}

const pub = async (u: U, input: Record<string, unknown>) => {
  const r = await publish(env, u.member, input as never, null);
  await runIndex(r.id);
  return r;
};

const search = (u: U, q: string, extra = "") =>
  api(app, `${R.search}?q=${encodeURIComponent(q)}${extra}`, u.cookie);

const hits = async (u: U, q: string, extra = "") => {
  const r = await search(u, q, extra);
  expect(r.status).toBe(200);
  return Hits.parse(await r.json());
};

const DAY_MS = 86_400_000;
const now = Date.now();

beforeAll(async () => {
  o = await mk("rec-owner");
});

describe("search recency decay", () => {
  it("a recently updated page outranks a 3-week-old page with slightly denser BM25", async () => {
    const word = `recentrank${tag}`;
    for (let i = 0; i < 4; i++)
      await pub(o, { title: `Filler ${i}`, format: "markdown", content: "x" });
    // Give `old` denser term frequency so pure BM25 (without recency boost)
    // would rank `old` strictly ahead of `fresh` instead of tying.
    const old = await pub(o, {
      title: `Notes about ${word}`,
      format: "markdown",
      content: `${word} details `.repeat(6),
    });
    const fresh = await pub(o, {
      title: `Notes about ${word} overview`,
      format: "markdown",
      content: `${word} details here`,
    });
    await env.DB.batch([
      env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").bind(
        now - 21 * DAY_MS,
        old.id,
      ),
      env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").bind(
        now - 2 * 3_600_000,
        fresh.id,
      ),
    ]);
    const h = await hits(o, word);
    const ids = h.items.map((x) => x.id);
    expect(ids.indexOf(fresh.id)).toBeLessThan(ids.indexOf(old.id));
  });

  it("an exact title match still outranks a newer body-only mention", async () => {
    const word = `titlebeat${tag}`;
    for (let i = 0; i < 4; i++)
      await pub(o, { title: `Filler ${i}`, format: "markdown", content: "x" });
    const titleHit = await pub(o, {
      title: `About ${word}`,
      format: "markdown",
      content: "nothing relevant here",
    });
    const bodyHit = await pub(o, {
      title: "Some notes",
      format: "markdown",
      content: `${word} mentioned once`,
    });
    await env.DB.batch([
      env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").bind(
        now - 7 * DAY_MS,
        titleHit.id,
      ),
      env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").bind(
        now,
        bodyHit.id,
      ),
    ]);
    const h = await hits(o, word);
    const ids = h.items.map((x) => x.id);
    expect(ids.indexOf(titleHit.id)).toBeLessThan(ids.indexOf(bodyHit.id));
  });

  it("explicit sort=updated remains strict chronological DESC", async () => {
    const word = `sortcheck${tag}`;
    const a = await pub(o, {
      title: word,
      format: "markdown",
      content: "x",
    });
    const b = await pub(o, {
      title: word,
      format: "markdown",
      content: "x",
    });
    await env.DB.batch([
      env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").bind(
        now - 10 * DAY_MS,
        a.id,
      ),
      env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").bind(
        now - 1 * DAY_MS,
        b.id,
      ),
    ]);
    const h = await hits(o, word, "&sort=updated");
    const ids = h.items.map((x) => x.id);
    expect(ids).toEqual([b.id, a.id]);
  });

  it("pagination returns all results with zero duplicates or skips", async () => {
    const word = `paginate${tag}`;
    const created: string[] = [];
    for (let i = 0; i < 7; i++) {
      const a = await pub(o, {
        title: `${word} item ${i}`,
        format: "markdown",
        content: `${word} content`,
      });
      await env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?")
        .bind(now - i * DAY_MS, a.id)
        .run();
      created.push(a.id);
    }
    const all: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const extra = `&limit=3${cursor ? `&cursor=${cursor}` : ""}`;
      const h = await hits(o, word, extra);
      all.push(...h.items.map((x) => x.id));
      cursor = h.nextCursor ?? null;
      if (!cursor) break;
    }
    expect(new Set(all).size).toBe(all.length);
    for (const id of created) expect(all).toContain(id);
  });

  it("future-dated updatedAt does not blow up or invert the score", async () => {
    const word = `futurepage${tag}`;
    const future = await pub(o, {
      title: `${word} future`,
      format: "markdown",
      content: `${word} data`,
    });
    const present = await pub(o, {
      title: `${word} present`,
      format: "markdown",
      content: `${word} data`,
    });
    await env.DB.batch([
      env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").bind(
        now + 30 * DAY_MS,
        future.id,
      ),
      env.DB.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").bind(
        now,
        present.id,
      ),
    ]);
    const h = await hits(o, word);
    expect(h.items.length).toBeGreaterThanOrEqual(2);
    const futureIdx = h.items.findIndex((x) => x.id === future.id);
    const presentIdx = h.items.findIndex((x) => x.id === present.id);
    expect(futureIdx).toBeGreaterThanOrEqual(0);
    expect(presentIdx).toBeGreaterThanOrEqual(0);
    expect(futureIdx).toBeLessThan(presentIdx);
  });
});

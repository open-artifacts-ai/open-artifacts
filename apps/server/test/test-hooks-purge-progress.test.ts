import { env } from "cloudflare:workers";
import {
  newId,
  TEST_HOOKS,
  TEST_PURGE_AGE_MS,
  TEST_RUN_HEADER,
  type TestPeoplePurgeInput,
  TestPeoplePurgeResultSchema,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { personalPagesForTestPurge } from "../src/page-reads/index.js";
import * as artifacts from "../src/services/artifacts.js";
import * as bus from "../src/services/bus.js";
import * as members from "../src/services/members.js";
import { seedUser } from "./auth-helpers.js";
import { api } from "./helpers.js";

const app = createApp();
const KEY = "k".repeat(32);
const RUN = "t19-a12345";
const PREFIX = `${RUN}-`;
const START = 1_800_000_000_000;
const input = { prefix: PREFIX, before: START, limit: 2 };
let now: number;
let domain: string;

beforeEach(() => {
  domain = `${crypto.randomUUID()}.test`;
  now = START;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => vi.restoreAllMocks());

const post = (
  body: TestPeoplePurgeInput,
  tag = RUN,
  key = KEY,
  enabled = "1",
) =>
  api(
    app,
    TEST_HOOKS.peoplePurge,
    null,
    {
      method: "POST",
      body,
      headers: {
        authorization: `Bearer ${key}`,
        [TEST_RUN_HEADER]: tag,
      },
    },
    {
      ...env,
      TEST_HOOKS: enabled,
      TEST_HOOK_KEY: KEY,
      TEST_DOMAIN: domain,
      RL_ANON: { limit: async () => ({ success: true }) },
    },
  );

async function purge(body = input) {
  const res = await post(body);
  expect(res.status).toBe(200);
  const out = await res.json();
  const parsed = TestPeoplePurgeResultSchema.parse(out);
  expect(out).toEqual(parsed);
  return parsed;
}

async function person(tag: string, age = 1, prefix = PREFIX) {
  const id = await seedUser(`${prefix}${tag}@${domain}`, "member");
  await env.DB.prepare("update users set created_at = ? where id = ?")
    .bind(START - age, id)
    .run();
  return id;
}

async function pages(id: string, count: number) {
  await env.DB.batch(
    Array.from({ length: count }, (_, i) =>
      env.DB.prepare(`insert into artifacts
      (id, owner_id, space_id, title, format, created_at, updated_at, deleted_at)
      values (?1, ?2, ?2, 'p', 'html', 1, 1, ?3)`).bind(
        newId(),
        id,
        i % 2 ? 1 : null,
      ),
    ),
  );
}

const erased = async (id: string) =>
  (await env.DB.prepare("select erased_at from users where id = ?")
    .bind(id)
    .first<number | null>("erased_at")) !== null;
const count = { ...input, limit: 0 };
const complete = { erased: 0, failed: 0, left: 0, cursor: null };

describe("bounded T19 purge", () => {
  it("keeps the personal page reader test-only and counts beyond its limit", async () => {
    const id = await person("reader");
    const hooks = { ...env, TEST_HOOK_KEY: KEY, TEST_DOMAIN: domain };
    await pages(id, 7);
    await expect(
      personalPagesForTestPurge({ ...hooks, TEST_HOOKS: "0" }, id, 1),
    ).rejects.toThrow("Test hooks disabled");
    const rows = await personalPagesForTestPurge(
      { ...hooks, TEST_HOOKS: "1" },
      id,
      1,
    );
    expect(rows).toEqual([{ id: expect.any(String), total: 7 }]);
  });

  it("uses the same exact scope on reads and writes, including the audit tag", async () => {
    const mine = await person("mine");
    const concurrent = await person("other", 20, "t19-a123456-");
    const boundary = await person("new", 0);
    for (const refusal of [
      () => post(input, ""),
      () => post(input, "t19-a123456"),
      () => post(input, RUN, "wrong"),
      () => post(input, RUN, KEY, "0"),
      () => post({ ...input, prefix: RUN }),
    ])
      expect((await refusal()).status).toBe(404);

    expect(await purge(count)).toMatchObject({ left: 1, erased: 0 });
    expect(await erased(mine)).toBe(false);
    expect(await purge()).toEqual({ ...complete, erased: 1 });
    expect(await purge(count)).toEqual(complete);
    expect(await erased(mine)).toBe(true);
    expect(await erased(concurrent)).toBe(false);
    expect(await erased(boundary)).toBe(false);
    const audit = await env.DB.prepare(`select detail from audit_events
      where action = 'test_hook.people_purge' and json_extract(detail, '$.run') = ?
      and json_extract(detail, '$.outcome') = 'ok'`)
      .bind(RUN)
      .all();
    expect(audit.results.length).toBeGreaterThanOrEqual(3);
  });

  it("enforces the two-hour floor even if the sweep supplies a recent cutoff", async () => {
    const expired = await person("old", TEST_PURGE_AGE_MS + 1, "t19-old-");
    const boundary = await person("edge", TEST_PURGE_AGE_MS);
    const concurrent = await person("live", 1, "t19-other-");
    expect(await purge({ ...input, prefix: "t19-" })).toEqual({
      ...complete,
      erased: 1,
    });
    expect(await erased(expired)).toBe(true);
    expect(await erased(boundary)).toBe(false);
    expect(await erased(concurrent)).toBe(false);
  });

  it("checkpoints live and trashed pages, then removal, without advancing the person", async () => {
    const first = await person("heavy", 2);
    const last = await person("last");
    await pages(first, 7);
    const realPurge = artifacts.purgeNow;
    vi.spyOn(artifacts, "purgeNow").mockImplementationOnce(async (...args) => {
      const result = await realPurge(...args);
      now += 13_000;
      return result;
    });
    const checkpoint = {
      erased: 0,
      failed: 0,
      left: 2,
      cursor: { artifacts: 6, removed: false },
    };
    expect(await purge()).toEqual(checkpoint);
    expect(await purge(count)).toEqual(checkpoint);
    // Even if the clock does not tick, a single batch is bounded.
    expect((await purge()).cursor).toEqual({ artifacts: 2, removed: false });
    const remove = members.removeMember;
    vi.spyOn(members, "removeMember").mockImplementationOnce(
      async (...args) => {
        await remove(...args);
        now += 13_000;
      },
    );
    expect((await purge()).cursor).toEqual({ artifacts: 0, removed: true });
    expect(await erased(first)).toBe(false);
    expect(await erased(last)).toBe(false);
    expect(await purge()).toEqual({ ...complete, erased: 2 });
    expect(await erased(first)).toBe(true);
    expect(await erased(last)).toBe(true);
  });

  it("re-reads committed work after a lost response and never counts a person twice", async () => {
    const first = await person("first", 2);
    const last = await person("last");
    const erase = members.eraseMember;
    vi.spyOn(members, "eraseMember").mockImplementationOnce(async (...args) => {
      await erase(...args);
      now += 13_000;
    });
    expect((await purge(count)).left).toBe(2);
    await post(input); // drop the response after the first commit
    expect((await purge(count)).left).toBe(1);
    expect(await erased(first)).toBe(true);
    expect(await erased(last)).toBe(false);
    expect(await purge()).toEqual({ ...complete, erased: 1 });
    expect(await purge()).toEqual(complete);
    const rows = await env.DB.prepare(
      "select target_id from audit_events where action = 'user.erased' and target_id in (?, ?)",
    )
      .bind(first, last)
      .all();
    expect(rows.results).toHaveLength(2);
  });

  it("counts one completion if a retry finishes during removal", async () => {
    const id = await person("overlap");
    const remove = members.removeMember;
    let replay: unknown;
    vi.spyOn(members, "removeMember").mockImplementationOnce(
      async (...args) => {
        await remove(...args);
        replay = await purge();
      },
    );
    expect(await purge()).toEqual(complete);
    expect(replay).toEqual({ ...complete, erased: 1 });
    expect(await erased(id)).toBe(true);
    expect(await purge(count)).toEqual(complete);
  });

  it("does not skip a pending or failed artifact, or log identifiers and raw exceptions", async () => {
    const first = await person("first", 2);
    const last = await person("last");
    await pages(first, 1);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(artifacts, "purgeNow")
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(
        new Error(`Name ${first} ${PREFIX}first@${domain}`),
      );
    const pending = {
      erased: 0,
      failed: 0,
      left: 2,
      cursor: { artifacts: 1, removed: false },
    };
    expect(await purge()).toEqual(pending);
    expect(await purge()).toEqual({ ...pending, failed: 1 });
    expect(await erased(last)).toBe(false);
    const output = JSON.stringify(log.mock.calls);
    expect(output).toContain("people_purge_failed");
    for (const value of [first, domain, PREFIX, "Name"])
      expect(output).not.toContain(value);
    expect(await purge()).toEqual({ ...complete, erased: 2 });
  });

  it("retains a failed post-erase wipe after the address is gone, even if its response was lost", async () => {
    const first = await person("first", 2);
    const last = await person("last");
    const wipe = vi
      .spyOn(bus, "wipeUserBus")
      .mockRejectedValueOnce(new Error("unavailable"));
    expect(await purge()).toMatchObject({ erased: 0, failed: 1, left: 2 });
    expect(await erased(first)).toBe(true);
    expect(await erased(last)).toBe(false);
    expect((await purge(count)).left).toBe(2);
    expect(await purge()).toEqual({ ...complete, erased: 2 });
    expect(wipe.mock.calls.map(([, id]) => id)).toEqual([first, first, last]);
    expect(await purge()).toEqual(complete);
  });
});

// #4446 line 2 (Leo's decision RwPQLa5ivJfmTEBX, "Keep it"): Always-on and a
// pending Always-on approval survive a move between Global and a project; a
// project's Always-on rules load only in that project's sessions; the budget
// is one per session (Global + the project). Real saves, real confirm card answers and real move routes.
import { env } from "cloudflare:workers";
import { type FolderDetail, type Member, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { memoryInstructions } from "../src/mcp/memory-instructions.js";
import {
  createMemoryServer,
  loadPerUserAlwaysOn,
} from "../src/mcp/memory-server.js";
import { mcpHandler, mintMcpCaller } from "../src/mcp/server.js";
import { memoryConsentSummary } from "../src/page-reads/index.js";
import {
  ensureMemoryRoot,
  ensureProjectFolder,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  saveMemory,
} from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  FLAG_OVERRIDES:
    "labs.early_access=true,memory.enabled=true,folders.enabled=true",
} as unknown as Env;
const AGENT = { name: "Scout", version: "1.0" } as never;
const KEY_A = "github.com/acme/alpha";
const KEY_B = "github.com/acme/beta";

async function person(name: string) {
  const { userId, cookie } = await login(`${name}-${tag}@x.com`, "member");
  const user = (await getUser(env, userId)) as Member;
  await ensureMemoryRoot(ON, user.id);
  const a = await ensureProjectFolder(ON, user.id, KEY_A as never);
  const b = await ensureProjectFolder(ON, user.id, KEY_B as never);
  return { user, cookie, a, b };
}

const propose = (
  user: Member,
  title: string,
  extra: { project?: string; body?: string } = {},
) =>
  saveMemory(
    ON,
    user,
    {
      title,
      summary: `${title} summary`,
      body: extra.body ?? `${title} body`,
      alwaysOn: true,
      confirmNew: true,
      ...(extra.project ? { project: extra.project } : {}),
    } as never,
    AGENT,
  );

async function confirm(
  cookie: string,
  saved: Awaited<ReturnType<typeof saveMemory>>,
) {
  const p = saved.alwaysOnProposal;
  return api(
    app,
    R.commentAnswer(saved.id, p?.threadId ?? "", p?.commentId ?? ""),
    cookie,
    {
      method: "POST",
      body: { optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p?.proposalId}` },
    },
    ON,
  );
}

const move = (cookie: string, id: string, folderId: string) =>
  api(app, R.moveArtifactFolder(id), cookie, {
    method: "POST",
    body: { folderId },
  });

const detail = async (cookie: string, folderId: string) =>
  (await (
    await api(app, R.folder(folderId), cookie, {}, ON)
  ).json()) as FolderDetail;

const rootId = async (userId: string) =>
  (await ensureMemoryRoot(ON, userId)).id;

async function alwaysOnRow(id: string) {
  return await env.DB.prepare(
    `select always_on as alwaysOn from memory_meta where artifact_id = ?`,
  )
    .bind(id)
    .first<{ alwaysOn: number }>();
}

async function proposalStatus(id: string) {
  const r = await env.DB.prepare(
    `select status from memory_always_on_proposals where artifact_id = ? order by created_at desc limit 1`,
  )
    .bind(id)
    .first<{ status: string }>();
  return r?.status;
}

const initialize = () =>
  new Request("https://x/memory/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });

/** Runs a real `initialize` through createMemoryServer and returns the session instructions. */
async function sessionInstructions(user: Member, ns?: string) {
  const alwaysOn = await loadPerUserAlwaysOn(
    ON,
    initialize(),
    user,
    undefined,
    undefined,
    ns,
  );
  const res = await mcpHandler(
    ON,
    () =>
      createMemoryServer({
        env: ON,
        user,
        caller: mintMcpCaller(user),
        agent: AGENT,
        credential: { kind: "oauth_grant", grantId: null },
        alwaysOn,
      }),
    "/memory/mcp",
  ).fetch(
    new Request("https://x/memory/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      }),
    }),
  );
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data:"));
  const json = JSON.parse(data ? data.slice(5) : text) as {
    result: { instructions: string };
  };
  return json.result.instructions;
}

const sessionTitles = async (user: Member, ns?: string) =>
  (
    await loadPerUserAlwaysOn(ON, initialize(), user, undefined, undefined, ns)
  ).map((i) => ({ title: i.title, project: i.project }));

describe("#4446 move keeps Always-on and pending approval", () => {
  it("a Global memory with a pending proposal moved into a project keeps it pending; items show alwaysOnPending; approving works there", async () => {
    const { user, cookie, a } = await person("p1");
    const saved = await propose(user, `pend-${tag}`);
    expect(await proposalStatus(saved.id)).toBe("pending");

    const res = await move(cookie, saved.id, a.folderId);
    expect(res.status).toBe(200);

    expect(await proposalStatus(saved.id)).toBe("pending");
    const proj = await detail(cookie, a.folderId);
    expect(proj.memory?.items?.[saved.id]).toMatchObject({
      alwaysOnPending: true,
    });
    // The root's meta carries the project's pending count (rail count, no extra query).
    const root = await detail(cookie, await rootId(user.id));
    expect(root.memory?.subfolders?.[a.folderId]?.alwaysOnPendingCount).toBe(1);

    const ok = await confirm(cookie, saved);
    expect(ok.status).toBe(200);
    expect((await alwaysOnRow(saved.id))?.alwaysOn).toBe(1);
    const after = await detail(cookie, a.folderId);
    expect(after.memory?.items?.[saved.id]).toMatchObject({ alwaysOn: true });
    expect(after.memory?.alwaysOnCount).toBe(1);
    expect(after.memory?.alwaysOnChars).toBeGreaterThan(0);
  });

  it("an Always-on memory keeps always_on moving Global -> project -> other project -> Global", async () => {
    const { user, cookie, a, b } = await person("p2");
    const saved = await propose(user, `keep-${tag}`);
    expect((await confirm(cookie, saved)).status).toBe(200);
    expect((await alwaysOnRow(saved.id))?.alwaysOn).toBe(1);

    for (const dest of [a.folderId, b.folderId, await rootId(user.id)]) {
      expect((await move(cookie, saved.id, dest)).status).toBe(200);
      expect((await alwaysOnRow(saved.id))?.alwaysOn).toBe(1);
      const d = await detail(cookie, dest);
      expect(d.memory?.items?.[saved.id]).toMatchObject({ alwaysOn: true });
    }
  });
});

describe("#4446 a project's Always-on loads only in that project's sessions", () => {
  it("Global always loads; a project's rule loads for its own key only", async () => {
    const { user, cookie } = await person("p3");
    const g = await propose(user, `glob-${tag}`);
    expect((await confirm(cookie, g)).status).toBe(200);
    const pa = await propose(user, `alpha-${tag}`, { project: KEY_A });
    expect((await confirm(cookie, pa)).status).toBe(200);
    const pb = await propose(user, `beta-${tag}`, { project: KEY_B });
    expect((await confirm(cookie, pb)).status).toBe(200);

    expect(await sessionTitles(user)).toEqual([
      { title: `glob-${tag}`, project: undefined },
    ]);
    expect(await sessionTitles(user, KEY_A)).toEqual([
      { title: `glob-${tag}`, project: undefined },
      { title: `alpha-${tag}`, project: KEY_A },
    ]);
    expect(await sessionTitles(user, "github.com/acme/unbound")).toEqual([
      { title: `glob-${tag}`, project: undefined },
    ]);
    // The automatic load never guesses by short name (load_memory still does):
    // a bare `beta` namespace loads Global only, not another repo's rules.
    expect((await sessionTitles(user, "beta")).map((i) => i.title)).toEqual([
      `glob-${tag}`,
    ]);
  });

  it("the initialize instructions carry the project block for that project only; a Global session has none", async () => {
    const { user, cookie } = await person("p3b");
    for (const [title, project] of [
      [`ig-${tag}`, undefined],
      [`ia-${tag}`, KEY_A],
      [`ib-${tag}`, KEY_B],
    ] as const) {
      const s = await propose(user, title, project ? { project } : {});
      expect((await confirm(cookie, s)).status).toBe(200);
    }
    const a = await sessionInstructions(user, KEY_A);
    expect(a).toContain(`- ig-${tag}:`);
    expect(a).toContain(`Always-on rules for project ${KEY_A}`);
    expect(a).toContain(`- ia-${tag}:`);
    expect(a).not.toContain(`ib-${tag}`);
    const none = await sessionInstructions(user);
    expect(none).toContain(`- ig-${tag}:`);
    expect(none).not.toContain("Always-on rules for project");
    expect(none).not.toContain(`ia-${tag}`);
    expect(none).not.toContain(`ib-${tag}`);
  });

  it("a pending (unconfirmed) project rule never loads", async () => {
    const { user } = await person("p4");
    await propose(user, `unconf-${tag}`, { project: KEY_A });
    expect(await sessionTitles(user, KEY_A)).toEqual([]);
  });
});

const BODY = "x".repeat(15_000);
const line = (i: { title: string; body: string }) =>
  `- ${i.title}: ${i.body}`.length;
const sumLines = (xs: readonly { title: string; body: string }[]) =>
  xs.reduce((n, i, idx) => n + line(i) + (idx > 0 ? 1 : 0), 0);

/** Proposes and confirms `n` ~15k Always-on rules in a scope (Global when `project` is omitted). */
async function fill(
  user: Member,
  cookie: string,
  prefix: string,
  n: number,
  project?: string,
) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const s = await propose(user, `${prefix}${i}-${tag}`, {
      body: BODY,
      ...(project ? { project } : {}),
    });
    expect((await confirm(cookie, s)).status).toBe(200);
    ids.push(s.id);
  }
  return ids;
}

describe("#4446 ONE Always-on budget per session (Global + the project)", () => {
  it("a session never loads more than the limit in total; Global loads first, the project fits beside it", async () => {
    const { user, cookie } = await person("p5");
    await fill(user, cookie, "g", 3); // ~45k Global
    await fill(user, cookie, "a", 3, KEY_A); // ~45k project: 90k together fits
    const loaded = await loadPerUserAlwaysOn(
      ON,
      initialize(),
      user,
      undefined,
      undefined,
      KEY_A,
    );
    expect(loaded.filter((i) => i.project === undefined)).toHaveLength(3);
    expect(loaded.filter((i) => i.project === KEY_A)).toHaveLength(3);
    expect(sumLines(loaded)).toBeLessThanOrEqual(100_000);
    // Another 15k project rule would make Global + project 105k: refused up front.
    await expect(
      propose(user, `more-${tag}`, { project: KEY_A, body: BODY }),
    ).rejects.toMatchObject({ code: "memory_full" });
  });

  it("confirming a project proposal near the combined limit is refused with memory_full (nothing is demoted)", async () => {
    const { user, cookie } = await person("p6");
    // Proposed while there was room, so the card is open when Global fills up.
    const pend = await propose(user, `pp-${tag}`, {
      project: KEY_A,
      body: BODY,
    });
    const globals = await fill(user, cookie, "gg", 6); // ~90k Global
    const res = await confirm(cookie, pend);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await res.json())).toContain("memory_full");
    expect((await alwaysOnRow(pend.id))?.alwaysOn ?? 0).toBe(0);
    for (const id of globals) expect((await alwaysOnRow(id))?.alwaysOn).toBe(1);
  });

  it("confirming a Global proposal is blocked by the largest project (Global + largest project <= limit)", async () => {
    const { user, cookie } = await person("p6b");
    const pend = await propose(user, `gp-${tag}`, { body: BODY });
    await fill(user, cookie, "big", 6, KEY_A); // ~90k in the largest project
    await fill(user, cookie, "small", 1, KEY_B);
    const res = await confirm(cookie, pend);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await res.json())).toContain("memory_full");
    expect((await alwaysOnRow(pend.id))?.alwaysOn ?? 0).toBe(0);
  });

  it("a seventh Global rule is still refused by the limit", async () => {
    const { user, cookie } = await person("p6c");
    await fill(user, cookie, "f", 6);
    await expect(
      propose(user, `over-${tag}`, { body: BODY }),
    ).rejects.toMatchObject({ code: "memory_full" });
  });
});

describe("#4446 a move never overfills the session budget", () => {
  it("moving a 15k Always-on rule into a project that fits alone but not beside Global is refused; the rule stays put and still loads", async () => {
    const { user, cookie, a } = await person("p7");
    await fill(user, cookie, "g", 2); // ~30k Global
    await fill(user, cookie, "a", 4, KEY_A); // ~60k project: 90k with Global
    const [mv] = await fill(user, cookie, "mv", 1, KEY_B); // 15k in project B
    // Alone, A + mv is ~75k; beside Global's ~30k it is ~105k.
    const refused = await move(cookie, mv as string, a.folderId);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await refused.json())).toContain("memory_full");
    expect((await alwaysOnRow(mv as string))?.alwaysOn).toBe(1);
    expect((await sessionTitles(user, KEY_B)).map((i) => i.title)).toContain(
      `mv0-${tag}`,
    );
  });

  it("a move into Global is refused when Global + the largest project would pass the limit", async () => {
    const { user, cookie } = await person("p7b");
    await fill(user, cookie, "g", 3); // ~45k Global
    await fill(user, cookie, "a", 3, KEY_A); // ~45k project A
    const [mv] = await fill(user, cookie, "mv", 1, KEY_B);
    // Global 45k + largest project 45k + 15k = 105k.
    const refused = await move(cookie, mv as string, await rootId(user.id));
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await refused.json())).toContain("memory_full");
    expect((await alwaysOnRow(mv as string))?.alwaysOn).toBe(1);
  });

  it("a pending (not yet Always-on) rule moves into a full project freely; approval is where the budget is checked", async () => {
    const { user, cookie, a } = await person("p8");
    const pend = await propose(user, `pend-${tag}`, { body: BODY });
    await fill(user, cookie, "pg", 6, KEY_A);
    expect((await move(cookie, pend.id, a.folderId)).status).toBe(200);
    expect(await proposalStatus(pend.id)).toBe("pending");
    expect((await confirm(cookie, pend)).status).toBeGreaterThanOrEqual(400);
  });
});

describe("#4446 the proposal card snapshot is the session budget", () => {
  it("a project proposal's currentAlwaysOnChars counts Global's Always-on beside that project", async () => {
    const { user, cookie } = await person("p9");
    await fill(user, cookie, "sg", 2); // ~30k Global
    const p = await propose(user, `sp-${tag}`, { project: KEY_A, body: BODY });
    const thread = (await (
      await api(app, R.comments(p.id), cookie, {}, ON)
    ).json()) as {
      threads: {
        comments: {
          ask?: { memoryProposal?: { currentAlwaysOnChars: number } };
        }[];
      }[];
    };
    const snap = thread.threads
      .flatMap((t) => t.comments)
      .find((c) => c.ask?.memoryProposal)?.ask?.memoryProposal;
    expect(snap?.currentAlwaysOnChars).toBeGreaterThanOrEqual(30_000);
    expect(snap?.currentAlwaysOnChars).toBeLessThan(30_100);
  });

  it("the project folder meter measures Global + that project; Global's meter adds the largest project", async () => {
    const { user, cookie, a } = await person("p9b");
    await fill(user, cookie, "mg", 2);
    await fill(user, cookie, "ma", 1, KEY_A);
    const proj = await detail(cookie, a.folderId);
    expect(proj.memory?.alwaysOnCount).toBe(1);
    expect(proj.memory?.alwaysOnOtherChars).toBeGreaterThanOrEqual(30_000);
    expect(proj.memory?.alwaysOnChars).toBeGreaterThanOrEqual(45_000);
    const root = await detail(cookie, await rootId(user.id));
    expect(root.memory?.alwaysOnCount).toBe(2);
    expect(root.memory?.alwaysOnOtherChars).toBeGreaterThanOrEqual(15_000);
    expect(root.memory?.alwaysOnChars).toBe(proj.memory?.alwaysOnChars);
    // The limit panel and the consent reach report the same real per-session
    // maximum (Global + largest project), not Global alone (#4479).
    const summary = await memoryConsentSummary(ON, user.id);
    expect(summary.sessionAlwaysOnChars).toBe(root.memory?.alwaysOnChars);
    expect(summary.sessionAlwaysOnCount).toBe(3);
    expect(summary.alwaysOnChars).toBeLessThan(
      summary.sessionAlwaysOnChars ?? 0,
    );
  });
});

describe("#4446 session instructions text", () => {
  const item = (title: string) => ({ title, body: "b", createdAt: 1 });
  it("adds the project block only when the session has project rules; Global + project share one cap", () => {
    expect(memoryInstructions({ alwaysOn: [item("g")] })).not.toContain(
      "Always-on rules for project",
    );
    const text = memoryInstructions({
      alwaysOn: [item("g")],
      project: { key: KEY_A, alwaysOn: [item("p")] },
    });
    expect(text).toContain("- g: b");
    expect(text).toContain(`Always-on rules for project ${KEY_A}`);
    expect(text).toContain("- p: b");
    // "- g: b" is 6 chars, "- p: b" is 6, plus one newline between: 13 in all.
    const both = {
      alwaysOn: [item("g")],
      project: { key: KEY_A, alwaysOn: [item("p")] },
    };
    expect(() => memoryInstructions({ ...both, maxChars: 13 })).not.toThrow();
    expect(() => memoryInstructions({ ...both, maxChars: 12 })).toThrow();
  });
});

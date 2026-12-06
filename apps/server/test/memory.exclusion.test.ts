import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import {
  ListQuerySchema,
  type Member,
  newId,
  R,
  SearchQuerySchema,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { list, publish, softDelete } from "../src/services/artifacts.js";
import {
  createSealedFolder,
  createSealedPage,
} from "../src/services/folders.js";
import { search } from "../src/services/search.js";
import { getUser } from "../src/services/users.js";
import { api, login, runIndex } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

// #1218: agents and tokens never list or search memory items; the signed-in
// browser (the dashboard) still does. Non-owner exclusion stays pinned by
// folders.sealed-readers.test.ts.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase().replace(/\d/g, "z");
const word = `memexcl${tag}`;
const AGENT = `memagent${tag}`;
const memTitle = `Memory note ${word}`;

let cookie: string;
let token: string;
let member: Member;
let userId: string;
let client: Client;
let memId: string;
let normalId: string;
let trashedMemId: string;

beforeAll(async () => {
  const l = await login(`mx-${tag}@x.com`);
  cookie = l.cookie;
  userId = l.userId;
  member = (await getUser(E, userId)) as Member;
  token = (await createPat(env, userId, "mx")).token;
  client = await connect(token);
  const root = await createSealedFolder(E, userId, null, "Memory");
  const proj = await createSealedFolder(E, userId, root.id, "proj");
  const mem = await createSealedPage(E, member, proj.id, {
    title: memTitle,
    format: "markdown",
    content: `${word} remember saffron`,
    comments: "everyone",
  } as never);
  memId = mem.id;
  const normal = await publish(
    E,
    member,
    {
      title: `Normal ${word}`,
      format: "markdown",
      content: word,
      visibility: "private",
    } as never,
    null,
  );
  normalId = normal.id;
  const tm = await createSealedPage(E, member, proj.id, {
    title: `Trashed memory ${word}`,
    format: "markdown",
    content: `${word} forgotten`,
    comments: "everyone",
  } as never);
  trashedMemId = tm.id;
  await softDelete(E, member, trashedMemId);
  // Last published by a named agent, so the agent-scan path reaches it.
  await env.DB.prepare(
    "update versions set agent_name=?, agent_via='g:memtest' where artifact_id=?",
  )
    .bind(AGENT, memId)
    .run();
  await env.DB.prepare(
    "update versions set agent_name=?, agent_via='g:memtest' where artifact_id=?",
  )
    .bind(AGENT, normalId)
    .run();
  await runIndex(memId);
  await runIndex(normalId);
  // A word typed on the memory page in the browser.
  const c = await api(app, R.comments(memId), cookie, {
    method: "POST",
    body: { body: `Typed ${word} paprika`, anchor: { kind: "note" } },
  });
  expect(c.status).toBe(201);
});

afterAll(async () => {
  await close(client);
});

const ids = (r: { items: { id: string }[] }) => r.items.map((i) => i.id);
const sc = <T>(r: Awaited<ReturnType<typeof tool>>) => {
  expect(r.isError, textOf(r)).toBeFalsy();
  return r.structuredContent as T;
};

describe("MCP list_artifacts", () => {
  it("never returns the owner's memory page, in any scope, with deleted included", async () => {
    for (const scope of ["mine", "all"] as const) {
      const r = sc<{ items: { id: string }[] }>(
        await tool(client, "list_artifacts", {
          scope,
          includeDeleted: true,
          limit: 100,
        }),
      );
      expect(ids(r)).not.toContain(memId);
      expect(ids(r)).not.toContain(trashedMemId);
      expect(ids(r)).toContain(normalId);
    }
    // Control: the session-side service list does include the trashed one.
    const open = await list(
      E,
      callerOf(member),
      ListQuerySchema.parse({
        scope: "mine",
        includeDeleted: true,
        limit: 100,
      }),
    );
    expect(ids(open)).toContain(trashedMemId);
  });

  it("never returns it on the agent-scan path either", async () => {
    // Control: the service without the flag reaches it through the scan.
    const open = await list(
      E,
      callerOf(member),
      ListQuerySchema.parse({ scope: "all", agent: AGENT, limit: 50 }),
    );
    expect(ids(open)).toContain(memId);
    const r = sc<{ items: { id: string }[] }>(
      await tool(client, "list_artifacts", {
        scope: "all",
        agent: AGENT,
        limit: 50,
      }),
    );
    expect(ids(r)).not.toContain(memId);
    expect(ids(r)).toContain(normalId);
  });
});

describe("MCP search_artifacts", () => {
  it("never returns it for its exact title", async () => {
    const r = sc<{ items: { id: string }[] }>(
      await tool(client, "search_artifacts", { q: memTitle }),
    );
    expect(ids(r)).not.toContain(memId);
    const w = sc<{ items: { id: string }[] }>(
      await tool(client, "search_artifacts", { q: word }),
    );
    expect(ids(w)).not.toContain(memId);
    expect(ids(w)).toContain(normalId);
  });
});

describe("REST", () => {
  it("token list and search exclude it; the session ones still include it", async () => {
    const get = async (auth: string, path: string) => {
      const r = await api(app, path, auth);
      expect(r.status).toBe(200);
      return (await r.json()) as { items: { id: string }[] };
    };
    const listPath = `${R.artifacts}?scope=all&limit=100`;
    const searchPath = `${R.search}?q=${word}&limit=100`;
    expect(ids(await get(token, listPath))).not.toContain(memId);
    expect(ids(await get(token, listPath))).toContain(normalId);
    expect(ids(await get(token, searchPath))).not.toContain(memId);
    expect(ids(await get(token, searchPath))).toContain(normalId);
    expect(ids(await get(cookie, listPath))).toContain(memId);
    expect(ids(await get(cookie, searchPath))).toContain(memId);
  });

  it("the trash list hides a trashed memory page from a token, not from the session", async () => {
    const get = async (auth: string) => {
      const r = await api(app, R.trash, auth);
      expect(r.status).toBe(200);
      return (await r.json()) as { items: { id: string }[] };
    };
    expect(ids(await get(token))).not.toContain(trashedMemId);
    expect(ids(await get(cookie))).toContain(trashedMemId);
  });

  it("the service flag is server-set: the query schema carries no excludeMemory", () => {
    expect(
      ListQuerySchema.parse({ excludeMemory: false } as never),
    ).not.toHaveProperty("excludeMemory");
    expect(
      SearchQuerySchema.safeParse({ q: "x", excludeMemory: false }).success,
    ).toBe(false);
  });
});

describe("service search", () => {
  it("the flag hides the owner's page; without it the owner finds it", async () => {
    const c = callerOf(member);
    const on = await search(E, c, word, undefined, 100, undefined, undefined, {
      excludeMemory: true,
    });
    expect(ids(on)).not.toContain(memId);
    const off = await search(E, c, word, undefined, 100);
    expect(ids(off)).toContain(memId);
  });
});

describe("MCP list_user_decisions", () => {
  it("leaves out words typed on memory pages; the session path (no flag) keeps them", async () => {
    const r = sc<{ entries: unknown[] }>(
      await tool(client, "list_user_decisions", { q: "paprika" }),
    );
    expect(r.entries).toEqual([]);
    // Control: the same query through MCP finds a word typed on a normal page.
    await api(app, R.comments(normalId), cookie, {
      method: "POST",
      body: { body: `Typed ${word} paprika`, anchor: { kind: "note" } },
    });
    const ctl = sc<{ entries: unknown[] }>(
      await tool(client, "list_user_decisions", { q: "paprika" }),
    );
    expect(ctl.entries).toHaveLength(1);
    const { listUserDecisions } = await import("../src/services/user-words.js");
    const open = await listUserDecisions(E, callerOf(member), null, {
      q: "paprika",
    } as never);
    expect(open.entries).toHaveLength(2);
  });
});

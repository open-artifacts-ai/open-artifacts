import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { type Member, newId } from "@oa/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Caller, callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { getDb } from "../src/db/client.js";
import { artifacts, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { spaceOf } from "../src/services/agent-requests.js";
import { getSummary, list, publish } from "../src/services/artifacts.js";
import { search } from "../src/services/search.js";
import { getUser } from "../src/services/users.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";
import { close, connect, E, textOf, tool } from "./mcp-helpers.js";

// #1499 rule 11 (the space name stays private): a page response carries a
// `space` reference only for someone entitled to the space, a personal space
// to its owner and a shared one to someone with a role there. A reader who has
// only a folder row, or only the page's visibility, gets no id, kind or name.
// Asserted on the serialized responses: REST get, list, search and MCP get.

const ON = { ...(env as object), FEATURES: "spaces" } as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
const WORD = `spaceref${tag}`;
const SPACE_NAME = `Secret Room ${tag}`;
const db = () => getDb(env);

type Who = "own" | "folder" | "vis" | "role";
const who = {} as Record<Who, { m: Member; c: Caller; email: string }>;
let shared: string;
const pages: Record<string, string> = {};
const clients: Client[] = [];

async function mkPage(
  space: string,
  folderId: string | null,
  visibility: "private" | "team",
): Promise<string> {
  const { id } = await publish(
    env,
    who.own.m,
    {
      title: `${WORD} ${newId().slice(0, 4)}`,
      format: "markdown",
      content: "x",
    } as never,
    null,
    undefined,
    "create",
  );
  await db()
    .update(artifacts)
    .set({ spaceId: space, folderId, visibility })
    .where(eq(artifacts.id, id));
  return id;
}

beforeAll(async () => {
  for (const w of ["own", "folder", "vis", "role"] as Who[]) {
    const email = `${w}-${tag}@x.com`;
    const l = await login(email, "member");
    const m = (await getUser(env, l.userId)) as Member;
    who[w] = { m, c: callerOf(m), email };
  }
  shared = newId();
  await db().insert(spaces).values({
    id: shared,
    kind: "shared",
    name: SPACE_NAME,
    allMembersRole: null,
    publicLinks: 1,
    createdAt: Date.now(),
  });
  await env.DB.prepare(
    "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'manual', 1)",
  )
    .bind(shared, who.role.m.id)
    .run();
  // Personal space of own: a page in a folder (row reader) and a team page.
  const pf = await insertFolder({
    spaceId: who.own.m.id,
    createdBy: who.own.m.id,
  });
  await insertShareRow({
    resourceId: pf,
    granteeId: who.folder.email,
    role: "viewer",
    createdBy: who.own.m.id,
  });
  pages.personalFolder = await mkPage(who.own.m.id, pf, "private");
  pages.personalTeam = await mkPage(who.own.m.id, null, "team");
  // The shared space: the same two shapes; "role" holds a space role.
  const sf = await insertFolder({ spaceId: shared, createdBy: who.own.m.id });
  await insertShareRow({
    resourceId: sf,
    granteeId: who.folder.email,
    role: "viewer",
    createdBy: who.own.m.id,
  });
  pages.sharedFolder = await mkPage(shared, sf, "private");
  pages.sharedTeam = await mkPage(shared, null, "team");
});
afterAll(async () => {
  for (const c of clients) await close(c);
});

/** Every serialized response that carries the page, for one caller. */
async function responses(w: Who, id: string): Promise<Record<string, string>> {
  const c = who[w].c;
  const out: Record<string, string> = {};
  out.get = JSON.stringify(await getSummary(ON, c, id));
  const l = await list(ON, c, { limit: 100 } as never);
  out.list = JSON.stringify(l.items.filter((i) => i.id === id));
  const s = await search(ON, c, WORD, undefined, 100);
  out.search = JSON.stringify(s.items.filter((i) => i.id === id));
  const pat = (await createPat(env, who[w].m.id, `agent-${w}`)).token;
  const client = await connect(pat, { env: E({ FEATURES: "spaces" }) });
  clients.push(client);
  const got = await tool(client, "get_artifact", { id });
  out.mcp = `${textOf(got)}\n${JSON.stringify(got.structuredContent ?? null)}`;
  return out;
}

describe("a page response names its space only to someone entitled", () => {
  for (const [label, w, page] of [
    ["folder-only reader, personal space", "folder", "personalFolder"],
    ["visibility-only reader, personal space", "vis", "personalTeam"],
    ["folder-only reader, shared space", "folder", "sharedFolder"],
    ["visibility-only reader, shared space", "vis", "sharedTeam"],
  ] as const) {
    it(`${label}: no space id, kind or name in get, list, search or MCP`, async () => {
      const id = pages[page] as string;
      const r = await responses(w, id);
      for (const [surface, body] of Object.entries(r)) {
        // The page itself is served: the reader does see it.
        expect(body, `${surface} serves the page`).toContain(id);
        expect(body, `${surface} has no space`).not.toMatch(/"space"\s*:/);
        expect(body).not.toContain(shared);
        expect(body).not.toContain(SPACE_NAME);
        expect(body).not.toMatch(/"kind"\s*:\s*"(personal|shared)"/);
      }
      // The personal space id is its owner's id: it never appears as a space.
      if (page.startsWith("personal"))
        for (const body of Object.values(r))
          expect(body).not.toContain(`"id":"${who.own.m.id}","kind"`);
    });
  }

  it("the entitled still see it: the personal owner, and a shared-space role holder", async () => {
    const own = await responses("own", pages.personalFolder as string);
    for (const body of Object.values(own))
      expect(body).toMatch(/"kind"\s*:\s*"personal"/);
    const role = await responses("role", pages.sharedTeam as string);
    for (const body of Object.values(role)) {
      expect(body).toContain(SPACE_NAME);
      expect(body).toMatch(/"kind"\s*:\s*"shared"/);
    }
  });
});

describe("the held-request notice names a shared space only to someone with a role in it", () => {
  it("spaceOf: a role holder gets the space; a folder-row or visibility-only receiver gets null", async () => {
    const page = pages.sharedFolder as string;
    expect(await spaceOf(env, who.role.m.id, page)).toEqual({
      id: shared,
      name: SPACE_NAME,
    });
    for (const w of ["folder", "vis", "own"] as const)
      expect(await spaceOf(env, who[w].m.id, page), w).toBeNull();
    // A personal space is never offered, to anyone.
    expect(
      await spaceOf(env, who.own.m.id, pages.personalFolder as string),
    ).toBeNull();
  });
});

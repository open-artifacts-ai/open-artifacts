import { env } from "cloudflare:workers";
import {
  type Member,
  newId,
  PageSchema,
  R,
  type SearchHit,
  SearchHitSchema,
} from "@oa/shared";
import { expect } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { indexLibrary } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login, runIndex } from "./helpers.js";
import { fakeAi, fakeVectorize, withRecall } from "./recall-fakes.js";

/** Shared setup for the Library search suites (#5705). */
export const LIBRARY_ON = "search.semantic_library=true";
const app = createApp();
const Hits = PageSchema(SearchHitSchema);

export type U = { cookie: string; userId: string; member: Member };
export async function person(prefix: string): Promise<U> {
  const l = await login(`${prefix}-${newId()}@example.org`, "member");
  const member = await getUser(env as unknown as Env, l.userId);
  if (!member) throw new Error("no user");
  return { ...l, member };
}

/** An install with the flag on (or `flags`), and its own fake bindings. */
export function library(flags = LIBRARY_ON, over: Partial<Env> = {}) {
  const ai = fakeAi();
  const index = fakeVectorize();
  const e = withRecall(
    {
      ...(env as unknown as Env),
      PLAN: "paid",
      FLAG_OVERRIDES: flags,
      ...over,
    },
    ai,
    index,
  );
  return { ai, index, e, off: { ...e, FLAG_OVERRIDES: "" } as Env };
}

export async function page(
  u: U,
  input: { title: string; content: string; description?: string } & Record<
    string,
    unknown
  >,
): Promise<string> {
  const r = await publish(
    env as unknown as Env,
    u.member,
    { format: "markdown", ...input } as never,
    null,
  );
  await runIndex(r.id);
  return r.id;
}

export async function searchPage(e: Env, u: U, q: string, extra = "") {
  const r = await api(
    app,
    `${R.search}?q=${encodeURIComponent(q)}${extra}`,
    u.cookie,
    undefined,
    e,
  );
  expect(r.status, await r.clone().text()).toBe(200);
  return Hits.parse(await r.json()) as {
    items: SearchHit[];
    nextCursor: string | null;
  };
}
export const ids = (p: { items: { id: string }[] }) => p.items.map((i) => i.id);

/** Every Library vector the page has in the fake index. */
export const vectorsOf = (
  index: ReturnType<typeof fakeVectorize>,
  id: string,
) =>
  [...index.store.entries()]
    .filter(([, v]) => v.metadata.s === "lib" && v.metadata.a === id)
    .map(([key]) => key);

export const stateOf = (id: string) =>
  env.DB.prepare("select * from library_search_state where artifact_id=?")
    .bind(id)
    .first<{
      source_seq: number;
      indexed_seq: number;
      active_id: string | null;
      priority: number;
      attempts: number;
      due_at: number;
    }>();

export const counter = async (key: string) =>
  (
    await env.DB.prepare("select n from counters where key=?")
      .bind(key)
      .first<{ n: number }>()
  )?.n ?? 0;

/** Library state is per install, and the tests of one file share the install. */
export async function resetLibrary() {
  await env.DB.batch(
    [
      "update artifacts set deleted_at=1 where deleted_at is null",
      "delete from library_search_state",
      "delete from library_search_changes",
      "delete from library_search_cursors",
      "delete from user_word_vector_deletes",
      "delete from recall_vectors",
      "delete from settings where key like 'library:%' or key like 'recall:%' or key='user_words_embed_paused_until'",
      "delete from counters where key like 'lib:%' or key like 'recall:%'",
    ].map((q) => env.DB.prepare(q)),
  );
}

export { indexLibrary };

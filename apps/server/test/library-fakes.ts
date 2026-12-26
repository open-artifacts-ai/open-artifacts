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
import {
  clearLocalVectorCacheForTests,
  encodeVector,
} from "../src/services/library-vectors.js";
import { getUser } from "../src/services/users.js";
import { api, login, runIndex } from "./helpers.js";
import {
  embedText,
  fakeAi,
  fakeVectorize,
  withRecall,
} from "./recall-fakes.js";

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

/** Every Library vector ID still on record for the page. */
export const vectorsOf = async (id: string) =>
  (
    await env.DB.prepare(
      "select vector_id from recall_vectors where kind='lib' and artifact_id=? order by vector_id",
    )
      .bind(id)
      .all<{ vector_id: string }>()
  ).results.map((r) => r.vector_id);

/** How many Library vectors the install has on record. */
export const vectorCount = async () =>
  (await env.DB.prepare(
    "select count(*) as n from recall_vectors where kind='lib'",
  ).first<number>("n")) ?? 0;

/**
 * Put indexed pages back as the EmbeddingGemma 2 indexer left them: a 256-d
 * vector in the shared index, its ledger row and its copy next to the state.
 */
export async function toLegacy(
  index: ReturnType<typeof fakeVectorize>,
  ...pages: string[]
) {
  const legacy: string[] = [];
  for (const id of pages) {
    const text = await env.DB.prepare(
      "select title || ' ' || body as text from artifact_search where artifact_id=?",
    )
      .bind(id)
      .first<string>("text");
    const vector = `l:${newId()}`;
    const values = embedText(text ?? "");
    const blob = encodeVector(values, values.length) as ArrayBuffer;
    await index.upsert([{ id: vector, values, metadata: { s: "lib", a: id } }]);
    await env.DB.batch([
      env.DB.prepare(
        "delete from recall_vectors where kind='lib' and artifact_id=?",
      ).bind(id),
      env.DB.prepare(
        "insert into recall_vectors(vector_id,physical_id,artifact_id,user_id,kind) select ?1,?1,id,owner_id,'lib' from artifacts where id=?2",
      ).bind(vector, id),
      env.DB.prepare(
        "update library_search_state set active_id=?1, projection_hash='gemma', vector=?2, vector_model='embeddinggemma-2-256d-v1', vector_dims=256 where artifact_id=?3",
      ).bind(vector, blob, id),
    ]);
    legacy.push(vector);
  }
  index.upserts.length = 0;
  return legacy;
}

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
  clearLocalVectorCacheForTests();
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

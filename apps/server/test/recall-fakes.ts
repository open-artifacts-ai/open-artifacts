import type { Env } from "../src/env.js";
import { BGE_SMALL_EN_ADAPTER } from "../src/services/library-search-adapters.js";
import {
  RECALL_DIMENSIONS,
  RECALL_DOCUMENT_PREFIX,
  RECALL_MODEL,
  RECALL_QUERY_PREFIX,
} from "../src/services/user-word-recall.js";

// Stand-ins for the Workers AI and Vectorize bindings, which cannot run
// locally (Cloudflare lists both as remote only). Inject them per call:
// `connect(token, { env: withRecall(E, fakes) })`, `embedUserWords(withRecall(...))`.

/** Words of one idea share one dimension, so unrelated wording still lands close. */
const CONCEPTS: string[][] = [
  [
    "patch",
    "patching",
    "patches",
    "bandaid",
    "bandaids",
    "band",
    "aid",
    "hack",
    "hacks",
    "workaround",
  ],
  ["saffron", "spice", "spices", "paprika"],
  ["launch", "release", "ship", "shipping"],
  ["layout", "design", "hero"],
  [
    "toggle",
    "flag",
    "flags",
    "enable",
    "enabled",
    "activate",
    "rollout",
    "flip",
    "flipped",
    "switch",
  ],
];
const CONCEPT_OF = new Map<string, number>();
CONCEPTS.forEach((words, i) => {
  for (const w of words) CONCEPT_OF.set(w, i);
});
const PREFIX_WORDS = new Set([
  "task",
  "search",
  "result",
  "query",
  "title",
  "none",
  "text",
]);

function hashDim(word: string): number {
  let h = 0;
  for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CONCEPTS.length + (h % (RECALL_DIMENSIONS - CONCEPTS.length));
}

export function embedText(text: string): number[] {
  const v = new Array<number>(RECALL_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const w of words) {
    if (PREFIX_WORDS.has(w)) continue;
    const concept = CONCEPT_OF.get(w);
    if (concept !== undefined) v[concept] = (v[concept] ?? 0) + 3;
    else v[hashDim(w)] = (v[hashDim(w)] ?? 0) + 0.25;
  }
  return v;
}

export type AiCall = { model: string; input: string[]; dimensions: number };

/** The Library's encoder takes `{ text }` and no size; Memory's takes both. */
const LIBRARY = BGE_SMALL_EN_ADAPTER;

export function fakeAi() {
  const calls: AiCall[] = [];
  const ai = {
    calls,
    /** Throw this from the next and every later call until cleared. */
    failWith: null as Error | null,
    /** Reject any request that holds a text this matches (one bad row). */
    failWhen: null as ((text: string) => boolean) | null,
    /** A call that never settles, for the time budget. */
    hang: false,
    /** The next call parks after recording itself: entered() fires, then it waits for release. */
    holdNext: null as { entered: () => void; release: Promise<void> } | null,
    async run(
      model: string,
      body: { input?: string[]; dimensions?: number; text?: string[] },
    ) {
      const library = model === LIBRARY.model;
      const input = (library ? body.text : body.input) ?? [];
      const dimensions = library
        ? LIBRARY.dimensions
        : (body.dimensions as number);
      calls.push({ model, input, dimensions });
      const hold = ai.holdNext;
      if (hold) {
        ai.holdNext = null;
        hold.entered();
        await hold.release;
      }
      if (ai.failWith) throw ai.failWith;
      if (ai.failWhen && input.some(ai.failWhen))
        throw new Error("input rejected");
      if (ai.hang) return new Promise<never>(() => {});
      if (library)
        // BGE answers with plain arrays. Its query instruction carries no idea.
        return {
          data: input.map((t) => {
            const v = embedText(t.replace(LIBRARY.queryPrefix, ""));
            while (v.length < dimensions) v.push(0);
            return v;
          }),
        };
      if (model !== RECALL_MODEL) throw new Error(`unexpected model ${model}`);
      return {
        data: input.map((t) => ({
          embedding: embedText(t).slice(0, dimensions),
        })),
      };
    },
    /** Every embedded text that was a document (not a query). */
    documents: () =>
      calls.flatMap((c) =>
        c.input.filter((t) =>
          c.model === LIBRARY.model
            ? !t.startsWith(LIBRARY.queryPrefix)
            : t.startsWith(RECALL_DOCUMENT_PREFIX),
        ),
      ),
    queries: () =>
      calls.flatMap((c) =>
        c.input.filter((t) =>
          t.startsWith(
            c.model === LIBRARY.model
              ? LIBRARY.queryPrefix
              : RECALL_QUERY_PREFIX,
          ),
        ),
      ),
  };
  return ai;
}
export type FakeAi = ReturnType<typeof fakeAi>;

type Meta = Record<string, string | number | boolean>;
type Stored = { values: number[]; metadata: Meta; visible: boolean };

const cosine = (a: number[], b: number[]) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  a.forEach((x, i) => {
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  });
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

function matches(meta: Meta, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    const v = meta[k];
    if (cond && typeof cond === "object") {
      const c = cond as Record<string, number | string>;
      return (
        (c.$eq === undefined || v === c.$eq) &&
        (c.$gte === undefined || (v as number) >= (c.$gte as number)) &&
        (c.$lt === undefined || (v as number) < (c.$lt as number))
      );
    }
    return v === cond;
  });
}

export function fakeVectorize() {
  const store = new Map<string, Stored>();
  let processedUpToMutation = "";
  let processedUpToDatetime = new Date(0).toISOString();
  const receipt = () => {
    processedUpToMutation = crypto.randomUUID();
    // The synchronous double has completed every mutation through this
    // clock tick, including distinct IDs accepted in the same millisecond.
    processedUpToDatetime = new Date(Date.now() + 1).toISOString();
    return { mutationId: processedUpToMutation };
  };
  const index = {
    store,
    upserts: [] as { id: string; metadata: Meta }[][],
    deletes: [] as string[][],
    queries: [] as {
      topK?: number;
      returnMetadata?: unknown;
      filter?: Record<string, unknown>;
    }[],
    /** Return every vector whatever the filter says: only D1 keeps other users out. */
    ignoreFilter: false,
    /** New upserts stay invisible to query until reveal(). */
    lag: false,
    failWrites: null as Error | null,
    failQuery: null as Error | null,
    hang: false,
    reveal() {
      for (const s of store.values()) s.visible = true;
    },
    async upsert(vectors: { id: string; values: number[]; metadata?: Meta }[]) {
      if (index.failWrites) throw index.failWrites;
      index.upserts.push(
        vectors.map((v) => ({ id: v.id, metadata: v.metadata ?? {} })),
      );
      for (const v of vectors)
        store.set(v.id, {
          values: v.values,
          metadata: v.metadata ?? {},
          visible: !index.lag,
        });
      return receipt();
    },
    async getByIds(ids: string[]) {
      if (ids.length > 20) throw new Error("getByIds takes at most 20 ids");
      return ids
        .filter((id) => store.has(id))
        .map((id) => ({
          id,
          values: (store.get(id) as Stored).values,
          metadata: (store.get(id) as Stored).metadata,
        }));
    },
    /** Advance past the settlement margin when a different receipt is latest. */
    settleWrites() {
      processedUpToDatetime = new Date(Date.now() + 120_000).toISOString();
    },
    async describe() {
      return {
        vectorCount: store.size,
        dimensions: 256,
        processedUpToMutation,
        processedUpToDatetime,
      };
    },
    async deleteByIds(ids: string[]) {
      if (ids.length > 100)
        throw new Error(
          `VECTOR_DELETE_ERROR (code = 40007): too many ids in payload; max id count is 100, got ${ids.length}`,
        );
      if (index.failWrites) throw index.failWrites;
      index.deletes.push(ids);
      for (const id of ids) store.delete(id);
      return receipt();
    },
    async query(
      vector: number[],
      opts: {
        topK?: number;
        returnMetadata?: unknown;
        filter?: Record<string, unknown>;
      } = {},
    ) {
      index.queries.push(opts);
      if (index.failQuery) throw index.failQuery;
      if (index.hang) return new Promise<never>(() => {});
      const found = [...store.entries()]
        .filter(([, s]) => s.visible)
        .filter(
          ([, s]) =>
            index.ignoreFilter ||
            !opts.filter ||
            matches(s.metadata, opts.filter),
        )
        .map(([id, s]) => ({ id, score: cosine(vector, s.values) }))
        .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
        .slice(0, opts.topK ?? 10);
      return { matches: found, count: found.length };
    },
  };
  return index;
}
export type FakeIndex = ReturnType<typeof fakeVectorize>;

export function withRecall(
  env: Env,
  ai: FakeAi | null,
  index: FakeIndex | null,
): Env {
  return {
    ...env,
    ...(ai ? { AI: ai } : {}),
    ...(index ? { RECALL_INDEX: index } : {}),
  } as unknown as Env;
}

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import { fakeAi, fakeVectorize } from "../recall-fakes.js";
import { tenant } from "./fixture.js";

it("scopes LIBRARY_BENCH_INDEX per workspace via tenantIndex", async () => {
  const ai = fakeAi();
  const recallIndex = fakeVectorize();
  const benchIndex = fakeVectorize();
  const base = {
    ...env,
    AI: ai,
    RECALL_INDEX: recallIndex,
    LIBRARY_BENCH_INDEX: benchIndex,
  } as unknown as SharedEnv;

  const a = withTenantEnv(base, tenant("ibench00000a"));
  const b = withTenantEnv(base, tenant("ibench00000b"));

  await a.LIBRARY_BENCH_INDEX!.upsert([
    { id: "b:page1", values: [1, 0], metadata: { s: "lib_bge_small" } },
  ]);
  await b.LIBRARY_BENCH_INDEX!.upsert([
    { id: "b:page1", values: [0, 1], metadata: { s: "lib_bge_small" } },
  ]);

  expect([...benchIndex.store.keys()].sort()).toEqual([
    "ibench00000a:b:page1",
    "ibench00000b:b:page1",
  ]);
  const qa = await a.LIBRARY_BENCH_INDEX!.query([1, 0], {
    topK: 10,
    filter: { s: "lib_bge_small" },
  });
  expect(qa.matches.map((m) => m.id)).toEqual(["b:page1"]);
  expect(benchIndex.queries.at(-1)).toMatchObject({
    namespace: "ibench00000a",
    filter: { installId: "ibench00000a", s: "lib_bge_small" },
  });
});

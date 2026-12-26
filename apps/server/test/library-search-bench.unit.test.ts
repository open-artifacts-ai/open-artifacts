import { describe, expect, it } from "vitest";
import {
  LIBRARY_MIN_SCORE,
  LIBRARY_SOURCE,
  LIBRARY_VECTOR_PREFIX,
} from "../src/services/library-search.js";
import {
  adapterSummaryHash,
  analyzeBenchMatrix,
  BENCH_PATHS,
  type BenchTrial,
  BGE_SMALL_EN_ADAPTER,
  blockBootstrapCi,
  diagnoseStarvation,
  EMBEDDING_GEMMA_2_ADAPTER,
  embedWithAdapter,
  LIBRARY_ADAPTER,
  ndcgAtK,
  normalizeFloat32,
  packFloat32Matrix,
  percentile,
  recallAtK,
  sanitizeTimingLog,
  topKExactFloat32,
  unpackFloat32Matrix,
} from "../src/services/library-search-adapters.js";
import {
  RECALL_DIMENSIONS,
  RECALL_DOCUMENT_PREFIX,
  RECALL_MODEL,
  RECALL_QUERY_PREFIX,
} from "../src/services/user-word-recall.js";

describe("encoder adapters and isolation (#5705/#5706)", () => {
  it("keeps Memory constants untouched and separates model generations", async () => {
    expect(EMBEDDING_GEMMA_2_ADAPTER.model).toBe(RECALL_MODEL);
    expect(EMBEDDING_GEMMA_2_ADAPTER.dimensions).toBe(RECALL_DIMENSIONS);
    expect(EMBEDDING_GEMMA_2_ADAPTER.queryPrefix).toBe(RECALL_QUERY_PREFIX);
    expect(EMBEDDING_GEMMA_2_ADAPTER.documentPrefix).toBe(
      RECALL_DOCUMENT_PREFIX,
    );
    expect(EMBEDDING_GEMMA_2_ADAPTER.minScore).toBe(0.76);
    expect(EMBEDDING_GEMMA_2_ADAPTER.source).toBe(LIBRARY_SOURCE);
    expect(EMBEDDING_GEMMA_2_ADAPTER.vectorPrefix).toBe(LIBRARY_VECTOR_PREFIX);

    // Production: BGE Small at the measured floor, no index of its own.
    expect(LIBRARY_ADAPTER).toMatchObject({
      model: "@cf/baai/bge-small-en-v1.5",
      generation: "@cf/baai/bge-small-en-v1.5",
      dimensions: 384,
      minScore: LIBRARY_MIN_SCORE,
      queryPrefix: BGE_SMALL_EN_ADAPTER.queryPrefix,
    });
    expect(LIBRARY_MIN_SCORE).toBe(0.59);

    expect(BGE_SMALL_EN_ADAPTER.model).toBe("@cf/baai/bge-small-en-v1.5");
    expect(BGE_SMALL_EN_ADAPTER.dimensions).toBe(384);
    expect(BGE_SMALL_EN_ADAPTER.minScore).toBeNull();
    expect(BGE_SMALL_EN_ADAPTER.indexBinding).toBe("LIBRARY_BENCH_INDEX");
    expect(BGE_SMALL_EN_ADAPTER.generation).not.toBe(
      EMBEDDING_GEMMA_2_ADAPTER.generation,
    );

    const h1 = await adapterSummaryHash(EMBEDDING_GEMMA_2_ADAPTER, "hello");
    const h2 = await adapterSummaryHash(BGE_SMALL_EN_ADAPTER, "hello");
    expect(h1).not.toBe(h2);
  });

  it("supports both Workers AI response shapes and rejects bad dimensions or NaN", async () => {
    const taskAi = {
      async run() {
        return {
          data: [
            {
              embedding: Array.from({ length: 256 }, (_, i) =>
                i === 0 ? 3 : i === 1 ? 4 : 0,
              ),
            },
          ],
        };
      },
    };
    const [gemma] = await embedWithAdapter(
      { AI: taskAi as never },
      EMBEDDING_GEMMA_2_ADAPTER,
      ["test"],
      "query",
    );
    expect(gemma).toHaveLength(256);
    expect(gemma?.[0]).toBeCloseTo(0.6, 5);
    expect(gemma?.[1]).toBeCloseTo(0.8, 5);

    const bgeAi = {
      async run(_model: string, body: { text?: string[] }) {
        expect(body.text?.[0]).toBe(`${BGE_SMALL_EN_ADAPTER.queryPrefix}test`);
        return {
          data: [Array.from({ length: 384 }, (_, i) => (i === 0 ? 2 : 0))],
        };
      },
    };
    const [bge] = await embedWithAdapter(
      { AI: bgeAi as never },
      BGE_SMALL_EN_ADAPTER,
      ["test"],
      "query",
    );
    expect(bge).toHaveLength(384);
    expect(bge?.[0]).toBeCloseTo(1, 5);

    const badDimAi = {
      async run() {
        return { data: [[1, 2, 3]] };
      },
    };
    await expect(
      embedWithAdapter(
        { AI: badDimAi as never },
        BGE_SMALL_EN_ADAPTER,
        ["test"],
        "query",
      ),
    ).rejects.toThrow("library_bad_embedding");

    expect(() => normalizeFloat32([1, Number.NaN], 2)).toThrow(
      "library_non_finite_embedding",
    );
  });

  it("defines the exact 4-path 2x2 matrix", () => {
    expect(BENCH_PATHS.map((p) => p.id)).toEqual([
      "current_shared",
      "current_local",
      "bge_small_shared",
      "bge_small_local",
    ]);
  });
});

describe("exact float32 matrix scan", () => {
  it("packs/unpacks binary buffers and pre-filters to eligible IDs only", () => {
    const matrix = packFloat32Matrix("gen-v1", 4, [
      { vectorId: "l:a", artifactId: "a", values: [1, 0, 0, 0] },
      { vectorId: "l:b", artifactId: "b", values: [0.9, 0.1, 0, 0] },
      { vectorId: "l:c", artifactId: "c", values: [0, 1, 0, 0] },
      { vectorId: "b:wrong", artifactId: "d", values: [1, 0, 0, 0] },
      { vectorId: "l:zero", artifactId: "z", values: [0, 0, 0, 0] },
    ]);
    const copy = matrix.data.slice().buffer;
    const unpacked = unpackFloat32Matrix(
      matrix.generation,
      matrix.dimensions,
      matrix.vectorIds,
      matrix.artifactIds,
      copy,
    );
    const hits = topKExactFloat32(
      unpacked,
      new Set(["b", "c", "d", "z"]), // "a" is NOT eligible
      [1, 0, 0, 0],
      { topK: 10, minScore: 0.5, vectorPrefix: "l:" },
    );
    expect(hits.map((h) => h.artifactId)).toEqual(["b"]);
    expect(hits[0]?.score).toBeGreaterThan(0.99);
  });

  it("breaks score ties deterministically by vectorId", () => {
    const matrix = packFloat32Matrix("gen-v1", 2, [
      { vectorId: "l:2", artifactId: "a2", values: [1, 0] },
      { vectorId: "l:1", artifactId: "a1", values: [1, 0] },
    ]);
    const hits = topKExactFloat32(matrix, new Set(["a1", "a2"]), [1, 0], {
      vectorPrefix: "l:",
    });
    expect(hits.map((h) => h.vectorId)).toEqual(["l:1", "l:2"]);
  });

  it("computes exact cosine on unnormalized unpacked buffers and rejects invalid dimensions", () => {
    const raw = new Float32Array([10, 0, 0.9, 0.1]);
    const unpacked = unpackFloat32Matrix(
      "gen-raw",
      2,
      ["l:huge", "l:small"],
      ["huge", "small"],
      raw.buffer,
    );
    const hits = topKExactFloat32(
      unpacked,
      new Set(["huge", "small"]),
      [1, 0],
      { vectorPrefix: "l:" },
    );
    expect(hits[0]?.artifactId).toBe("huge");
    expect(hits[0]?.score).toBeCloseTo(1, 5);
    expect(hits[1]?.score).toBeCloseTo(0.9 / Math.hypot(0.9, 0.1), 5);

    for (const badDim of [0, -2, 1.5, Number.NaN]) {
      expect(() =>
        unpackFloat32Matrix("gen-bad", badDim, [], [], new ArrayBuffer(0)),
      ).toThrow("library_bad_matrix_dim");
    }
  });
});

describe("privacy-safe timing log sanitizer", () => {
  it("keeps per-stage ms timings and strips raw matched IDs and candidate counts", () => {
    const log = sanitizeTimingLog({
      outcome: "timeout",
      stage: "embed",
      interrupted: true,
      elapsedLowerBoundMs: 340,
      reserveMs: 10,
      embedMs: 340,
      lookupMs: 0,
      resolveMs: 0,
      candidatesMs: 115,
      totalMs: 350,
      rawMatchedIds: ["l:secret-id"],
      filteredOutCount: 7,
    });
    expect(log).toEqual({
      outcome: "timeout",
      stage: "embed",
      totalMs: 350,
      interrupted: true,
      reserveMs: 10,
      embedMs: 340,
      queryMs: 0,
      resolveMs: 0,
      candidatesMs: 115,
    });
    expect(Object.keys(log).sort()).toEqual([
      "candidatesMs",
      "embedMs",
      "interrupted",
      "outcome",
      "queryMs",
      "reserveMs",
      "resolveMs",
      "stage",
      "totalMs",
    ]);

    // Clamps non-finite and negative durations safely to 0.
    expect(
      sanitizeTimingLog({
        outcome: "error",
        stage: "query",
        interrupted: false,
        elapsedLowerBoundMs: null,
        reserveMs: Number.NaN,
        embedMs: Number.POSITIVE_INFINITY,
        lookupMs: -5,
        resolveMs: Number.NEGATIVE_INFINITY,
        candidatesMs: Number.NaN,
        totalMs: Number.NaN,
        rawMatchedIds: [],
        filteredOutCount: 0,
      }),
    ).toEqual({
      outcome: "error",
      stage: "query",
      totalMs: 0,
      interrupted: false,
      reserveMs: 0,
      embedMs: 0,
      queryMs: 0,
      resolveMs: 0,
      candidatesMs: 0,
    });
  });
});

describe("metrics and 2x2 matrix analysis", () => {
  it("computes recall@k, nDCG@k, percentile, and deterministic bootstrap CI", () => {
    expect(recallAtK(["a", "b", "c"], ["b", "d"], 2)).toBeCloseTo(0.5);
    expect(ndcgAtK(["b", "a"], ["b"], 10)).toBeCloseTo(1.0);
    expect(ndcgAtK(["a", "b"], ["b"], 10)).toBeCloseTo(1 / Math.log2(3));
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    const ci1 = blockBootstrapCi([1, 2, 3, 4], { seed: 42, blockSize: 2 });
    const ci2 = blockBootstrapCi([1, 2, 3, 4], { seed: 42, blockSize: 2 });
    expect(ci1).toEqual(ci2);
    expect(ci1.low).toBeLessThanOrEqual(ci1.mean);
    expect(ci1.high).toBeGreaterThanOrEqual(ci1.mean);
  });

  it("penalizes fallbacks in delivered quality and computes factorial interaction", () => {
    const mk = (
      queryId: string,
      pathId: BenchTrial["pathId"],
      totalMs: number,
      returnedIds: string[],
      fallback: boolean,
    ): BenchTrial => ({
      queryId,
      pathId,
      visibilityTier: "sparse_10pct",
      language: "en",
      queryType: "paraphrase",
      relevantIds: ["target"],
      returnedIds,
      timing: {
        pathId,
        encoderId: pathId.startsWith("bge") ? "bge_small" : "current",
        backend: pathId.endsWith("local") ? "local" : "shared",
        generation: "g",
        queryCacheEnabled: false,
        outcome: fallback ? "timeout" : "ok",
        stage: fallback ? "embed" : "resolve",
        fallback,
        interrupted: fallback,
        elapsedLowerBoundMs: fallback ? 350 : null,
        reserveMs: 10,
        embedMs: fallback ? 340 : 50,
        lookupMs: 10,
        resolveMs: 5,
        fusionMs: 1,
        decorateMs: 0,
        aclRecheckMs: 2,
        totalMs,
      },
    });
    const trials: BenchTrial[] = [
      mk("q1", "current_shared", 360, ["target"], true), // fallback -> 0 delivered!
      mk("q1", "current_local", 310, ["target"], false),
      mk("q1", "bge_small_shared", 140, ["target"], false),
      mk("q1", "bge_small_local", 110, ["target"], false),
    ];
    const report = analyzeBenchMatrix(trials, { seed: 9 });
    expect(report.queryCacheEnabled).toBe(false);
    expect(report.paths.current_shared.delivered.recall10).toBe(0);
    expect(report.paths.current_shared.uncensored.n).toBe(0);
    expect(report.paths.bge_small_local.delivered.recall10).toBe(1);
    expect(report.paired.currentLocalVsShared.totalMs.mean).toBe(-50);
    expect(report.paired.bgeLocalVsShared.totalMs.mean).toBe(-30);
    expect(report.paired.bgeVsCurrentShared.totalMs.mean).toBe(-220);
    expect(report.paired.combinedVsBaseline.totalMs.mean).toBe(-250);
    expect(report.paired.interaction.totalMs.mean).toBe(20);
    expect(
      report.slices.byVisibility.sparse_10pct?.bge_small_local?.trials,
    ).toBe(1);
    expect(report.slices.byLanguage.en?.current_shared?.timeoutRate).toBe(1);
  });

  it("diagnoses missed neighbors vs ACL candidate starvation", () => {
    const d = diagnoseStarvation(["a", "b", "c"], ["a", "x"], ["a", "b"], 85);
    expect(d).toEqual({
      missedNeighbors: 1, // "b" is relevant & in exact eligible, missing from shared
      filteredByAcl: 85,
      visibleCandidates: 2,
    });
  });
});

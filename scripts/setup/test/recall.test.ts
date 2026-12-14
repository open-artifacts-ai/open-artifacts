import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { run, STEPS } from "../src/index.ts";
import { recall } from "../src/steps/recall.ts";
import { renderConfig, stripComments } from "../src/steps/resources.ts";
import {
  linkFor,
  manualSteps,
  tokenById,
  VECTORIZE_PERMISSION_KEY,
} from "../src/tokens.ts";
import { ROOT, STATE } from "./fakes.ts";
import { BASE, HOSTS, world } from "./world.ts";

const CONFIG = join(ROOT, "apps/server/wrangler.jsonc");
const TEMPLATE = readFileSync(
  join(import.meta.dirname, "../../../apps/server/wrangler.template.jsonc"),
  "utf8",
);
const INDEX = "open-artifacts-recall-eg2-256";
const VARS = {
  WORKER_NAME: "w",
  APP_HOST: "app.example.com",
  CONTENT_HOST: "a.b.usercontent.example.com",
  OWNER_EMAIL: "o@example.com",
  D1_NAME: "d",
  D1_ID: "id",
  R2_BUCKET: "b",
  KV_ID: "k",
  CF_ACCOUNT_ID: "acc",
  ACCESS_TEAM_DOMAIN: "t",
  ACCESS_CLIENT_ID: "i",
  RECALL_INDEX: INDEX,
};
const parse = (w: { lines: string[] }) => w.lines.map((l) => JSON.parse(l));
const line = (w: { lines: string[] }, step: string) =>
  parse(w).find((j) => j.step === step);
const cfg = (w: { files: Map<string, string> }) =>
  JSON.parse(stripComments(w.files.get(CONFIG) ?? ""));
const META = ["u", "a", "t", "s", "fa", "ga"];
const ALL_META = {
  u: "string",
  a: "string",
  t: "number",
  s: "string",
  fa: "string",
  ga: "string",
};

describe("renderConfig recall", () => {
  it("renders ai and vectorize with the index name when on", () => {
    const c = JSON.parse(
      stripComments(
        renderConfig(TEMPLATE, VARS, true, false, "free", {}, true),
      ),
    );
    expect(c.ai).toEqual({ binding: "AI" });
    expect(c.vectorize).toEqual([
      { binding: "RECALL_INDEX", index_name: INDEX },
    ]);
  });
  it("drops both lines when off", () => {
    const text = renderConfig(TEMPLATE, VARS);
    const c = JSON.parse(stripComments(text));
    expect(c).not.toHaveProperty("ai");
    expect(c).not.toHaveProperty("vectorize");
    expect(text).not.toContain("RECALL_INDEX");
  });
});

describe("recall step", () => {
  it("full setup creates the index and its six metadata indexes, then renders the bindings", async () => {
    const w = world();
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(w.vectorizeOps).toEqual([
      `vectorize create ${INDEX} --dimensions=256 --metric=cosine`,
      `vectorize create-metadata-index ${INDEX} --property-name=u --type=string`,
      `vectorize create-metadata-index ${INDEX} --property-name=a --type=string`,
      `vectorize create-metadata-index ${INDEX} --property-name=t --type=number`,
      `vectorize create-metadata-index ${INDEX} --property-name=s --type=string`,
      `vectorize create-metadata-index ${INDEX} --property-name=fa --type=string`,
      `vectorize create-metadata-index ${INDEX} --property-name=ga --type=string`,
    ]);
    expect(cfg(w).vectorize[0].index_name).toBe(INDEX);
    expect(cfg(w).ai).toEqual({ binding: "AI" });
    expect(JSON.parse(w.files.get(STATE) ?? "").recall).toBe(true);
    // The index exists before the deploy that renders the binding.
    expect(w.ops.indexOf("deploy")).toBeGreaterThan(-1);
  });

  it("finds an existing index and creates only the missing metadata indexes", async () => {
    const w = world({
      vectorize: [{ name: INDEX, meta: { u: "string", a: "string" } }],
    });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(w.vectorizeOps.some((o) => o.startsWith("vectorize create "))).toBe(
      false,
    );
    expect(w.vectorizeOps).toEqual([
      `vectorize create-metadata-index ${INDEX} --property-name=t --type=number`,
      `vectorize create-metadata-index ${INDEX} --property-name=s --type=string`,
      `vectorize create-metadata-index ${INDEX} --property-name=fa --type=string`,
      `vectorize create-metadata-index ${INDEX} --property-name=ga --type=string`,
    ]);
    expect(cfg(w).ai).toBeDefined();
  });

  it("a complete index is only found: nothing is created", async () => {
    const w = world({
      vectorize: [{ name: INDEX, meta: ALL_META }],
    });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(w.vectorizeOps).toEqual([]);
    expect(line(w, "recall")).toMatchObject({ status: "skipped" });
    expect(cfg(w).vectorize).toBeDefined();
  });

  const refuses = async (
    v: {
      dimensions?: number;
      metric?: string;
      meta?: Record<string, string>;
    },
    differs: string,
  ) => {
    const w = world({ vectorize: [{ name: INDEX, meta: ALL_META, ...v }] });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    // Untouched: no create, no metadata index, nothing deleted.
    expect(w.vectorizeOps).toEqual([]);
    const l = line(w, "recall");
    expect(l.status).not.toBe("action_required");
    expect(l.message).toContain(INDEX);
    expect(l.message).toContain(differs);
    expect(l.message).toContain("Delete or rename it, then rerun setup");
    expect(l.message).not.toContain("\n");
    expect(l.message).not.toMatch(/[–—]/);
    const c = cfg(w);
    expect(c).not.toHaveProperty("ai");
    expect(c).not.toHaveProperty("vectorize");
    expect(JSON.parse(w.files.get(STATE) ?? "").recall).toBeUndefined();
    expect(w.vectorize[0]?.dimensions).toBe(v.dimensions ?? 256);
  };

  it("an existing index with other dimensions is left alone and recall stays off", () =>
    refuses({ dimensions: 768 }, "768 dimensions, needs 256"));
  it("an existing index with another metric is left alone and recall stays off", () =>
    refuses({ metric: "euclidean" }, "euclidean metric, needs cosine"));
  it("an existing index with a field of the wrong type is left alone and recall stays off", () =>
    refuses(
      { meta: { ...ALL_META, t: "string" } },
      "field t is string, needs number",
    ));

  it("a compatible existing index is used as is (256, cosine, all types right)", async () => {
    const w = world({ vectorize: [{ name: INDEX, meta: ALL_META }] });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(w.vectorizeOps).toEqual([]);
    expect(cfg(w).vectorize[0].index_name).toBe(INDEX);
  });

  it("--upgrade keeps both bindings when Wrangler capitalizes Vectorize types and metric", async () => {
    const w = world();
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    const index = w.vectorize[0];
    if (!index) throw new Error("expected setup to create the recall index");
    index.metric = "Cosine";
    index.meta = {
      u: "String",
      a: "String",
      t: "Number",
      s: "String",
      fa: "String",
      ga: "String",
    };
    w.vectorizeOps.length = 0;

    const check = vi.fn(recall.check);
    const steps = STEPS.map((step) =>
      step === recall ? { ...step, check } : step,
    );
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT, steps)).toBe(0);
    expect(check).toHaveResolvedWith("done");
    const opts = check.mock.calls[0]?.[1].opts;
    expect(opts?.recallIncompatible).toBeUndefined();
    expect(opts?.recall).toBe(true);
    expect(w.vectorizeOps).toEqual([]);
    expect(cfg(w).ai).toEqual({ binding: "AI" });
    expect(cfg(w).vectorize).toEqual([
      { binding: "RECALL_INDEX", index_name: INDEX },
    ]);
  });

  it("--upgrade leaves an incompatible index alone too", async () => {
    const w = world();
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    const first = w.vectorize[0];
    if (first) first.dimensions = 768;
    w.vectorizeOps.length = 0;
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(w.vectorizeOps).toEqual([]);
    expect(w.vectorize[0]?.dimensions).toBe(768);
  });

  it("--upgrade creates the optional index (the one resource it may create)", async () => {
    const w = world();
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    // An install from before recall: no index, no bindings, no recall in state.
    w.vectorize.length = 0;
    const st = JSON.parse(w.files.get(STATE) ?? "");
    st.recall = undefined;
    w.files.set(STATE, JSON.stringify(st));
    w.vectorizeOps.length = 0;
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(w.vectorizeOps[0]).toContain(`vectorize create ${INDEX}`);
    expect(w.vectorizeOps).toHaveLength(7);
    expect(cfg(w).vectorize[0].index_name).toBe(INDEX);
  });

  it("an 'already exists' answer from create-metadata-index counts as done", async () => {
    const w = world({ metaAlreadyExists: true });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(line(w, "recall").message).not.toContain("recall by meaning is off");
    expect(cfg(w).vectorize[0].index_name).toBe(INDEX);
    expect(JSON.parse(w.files.get(STATE) ?? "").recall).toBe(true);
  });

  it("a token without Vectorize permission keeps recall off and setup continues", async () => {
    const w = world({ vectorizeFails: "Authentication error (10000)" });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    const l = line(w, "recall");
    expect(l.status).not.toBe("action_required");
    expect(l.message).toContain("recall by meaning is off");
    expect(l.message).not.toContain("\n");
    const c = cfg(w);
    expect(c).not.toHaveProperty("ai");
    expect(c).not.toHaveProperty("vectorize");
    expect(w.ops).toContain("deploy");
    expect(JSON.parse(w.files.get(STATE) ?? "").recall).toBeUndefined();
  });

  it("--no-recall never touches Vectorize, is saved, and --upgrade keeps it", async () => {
    const w = world();
    expect(await run([...HOSTS, "--no-recall"], w.deps, ROOT)).toBe(0);
    expect(w.vectorizeOps).toEqual([]);
    expect(cfg(w)).not.toHaveProperty("ai");
    expect(JSON.parse(w.files.get(STATE) ?? "").recall).toBe(false);
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(w.vectorizeOps).toEqual([]);
    expect(cfg(w)).not.toHaveProperty("vectorize");
    expect(await run([...HOSTS, "--recall"], w.deps, ROOT)).toBe(0);
    expect(w.vectorize.map((v) => v.name)).toEqual([INDEX]);
    expect(Object.keys(w.vectorize[0]?.meta ?? {}).sort()).toEqual(
      [...META].sort(),
    );
  });

  it("--recall and --no-recall conflict", async () => {
    const w = world();
    expect(
      await run([...HOSTS, "--recall", "--no-recall"], w.deps, ROOT),
    ).not.toBe(0);
  });
});

describe("deploy guard for the recall bindings", () => {
  const live = [
    { type: "ai", name: "AI" },
    { type: "vectorize", name: "RECALL_INDEX", index_name: INDEX },
  ];
  const liveOther = [
    { type: "ai", name: "AI" },
    { type: "vectorize", name: "RECALL_INDEX", index_name: "my-own-index" },
  ];
  const CI = [...BASE.filter((a) => a !== "--yes"), "--ci", "--solo"];

  it("refuses to drop live AI and RECALL_INDEX when recall cannot be confirmed", async () => {
    const w = world({ vectorizeFails: "denied", workerBindings: live });
    expect(await run(CI, w.deps, ROOT)).toBe(1);
    const l = parse(w).find((j) => j.status === "error");
    expect(l.step).toBe("deploy");
    expect(l.message).toContain("AI and RECALL_INDEX");
    expect(l.message).toContain("--no-recall");
    expect(l.message).not.toContain("does not fit");
    expect(w.ops).not.toContain("deploy");
  });

  it("live bindings and an incompatible index: the deploy goes on without them, and says why", async () => {
    const w = world({
      vectorize: [{ name: INDEX, meta: ALL_META, dimensions: 768 }],
      workerBindings: live,
    });
    expect(await run(CI, w.deps, ROOT)).toBe(0);
    expect(w.ops).toContain("deploy");
    expect(cfg(w)).not.toHaveProperty("ai");
    expect(cfg(w)).not.toHaveProperty("vectorize");
    const all = parse(w)
      .map((j) => j.message ?? "")
      .join("\n");
    expect(all).toContain("recall by meaning is turned off");
    expect(all).toContain("768 dimensions, needs 256");
    expect(all).not.toContain("deploy token needs Vectorize Write to read");
    expect(all).not.toMatch(/[–—]/);
    expect(w.vectorizeOps).toEqual([]);
  });

  it("live bindings on a different compatible index, derived index incompatible: refused, bindings kept", async () => {
    const w = world({
      vectorize: [
        { name: INDEX, meta: ALL_META, dimensions: 768 },
        { name: "my-own-index", meta: ALL_META },
      ],
      workerBindings: liveOther,
    });
    expect(await run(CI, w.deps, ROOT)).toBe(1);
    const l = parse(w).find((j) => j.status === "error");
    expect(l.step).toBe("deploy");
    expect(l.message).toContain("my-own-index");
    expect(l.message).toContain("--no-recall");
    expect(l.message).not.toMatch(/[–—]/);
    expect(w.ops).not.toContain("deploy");
  });

  it("live bindings with no readable index name: refused", async () => {
    const w = world({
      vectorize: [{ name: INDEX, meta: ALL_META, dimensions: 768 }],
      workerBindings: [
        { type: "ai", name: "AI" },
        { type: "vectorize", name: "RECALL_INDEX" },
      ],
    });
    expect(await run(CI, w.deps, ROOT)).toBe(1);
    expect(w.ops).not.toContain("deploy");
  });

  it("an incomplete index read is unconfirmed: live bindings are kept, never called incompatible", async () => {
    const w = world({
      vectorize: [{ name: INDEX, meta: ALL_META, noConfig: true }],
      workerBindings: live,
    });
    expect(await run(CI, w.deps, ROOT)).toBe(1);
    const l = parse(w).find((j) => j.status === "error");
    expect(l.step).toBe("deploy");
    expect(l.message).toContain("could not confirm");
    expect(l.message).not.toContain("does not fit");
    expect(l.message).not.toContain("unknown");
    expect(w.ops).not.toContain("deploy");
  });

  it("--no-recall removes live bindings that point at a different index, by explicit choice", async () => {
    const w = world({
      vectorize: [{ name: "my-own-index", meta: ALL_META }],
      workerBindings: liveOther,
    });
    expect(await run([...CI, "--no-recall"], w.deps, ROOT)).toBe(0);
    expect(w.ops).toContain("deploy");
    expect(cfg(w)).not.toHaveProperty("ai");
  });

  it("live bindings and a compatible index: they are kept", async () => {
    const w = world({
      vectorize: [{ name: INDEX, meta: ALL_META }],
      workerBindings: live,
    });
    expect(await run(CI, w.deps, ROOT)).toBe(0);
    expect(w.ops).toContain("deploy");
    expect(cfg(w).vectorize[0].index_name).toBe(INDEX);
    expect(cfg(w).ai.binding).toBe("AI");
  });

  it("no live bindings and an incompatible index: deploys without them", async () => {
    const w = world({
      vectorize: [{ name: INDEX, meta: ALL_META, metric: "euclidean" }],
    });
    expect(await run(CI, w.deps, ROOT)).toBe(0);
    expect(w.ops).toContain("deploy");
    expect(cfg(w)).not.toHaveProperty("ai");
  });

  it("--no-recall removes them on purpose", async () => {
    const w = world({ vectorizeFails: "denied", workerBindings: live });
    expect(await run([...CI, "--no-recall"], w.deps, ROOT)).toBe(0);
    expect(cfg(w)).not.toHaveProperty("ai");
  });
});

describe("deploy token", () => {
  it("keeps the unverified Vectorize key out of the link and tells the operator to add it by hand", () => {
    const t = tokenById("deploy");
    const url = decodeURIComponent(linkFor(t, { accountId: "acc" }));
    expect(url).not.toContain("vectorize");
    expect(manualSteps(t).join(" ")).toContain("Vectorize Write");
    expect(manualSteps(t).join(" ")).not.toMatch(/[–—]/);
  });
  it("lists Vectorize Write as optional, with no em dash", () => {
    const p = tokenById("deploy").permissions.find(
      (x) => x.key === VECTORIZE_PERMISSION_KEY,
    );
    expect(p).toMatchObject({ type: "edit", required: false });
    expect(`${p?.label}${p?.note}`).not.toMatch(/[–—]/);
  });
});

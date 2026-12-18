import type { State } from "../state.ts";
import type { Ctx, Step } from "../step.ts";
import { names, writeConfig } from "./resources.ts";

/**
 * The index's filter fields, created before any vector is stored (a Vectorize
 * rule). Fixed names shared with the server: u user id, a artifact id, t epoch
 * ms, s source, fa filter agent (the asking agent as members see it), ga guest
 * agent (as guests see it).
 */
export const RECALL_META = [
  ["u", "string"],
  ["a", "string"],
  ["t", "number"],
  ["s", "string"],
  ["fa", "string"],
  ["ga", "string"],
] as const;
/** What the embeddings need: 256 dimensions, cosine distance. */
const DIMENSIONS = 256;
const METRIC = "cosine";

/** Whether this run wants recall: --recall / --no-recall, else saved state (only an opt-out is saved). */
const wanted = (state: State, ctx: Ctx) =>
  ctx.opts.recallFlag ?? state.recall !== false;

type Look = {
  name: string;
  exists: boolean;
  /** Metadata index types by property name. */
  have: Map<string, string>;
  /** Plain reasons an existing index cannot serve recall; empty when compatible. */
  problems: string[];
};

/** The index read came back incomplete: unconfirmed, handled like a failed read. */
class IncompleteRead extends Error {}

/** The index, its config, and its metadata indexes; exists false when there is none. */
async function look(ctx: Ctx): Promise<Look> {
  const name = names(ctx.opts.name).recall;
  // Real wrangler 4.151.1, node_modules/.pnpm/wrangler@4.151.1_*/node_modules/wrangler/wrangler-dist/cli.js:
  // `vectorize list` (src/vectorize/list.ts, ~line 969-1030): printBanner is
  // off with --json and the handler logs JSON.stringify(indexes, null, 2), a
  // bare array of index objects ({ name, config, description, ... }), no banner.
  const list = JSON.parse(
    await ctx.wrangler(["vectorize", "list", "--json"]),
  ) as { name: string }[];
  const have = new Map<string, string>();
  if (!list.some((i) => i.name === name))
    return { name, exists: false, have, problems: [] };
  // `vectorize get <name> --json` (src/vectorize/get.ts, same cli.js line
  // 358673-358720; handler at 358709): printBanner off with --json, logs
  // JSON.stringify(index, null, 2) where index.config is
  // { dimensions: number, metric: string }.
  const index = JSON.parse(
    await ctx.wrangler(["vectorize", "get", name, "--json"]),
  ) as { config?: { dimensions?: number; metric?: string } };
  // `vectorize list-metadata-index <name> --json` (src/vectorize/listMetadataIndex.ts,
  // ~line 1032-1085, same cli.js): printBanner off with --json, logs
  // JSON.stringify(res.metadataIndexes, null, 2): a bare array of
  // { propertyName, indexType }. Without --json it prints a logger.table
  // (propertyName, type), which this step never parses.
  const rows = JSON.parse(
    await ctx.wrangler(["vectorize", "list-metadata-index", name, "--json"]),
  ) as { propertyName: string; indexType: string }[];
  for (const r of rows) have.set(r.propertyName, r.indexType);
  const problems: string[] = [];
  const c = index.config;
  // An incomplete read is unconfirmed, never incompatible: nothing is known to differ.
  if (typeof c?.dimensions !== "number" || typeof c?.metric !== "string")
    throw new IncompleteRead(
      `the index ${name} came back without its dimensions or metric`,
    );
  if (c.dimensions !== DIMENSIONS)
    problems.push(`${c.dimensions} dimensions, needs ${DIMENSIONS}`);
  // Wrangler can return capitalized enum values such as "String" and "Number".
  if (c.metric.toLowerCase() !== METRIC)
    problems.push(`${c.metric} metric, needs ${METRIC}`);
  for (const [p, type] of RECALL_META) {
    const got = have.get(p);
    if (got !== undefined && got.toLowerCase() !== type)
      problems.push(`field ${p} is ${got}, needs ${type}`);
  }
  return { name, exists: true, have, problems };
}

/** The one plain line for an index setup will not use. */
const incompatible = (r: Look) =>
  `recall by meaning is off, search stays keyword-only: the existing index ${r.name} does not fit (${r.problems.join("; ")}). Setup left it untouched. Delete or rename it, then rerun setup.`;

const complete = (r: Look) => RECALL_META.every(([p]) => r.have.has(p));

const oneLine = (e: unknown) =>
  (e as Error).message.split("\n")[0]?.slice(0, 200) ?? "unknown error";

export const recall: Step = {
  name: "recall",
  // Optional: a missing index is never drift, so --check --strict ignores it.
  always: true,
  async check(state, ctx) {
    ctx.opts.recall = false;
    ctx.opts.recallIncompatible = undefined;
    ctx.opts.recallIncompatibleIndex = undefined;
    if (!wanted(state, ctx)) {
      ctx.notes.push("recall off (--no-recall)");
      // Saved so a later --upgrade keeps the opt-out.
      if (!ctx.opts.check) state.recall = false;
      return "done";
    }
    try {
      const r = await look(ctx);
      if (r.problems.length) {
        ctx.opts.recallIncompatible = r.problems.join("; ");
        ctx.opts.recallIncompatibleIndex = r.name;
        ctx.notes.push(incompatible(r));
        return "done";
      }
      if (r.exists && complete(r)) {
        ctx.opts.recall = true;
        // The resources step rendered the config before recall was known.
        if (!ctx.opts.check) writeConfig(state, ctx);
        return "done";
      }
      ctx.notes.push(
        `recall index ${r.name} ${r.exists ? "needs its metadata indexes" : "not created yet"}`,
      );
      return "todo";
    } catch (e) {
      ctx.notes.push(
        `recall by meaning is off, search stays keyword-only: could not read the recall index (${oneLine(e)})`,
      );
      return "done";
    }
  },
  async apply(state, ctx) {
    ctx.opts.recall = false;
    ctx.opts.recallIncompatible = undefined;
    ctx.opts.recallIncompatibleIndex = undefined;
    if (!wanted(state, ctx)) {
      state.recall = false;
      ctx.skipped = true;
      ctx.notes.push("recall off (--no-recall)");
      writeConfig(state, ctx);
      return undefined;
    }
    const n = names(ctx.opts.name).recall;
    try {
      const r = await look(ctx);
      if (r.problems.length) {
        // Never touch an index that cannot hold the embeddings; recall stays off.
        ctx.opts.recallIncompatible = r.problems.join("; ");
        ctx.opts.recallIncompatibleIndex = r.name;
        ctx.notes.push(incompatible(r));
        ctx.skipped = true;
        writeConfig(state, ctx);
        return undefined;
      }
      if (!r.exists)
        await ctx.wrangler([
          "vectorize",
          "create",
          n,
          "--dimensions=256",
          "--metric=cosine",
        ]);
      for (const [prop, type] of RECALL_META)
        if (!r.have.has(prop))
          await ctx
            .wrangler([
              "vectorize",
              "create-metadata-index",
              n,
              `--property-name=${prop}`,
              `--type=${type}`,
            ])
            .catch((e: Error) => {
              // Already created (a rerun, or a listing that lagged): fine.
              if (!/already exists/i.test(e.message)) throw e;
            });
      ctx.opts.recall = true;
      state.recall = true;
      if (r.exists && complete(r)) ctx.skipped = true;
      else ctx.notes.push(`recall index ${n} ready`);
    } catch (e) {
      // Optional: never action_required. Saved state is left alone so the next run retries.
      ctx.opts.recall = false;
      ctx.notes.push(
        `recall by meaning is off, search stays keyword-only: ${oneLine(e)} ${e instanceof IncompleteRead ? "(rerun setup to retry)" : "(the deploy token needs the Vectorize Write permission, added by hand in the dashboard; rerun setup to retry)"}`,
      );
      ctx.skipped = true;
    }
    writeConfig(state, ctx);
    return undefined;
  },
};

import type { State } from "../state.ts";
import type { Ctx, Step } from "../step.ts";
import { names, writeConfig } from "./resources.ts";

/**
 * The index's filter fields, created before any vector is stored (a Vectorize
 * rule). Fixed names shared with the server: u user, a artifact, t time, s source.
 */
export const RECALL_META = [
  ["u", "string"],
  ["a", "string"],
  ["t", "number"],
  ["s", "string"],
] as const;

/** Whether this run wants recall: --recall / --no-recall, else saved state (only an opt-out is saved). */
const wanted = (state: State, ctx: Ctx) =>
  ctx.opts.recallFlag ?? state.recall !== false;

/** The index and which of its metadata indexes exist; undefined index means it does not exist. */
async function look(ctx: Ctx) {
  const name = names(ctx.opts.name).recall;
  // Real wrangler 4.151.1, node_modules/.pnpm/wrangler@4.151.1_*/node_modules/wrangler/wrangler-dist/cli.js:
  // `vectorize list` (src/vectorize/list.ts, ~line 969-1030): printBanner is
  // off with --json and the handler logs JSON.stringify(indexes, null, 2), a
  // bare array of index objects ({ name, config, description, ... }), no banner.
  const list = JSON.parse(
    await ctx.wrangler(["vectorize", "list", "--json"]),
  ) as { name: string }[];
  if (!list.some((i) => i.name === name))
    return { name, exists: false, have: new Set<string>() };
  // `vectorize list-metadata-index <name> --json` (src/vectorize/listMetadataIndex.ts,
  // ~line 1032-1085, same cli.js): printBanner off with --json, logs
  // JSON.stringify(res.metadataIndexes, null, 2): a bare array of
  // { propertyName, indexType }. Without --json it prints a logger.table
  // (propertyName, type), which this step never parses.
  const out = await ctx.wrangler([
    "vectorize",
    "list-metadata-index",
    name,
    "--json",
  ]);
  const rows = JSON.parse(out) as { propertyName: string }[];
  const have = new Set(rows.map((r) => r.propertyName));
  return { name, exists: true, have };
}

const oneLine = (e: unknown) =>
  (e as Error).message.split("\n")[0]?.slice(0, 200) ?? "unknown error";

export const recall: Step = {
  name: "recall",
  // Optional: a missing index is never drift, so --check --strict ignores it.
  always: true,
  async check(state, ctx) {
    ctx.opts.recall = false;
    if (!wanted(state, ctx)) {
      ctx.notes.push("recall off (--no-recall)");
      // Saved so a later --upgrade keeps the opt-out.
      if (!ctx.opts.check) state.recall = false;
      return "done";
    }
    try {
      const r = await look(ctx);
      if (r.exists && RECALL_META.every(([p]) => r.have.has(p))) {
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
      if (r.exists && RECALL_META.every(([p]) => r.have.has(p)))
        ctx.skipped = true;
      else ctx.notes.push(`recall index ${n} ready`);
    } catch (e) {
      // Optional: never action_required. Saved state is left alone so the next run retries.
      ctx.opts.recall = false;
      ctx.notes.push(
        `recall by meaning is off, search stays keyword-only: ${oneLine(e)} (the deploy token needs Vectorize: Edit; rerun setup to retry)`,
      );
      ctx.skipped = true;
    }
    writeConfig(state, ctx);
    return undefined;
  },
};

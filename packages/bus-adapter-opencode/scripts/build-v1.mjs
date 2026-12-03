// Bundles the shared OpenCode v1 / CyberStrike in-process plugin into a single
// standalone ESM file (`oa-bus.js`) with zero external runtime dependencies.
// `OA_BUS_OPENCODE_V1_OUT` lets `bus-cli`'s bundle step write directly into its
// `assets/opencode-v1/oa-bus.js` without racing the adapter's own `dist/`.
import { mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const at = (p) => join(root, p);

const out = process.env.OA_BUS_OPENCODE_V1_OUT
  ? resolve(process.env.OA_BUS_OPENCODE_V1_OUT)
  : at("dist/opencode-v1/oa-bus.js");

if (basename(out) !== "oa-bus.js") {
  throw new Error(`OA_BUS_OPENCODE_V1_OUT must end in "oa-bus.js", got ${out}`);
}

const pkg = JSON.parse(readFileSync(at("package.json"), "utf8"));
const version = process.env.OA_BUS_CLI_VERSION || pkg.version;

mkdirSync(dirname(out), { recursive: true });
await build({
  entryPoints: [at("src/v1-entry.ts")],
  outfile: out,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  mainFields: ["module", "main"],
  define: { __OA_BUS_VERSION__: JSON.stringify(version) },
  legalComments: "none",
  logLevel: "warning",
});

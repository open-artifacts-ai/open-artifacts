// Bundles the CLI and everything it imports into dist/index.js, and copies the
// adapters' assets to assets/, where `new URL("../assets/…", import.meta.url)`
// finds them from dist/ just as it does from each adapter's src/.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { stampPi } from "./stamp.mjs";

const root = join(import.meta.dirname, "..");
const at = (p) => join(root, p);
// OA_BUS_CLI_VERSION stamps a release version on a local build (e2e/codex): the
// package says 0.0.0 until publish-npm sets the tag's. Never when packing,
// so a stray export cannot ship as the published version.
const packing = ["prepack", "prepublishOnly", "prepare"].includes(
  process.env.npm_lifecycle_event ?? "",
);
const version =
  (!packing && process.env.OA_BUS_CLI_VERSION) ||
  JSON.parse(readFileSync(at("package.json"), "utf8")).version;

rmSync(at("dist"), { recursive: true, force: true });
rmSync(at("assets"), { recursive: true, force: true });

await build({
  entryPoints: [at("src/cli.ts")],
  outfile: at("dist/index.js"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  // ESM first: some CommonJS mains are UMD wrappers esbuild cannot follow.
  mainFields: ["module", "main"],
  // CommonJS dependencies require node built-ins.
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __obCreateRequire } from "node:module";',
      "const require = __obCreateRequire(import.meta.url);",
    ].join("\n"),
  },
  // The shared leaf is bundled from source: a clean checkout has no
  // packages/shared/dist, and the release job only runs `pnpm install`.
  alias: {
    "@oa/shared/connector-detection": at(
      "../shared/src/connector-detection.ts",
    ),
    "@oa/shared/harness-skills": at("../shared/src/harness-skills.ts"),
    "@oa/shared/secrets": at("../shared/src/secrets.ts"),
    "@oa/shared/streams": at("../shared/src/streams.ts"),
  },
  define: { __OA_BUS_VERSION__: JSON.stringify(version) },
  // ws's optional native add-ons: required in a try, absent is fine.
  external: ["bufferutil", "utf-8-validate"],
  legalComments: "none",
  logLevel: "warning",
});
// The bin runs straight from a package, not only through npm's link.
chmodSync(at("dist/index.js"), 0o755);

mkdirSync(at("assets"), { recursive: true });
writeFileSync(
  at("assets/oa-bus.ts"),
  stampPi(
    readFileSync(at("../bus-adapter-pi/assets/oa-bus.ts"), "utf8"),
    version,
  ),
);
// The Hermes plugin folder: package files only, no bytecode caches.
cpSync(at("../bus-adapter-hermes/assets/oa_bus"), at("assets/oa_bus"), {
  recursive: true,
  filter: (src) => !src.includes("__pycache__") && !src.endsWith(".pyc"),
});
// The OpenClaw plugin folder: built from its adapter, stamped with the same
// version, straight into our own assets/openclaw. It never touches the adapter's
// dist/, which the adapter's own build (run in parallel by `pnpm -r build`) owns.
execFileSync(
  process.execPath,
  [at("../bus-adapter-openclaw/scripts/build.mjs")],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      OA_BUS_CLI_VERSION: version,
      OA_BUS_OPENCLAW_OUT: at("assets/openclaw"),
    },
  },
);
// The Claude Code output style, unchanged: the installer adds only its marker.
cpSync(
  at("output-style/artifacts-teammate.md"),
  at("assets/output-styles/artifacts-teammate.md"),
);
// agy S2: the oa-bus agy plugin's fixed files; install writes hooks.json beside them.
cpSync(at("agy-plugin"), at("assets/agy-plugin"), {
  recursive: true,
  filter: (src) => !src.endsWith("README.md"),
});
cpSync(
  at("../bus-adapter-opencode/assets/opencode-tui/tui.js"),
  at("assets/opencode-tui/tui.js"),
);
// #3577: shared OpenCode v1 / CyberStrike in-process plugin bundle.
execFileSync(
  process.execPath,
  [at("../bus-adapter-opencode/scripts/build-v1.mjs")],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      OA_BUS_CLI_VERSION: version,
      OA_BUS_OPENCODE_V1_OUT: at("assets/opencode-v1/oa-bus.js"),
    },
  },
);
// #3531: macOS menu-bar helper (AppKit JXA script).
cpSync(at("menubar/menubar.jxa.js"), at("assets/menubar/menubar.jxa.js"));

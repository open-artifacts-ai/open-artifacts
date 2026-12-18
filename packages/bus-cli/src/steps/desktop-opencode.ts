import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { removePlugin, upsertPlugin } from "@oa/bus-adapter-mcp-json";
import { readV1Origins } from "@oa/bus-adapter-opencode";
import { assetRecord, digest } from "./adapter-asset.ts";
import {
  type OpenCodePlugin,
  openCodePaths,
  openCodeV1Origins,
} from "./opencode.ts";

export interface OpenCodeFiles {
  home: string;
  busHome: string;
  assets: string;
  origin: string;
  read: (path: string) => string | null;
  edit: (path: string, update: (raw: string) => string) => void;
}

const files = (deps: OpenCodeFiles) =>
  openCodePaths(join(deps.home, ".config", "opencode"), deps.busHome);

function bundled(deps: OpenCodeFiles, plugin: OpenCodePlugin) {
  const name =
    plugin === "v1" ? "opencode-v1/oa-bus.js" : "opencode-tui/tui.js";
  const text = readFileSync(join(deps.assets, name), "utf8");
  if (!text.trim()) throw new Error("Could not load OpenCode’s bus plugin.");
  return text;
}

// A plugin is shared by every Desktop workspace. Keep a separate digest
// from the CLI so neither a CLI install nor a user's edits become ours.
function pluginFile(deps: OpenCodeFiles, path: string, kind: OpenCodePlugin) {
  const record = join(
    deps.busHome,
    "runtime",
    "desktop",
    `opencode-${kind}.sha256`,
  );
  const before = deps.read(path);
  const hash = before === null ? undefined : digest(before);
  const cli = hash && deps.read(assetRecord(deps.busHome, path)) === hash;
  const receipt = deps.read(record);
  // Desktop versions before #5029 wrote only the TUI asset, without a receipt.
  const owned =
    hash &&
    !cli &&
    (receipt === hash ||
      (kind === "v2" && !receipt && before === bundled(deps, "v2")));
  return {
    conflict: before !== null && !owned,
    prepareInstall() {
      const text = bundled(deps, kind);
      if (before !== null && before !== text && !owned)
        throw new Error(
          "Check OpenCode’s existing bus plugin. Desktop cannot replace it safely.",
        );
      return () => {
        if (before === text) return;
        deps.edit(path, (raw) => {
          if (raw !== (before ?? ""))
            throw new Error(
              "Check OpenCode’s plugin. It changed during setup.",
            );
          return text;
        });
        deps.edit(record, () => digest(text));
      };
    },
    remove() {
      if (!owned || deps.read(path) !== before) return;
      unlinkSync(path);
      if (receipt && deps.read(record) === receipt) unlinkSync(record);
    },
  };
}

/** Check ownership before the MCP edit, then recheck at hook install time. */
export function prepareDesktopOpenCode(
  deps: OpenCodeFiles,
  plugin: OpenCodePlugin | "remove",
) {
  const p = files(deps);
  const v1 = pluginFile(deps, p.opencodeV1Plugin, "v1");
  const tui = pluginFile(deps, p.opencodeTui, "v2");
  const cli = deps.read(p.opencodeCli) ?? "";
  if (plugin === "v2") {
    if (v1.conflict)
      throw new Error(
        "Check OpenCode’s plugins/oa-bus.js before switching to OpenCode 2.",
      );
    const install = tui.prepareInstall();
    const next = upsertPlugin(cli, p.opencodePlugin);
    return () => {
      install();
      deps.edit(p.opencodeCli, (raw) =>
        raw === cli ? next : upsertPlugin(raw, p.opencodePlugin),
      );
      v1.remove();
    };
  }
  const registered = removePlugin(cli, p.opencodePlugin) !== cli;
  if (plugin === "v1" && registered && tui.conflict)
    throw new Error(
      "Check OpenCode’s existing TUI plugin before switching to OpenCode 1.",
    );
  const install = plugin === "v1" ? v1.prepareInstall() : undefined;
  if (plugin === "v1") {
    deps.read(p.opencodeV1Origin);
  }
  return () => {
    if (install) {
      const origins = openCodeV1Origins(deps.busHome, deps.origin);
      if (!origins) throw new Error("Check the OpenCode workspace enrollment.");
      install();
      deps.edit(p.opencodeV1Origin, () => origins);
    } else v1.remove();
    // The approved origin list is shared with CyberStrike, even after the
    // last OpenCode disconnect. Retire only Desktop's own TUI registration.
    if (registered && !tui.conflict)
      deps.edit(p.opencodeCli, (raw) => removePlugin(raw, p.opencodePlugin));
    tui.remove();
  };
}

/** A successful Pages handshake alone cannot prove that the bus will load. */
export function desktopOpenCodeReady(
  deps: OpenCodeFiles,
  plugin: OpenCodePlugin,
  shared: boolean,
) {
  const p = files(deps);
  const cli = deps.read(p.opencodeCli) ?? "";
  if (plugin === "v1")
    return (
      deps.read(p.opencodeV1Plugin) === bundled(deps, "v1") &&
      removePlugin(cli, p.opencodePlugin) === cli &&
      deps.read(p.opencodeV1Origin) !== null &&
      readV1Origins(deps.busHome).includes(deps.origin)
    );
  const tui = deps.read(p.opencodeTui);
  return (
    deps.read(p.opencodeV1Plugin) === null &&
    !!tui &&
    (shared || tui === bundled(deps, "v2")) &&
    upsertPlugin(cli, p.opencodePlugin) === cli
  );
}

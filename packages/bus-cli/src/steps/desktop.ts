// Targeted adapter wiring for a single Desktop toggle. The caller owns the
// atomic MCP file edit (oa_bus and the workspace proxy in one transaction).
// Never run a harness executable, restart a service, scan other apps or
// move an existing workspace's credentials as part of this operation.
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { codexBinFile, codexBinPin } from "@oa/bus-daemon";
import { habitsOff } from "@oa/bus-ipc";
import { digest as hash } from "./adapter-asset.ts";
import {
  agySettingsFile,
  installAgyRule,
  uninstallAgyRule,
} from "./agy-rule.ts";
import {
  AGY_RULES_FILE,
  agyPluginDir,
  agyPluginFiles,
  agyWatchCommand,
  installAgyPlugin,
  uninstallAgyPlugin,
} from "./antigravity.ts";
import {
  installClaudeWaitingHooks,
  uninstallClaudeWaitingHooks,
} from "./claude-hooks.ts";
import {
  codexEntry,
  codexHookCommand,
  codexHooks,
  findCodexBin,
  installCodexHook,
  uninstallCodexHook,
} from "./codex.ts";
import {
  type OpenCodeFiles,
  prepareDesktopOpenCode,
} from "./desktop-opencode.ts";
import { agyServer, claudeServer, openCodeServer } from "./harness-server.ts";
import type { OpenCodePlugin } from "./opencode.ts";
import {
  CODEX_SKILLS_MIN_VERSION,
  codexSkillFile,
  fetchSkillText,
  installSkill,
  skillDir,
  skillFolder,
  writeAtomic,
} from "./skill.ts";

interface Profile {
  home: string;
  busHome: string;
  busBin: string[];
}

export function desktopBusServer(
  client: string,
  { home, busHome, busBin }: Profile,
) {
  switch (client) {
    case "claude-code":
      return claudeServer(busBin, busHome);
    case "codex":
      return {
        ...codexEntry(busBin, home, busHome),
        env: { OA_BUS_HOME: busHome },
      };
    case "antigravity":
      return { ...agyServer(busBin), env: { OA_BUS_HOME: busHome } };
    case "opencode":
      return openCodeServer(busBin, busHome);
    default:
      return undefined;
  }
}

interface DesktopAdapter extends Profile, OpenCodeFiles {
  platform?: NodeJS.Platform;
  openCodePlugin?: OpenCodePlugin;
  // All writes are pinned to this profile, with a session and link check.
  check: (path: string) => void;
  backup: (path: string) => void;
}

const harnessFor = (id: string) =>
  id === "claude-code"
    ? "claude"
    : id === "codex" || id === "opencode" || id === "antigravity"
      ? id
      : undefined;

function skillPath(
  deps: DesktopAdapter,
  h: NonNullable<ReturnType<typeof harnessFor>>,
  folder: string,
) {
  return h === "codex"
    ? codexSkillFile(deps, folder)
    : join(skillDir(deps, h), folder, "SKILL.md");
}
function skillRecord(deps: DesktopAdapter, h: string) {
  return join(
    deps.busHome,
    "runtime",
    "desktop",
    `${h}-${hash(deps.origin)}.json`,
  );
}

// Remember only a skill Desktop itself added. Do not remove a CLI skill or
// edits made by the user, and never run the CLI's all-origins uninstaller.
function removeSkill(
  deps: DesktopAdapter,
  h: NonNullable<ReturnType<typeof harnessFor>>,
) {
  const record = skillRecord(deps, h);
  deps.check(record);
  if (!existsSync(record)) return;
  const { folder, digest } = JSON.parse(readFileSync(record, "utf8"));
  if (
    typeof folder !== "string" ||
    !/^open-artifacts[a-z0-9-]{0,49}$/.test(folder)
  )
    return;
  const path = skillPath(deps, h, folder);
  deps.check(path);
  if (existsSync(path) && hash(readFileSync(path, "utf8")) === digest)
    unlinkSync(path);
  unlinkSync(record);
}

function hooks(client: string, deps: DesktopAdapter, remove: boolean) {
  const { busBin, busHome, home, check, backup } = deps;
  switch (client) {
    case "claude-code": {
      backup(join(home, ".claude", "settings.json"));
      check(join(busHome, "install.json"));
      if (remove) uninstallClaudeWaitingHooks(deps);
      else if (installClaudeWaitingHooks(deps).skipped)
        throw new Error(
          "Check Claude Code’s settings.json before adding the bus hooks.",
        );
      break;
    }
    case "codex": {
      const path = codexHooks(home, {});
      const owner = join(busHome, "codex-hooks", hash(path));
      backup(path);
      check(owner);
      if (remove) uninstallCodexHook(path, owner);
      else {
        const bin = findCodexBin({
          path: process.env.PATH,
          platform: deps.platform,
        });
        if (bin) {
          check(codexBinFile(busHome));
          writeAtomic(codexBinFile(busHome), codexBinPin(bin));
        }
        if (
          !habitsOff(busHome) &&
          installCodexHook(path, codexHookCommand(busBin, home, busHome), owner)
            .status === "skipped"
        )
          throw new Error(
            "Check Codex’s hooks.json before adding the bus hook.",
          );
      }
      break;
    }
    case "antigravity": {
      check(join(agyPluginDir(home), "hooks.json"));
      check(join(agyPluginDir(home), AGY_RULES_FILE));
      backup(agySettingsFile(home));
      const watch = agyWatchCommand(busBin, busHome);
      if (remove) {
        uninstallAgyRule(home, busHome, watch);
        uninstallAgyPlugin(home, busHome);
      } else {
        installAgyPlugin(
          home,
          agyPluginFiles(busBin, busHome, join(deps.assets, "agy-plugin")),
        );
        installAgyRule(home, busHome, watch);
      }
      break;
    }
    case "opencode": {
      const plugin = remove ? "remove" : deps.openCodePlugin;
      if (!plugin) throw new Error("Check the installed OpenCode version.");
      const apply = prepareDesktopOpenCode(deps, plugin);
      apply();
      break;
    }
  }
}

export async function installDesktopAdapter(
  client: string,
  deps: DesktopAdapter,
  shared = false,
) {
  const harness = harnessFor(client);
  if (!harness) return;
  let before: string | undefined;
  const result = await installSkill(
    {
      home: deps.home,
      codexVersion: CODEX_SKILLS_MIN_VERSION,
      fetchSkill: async (url) => {
        const text = await fetchSkillText(
          (input, init) =>
            fetch(input, { ...init, signal: AbortSignal.timeout(5000) }),
          url,
        );
        const folder = skillFolder(text);
        if (!folder) throw new Error("Invalid skill");
        const path = skillPath(deps, harness, folder);
        deps.check(path);
        if (harness === "codex") deps.check(skillDir(deps, "codex"));
        if (existsSync(path)) before = hash(readFileSync(path, "utf8"));
        return text;
      },
    },
    deps.origin,
    [harness],
  );
  const path = result.written[0];
  if (result.failedUrl)
    throw new Error(
      "Could not load this workspace’s skill. Check your connection and retry.",
    );
  if (!path)
    throw new Error(
      "Could not install SKILL.md. Check the app’s skills folder for a conflicting file.",
    );
  deps.check(path);
  const record = skillRecord(deps, harness);
  deps.check(record);
  if (
    !before ||
    (existsSync(record) &&
      JSON.parse(readFileSync(record, "utf8")).digest === before)
  ) {
    const installed = readFileSync(path, "utf8");
    writeAtomic(
      record,
      JSON.stringify({
        folder: skillFolder(installed),
        digest: hash(installed),
      }),
    );
  }
  if (!shared) hooks(client, deps, false);
}

export function removeDesktopAdapter(
  client: string,
  deps: DesktopAdapter,
  removeHooks: boolean,
) {
  const harness = harnessFor(client);
  if (!harness) return;
  removeSkill(deps, harness);
  if (removeHooks) hooks(client, deps, true);
}

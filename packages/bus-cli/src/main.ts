import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openCodeLinkHello } from "@oa/bus-adapter-opencode";
import { markLive } from "@oa/bus-daemon";
import { copyFor, useBusCmd } from "./bus-cmd.ts";
import { add } from "./commands/add.ts";
import { agyCall } from "./commands/agy-call.ts";
import { agyHello } from "./commands/agy-hello.ts";
import { agyTurn } from "./commands/agy-turn.ts";
import { agyWatch } from "./commands/agy-watch.ts";
import { autoUpdate } from "./commands/auto-update.ts";
import { daemon } from "./commands/daemon.ts";
import { doctor } from "./commands/doctor.ts";
import { freehandHello } from "./commands/freehand-hello.ts";
import { global } from "./commands/global.ts";
import { install, loginStep } from "./commands/install.ts";
import { keysCreate } from "./commands/keys.ts";
import { kimiHook } from "./commands/kimi-hook.ts";
import { leads } from "./commands/leads.ts";
import { link } from "./commands/link.ts";
import { logs } from "./commands/logs.ts";
import { mcp } from "./commands/mcp.ts";
import { mcpProof } from "./commands/mcp-proof.ts";
import { menubarCommand } from "./commands/menubar.ts";
import { namespace } from "./commands/namespace.ts";
import { restore } from "./commands/restore.ts";
import { rules } from "./commands/rules.ts";
import { scan } from "./commands/scan.ts";
import { skill } from "./commands/skill.ts";
import { start } from "./commands/start.ts";
import { status } from "./commands/status.ts";
import { stream } from "./commands/stream.ts";
import { uninstall } from "./commands/uninstall.ts";
import { installViaDaemon, update } from "./commands/update.ts";
import { upgrade } from "./commands/upgrade.ts";
import { use } from "./commands/use.ts";
import { waitingHook } from "./commands/waiting-hook.ts";
import { askDaemon, type Ctx, realCtx, say, sayErr } from "./context.ts";
import { type Command, parse } from "./index.ts";

/** Commands that print to a terminal and survive the shim: see `main`. */
const TERMINAL = new Set([
  "login",
  "add",
  "use",
  "skill",
  "status",
  "logs",
  "doctor",
  "global",
  "namespace",
  "link",
  "leads",
  "auto-update",
  "update",
  "upgrade",
  "restore",
  "start",
  "stream",
  "keys",
  "scan",
  "version",
  "help",
]);

/**
 * `oa-bus <argv>`. Resolves the exit code, or undefined when the command
 * keeps running on its own (`mcp`).
 */
export async function main(
  argv: string[],
  makeCtx: (noColor: boolean) => Ctx = realCtx,
): Promise<number | undefined> {
  let cmd: Command;
  try {
    cmd = parse(argv);
  } catch (e) {
    const ctx = makeCtx(argv.includes("--no-color"));
    sayErr(ctx, ctx.copy.usage(e instanceof Error ? e.message : String(e)));
    return 2;
  }
  const ctx = makeCtx(cmd.noColor);
  if (cmd.home) ctx.home = resolve(cmd.home);
  const isTerminal =
    TERMINAL.has(cmd.cmd) || (cmd.cmd === "menubar" && cmd.sub !== "run");
  // A long-running process says which version folder it runs from (#2552).
  if (
    !isTerminal &&
    cmd.cmd !== "install" &&
    cmd.cmd !== "uninstall" &&
    cmd.cmd !== "rules" &&
    cmd.cmd !== "waiting-hook" &&
    cmd.cmd !== "hook"
  )
    markLive(fileURLToPath(import.meta.url), ctx.home);
  // A moved home no harness config points at gets `login --home` hints (#2425).
  // SessionStart prints only hook JSON. In a moved home copyFor would scan
  // all installed adapters before the hook's timeout even starts.
  if (cmd.cmd !== "rules" && cmd.cmd !== "hook") ctx.copy = copyFor(ctx);
  // Only commands whose text goes to a person's terminal print oa-bus. The
  // daemon writes daemon.log, and mcp, mcp-proxy and mcp-proof write to an
  // agent's MCP stderr, so they keep npx. An install prints npx until its shim
  // step has run; uninstall removes the shim, so it prints npx too. Usage
  // errors keep npx.
  if (cmd.cmd === "install" ? cmd.check || cmd.habits : isTerminal)
    useBusCmd(ctx);
  try {
    return await dispatch(cmd, ctx);
  } catch (e) {
    sayErr(ctx, ctx.copy.failed(e instanceof Error ? e.message : String(e)));
    return 1;
  }
}

async function dispatch(cmd: Command, ctx: Ctx): Promise<number | undefined> {
  switch (cmd.cmd) {
    case "install":
      return install(
        {
          hub: cmd.hub,
          noOpen: cmd.noOpen,
          check: cmd.check,
          noService: cmd.noService,
          alongside: cmd.alongside,
          habits: cmd.habits,
          ...(cmd.menubar !== undefined ? { menubar: cmd.menubar } : {}),
          ...(cmd.ssh ? { ssh: cmd.ssh } : {}),
          ...(cmd.t3codeOauth ? { t3codeOauth: true } : {}),
          json: cmd.json,
        },
        ctx,
      );
    case "login": {
      say(ctx, ctx.copy.header(ctx.version), "");
      const ok = await loginStep(ctx, {
        hub: cmd.hub,
        noOpen: cmd.noOpen,
        force: true,
      });
      if (!ok) return 1;
      // login never restarts the daemon: it keeps the token it started with.
      const pid = await askDaemon(ctx, { timeoutMs: 1000 }).then(
        (st) => st.pid,
        () => undefined,
      );
      if (pid !== undefined) say(ctx, ctx.copy.daemonOldToken(pid));
      return 0;
    }
    case "add":
      return add(cmd, ctx);
    case "use":
      return use(cmd, ctx);
    case "skill":
      return skill(cmd, ctx);
    case "daemon":
      // The daemon reads both from the environment, as the service sets them.
      if (cmd.home) process.env.OA_BUS_HOME = ctx.home;
      if (cmd.hub) process.env.OA_BUS_INSTANCE = cmd.hub;
      return daemon(ctx);
    case "mcp":
      // The adapter servers read OA_BUS_HOME themselves.
      if (cmd.home) process.env.OA_BUS_HOME = ctx.home;
      return mcp(cmd.harness, ctx);
    case "mcp-artifacts": {
      if (cmd.home) process.env.OA_BUS_HOME = ctx.home;
      const { startArtifactsProxy } = await import(
        "@oa/bus-adapter-claude-code/artifacts-proxy"
      );
      await startArtifactsProxy({
        openCodeHello: openCodeLinkHello,
        home: ctx.home,
        ...(cmd.hub ? { instance: cmd.hub } : {}),
      });
      return undefined;
    }
    case "mcp-memory": {
      if (cmd.home) process.env.OA_BUS_HOME = ctx.home;
      const { startMemoryProxy } = await import(
        "@oa/bus-adapter-claude-code/artifacts-proxy"
      );
      await startMemoryProxy({
        openCodeHello: openCodeLinkHello,
        home: ctx.home,
        ...(cmd.hub ? { instance: cmd.hub } : {}),
      });
      return undefined;
    }
    case "rules":
      return rules(cmd, ctx);
    case "mcp-proof":
      // The daemon socket is found from OA_BUS_HOME, as the adapter servers do.
      return mcpProof(
        {
          ...(cmd.tokenFile ? { tokenFile: cmd.tokenFile } : {}),
          ...(cmd.instance !== undefined ? { instance: cmd.instance } : {}),
        },
        ctx,
      );
    case "agy-call":
      return agyCall(ctx);
    case "agy-hello":
      // agy S2: the oa-bus agy plugin's SessionStart hook; OA_BUS_HOME as the adapters read it.
      return agyHello(ctx);
    case "agy-turn":
      return agyTurn(ctx);
    case "freehand-hello":
      // FreeHand on_session_start hook.
      return freehandHello(ctx);
    case "agy-watch":
      // agy S3: the session's watcher, started once per agy process.
      return agyWatch(ctx);
    case "hook":
      // #5636: Kimi Code's lifecycle hooks.
      return kimiHook(ctx);
    case "waiting-hook":
      // #3363: Claude Code permission-wait hook.
      return waitingHook(ctx);
    case "mcp-proxy": {
      // #1856: OpenCode's or Codex's stand-in for the instance's /mcp; stdio, no listener.
      if (cmd.home) process.env.OA_BUS_HOME = ctx.home;
      if (cmd.for === "codex") {
        const { startCodexProxy } = await import(
          "@oa/bus-adapter-claude-code/codex-proxy"
        );
        await startCodexProxy({
          instance: cmd.hub,
          ...(cmd.tokenFile ? { tokenFile: cmd.tokenFile } : {}),
          ...(cmd.tokenEnv ? { tokenEnv: cmd.tokenEnv } : {}),
        });
        return undefined;
      }
      if (cmd.for === "antigravity") {
        const { startAgyCompatProxy } = await import(
          "@oa/bus-adapter-claude-code/codex-proxy"
        );
        await startAgyCompatProxy({
          instance: cmd.hub,
          ...(cmd.tokenFile ? { tokenFile: cmd.tokenFile } : {}),
          ...(cmd.tokenEnv ? { tokenEnv: cmd.tokenEnv } : {}),
        });
        return undefined;
      }
      const { startProxy } = await import("@oa/bus-adapter-opencode/proxy");
      await startProxy({
        instance: cmd.hub,
        ...(cmd.tokenFile ? { tokenFile: cmd.tokenFile } : {}),
      });
      return undefined;
    }
    case "status":
      return status(ctx, {
        ...(cmd.agents ? { agents: true } : {}),
        ...(cmd.messages ? { messages: true } : {}),
        ...(cmd.instances ? { instances: true } : {}),
        ...(cmd.links ? { links: true } : {}),
        ...(cmd.json ? { json: true } : {}),
      });
    case "logs":
      return logs(ctx);
    case "doctor":
      return doctor(ctx);
    case "uninstall":
      return uninstall({ purge: cmd.purge }, ctx);
    case "global":
      return global(cmd, ctx);
    case "namespace":
      return namespace(cmd, ctx);
    case "leads":
      return leads(cmd, ctx);
    case "auto-update":
      return autoUpdate(cmd, ctx);
    case "update":
      return update(ctx, (v) => installViaDaemon(ctx, v));
    case "upgrade":
      return upgrade(ctx, {
        allowFailed: cmd.allowFailed,
        ...(cmd.menubar !== undefined ? { menubar: cmd.menubar } : {}),
        ...(cmd.version ? { version: cmd.version } : {}),
      });
    case "restore":
      return restore(ctx);
    case "start":
      return start(
        {
          ...(cmd.name !== undefined ? { name: cmd.name } : {}),
          ...(cmd.app !== undefined ? { app: cmd.app } : {}),
          ...(cmd.dir !== undefined ? { dir: cmd.dir } : {}),
          ...(cmd.message !== undefined ? { message: cmd.message } : {}),
        },
        ctx,
      );
    case "stream":
      return stream(cmd, ctx);
    case "keys":
      return keysCreate(cmd, ctx);
    case "scan":
      return scan(cmd, ctx);
    case "menubar":
      return menubarCommand({ sub: cmd.sub }, ctx);
    case "link":
      return link(cmd, ctx);
    case "version":
      say(ctx, ctx.copy.header(ctx.version));
      return 0;
    case "help":
      say(ctx, ctx.copy.help());
      return 0;
  }
}

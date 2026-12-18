// The command printed in the terminal (#1998): `oa-bus` once the PATH shim from
// #1626 is on this shell's PATH and runs this install, otherwise the npx form.
// Never used for text that outlives the run (instruction files, unit files,
// skills): those keep BUS_CMD, because a later shell may not have the shim.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { BUS_CMD } from "@oa/bus-protocol";
import { type Ctx, tilde } from "./context.ts";
import { copy } from "./copy.ts";
import { checkAdapters, isAntigravityWired } from "./steps/adapters.ts";
import { shimState } from "./steps/path-shim.ts";
import { isDefaultHome } from "./steps/service.ts";

export type BusCmdOpts = {
  userHome: string;
  busHome: string;
  /** "linux", "darwin", "win32", or ctx.platform ("linux x64"). */
  platform: string;
  env: { PATH?: string };
};

export function busCmd(o: BusCmdOpts): string {
  try {
    if (shimState(o)?.kind === "ours") return "oa-bus";
  } catch {
    // fall through
  }
  return installedForm(o.busHome, o.platform) ?? BUS_CMD;
}

/**
 * Quotes a path as a Windows PowerShell verbatim single-quoted string.
 * Inside `'...'`, backslashes, `$`, `` ` ``, and double quotes (including
 * Unicode smart double quotes `\u201C`/`\u201D`/`\u201E`) are completely
 * literal; only PowerShell's single-quote delimiters (`'` and Unicode
 * `\u2018`/`\u2019`/`\u201A`/`\u201B`) are doubled to preserve them verbatim.
 */
const quoteWinPowerShell = (p: string): string =>
  `'${p.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;

/**
 * Without an `oa-bus` shim on PATH, an installed bus is run by its own files,
 * never by npx (#2543): `<home>/bin/node <home>/bin/dist/index.js` (or
 * `& '<home>\bin\node.exe' '<home>\bin\dist\index.js'` on Windows/PowerShell
 * so a quoted executable path is valid PowerShell syntax), absolute. undefined
 * when no bus is installed under `home` (a first run).
 */
export function installedForm(
  home: string,
  platform: string = process.platform,
): string | undefined {
  const isWin = platform.startsWith("win32");
  const nodeCandidates = isWin
    ? [join(home, "bin", "node.exe"), join(home, "bin", "node")]
    : [join(home, "bin", "node")];
  const node = nodeCandidates.find((p) => existsSync(p));
  const entry = join(home, "bin", "dist", "index.js");
  if (!node || !existsSync(entry)) return undefined;
  if (isWin) {
    return `& ${quoteWinPowerShell(node)} ${quoteWinPowerShell(entry)}`;
  }
  const q = (p: string) => (/[\s"'$`\\]/.test(p) ? JSON.stringify(p) : p);
  return `${q(node)} ${q(entry)}`;
}

/** Whether this bus is the one the harness configs name: the main bus, or a moved home wired by install (#1443). */
export function wiredTo(ctx: Ctx): boolean {
  if (isDefaultHome(ctx.home, ctx.userHome)) return true;
  try {
    if (
      Object.values(
        checkAdapters({
          home: ctx.userHome,
          busHome: ctx.home,
          env: ctx.env,
          which: ctx.which,
          codexApp: ctx.codexApp,
        }),
      ).includes("configured")
    ) {
      return true;
    }
    return isAntigravityWired({
      home: ctx.userHome,
      busHome: ctx.home,
      env: ctx.env,
    });
  } catch {
    return false;
  }
}

/** The copy for this run: a second bus home's errors name `login --home`, never `install` (#2425). */
export function copyFor(ctx: Ctx, cmd: string = ctx.busCmd) {
  const second = !wiredTo(ctx);
  return copy(
    ctx.style,
    cmd,
    second
      ? `${cmd} login --home ${tilde(ctx, ctx.home)} --instance <url>`
      : undefined,
  );
}

/** Sets the printed command on `ctx` once for this run, and rebuilds its copy to match. */
export function useBusCmd(ctx: Ctx): void {
  const cmd = busCmd({
    userHome: ctx.userHome,
    busHome: ctx.home,
    platform: ctx.platform,
    env: ctx.env,
  });
  if (cmd === ctx.busCmd) return;
  ctx.busCmd = cmd;
  ctx.copy = copyFor(ctx, cmd);
}

// `oa-bus skill`: saves this instance's skill for the harnesses found here, and
// nothing else: no login, no daemon, no service, no harness wiring. It works
// when the bus install was refused or failed, because it needs only the
// instance's origin. `--check` reads and changes nothing.
import { readFileSync, statSync } from "node:fs";
import { codexBinFile, listInstances, resolveFolderHome } from "@oa/bus-daemon";
import { type Ctx, say, sayErr, tilde } from "../context.ts";
import { originOf } from "../machine.ts";
import { checkAdapters, type Harness } from "../steps/adapters.ts";
import { readCodexVersion } from "../steps/codex.ts";
import {
  ALL_HARNESSES,
  fetchSkillText,
  installSkill,
  realOrResolved,
  type SkillDeps,
  type SkillResult,
  savedSkill,
  skillDir,
  skillFolder,
  skillVersion,
} from "../steps/skill.ts";

/** refresh (#3203, the daemon's run): rewrite only copies already saved for this instance. */
type Opts = { hub?: string; check: boolean; json?: boolean; refresh?: boolean };

/** Harnesses found on this machine, wired or not: the skill does not need the bus. */
const detected = (ctx: Ctx): Harness[] =>
  (
    Object.entries(
      checkAdapters({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        which: ctx.which,
        codexApp: ctx.codexApp,
      }),
    ) as [Harness, string][]
  )
    .filter(([, st]) => st !== "absent")
    .map(([h]) => h);

function folderHub(ctx: Ctx, fallback?: string) {
  const binding = resolveFolderHome(ctx.cwd, ctx.home);
  if ("unmapped" in binding)
    return binding.reason === "no_main" ? fallback : undefined;
  if (binding.source !== "explicit" && fallback) return fallback;
  return listInstances(ctx.home).find((i) => i.name === binding.instance)?.hub;
}

function hasSharedDir(ctx: Ctx): boolean {
  try {
    return statSync(skillDir({ home: ctx.userHome }, "pi")).isDirectory();
  } catch {
    return false;
  }
}

function reportSkillResult(ctx: Ctx, result: SkillResult) {
  for (const note of result.notes) sayErr(ctx, note);
  if (result.failedUrl) {
    const reason = result.failedReason ? ` (${result.failedReason})` : "";
    sayErr(ctx, `Could not fetch the skill from ${result.failedUrl}${reason}.`);
  }
}

/** A confirmed switch updates the shared skill even without pi or omp on PATH. */
export async function syncSharedSkill(ctx: Ctx): Promise<number> {
  const harnesses = detected(ctx);
  if (
    !hasSharedDir(ctx) &&
    !harnesses.some((h) => h === "codex" || h === "pi" || h === "omp")
  )
    return 0;
  const hub = folderHub(ctx);
  if (!hub) {
    sayErr(
      ctx,
      `Cannot resolve this folder's instance for the shared skill. Run ${ctx.busCmd} use to check the selection.`,
    );
    return 1;
  }
  const result = await installSkill(
    {
      home: ctx.userHome,
      fetchSkill: (url) => fetchSkillText(ctx.fetch, url),
      sharedMode: "active",
    },
    originOf(hub),
    [harnesses.includes("omp") && !harnesses.includes("pi") ? "omp" : "pi"],
  );
  reportSkillResult(ctx, result);
  if (result.failedUrl || result.notes.length) {
    sayErr(
      ctx,
      `The shared skill could not be synced. Run ${ctx.busCmd} skill to retry.`,
    );
    return 1;
  }
  return 0;
}

export async function skill(opts: Opts, ctx: Ctx): Promise<number> {
  const hub = opts.hub ?? folderHub(ctx, ctx.env.OA_BUS_INSTANCE);
  const origin = hub ? originOf(hub) : undefined;
  const log = opts.json ? sayErr : say;
  if (!origin) {
    sayErr(ctx, [
      "No instance to take the skill from.",
      `Run ${ctx.busCmd} skill --instance <url>.`,
    ]);
    return 1;
  }
  let harnesses = detected(ctx);
  const active = !opts.refresh && !opts.hub;
  if (
    active &&
    !harnesses.includes("pi") &&
    !harnesses.includes("omp") &&
    (opts.check
      ? savedSkill({ home: ctx.userHome }, "pi")
      : hasSharedDir(ctx) || harnesses.includes("codex"))
  )
    harnesses.unshift("pi");
  let liveText: string | undefined;
  let folder: string | undefined;
  if (opts.refresh) {
    // Never adds a skill where none was saved: only the instance's own folder,
    // already there. Check every known harness so a daemon with a minimal PATH
    // still refreshes saved copies (and exits 0 when none are saved).
    try {
      liveText = await fetchSkillText(ctx.fetch, `${origin}/skill.md`);
      folder = skillFolder(liveText);
      if (!folder) throw new Error("no skill name in the file");
    } catch (e) {
      sayErr(
        ctx,
        `Could not read this instance's skill from ${origin}/skill.md (${e instanceof Error ? e.message : String(e)}).`,
      );
      return 1;
    }
    const foundSet = new Set(harnesses);
    // Prefer the shared ~/.agents/skills harness first so a directory or file
    // symlink from another harness into ~/.agents/skills deduplicates to the
    // multi-harness copy, including on a minimal daemon PATH.
    const sharedHarness: Harness =
      foundSet.has("omp") && !foundSet.has("pi") ? "omp" : "pi";
    const candidates = [
      sharedHarness,
      ...harnesses.filter((h) => h !== sharedHarness),
      ...ALL_HARNESSES.filter((h) => h !== sharedHarness && !foundSet.has(h)),
    ];
    const seenPaths = new Set<string>();
    const saved: Harness[] = [];
    for (const h of candidates) {
      const path = savedSkill({ home: ctx.userHome, env: ctx.env }, h, folder);
      if (!path) continue;
      const key = realOrResolved(path);
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      saved.push(h);
    }
    harnesses = saved;
    if (harnesses.length === 0) return 0;
  }
  if (harnesses.length === 0) {
    sayErr(ctx, [
      "No harness the bus knows was found here.",
      `Save ${origin}/skill.md the way your harness keeps skills.`,
    ]);
    return 1;
  }
  const deps: SkillDeps = {
    sharedMode: active ? "active" : opts.refresh ? "refresh" : undefined,
    home: ctx.userHome,
    env: ctx.env,
    fetchSkill: (url: string) => fetchSkillText(ctx.fetch, url),
    codexVersion: harnesses.includes("codex")
      ? await readCodexVersion({
          configFile: codexBinFile(ctx.home),
          exec: ctx.exec,
          path: ctx.env.PATH,
          app: ctx.codexApp,
        })
      : undefined,
  };
  let failedUrl: string | undefined;
  if (!opts.check) {
    const r = await installSkill(deps, origin, harnesses);
    reportSkillResult(ctx, r);
    failedUrl = r.failedUrl;
    if (r.retired) harnesses = harnesses.filter((h) => h !== r.retired);
  }
  // Only this instance's own copy counts, so its folder name must be known.
  if (!liveText || !folder) {
    try {
      liveText = await deps.fetchSkill(`${origin}/skill.md`);
      folder = skillFolder(liveText);
      if (!folder) throw new Error("no skill name in the file");
    } catch (e) {
      sayErr(
        ctx,
        `Could not read this instance's skill from ${origin}/skill.md (${e instanceof Error ? e.message : String(e)}), so I can't check it is the one saved.`,
      );
      return 1;
    }
  }
  const liveVersion = skillVersion(liveText);
  const where = Object.fromEntries(
    harnesses.map((h) => [h, savedSkill(deps, h, folder)]),
  ) as Record<Harness, string | undefined>;
  let ok = !failedUrl;
  for (const h of harnesses) {
    const path = where[h];
    if (path) {
      let savedVersion: string | undefined;
      if (liveVersion) {
        try {
          savedVersion = skillVersion(readFileSync(path, "utf8"));
        } catch {
          // Unreadable file: say nothing extra.
        }
      }
      if (liveVersion && savedVersion && savedVersion !== liveVersion) {
        ok = false;
        sayErr(
          ctx,
          `${h}: skill at ${tilde(ctx, path)} is ${savedVersion}, the instance has ${liveVersion}. Run ${ctx.busCmd} skill to update it.`,
        );
      } else {
        log(ctx, `${h}: skill saved at ${tilde(ctx, path)}`);
      }
    } else {
      ok = false;
      sayErr(
        ctx,
        `${h}: no Open Artifacts skill saved. Run ${ctx.busCmd} skill${active ? "" : ` --instance ${origin}`} to save it.`,
      );
    }
  }
  if (opts.json)
    ctx.stdout.write(
      `${JSON.stringify({ ok, origin, harnesses: Object.fromEntries(harnesses.map((h) => [h, where[h] ?? null])) })}\n`,
    );
  return ok ? 0 : 1;
}

import {
  canonicalAddress,
  coveringEntry,
  type Folders,
  folderKey,
  foldersFile,
  inspectFolders,
  instanceAt,
  isMainEnrolled,
  listInstances,
  MAIN_INSTANCE,
  NO_INSTANCE,
  readSuggestion,
  resolveFolderHome,
  resolveWriteTarget,
  setFolderMapping,
  writeFolders,
} from "@oa/bus-daemon";
import { type Ctx, say, sayErr, tilde } from "../context.ts";
import { retireSharedSkills } from "../steps/skill.ts";
import { showAddress } from "./add.ts";
import { syncSharedSkill } from "./skill.ts";

const SHOWN_MAX = 120;

/** A path as the terminal may show it: controls stripped. */
const clean = showAddress;

/**
 * `oa-bus use [name]` and `oa-bus use --none`: tie this folder (its git repo
 * root, else the folder) to one added instance, or opt the folder out of the
 * bus (`:none`, overriding the `main` default and turning down any repo
 * suggestion). Terminal only: a person reads the addresses and answers. The
 * repo's `instance` hint is a hint, never a default: it changes nothing until
 * the person picks it, and it makes no request.
 */
export async function use(
  opts: { name?: string; none: boolean },
  ctx: Ctx,
): Promise<number> {
  if (!ctx.stdinIsTTY || !ctx.stdout.isTTY) {
    sayErr(
      ctx,
      "Nothing changed: use needs a real terminal; run it yourself, not from a script or an agent.",
    );
    return 1;
  }
  const list = listInstances(ctx.home);
  const singleMain = list.length === 1 && Boolean(list[0]?.main);
  const key = folderKey(ctx.cwd);
  const { folders: f, unusable } = inspectFolders(ctx.home);
  if (unusable) {
    sayErr(
      ctx,
      `Nothing changed: ${tilde(ctx, foldersFile(ctx.home))} can't be read safely, so it is left as it is. Fix or remove it, then run ${ctx.busCmd} use again.`,
    );
    return 1;
  }
  const targetKey = resolveWriteTarget(f, key, ctx.cwd);
  const covering = coveringEntry(f, targetKey);
  const resolved = resolveFolderHome(ctx.cwd, ctx.home);
  const alreadyUsingMain =
    "instance" in resolved && resolved.instance === MAIN_INSTANCE;
  if (
    singleMain &&
    !opts.none &&
    (opts.name === undefined || opts.name === MAIN_INSTANCE) &&
    alreadyUsingMain
  ) {
    say(
      ctx,
      `Only the main instance is set up on this computer, and this folder already uses it. No folder mapping changed. Add another with ${ctx.busCmd} add <address>, or run ${ctx.busCmd} use --none to opt this folder out.`,
    );
    return opts.name ? syncSharedSkill(ctx) : 0;
  }
  const found = readSuggestion(
    ctx.cwd,
    covering ? { below: covering.dir } : {},
  );
  const suggestion =
    found !== undefined && showAddress(found).length <= SHOWN_MAX
      ? found
      : undefined;
  if (found !== undefined && suggestion === undefined)
    say(
      ctx,
      "This repo suggests an address that is too long to show. Ignored.",
    );
  const answered = covering !== undefined || f.no[targetKey] !== undefined;
  const save = (next: Folders) => writeFolders(next, ctx.home);
  const changedSuggestion =
    suggestion !== undefined && answered && f.seen[targetKey] !== suggestion
      ? suggestion
      : undefined;
  const noteChangedSuggestion = (
    target: Folders,
    historyKey: string = targetKey,
  ) => {
    if (changedSuggestion === undefined) return;
    say(
      ctx,
      `This repo now suggests ${showAddress(changedSuggestion)}. Nothing changed: this folder keeps its answer.`,
    );
    target.seen[historyKey] = changedSuggestion;
  };
  const open =
    suggestion !== undefined && !answered && f.no[targetKey] !== suggestion
      ? suggestion
      : undefined;

  if (opts.none) {
    const writtenKey = setFolderMapping(f, key, NO_INSTANCE, ctx.cwd);
    noteChangedSuggestion(f, writtenKey);
    if (open !== undefined) {
      f.no[writtenKey] = open;
      f.seen[writtenKey] = open;
    }
    save(f);
    const after = resolveFolderHome(ctx.cwd, ctx.home);
    if (!("unmapped" in after && after.reason === "none")) {
      sayErr(
        ctx,
        `Saved opt-out at ${clean(writtenKey)}, but ${clean(ctx.cwd)} did not resolve as opted out.`,
      );
      return 1;
    }
    for (const note of retireSharedSkills(ctx.userHome)) sayErr(ctx, note);
    if (open !== undefined) {
      say(
        ctx,
        `Done. ${clean(writtenKey)} will not use any instance. This repo's suggestion will not be offered here again.`,
      );
      return 0;
    }
    say(ctx, `Done. ${clean(writtenKey)} will not use any instance.`);
    return 0;
  }

  const validateSelection = (name: string): string | undefined => {
    const named = list.find((i) => i.name === name);
    if (!named) {
      return `Nothing changed: there is no instance named ${name} on this computer. Run ${ctx.busCmd} use to see them.`;
    }
    if (name === MAIN_INSTANCE && !isMainEnrolled(ctx.home)) {
      return `Nothing changed: the main instance is not enrolled on this computer. Run ${ctx.busCmd} install first.`;
    }
    if (canonicalAddress(named.hub) === undefined) {
      return `Nothing changed: the address of ${name} can't be read, so it can't connect. Run ${ctx.busCmd} add again.`;
    }
    return undefined;
  };

  const pick = (name: string) => {
    const err = validateSelection(name);
    if (err !== undefined) {
      sayErr(ctx, err);
      return 1;
    }
    const writtenKey = setFolderMapping(f, key, name, ctx.cwd);
    noteChangedSuggestion(f, writtenKey);
    if (open !== undefined) f.seen[writtenKey] = open;
    delete f.no[writtenKey];
    save(f);
    const after = resolveFolderHome(ctx.cwd, ctx.home);
    if (!("instance" in after && after.instance === name)) {
      sayErr(
        ctx,
        `Saved ${name} at ${clean(writtenKey)}, but ${clean(ctx.cwd)} did not resolve to ${name}.`,
      );
      return 1;
    }
    say(
      ctx,
      `Done. ${clean(writtenKey)} now uses ${name}. Restart sessions still connected to another instance.`,
    );
    return syncSharedSkill(ctx);
  };

  if (opts.name !== undefined) {
    return pick(opts.name);
  }

  const added = open === undefined ? undefined : instanceAt(open, list);
  if (open !== undefined && !added)
    say(
      ctx,
      `This repo suggests ${showAddress(open)}, which this computer hasn't added. Run ${ctx.busCmd} add yourself if you trust it.`,
    );

  const shown = list.map((i) => {
    const canon = canonicalAddress(i.hub);
    return canon === undefined ? "(address unreadable)" : showAddress(canon);
  });
  if (shown.some((s) => s.length > SHOWN_MAX)) {
    sayErr(
      ctx,
      "Nothing changed: an address is too long to show in full, so it is not offered.",
    );
    return 1;
  }
  if (changedSuggestion !== undefined) {
    say(
      ctx,
      `This repo now suggests ${showAddress(changedSuggestion)}. Nothing changed: this folder keeps its answer.`,
    );
  }
  say(ctx, `Which instance should ${clean(targetKey)} use?`, "");
  // A suggestion that changed after the folder was settled is marked too, so
  // the person sees which line the repo now points at; it is still only a mark.
  const marked =
    added ??
    (suggestion !== undefined && f.no[targetKey] !== suggestion
      ? instanceAt(suggestion, list)
      : undefined);
  list.forEach((i, n) => {
    const mark =
      marked && i.name === marked.name ? "  (suggested by this repo)" : "";
    say(ctx, `  ${n + 1}. ${i.name}  ${shown[n]}${mark}`);
  });
  say(ctx, "");
  const answer = (
    await (ctx.readLine?.("Number, or Enter to change nothing: ") ??
      Promise.resolve(""))
  ).trim();
  if (answer === "") {
    if (changedSuggestion !== undefined) {
      // Reload latest folders.json before persisting seen[targetKey] so
      // concurrent updates (e.g. another folder opting out) are never lost.
      const latest = inspectFolders(ctx.home);
      if (latest.unusable) {
        sayErr(
          ctx,
          `Nothing changed: ${tilde(ctx, foldersFile(ctx.home))} can't be read safely, so it is left as it is. Fix or remove it, then run ${ctx.busCmd} use again.`,
        );
        return 1;
      }
      latest.folders.seen[targetKey] = changedSuggestion;
      save(latest.folders);
    }
    say(ctx, "Nothing changed.");
    return 0;
  }
  const chosen = /^\d{1,3}$/.test(answer)
    ? list[Number(answer) - 1]
    : undefined;
  if (!chosen) {
    sayErr(ctx, "That is not on the list. Nothing changed.");
    return 1;
  }
  const err = validateSelection(chosen.name);
  if (err !== undefined) {
    sayErr(ctx, err);
    return 1;
  }
  // Reload latest folders.json after interactive input before merging our edit.
  const latest = inspectFolders(ctx.home);
  if (latest.unusable) {
    sayErr(
      ctx,
      `Nothing changed: ${tilde(ctx, foldersFile(ctx.home))} can't be read safely, so it is left as it is. Fix or remove it, then run ${ctx.busCmd} use again.`,
    );
    return 1;
  }
  const next = latest.folders;
  const latestTarget = resolveWriteTarget(next, key, ctx.cwd);
  if (latestTarget !== targetKey) {
    sayErr(
      ctx,
      `Nothing changed: folder mappings changed while waiting for input (scope would change from ${clean(targetKey)} to ${clean(latestTarget)}). Run ${ctx.busCmd} use again.`,
    );
    return 1;
  }
  const writtenKey = setFolderMapping(next, key, chosen.name, ctx.cwd);
  if (changedSuggestion !== undefined)
    next.seen[writtenKey] = changedSuggestion;
  if (open !== undefined) next.seen[writtenKey] = open;
  delete next.no[writtenKey];
  save(next);
  const after = resolveFolderHome(ctx.cwd, ctx.home);
  if (!("instance" in after && after.instance === chosen.name)) {
    sayErr(
      ctx,
      `Saved ${chosen.name} at ${clean(writtenKey)}, but ${clean(ctx.cwd)} did not resolve to ${chosen.name}.`,
    );
    return 1;
  }
  say(
    ctx,
    `Done. ${clean(writtenKey)} now uses ${chosen.name}. Restart sessions still connected to another instance.`,
  );
  return syncSharedSkill(ctx);
}

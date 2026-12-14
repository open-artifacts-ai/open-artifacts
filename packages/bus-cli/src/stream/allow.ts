import { readFileSync } from "node:fs";
import {
  STREAM_ACTION_RE,
  STREAM_MAX_ALLOWLIST_ACTIONS,
} from "@oa/shared/streams";

/** One allowlisted action: an id the viewer may name, and the program it runs (never a shell string). */
export type AllowedAction = { id: string; argv: string[] };

/**
 * Splits a command line into an argv without a shell: whitespace separates
 * words, single quotes are literal, double quotes allow \" and \\, and a
 * backslash outside quotes escapes the next character. Operators such as `;`,
 * `|`, `$()` and backticks are ordinary characters: nothing expands.
 */
export function splitArgv(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && (line[i + 1] === '"' || line[i + 1] === "\\")) {
        cur += line[i + 1];
        i++;
      } else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\") {
      if (i + 1 >= line.length) throw new Error("trailing backslash");
      cur += line[i + 1];
      i++;
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) {
        out.push(cur);
        cur = "";
        inWord = false;
      }
    } else {
      cur += ch;
      inWord = true;
    }
  }
  if (quote) throw new Error("unterminated quote");
  if (inWord) out.push(cur);
  return out;
}

function entry(id: string, argv: string[]): AllowedAction {
  if (!STREAM_ACTION_RE.test(id))
    throw new Error(
      `bad action id "${id.slice(0, 40)}": use lowercase letters, digits, - and _ (1-64 characters)`,
    );
  if (argv.length === 0 || !argv[0])
    throw new Error(`action "${id}" has no command`);
  return { id, argv };
}

/** `--allow-action <id>=<command>`: the first `=` splits the id from the command. */
export function parseAllowSpec(spec: string): AllowedAction {
  const eq = spec.indexOf("=");
  if (eq <= 0)
    throw new Error(
      `--allow-action needs <id>=<command>, got "${spec.slice(0, 40)}"`,
    );
  const id = spec.slice(0, eq);
  let argv: string[];
  try {
    argv = splitArgv(spec.slice(eq + 1));
  } catch (e) {
    throw new Error(
      `action "${id.slice(0, 40)}": ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return entry(id, argv);
}

/**
 * A config file: `{ "actions": { "<id>": "<command>" | ["<program>", "<arg>", ...] } }`.
 * An array is an argv as is; a string is split like `--allow-action`.
 */
export function loadAllowConfig(file: string): AllowedAction[] {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(
      `can't read the allow config: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const actions =
    typeof json === "object" && json !== null
      ? (json as { actions?: unknown }).actions
      : undefined;
  if (typeof actions !== "object" || actions === null || Array.isArray(actions))
    throw new Error('the allow config needs an "actions" object');
  const out: AllowedAction[] = [];
  for (const [id, v] of Object.entries(actions)) {
    if (typeof v === "string") out.push(parseAllowSpec(`${id}=${v}`));
    else if (Array.isArray(v) && v.every((x) => typeof x === "string"))
      out.push(entry(id, v as string[]));
    else
      throw new Error(
        `action "${id.slice(0, 40)}": give a command string or an argv array`,
      );
  }
  return out;
}

/** Merges flag and file entries; a repeated id or too many entries is an error. */
export function buildAllowlist(
  entries: AllowedAction[],
): Map<string, AllowedAction> {
  const map = new Map<string, AllowedAction>();
  for (const e of entries) {
    if (map.has(e.id)) throw new Error(`action "${e.id}" is given twice`);
    map.set(e.id, e);
  }
  if (map.size > STREAM_MAX_ALLOWLIST_ACTIONS)
    throw new Error(`at most ${STREAM_MAX_ALLOWLIST_ACTIONS} actions`);
  return map;
}

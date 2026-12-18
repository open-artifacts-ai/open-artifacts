import { z } from "zod";
import { LIMITS } from "./limits.ts";
import { FALLBACK_BUS_NAME, INSTANCE_SENDER_NAME } from "./meta.ts";

/**
 * A bus name: 1..64 chars, letters/digits/space/._-, starting with a letter or
 * digit, ending in a letter, digit, `_` or `-` (never space or dot). No `@`,
 * `/`, `\`, `:` or control chars, and no IPv4-shaped names, so a name can
 * never look like an address (spec: "Address-shaped names are rejected").
 * Domain-shaped names such as `example.com` stay valid.
 */
const NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,62}[A-Za-z0-9_-])?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Names the instance and the local client use as the from-name of system
 * notices ("an artifact you follow changed", "your message expired"). No peer
 * may register under them or a look-alike. `openbus` stays reserved so a
 * session moved from OpenBus cannot pose as its old system sender.
 */
export const RESERVED_BUS_NAMES = [
  INSTANCE_SENDER_NAME,
  "openbus",
  "open-bus",
] as const;

/**
 * Reserved = ASCII-lowercased, trailing separator(+digits) suffixes stripped
 * repeatedly, every remaining `[ ._-]` removed, equals a reserved entry
 * (entries get the same separator removal, so both fold to `openbus`).
 * `openbus2` (digits glued on, no hyphen) is deliberately NOT reserved: it is
 * not a form the daemon ever generates, and chasing every visual look-alike
 * is open-ended; the rule stays exact and predictable.
 */
export function isReservedBusName(s: string): boolean {
  let k = s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  for (let prev = ""; prev !== k; ) {
    prev = k;
    k = k.replace(/(?:[ ._-]+\d+|[ ._-]+)$/, "");
  }
  k = k.replace(/[ ._-]/g, "");
  return RESERVED_BUS_NAMES.some((r) => r.replace(/[ ._-]/g, "") === k);
}

export const BusNameSchema = z
  .string()
  .max(LIMITS.maxBusNameChars)
  .refine((s) => NAME_RE.test(s) && !IPV4_RE.test(s), "invalid bus name")
  .refine(
    (s) => !isReservedBusName(s),
    "bus name is reserved for system notices",
  );
export type BusName = z.infer<typeof BusNameSchema>;

/**
 * "Base-2": trims the base so the suffix fits inside maxBusNameChars. Throws
 * unless `base` is a valid bus name and `n` a safe integer >= 2, so the result
 * is always a valid bus name.
 */
export function suffixName(base: string, n: number): string {
  if (!BusNameSchema.safeParse(base).success)
    throw new Error("suffixName: base is not a valid or allowed bus name");
  if (!Number.isSafeInteger(n) || n < 2)
    throw new Error("suffixName: n must be an integer >= 2");
  const suffix = `-${n}`;
  const room = LIMITS.maxBusNameChars - suffix.length;
  const stem = base.slice(0, room).replace(/[ .]+$/, "");
  return `${stem}${suffix}`;
}

/**
 * A harness proposal made safe (#1480): control chars and every character
 * NAME_RE refuses are dropped and the rest kept (`OA Owner (2)` becomes
 * `OA Owner 2`), spaces collapsed, edges trimmed so it starts with a letter or
 * digit and ends with a letter, digit, `_` or `-`, then capped. A name with a
 * letter or digit outside ASCII falls back whole (`caf\u00e9` must not become
 * `caf`); symbols and emoji are dropped like punctuation. The cleaned name is
 * checked as any name is, so reserved and IPv4-shaped results still fall back.
 * NAME_RE itself is the wire contract and is not widened.
 *
 * #1916: with `harness: true` (a title the harness made, never a user's
 * explicit rename) a name that reads as prose also falls back
 * (`looksLikeProse`). Fork titles keep their own handling: the parent part
 * is a name.
 */
export function candidateName(
  proposed: string,
  opts: { harness?: boolean } = {},
): string {
  // #1916: a Claude Code /fork title is "<parent> \u2442 <prompt words>". The
  // name is the parent plus " fork"; the parent part is trimmed so it fits.
  const mark = proposed.indexOf(FORK_MARK);
  if (mark >= 0) {
    const parent = cleanName(
      proposed.slice(0, mark),
      LIMITS.maxBusNameChars - FORK_SUFFIX.length,
    );
    if (parent === null) return FALLBACK_BUS_NAME;
    const out = `${parent}${FORK_SUFFIX}`;
    return BusNameSchema.safeParse(out).success ? out : FALLBACK_BUS_NAME;
  }
  const out = cleanName(proposed, LIMITS.maxBusNameChars) ?? FALLBACK_BUS_NAME;
  return opts.harness && looksLikeProse(out) ? FALLBACK_BUS_NAME : out;
}

/** #1916: a harness title is prose, not a name, past this many words... */
export const PROSE_MAX_WORDS = 4;
/** ...or this many characters (after cleaning). */
export const PROSE_MAX_CHARS = 32;

/**
 * #1916: a cleaned name that looks like a sentence a harness made from the
 * first prompt: more than PROSE_MAX_WORDS words, or longer than
 * PROSE_MAX_CHARS characters. Pure; the caller decides when it applies
 * (harness-made names only).
 */
export function looksLikeProse(name: string): boolean {
  return (
    name.length > PROSE_MAX_CHARS ||
    name.split(" ").filter(Boolean).length > PROSE_MAX_WORDS
  );
}

/**
 * #1916: `name` starts with `other` plus a space and the rest is more than
 * one word, so it reads as another agent's name followed by a sentence.
 * `<other>-2`, `<other> fork` and `<other> B` (one extra word) are fine.
 * Case-insensitive. The caller supplies the live names that count.
 */
export function impersonates(name: string, other: string): boolean {
  const n = name.toLowerCase();
  const o = other.toLowerCase();
  if (o === "" || !n.startsWith(`${o} `)) return false;
  return (
    n
      .slice(o.length + 1)
      .split(" ")
      .filter(Boolean).length > 1
  );
}

/** U+2442 OCR fork, which Claude Code puts between a fork's parent title and prompt. */
const FORK_MARK = "\u2442";
const FORK_SUFFIX = " fork";

/**
 * Latin letters and ligatures that NFKD does not decompose, folded to what a
 * reader types (`Straße` -> `Strasse`, `Søren` -> `Soren`). Kept small on
 * purpose: a letter missing here still falls the whole name back, so a name is
 * never a half-transliteration. #1706.
 */
const LATIN_FOLDS: Record<string, string> = {
  "\u00df": "ss",
  "\u00e6": "ae",
  "\u00c6": "AE",
  "\u0153": "oe",
  "\u0152": "OE",
  "\u00f8": "o",
  "\u00d8": "O",
  "\u0142": "l",
  "\u0141": "L",
  "\u0111": "d",
  "\u0110": "D",
  "\u00f0": "d",
  "\u00d0": "D",
  "\u00fe": "th",
  "\u00de": "Th",
  "\u0127": "h",
  "\u0126": "H",
  "\u0167": "t",
  "\u0166": "T",
  "\u0131": "i",
  "\u014b": "n",
  "\u014a": "N",
  "\u0138": "k",
};

const NON_ASCII_LATIN = new RegExp(
  `[${Object.keys(LATIN_FOLDS).join("")}]`,
  "g",
);

/**
 * Accented Latin text as plain ASCII (#1706, Leo's 2026-12-02 pick): NFKD
 * splits `é` into `e` + a combining mark, the marks are dropped, and the few
 * letters that do not decompose get the fold above. Compatibility forms come
 * along for free (`ﬁ` -> `fi`, a fullwidth `Ａ` -> `A`).
 */
function foldLatin(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(NON_ASCII_LATIN, (ch) => LATIN_FOLDS[ch] ?? ch);
}

/** The cleaning of `candidateName`, capped at `cap`; null when nothing usable is left. */
function cleanName(proposed: string, cap: number): string | null {
  // #1706: accented Latin names fold (`Café über` -> `Cafe uber`) instead of
  // falling back; letters with no ASCII form still fall the whole name back,
  // so `日本語` or a mixed `日本 Owner` never becomes a half-name.
  const folded = foldLatin(proposed);
  if (/[\p{L}\p{N}]/u.test(folded.replace(/[A-Za-z0-9]/g, ""))) return null;
  const cleaned = folded
    .replace(/[^A-Za-z0-9 ._-]/g, "")
    .replace(/ {2,}/g, " ")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, cap)
    .replace(/[ .]+$/, "");
  return BusNameSchema.safeParse(cleaned).success ? cleaned : null;
}

/**
 * True when `candidateName` kept a name only by dropping characters NAME_RE
 * refuses (#1480): the old cleaning alone (control chars, spaces, trim, cap,
 * trailing space or dot) would not give the same name. Two raw names that
 * clean to one name this way are different names, so neither may take the
 * other's away reservation or queued mail. A fallback is never "dropped".
 */
export function droppedRefusedChars(
  proposed: string,
  opts: { harness?: boolean } = {},
): boolean {
  // #1916: a fork is never its parent, so it may not reclaim the parent's
  // away address or mail, even when the parent part falls back.
  if (proposed.includes(FORK_MARK)) return true;
  const out = candidateName(proposed, opts);
  if (out === FALLBACK_BUS_NAME) return false;
  const old = proposed
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, LIMITS.maxBusNameChars)
    .replace(/[ .]+$/, "");
  return old !== out;
}

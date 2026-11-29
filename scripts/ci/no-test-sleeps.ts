// Guards the anti-flake rule Leo set (#3115): tests control time with fake
// timers or wait on a signal, never sleep. Zero sleeps in tests, no allowlist,
// no exemptions (not even this checker's own test file).
//
// Scans every test file in the repo (.ts, .tsx, .mts, .js, .mjs, including
// root-level *.test.* / *.spec.*) for bare-wait idioms:
// - `await sleep(...)` or `sleep` helper definitions
// - Playwright's `.waitForTimeout(...)`
// - `node:timers/promises` / `timers/promises` imports
// - `new Promise((r) => setTimeout(...))` and brace/multi-line Promise
//   executors that call `setTimeout(...)` without a `clearTimeout` signal path
//
// Usage: node --experimental-strip-types scripts/ci/no-test-sleeps.ts

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const TEST_EXT = /\.(ts|tsx|mts|js|mjs)$/;

/** Test files: a folder named test or e2e, or a *.test / *.spec file anywhere. */
export const isTest = (path: string) =>
  /(^|\/)(test|e2e)\//.test(path) ||
  /\.(test|spec)\.(ts|tsx|mts|js|mjs)$/.test(path) ||
  /(^|\/)tests\/[^/]+\.(ts|tsx|mts|js|mjs)$/.test(path);

/** Single-line idioms that wait without a signal; the first match names the line. */
export const LINE_RULES: [name: string, re: RegExp][] = [
  ["sleep", /\bawait\s+sleep\w*\(|\b(?:const|function)\s+sleep\w*\s*[=(]/],
  ["waitForTimeout", /\.waitForTimeout\(/],
];

const TIMERS_PROMISES_RE =
  /\bfrom\s+["'](?:node:)?timers\/promises["']|\b(?:import|require)\s*\(\s*["'](?:node:)?timers\/promises["']\s*\)/g;

const SIGNAL_WAIT_RE =
  /(?:\.\s*(?:on|once|addEventListener|addListener|subscribe|then|catch|finally|observe|watch|listen|close|connect|send|write|end|destroy|abort|readyState)\b|\b(?:fetch|watch|waitFor|AbortController|AbortSignal)\b)/;

const PROMISE_EXEC_START_RE =
  /\bnew\s+Promise\s*(?:<[^>]*>)?\s*\(\s*(?:(?:\(\s*[^)]*\)|\w+)\s*=>|function\s*(?:\w+\s*)?\([^)]*\))\s*/g;

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-assets",
  ".wrangler",
  ".turbo",
  ".next",
  ".cache",
  "coverage",
  "proofshot-artifacts",
]);

export type Hit = { file: string; line: number; why: string; text: string };

/**
 * Strips comments and string literals while preserving newlines so line numbers
 * stay exact. Keeps string literals immediately after `from`, `import(`, or
 * `require(` so `timers/promises` imports remain visible, and keeps `${...}`
 * expressions inside template literals.
 */
function stripStringsAndComments(text: string): string {
  const out: string[] = [];
  let i = 0;
  const n = text.length;
  const keepStringHere = () => {
    const recent = out.slice(-20).join("");
    return /(?:\bfrom\s+|\b(?:import|require)\s*\(\s*)$/.test(recent);
  };
  while (i < n) {
    const ch = text[i] as string;
    const next = text[i + 1];
    // Line comment
    if (ch === "/" && next === "/") {
      while (i < n && text[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        out.push(text[i] === "\n" ? "\n" : " ");
        i++;
      }
      if (i < n) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }
    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const keep = keepStringHere();
      const quote = ch;
      out.push(keep ? ch : " ");
      i++;
      while (i < n && text[i] !== quote) {
        if (text[i] === "\\" && i + 1 < n) {
          out.push(keep ? (text[i] as string) : " ");
          out.push(
            text[i + 1] === "\n" ? "\n" : keep ? (text[i + 1] as string) : " ",
          );
          i += 2;
          continue;
        }
        out.push(text[i] === "\n" ? "\n" : keep ? (text[i] as string) : " ");
        i++;
      }
      if (i < n) {
        out.push(keep ? quote : " ");
        i++;
      }
      continue;
    }
    // Template literal
    if (ch === "`") {
      out.push(" ");
      i++;
      while (i < n && text[i] !== "`") {
        if (text[i] === "\\" && i + 1 < n) {
          out.push(" ", text[i + 1] === "\n" ? "\n" : " ");
          i += 2;
          continue;
        }
        if (text[i] === "$" && text[i + 1] === "{") {
          out.push(" ", " ");
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            const c = text[i] as string;
            if (c === "{") depth++;
            else if (c === "}") depth--;
            out.push(depth === 0 ? " " : c);
            i++;
          }
          continue;
        }
        out.push(text[i] === "\n" ? "\n" : " ");
        i++;
      }
      if (i < n) {
        out.push(" ");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

/** Finds the matching closing delimiter (`}` or `)`) in stripped code. */
function findMatching(
  code: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    if (code[i] === openCh) depth++;
    else if (code[i] === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Every bare wait in `text`, in line order. No exemptions (#3115). */
export function scanText(text: string, file = ""): Hit[] {
  const rawLines = text.split("\n");
  const stripped = stripStringsAndComments(text);
  const strippedLines = stripped.split("\n");
  const byLine = new Map<number, Hit>();

  strippedLines.forEach((line, i) => {
    const why = LINE_RULES.find(([, re]) => re.test(line))?.[0];
    if (!why) return;
    byLine.set(i + 1, {
      file,
      line: i + 1,
      why,
      text: (rawLines[i] ?? "").trim(),
    });
  });

  TIMERS_PROMISES_RE.lastIndex = 0;
  for (const m of stripped.matchAll(TIMERS_PROMISES_RE)) {
    const lineNum = stripped.slice(0, m.index).split("\n").length;
    if (!byLine.has(lineNum)) {
      byLine.set(lineNum, {
        file,
        line: lineNum,
        why: "timers/promises",
        text: (rawLines[lineNum - 1] ?? "").trim(),
      });
    }
  }

  PROMISE_EXEC_START_RE.lastIndex = 0;
  for (const m of stripped.matchAll(PROMISE_EXEC_START_RE)) {
    const startIdx = m.index;
    const afterArrow = startIdx + m[0].length;
    let isSleep = false;
    if (stripped[afterArrow] === "{") {
      const closeIdx = findMatching(stripped, afterArrow, "{", "}");
      if (closeIdx !== -1) {
        const body = stripped.slice(afterArrow + 1, closeIdx);
        // Every setTimeout inside a Promise executor must be bound to a timer
        // variable that is cancelled via clearTimeout(thatVar) OUTSIDE the
        // setTimeout(...) call itself (a real signal-wait deadline).
        for (const tm of body.matchAll(/\bsetTimeout\s*\(/g)) {
          const before = body.slice(0, tm.index);
          const assigned = before.match(
            /(?:\b(?:const|let|var)\s+)?(\w+)\s*=\s*$/,
          );
          const timerVar = assigned?.[1];
          const openParen = tm.index + tm[0].length - 1;
          const closeParen = findMatching(body, openParen, "(", ")");
          const outside =
            closeParen === -1
              ? ""
              : `${body.slice(0, tm.index)} ${body.slice(closeParen + 1)}`;
          const cancelled =
            timerVar !== undefined &&
            new RegExp(`\\bclearTimeout\\s*\\(\\s*${timerVar}\\s*\\)`).test(
              outside,
            ) &&
            SIGNAL_WAIT_RE.test(outside);
          if (!cancelled) {
            isSleep = true;
            break;
          }
        }
      }
    } else if (/^setTimeout\s*\(/.test(stripped.slice(afterArrow))) {
      isSleep = true;
    }
    if (!isSleep) continue;
    const lineNum = stripped.slice(0, startIdx).split("\n").length;
    if (!byLine.has(lineNum)) {
      byLine.set(lineNum, {
        file,
        line: lineNum,
        why: "setTimeout promise",
        text: (rawLines[lineNum - 1] ?? "").trim(),
      });
    }
  }

  return [...byLine.entries()].sort(([a], [b]) => a - b).map(([, hit]) => hit);
}

const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      out.push(...walk(join(dir, e.name)));
    } else if (TEST_EXT.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
  return out;
};

/** Every bare wait in the tree (including root-level test files). */
export function scan(baseDir: string): Hit[] {
  const hits: Hit[] = [];
  for (const file of walk(baseDir)) {
    const rel = relative(baseDir, file);
    if (!isTest(rel)) continue;
    hits.push(...scanText(readFileSync(file, "utf8"), rel));
  }
  return hits;
}

const main = () => {
  const hits = scan(root);
  if (hits.length > 0) {
    for (const h of hits)
      console.log(`no-test-sleeps: ${h.file}:${h.line}: ${h.why}: ${h.text}`);
    console.log(
      "no-test-sleeps: tests control time with fake timers or wait on a signal, never sleep (zero sleeps, no exemptions).",
    );
    process.exitCode = 1;
    return;
  }
  console.log("no-test-sleeps: ok, 0 sleeps");
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

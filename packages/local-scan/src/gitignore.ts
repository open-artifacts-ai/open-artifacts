// The .gitignore rules git would apply, enough of them to never offer a file
// the repository keeps out.

type Token =
  | { type: "char"; char: string }
  | { type: "one" }
  | { type: "class"; body: string; negated: boolean }
  /** `*`: any run without "/". */
  | { type: "star" }
  /** `**`: any run. */
  | { type: "all" }
  /** `**\/`: nothing, or any run ending in "/". */
  | { type: "dirs" };

export type IgnoreRule = {
  /** The folder of the .gitignore, relative to the repo root ("" for it). */
  base: string;
  tokens: Token[];
  negated: boolean;
  dirOnly: boolean;
};

/** Longer than any real path; keeps the work per file small. */
const MAX_PATTERN = 1000;

function tokenize(glob: string, anchored: boolean): Token[] {
  const out: Token[] = anchored ? [] : [{ type: "dirs" }];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] !== "*") out.push({ type: "star" });
      else if (glob[i + 2] === "/") {
        out.push({ type: "dirs" });
        i += 2;
      } else {
        out.push({ type: "all" });
        i += 1;
      }
    } else if (c === "?") out.push({ type: "one" });
    else if (c === "[" && glob.indexOf("]", i + 2) !== -1) {
      const end = glob.indexOf("]", i + 2);
      const body = glob.slice(i + 1, end);
      const negated = body.startsWith("!") || body.startsWith("^");
      out.push({ type: "class", body: body.slice(negated ? 1 : 0), negated });
      i = end;
    } else if (c === "\\" && i + 1 < glob.length)
      out.push({ type: "char", char: glob[++i] as string });
    else out.push({ type: "char", char: c });
  }
  return out;
}

function inClass(body: string, c: string): boolean {
  for (let i = 0; i < body.length; i++) {
    const from = body[i] as string;
    const to = body[i + 1] === "-" ? body[i + 2] : undefined;
    if (to !== undefined) {
      if (c >= from && c <= to) return true;
      i += 2;
    } else if (c === from) return true;
  }
  return false;
}

/**
 * Whether the whole path matches. Every position in the pattern is followed at
 * once, so the time is pattern length times path length, whatever the pattern.
 */
function matches(tokens: Token[], path: string): boolean {
  const size = tokens.length;
  let at = new Uint8Array(size + 1);
  /** Inside a `**\/`, waiting for its "/". */
  let within = new Uint8Array(size);
  at[0] = 1;
  // Positions reachable without reading anything.
  const skip = () => {
    for (let i = 0; i < size; i++) {
      const type = (tokens[i] as Token).type;
      if (at[i] && (type === "star" || type === "all" || type === "dirs"))
        at[i + 1] = 1;
    }
  };
  skip();
  for (const c of path) {
    const next = new Uint8Array(size + 1);
    const still = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      if (!at[i] && !within[i]) continue;
      const token = tokens[i] as Token;
      if (token.type === "dirs") {
        still[i] = 1;
        if (c === "/") next[i + 1] = 1;
      } else if (token.type === "all") next[i] = 1;
      else if (token.type === "star") {
        if (c !== "/") next[i] = 1;
      } else if (
        token.type === "char"
          ? token.char === c
          : c !== "/" &&
            (token.type === "one" || inClass(token.body, c) !== token.negated)
      )
        next[i + 1] = 1;
    }
    at = next;
    within = still;
    skip();
  }
  return at[size] === 1;
}

export function parseIgnore(content: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of content.split("\n")) {
    let line = raw.replace(/\r$/, "").trimEnd();
    if (!line || line.startsWith("#") || line.length > MAX_PATTERN) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    while (line.endsWith("/")) line = line.slice(0, -1);
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (!line) continue;
    rules.push({ base, tokens: tokenize(line, anchored), negated, dirOnly });
  }
  return rules;
}

/** `path` is relative to the repo root, with "/". The last matching rule wins. */
export function isIgnored(
  rules: IgnoreRule[],
  path: string,
  isDir: boolean,
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.base && !path.startsWith(`${rule.base}/`)) continue;
    const local = rule.base ? path.slice(rule.base.length + 1) : path;
    if (matches(rule.tokens, local)) ignored = !rule.negated;
  }
  return ignored;
}

// The .gitignore rules git would apply, enough of them to never offer a file
// the repository keeps out.

export type IgnoreRule = {
  /** The folder of the .gitignore, relative to the repo root ("" for it). */
  base: string;
  match: RegExp;
  negated: boolean;
  dirOnly: boolean;
};

function toRegExp(glob: string, anchored: boolean): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        out += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end === -1) out += "\\[";
      else {
        const body = glob.slice(i + 1, end).replace(/\\/g, "\\\\");
        out += `[${body.replace(/^!/, "^")}]`;
        i = end;
      }
    } else if (c === "\\" && i + 1 < glob.length) {
      out += (glob[++i] as string).replace(/[^A-Za-z0-9]/, "\\$&");
    } else out += c.replace(/[.+^${}()|\]\\]/, "\\$&");
  }
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${out}$`);
}

export function parseIgnore(content: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of content.split("\n")) {
    let line = raw.replace(/\r$/, "").replace(/(?<!\\)\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    line = line.replace(/\/+$/, "");
    const anchored = line.includes("/");
    line = line.replace(/^\//, "");
    if (!line) continue;
    try {
      rules.push({
        base,
        match: toRegExp(line, anchored),
        negated,
        dirOnly,
      });
    } catch {
      // A pattern we cannot read ignores nothing.
    }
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
    if (rule.match.test(local)) ignored = !rule.negated;
  }
  return ignored;
}

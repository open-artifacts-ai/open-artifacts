import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { mcpUrl } from "@oa/bus-adapter-claude-code";
import { BUS_CMD } from "@oa/bus-protocol";
import { parse } from "smol-toml";
import {
  CODEX_ENTRY,
  type Doc,
  headerKeys,
  joinLines,
  type Line,
  plain,
  readToml,
  same,
  scan,
  splitLines,
  str,
} from "./codex.ts";
import { isProxy } from "./machine-proxy.ts";

/**
 * Codex names tools after their TOML table. Keep that name, editing only
 * transport keys and journaling the original table for uninstall. Use the
 * machine proxy for the signed-in origin and keep explicit PAT credentials.
 */

/** The first Codex that sends `_meta.threadId` on MCP tool calls (#18093). */
export const CODEX_MIN_VERSION = "0.123.0";

const PROXY_CMD = "mcp-proxy";
/** The keys install writes for the proxy; they come off again to put the remote keys back. */
const OURS = ["command", "args", "env", "env_vars"] as const;
/** The remote entry's own keys the proxy takes over. */
const MOVED_KEYS = ["url", "bearer_token_env_var"] as const;
/** Remote or stdio keys the proxy cannot stand in for. */
const BLOCKING = [
  "auth",
  "bearer_token",
  "http_headers",
  "env_http_headers",
  "http_headers_helper",
  "oauth",
  "oauth_resource",
  "command",
  "args",
  "env",
  "env_vars",
  "cwd",
] as const;

export type CxEntryIo = {
  /** Codex's config.toml. */
  file: string;
  /** Where the moved lines are kept. */
  moved: string;
  /** Writes the config (atomically). */
  write: (text: string) => void;
  writeMoved: (data: string, file?: string) => void;
  /**
   * #3108: where the entries oa-bus does not proxy are recorded (names and the
   * origin, never a value), for the daemon's server check; and how it is written.
   */
  entries: string;
  writeEntries: (data: string) => void;
  /** The proxy's command line start: [oa-bus] or [node, entry]. */
  busBin: string[];
  /** OA_BUS_HOME when the bus lives elsewhere. */
  busHome?: string;
  /**
   * #2954: the person's PAT file for this instance
   * (`<home>/.open-artifacts/<hostSlug>-pat-token`). Present, it lets an entry
   * that signs in some other way (Codex's own OAuth, a plain url) still get the
   * proxy: the proxy reads the token from there, and the entry's own sign-in is
   * never touched.
   */
  patFile?: string;
  machine?: string;
  defaultName?: string | false;
};

type Moved = {
  name: string;
  origin: string;
  /** The user's lines for the keys install took over, verbatim. */
  lines: string[];
  /** The table's text as the user had it, and as install wrote it. */
  original: string;
  swapped: string;
};

const isRecord = (v: unknown): v is Doc =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function readMoved(path: string): Moved | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      isRecord(v) &&
      typeof v.name === "string" &&
      typeof v.origin === "string" &&
      Array.isArray(v.lines) &&
      v.lines.every((l) => typeof l === "string") &&
      typeof v.original === "string" &&
      typeof v.swapped === "string"
    )
      return v as unknown as Moved;
  } catch {}
  return undefined;
}

/** Whether a moved entry is waiting to be put back. */
export const hasMoved = (io: CxEntryIo) => readMoved(io.moved) !== undefined;

const servers = (doc: Doc): Doc =>
  isRecord(doc.mcp_servers) ? doc.mcp_servers : {};

const isInstance = (e: Doc, origin: string) => {
  if (typeof e.url !== "string") return false;
  try {
    const u = new URL(e.url);
    return (
      u.origin === origin &&
      u.pathname.replace(/\/+$/, "") === "/mcp" &&
      !u.search &&
      !u.hash &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
};

/** An environment variable's name as Codex and a shell take it. */
const VAR = /^[A-Za-z_][A-Za-z0-9_]*$/;

const keyOf = (line: string): string | undefined =>
  /^\s*("([^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=/
    .exec(line)?.[1]
    ?.replace(/^["']|["']$/g, "");

/** The line range [from, to] of `[mcp_servers.<name>]`'s own keys (after its header, before the next table). */
function ownLines(
  lines: Line[],
  name: string,
): { header: number; from: number; to: number } | "none" | "many" {
  const kinds = scan(lines.map((l) => l.text));
  const heads: number[] = [];
  kinds.forEach((k, i) => {
    if (typeof k !== "object") return;
    try {
      const ks = headerKeys(k.header);
      if (ks.length === 2 && ks[0] === "mcp_servers" && ks[1] === name)
        heads.push(i);
    } catch {}
  });
  if (heads.length === 0) return "none";
  if (heads.length > 1) return "many";
  const header = heads[0] as number;
  let to = lines.length;
  for (let i = header + 1; i < lines.length; i++)
    if (typeof kinds[i] === "object") {
      to = i;
      break;
    }
  // Blank lines and comments before the next table stay with the next table.
  let end = to;
  while (end > header + 1 && kinds[end - 1] === "blank") end--;
  return { header, from: header + 1, to: end };
}

/** The table's own lines with `remove` keys cut and `add` lines put right after the header. */
function edit(
  text: string,
  name: string,
  remove: readonly string[],
  add: string[],
): { next: string; before: string; after: string } | undefined {
  const lines = splitLines(text);
  const at = ownLines(lines, name);
  if (typeof at === "string") return undefined;
  const eol = lines[at.header]?.eol || "\n";
  const body = lines.slice(at.from, at.to);
  const kept = body.filter((l) => {
    const k = keyOf(l.text);
    return k === undefined || !remove.includes(k);
  });
  const fresh = add.map((t) => ({ text: t, eol }));
  const span = (ls: Line[]) =>
    joinLines(lines.slice(at.header, at.header + 1).concat(ls));
  const out = [
    ...lines.slice(0, at.header + 1),
    ...fresh,
    ...kept,
    ...lines.slice(at.to),
  ];
  return {
    next: joinLines(out),
    before: span(body),
    after: span([...fresh, ...kept]),
  };
}

/** Another entry is already swapped for the proxy: one at most, so uninstall can put it back. */
function otherSwapped(
  io: CxEntryIo,
  doc: Doc,
  name: string,
): string | undefined {
  const m = readMoved(io.moved);
  if (!m || m.name === name) return undefined;
  const cur = servers(doc)[m.name];
  return isRecord(cur) && ourEntry(cur, m.origin) ? m.name : undefined;
}

type Plan =
  | { kind: "none" }
  | { kind: "create"; name: string }
  /** #3108: an entry that signs in by itself (OAuth): left as it is, linked by the daemon's server check. */
  | { kind: "link" }
  | { kind: "note"; note: string }
  | { kind: "ours"; name: string; entry: Doc }
  | { kind: "swap"; name: string; entry: Doc; cred: Cred };

const proxyArgs = (origin: string, cred: Cred) =>
  cred.machine
    ? ["mcp-artifacts", "--instance", origin]
    : [
        PROXY_CMD,
        "--instance",
        origin,
        "--for",
        "codex",
        ...(cred.tokenEnv !== undefined
          ? ["--token-env", cred.tokenEnv]
          : ["--token-file", cred.tokenFile]),
      ];

/** How the proxy gets its /mcp credential (#2954: an entry's own, or a file). */
type Cred =
  | { machine: true; tokenEnv?: undefined; tokenFile?: undefined }
  | { machine?: undefined; tokenEnv: string; tokenFile?: undefined }
  | {
      machine?: undefined;
      tokenEnv?: undefined;
      tokenFile: string;
    };

/** The CLI and Desktop spell the Pages command differently. Without
 * --instance both use main, even when other instances are enrolled. */
function pagesCommand(args: unknown[]) {
  const end = args.at(-2) === "--instance" ? args.length - 2 : args.length;
  const start =
    args[end - 1] === "mcp-artifacts"
      ? end - 1
      : args[end - 2] === "mcp" && args[end - 1] === "open-artifacts"
        ? end - 2
        : -1;
  if (start < 0) return undefined;
  return { start, instance: end === args.length ? undefined : args[end + 1] };
}

export function desktopCodexBin(busHome: string) {
  const dir = join(busHome, "runtime", "desktop");
  return [
    join(dir, process.platform === "win32" ? "node.exe" : "node"),
    join(dir, "oa-bus.mjs"),
  ];
}

// A matching argument to an unrelated program isn't a signed-in proxy. Match
// the oa-bus executable, the wired adapter's exact launcher or Desktop's copy.
function pagesLauncher(doc: Doc, entry: Doc, busHome: string) {
  if (typeof entry.command !== "string" || !Array.isArray(entry.args))
    return false;
  const cmd = pagesCommand(entry.args);
  if (!cmd || entry.url !== undefined) return false;
  if (
    cmd.start === 0 &&
    /^oa-bus(?:\.exe|\.cmd)?$/i.test(basename(entry.command))
  )
    return true;
  const argv = [entry.command, ...entry.args.slice(0, cmd.start)];
  const bus = servers(doc)[CODEX_ENTRY];
  return (
    same(argv, desktopCodexBin(busHome)) ||
    (isRecord(bus) &&
      Array.isArray(bus.args) &&
      same(argv, [bus.command, ...bus.args.slice(0, -2)]))
  );
}

/** Machine proxy or legacy `mcp-proxy --for codex` for this instance. */
function ourEntry(e: Doc, origin: string): Cred | undefined {
  if (typeof e.command !== "string" || !Array.isArray(e.args)) return undefined;
  if (isProxy(e, origin)) return { machine: true };
  const a = e.args as unknown[];
  const i = a.lastIndexOf(PROXY_CMD);
  if (i < 0 || a[i + 1] !== "--instance" || a[i + 2] !== origin)
    return undefined;
  if (a[i + 3] !== "--for" || a[i + 4] !== "codex") return undefined;
  if (a[i + 5] === "--token-env" && typeof a[i + 6] === "string")
    return { tokenEnv: a[i + 6] as string };
  if (a[i + 5] === "--token-file" && typeof a[i + 6] === "string")
    return { tokenFile: a[i + 6] as string };
  return undefined;
}

/** Match by transport and origin, never by the user's choice of table name. */
function codexArtifactsEntries(doc: Doc, origin: string, primary = false) {
  return Object.entries(servers(doc)).flatMap(([name, entry]) => {
    if (name === CODEX_ENTRY || !isRecord(entry)) return [];
    let cred = ourEntry(entry, origin);
    // Recognize a user or Desktop launcher without taking ownership of it
    // in the install/uninstall receipt.
    if (
      !cred &&
      typeof entry.command === "string" &&
      Array.isArray(entry.args)
    ) {
      const cmd = pagesCommand(entry.args);
      if (
        cmd &&
        (cmd.instance === undefined
          ? primary
          : cmd.instance === origin || cmd.instance === `${origin}/`)
      )
        cred = { machine: true };
    }
    return cred || isInstance(entry, origin) ? [{ name, entry, cred }] : [];
  });
}

/** Desktop pins even the default home. A proxy in a different home does not
 * use this installation's credential, even if the instance URL matches. */
export function codexConnections(
  doc: Doc,
  origin: string,
  primary: boolean,
  home: string,
  busHome = join(home, ".oa-bus"),
) {
  return codexArtifactsEntries(doc, origin, primary).filter(
    ({ entry, cred }) => {
      if (entry.enabled === false || entry.disabled === true) return false;
      if (!cred) return true;
      if (cred.machine && !pagesLauncher(doc, entry, busHome)) return false;
      const pinned = isRecord(entry.env) ? entry.env.OA_BUS_HOME : undefined;
      return (pinned ?? join(home, ".oa-bus")) === busHome;
    },
  );
}

export function freeCodexName(doc: Doc, base: string) {
  let name = base;
  for (let i = 2; Object.hasOwn(servers(doc), name); i++) name = `${base}-${i}`;
  return name;
}

function plan(
  doc: Doc,
  origin: string,
  patFile?: string,
  machine?: string,
  defaultName?: string | false,
): Plan {
  for (const [name, e] of Object.entries(servers(doc))) {
    if (name === CODEX_ENTRY || !isRecord(e)) continue;
    const ours = ourEntry(e, origin);
    if (ours) {
      // #2954: a token-file entry whose PAT is gone has no credential at all,
      // and the proxy keeps starting. Say so on every install and doctor run:
      // the fix is to save the PAT again, or uninstall to get the entry back.
      if (
        ours.tokenFile !== undefined &&
        !(
          machine === origin &&
          (ours.tokenFile === patFile || defaultName !== undefined)
        ) &&
        !existsSync(ours.tokenFile)
      )
        return {
          kind: "note",
          note: `the ${name} entry in the Codex config reaches Open Artifacts through oa-bus, but its PAT file ${ours.tokenFile} is gone, so Codex has no token and its tools fail. Save a PAT there again, or run ${BUS_CMD} uninstall to put your own entry back.`,
        };
      return { kind: "ours", name, entry: e };
    }
    if (!isInstance(e, origin)) continue;
    if (e.enabled === false) {
      if (machine === origin) return { kind: "none" };
      continue;
    }
    const left = (why: string): Plan => ({
      kind: "note",
      note: `left the ${name} entry in the Codex config as it is: ${why} Its tools still work, but Codex won't show as its own session on pages.`,
    });
    try {
      mcpUrl(origin);
    } catch {
      return left(
        "oa-bus only passes on https addresses, or http to localhost.",
      );
    }
    // A non-local environment would run oa-bus somewhere else; Codex rejects auth on a stdio entry.
    if (
      e.auth !== undefined ||
      (e.environment_id !== undefined && e.environment_id !== "local")
    )
      return left("it is written in a form oa-bus can't edit.");
    const blocker = BLOCKING.find((k) => e[k] !== undefined);
    const tokenEnv = e.bearer_token_env_var;
    if (typeof tokenEnv === "string" && VAR.test(tokenEnv)) {
      if (blocker !== undefined)
        return left(
          "it signs in with another kind of token that oa-bus can't pass on.",
        );
      return {
        kind: "swap",
        name,
        entry: e,
        cred:
          machine === origin && defaultName !== undefined
            ? { machine: true }
            : { tokenEnv },
      };
    }
    // #2954: no token variable of its own. The proxy can still carry the proof
    // when this machine holds a PAT file: the sign-in the entry would use stays
    // exactly as it is, untouched, and oa-bus uninstall puts the entry back.
    if (machine === origin && blocker === undefined && tokenEnv === undefined)
      return { kind: "swap", name, entry: e, cred: { machine: true } };
    if (blocker === undefined && patFile !== undefined && existsSync(patFile))
      return { kind: "swap", name, entry: e, cred: { tokenFile: patFile } };
    // #3108: no PAT is asked for. The entry stays untouched; the daemon links
    // its calls by asking the server which call it saw.
    return { kind: "link" };
  }
  if (machine === origin && defaultName !== false) {
    return {
      kind: "create",
      name: freeCodexName(doc, defaultName ?? "open-artifacts"),
    };
  }
  return { kind: "none" };
}

/** Legacy PAT attestation reads the primary receipt. Machine attestation reads
 * config.toml and supports any number of aliases, each with its own backup. */
function entryPlans(
  io: CxEntryIo,
  doc: Doc,
  origin: string,
): { io: CxEntryIo; plan: Plan }[] {
  if (io.machine !== origin)
    return [{ io, plan: plan(doc, origin, io.patFile, io.machine) }];
  const candidates = codexArtifactsEntries(
    doc,
    origin,
    io.defaultName === undefined,
  );
  const plans: Plan[] = candidates.length
    ? candidates.map(({ name, entry, cred }) =>
        cred?.machine
          ? { kind: "none" }
          : plan(
              { mcp_servers: { [name]: entry } },
              origin,
              io.patFile,
              io.machine,
              io.defaultName,
            ),
      )
    : [plan(doc, origin, io.patFile, io.machine, io.defaultName)];
  const pat = plans.find((p) => p.kind === "swap" && p.cred.tokenEnv);
  const primary =
    readMoved(io.moved)?.name ?? (pat?.kind === "swap" ? pat.name : undefined);
  let first = primary;
  return plans.map((p) => {
    if (!("name" in p)) return { io, plan: p };
    const suffix = createHash("sha256").update(p.name).digest("hex");
    const file = io.moved + "." + suffix;
    if (io.defaultName === undefined && !existsSync(file)) first ??= p.name;
    if (p.name === first) return { io, plan: p };
    if (p.kind === "swap" && !p.cred.machine)
      return { io, plan: { kind: "link" } };
    return {
      io: {
        ...io,
        moved: file,
        writeMoved: (data) => io.writeMoved(data, file),
      },
      plan: p,
    };
  });
}

/**
 * Whether an entry waits to be swapped: its name, so the caller can check the
 * Codex version first (only then is it worth asking). A note comes back for
 * an entry that must stay.
 */
export function pendingEntry(
  io: CxEntryIo,
  origin: string,
): { name: string; create: boolean } | { note: string } | undefined {
  const { doc } = readToml(io.file);
  const all = entryPlans(io, doc, origin);
  const candidate =
    all.find((x) => x.plan.kind === "swap" || x.plan.kind === "create") ??
    all.find((x) => x.plan.kind === "note");
  if (!candidate) return;
  const p = candidate.plan;
  if (p.kind === "swap" || p.kind === "create") {
    const other = otherSwapped(candidate.io, doc, p.name);
    if (other !== undefined)
      return {
        note: `left the ${p.name} entry in ${io.file} as it is: the ${other} entry is already the oa-bus proxy, and only one can be. Its tools still work, but Codex won't show as its own session on pages.`,
      };
    return { name: p.name, create: p.kind === "create" };
  }
  if (p.kind === "note") return { note: p.note };
  return undefined;
}

const wantEntry = (io: CxEntryIo, origin: string, cred: Cred) => {
  const add = [
    `command = ${str(io.busBin[0] as string)}`,
    `args = [${[...io.busBin.slice(1), ...proxyArgs(origin, cred)].map(str).join(", ")}]`,
    // A token variable is passed on by name; a PAT file is read by the proxy.
    ...(cred.tokenEnv !== undefined
      ? [`env_vars = [${str(cred.tokenEnv)}]`]
      : []),
    ...(io.busHome ? [`env = { OA_BUS_HOME = ${str(io.busHome)} }`] : []),
  ];
  return add;
};

/** The doc is as before but for this one table, which must read as `entry`. */
function checked(
  file: string,
  before: Doc,
  next: string,
  name: string,
  entry: unknown,
) {
  let doc: Doc;
  try {
    doc = readTomlText(next);
  } catch {
    throw new Error(`editing ${file} went wrong; left it untouched`);
  }
  const rest = (d: Doc) => {
    const c = plain(d) as Doc;
    if (isRecord(c.mcp_servers)) delete c.mcp_servers[name];
    return c;
  };
  if (!same(servers(doc)[name], plain(entry)) || !same(rest(doc), rest(before)))
    throw new Error(`editing ${file} went wrong; left it untouched`);
  return next;
}

const readTomlText = (text: string) => parse(text) as Doc;

export type Outcome = { notes: string[] };

/**
 * Swaps the instance's entry for the proxy, and brings an earlier proxy entry
 * up to date. The moved file is written before the config is. Throws for a
 * config that cannot be read. The caller has checked the Codex version.
 */
export function installEntry(io: CxEntryIo, origin: string): Outcome {
  const out = {
    notes: entryPlans(io, readToml(io.file).doc, origin).flatMap(
      (candidate) => swapEntry(candidate.io, origin, candidate.plan).notes,
    ),
  };
  // #3108: whatever is left as a remote entry for the instance is recorded,
  // from the config as it is now (a swapped entry is no longer one).
  recordEntries(io, origin);
  return out;
}

/** Entry keys in the config whose url is the instance's /mcp, as they stand. */
function remoteEntries(io: CxEntryIo, origin: string): string[] {
  const { doc } = readToml(io.file);
  return codexArtifactsEntries(doc, origin)
    .filter(({ entry, cred }) => entry.enabled !== false && !cred)
    .map(({ name }) => name);
}

/**
 * Writes the instance's entry in the recorded list, names and origin only.
 * Nothing is written when it is already as it should be; an empty list for
 * the last instance removes the file.
 */
export function recordEntries(io: CxEntryIo, origin: string): void {
  try {
    const names = remoteEntries(io, origin);
    let had: { origin: string; names: string[] }[] = [];
    let before: string | undefined;
    try {
      before = readFileSync(io.entries, "utf8");
      const v: unknown = JSON.parse(before);
      const list = isRecord(v) ? v.instances : undefined;
      if (Array.isArray(list))
        had = list.filter(
          (i): i is { origin: string; names: string[] } =>
            isRecord(i) &&
            typeof i.origin === "string" &&
            Array.isArray(i.names) &&
            i.names.every((n) => typeof n === "string"),
        );
    } catch {}
    const next = [
      ...had.filter((i) => i.origin !== origin),
      ...(names.length > 0 ? [{ origin, names }] : []),
    ];
    if (next.length === 0) {
      if (before !== undefined) rmSync(io.entries, { force: true });
      return;
    }
    const text = `${JSON.stringify({ instances: next }, null, 2)}\n`;
    if (text !== before) io.writeEntries(text);
  } catch {}
}

function swapEntry(io: CxEntryIo, origin: string, p: Plan): Outcome {
  const { text, doc } = readToml(io.file);
  if (p.kind === "note") return { notes: [p.note] };
  if (p.kind === "none" || p.kind === "link") return { notes: [] };
  if (p.kind === "swap" || p.kind === "create") {
    const other = otherSwapped(io, doc, p.name);
    if (other !== undefined)
      return {
        notes: [
          `left the ${p.name} entry in ${io.file} as it is: the ${other} entry is already the oa-bus proxy, and only one can be. Its tools still work, but Codex won't show as its own session on pages.`,
        ],
      };
  }
  if (p.kind === "create") {
    if (readMoved(io.moved))
      return { notes: ["Kept the previously recorded Codex MCP entry."] };
    const block = `[mcp_servers.${str(p.name)}]\n${wantEntry(io, origin, { machine: true }).join("\n")}\n`;
    const next = text + (text.endsWith("\n") || !text ? "" : "\n") + block;
    checked(io.file, doc, next, p.name, servers(readTomlText(block))[p.name]);
    io.writeMoved(
      JSON.stringify({
        name: p.name,
        origin,
        original: "",
        swapped: block,
        lines: [],
      }),
    );
    io.write(next);
    return { notes: [] };
  }
  if (p.kind === "ours") {
    const old = ourEntry(p.entry, origin) as Cred;
    if (old.machine) return { notes: [] };
    if (
      io.machine &&
      (!same(
        [p.entry.command, ...(p.entry.args as unknown[]).slice(0, -7)],
        io.busBin,
      ) ||
        (isRecord(p.entry.env) ? p.entry.env.OA_BUS_HOME : undefined) !==
          io.busHome)
    )
      return { notes: [`Kept the custom Codex proxy in ${io.file}.`] };
    const cred =
      io.machine === origin &&
      (io.defaultName !== undefined ||
        (old.tokenFile && old.tokenFile === io.patFile))
        ? ({ machine: true } as const)
        : old;
    const e = edit(text, p.name, OURS, wantEntry(io, origin, cred));
    if (!e) return { notes: [] };
    if (e.next === text) return { notes: [] };
    const m = readMoved(io.moved);
    const want = { ...(plain(p.entry) as Doc) };
    for (const k of OURS) delete want[k];
    const fresh = plain(
      readTomlText(`[x]\n${wantEntry(io, origin, cred).join("\n")}\n`).x,
    ) as Doc;
    const next = checked(io.file, doc, e.next, p.name, { ...want, ...fresh });
    if (m)
      io.writeMoved(`${JSON.stringify({ ...m, swapped: e.after }, null, 2)}\n`);
    else if (cred.machine) {
      const lines = linesOf(e.before)
        .map((l) => l.text)
        .filter((l) => OURS.includes(keyOf(l) as never));
      io.writeMoved(
        JSON.stringify({
          name: p.name,
          origin,
          original: e.before,
          swapped: e.after,
          lines,
        } satisfies Moved),
      );
    }
    io.write(next);
    return { notes: [] };
  }
  const lines = splitLines(text);
  const at = ownLines(lines, p.name);
  if (typeof at === "string")
    return {
      notes: [
        `left the ${p.name} entry in ${io.file} as it is: it is written in a form oa-bus can't edit. Its tools still work, but Codex won't show as its own session on pages.`,
      ],
    };
  const mine = lines
    .slice(at.from, at.to)
    .filter((l) => MOVED_KEYS.includes(keyOf(l.text) as never))
    .map((l) => l.text);
  // `url` is always there; the bearer line only when that is the credential.
  const need = p.entry.bearer_token_env_var !== undefined ? 2 : 1;
  const e = edit(text, p.name, MOVED_KEYS, wantEntry(io, origin, p.cred));
  if (!e || mine.length !== need)
    return {
      notes: [
        `left the ${p.name} entry in ${io.file} as it is: it is written in a form oa-bus can't edit. Its tools still work, but Codex won't show as its own session on pages.`,
      ],
    };
  const want = { ...(plain(p.entry) as Doc) };
  for (const k of MOVED_KEYS) delete want[k];
  const fresh = plain(
    readTomlText(`[x]\n${wantEntry(io, origin, p.cred).join("\n")}\n`).x,
  ) as Doc;
  const next = checked(io.file, doc, e.next, p.name, { ...want, ...fresh });
  io.writeMoved(
    `${JSON.stringify({ name: p.name, origin, lines: mine, original: e.before, swapped: e.after } satisfies Moved, null, 2)}\n`,
  );
  io.write(next);
  return {
    notes: [
      `Codex now reaches Open Artifacts through oa-bus (the ${p.name} entry in ${io.file}). ${
        p.cred.machine
          ? "It uses the signed-in machine credential."
          : p.cred.tokenEnv !== undefined
            ? `It sends the token in ${p.cred.tokenEnv}.`
            : `Codex's Pages calls now go out with the PAT in ${p.cred.tokenFile}, not with the sign-in this entry had; that sign-in stays where it is, unused.`
      } To undo, run ${BUS_CMD} uninstall: it puts your entry back.`,
    ],
  };
}

/**
 * Puts the user's lines back in the table, unless they have changed it into
 * something that is no longer our proxy. Returns whether it was put back.
 * Throws when the config cannot be read or written; the moved file stays then.
 */
export function restoreEntry(io: CxEntryIo): boolean {
  const dir = dirname(io.moved);
  const prefix = basename(io.moved) + ".";
  let put = false;
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (
        name.startsWith(prefix) &&
        /^[a-f0-9]{64}$/.test(name.slice(prefix.length))
      )
        put = restoreReceipt({ ...io, moved: join(dir, name) }) || put;
    }
  }
  return restoreReceipt(io) || put;
}

function restoreReceipt(io: CxEntryIo): boolean {
  const m = readMoved(io.moved);
  if (!m) {
    rmSync(io.entries, { force: true });
    return false;
  }
  let put = false;
  if (existsSync(io.file)) {
    const { text, doc } = readToml(io.file);
    const cur = servers(doc)[m.name];
    const lines = splitLines(text);
    const at = ownLines(lines, m.name);
    if (isRecord(cur) && ourEntry(cur, m.origin) && typeof at !== "string") {
      // Untouched since install: the user's own bytes go back. Edited: only
      // our keys come off and the user's lines go back in.
      const same_ = joinLines(lines.slice(at.header, at.to)) === m.swapped;
      if (!same_) {
        const installed = servers(readTomlText(m.swapped))[m.name];
        if (
          isRecord(installed) &&
          isProxy(installed, m.origin) &&
          (!m.original || OURS.some((k) => !same(cur[k], installed[k])))
        ) {
          // The user replaced the transport or customized a server we created.
          rmSync(io.moved, { force: true });
          return false;
        }
      }
      const out = same_
        ? joinLines([
            ...lines.slice(0, at.header),
            ...linesOf(m.original),
            ...lines.slice(at.to),
          ])
        : edit(text, m.name, OURS, m.lines)?.next;
      if (out === undefined)
        throw new Error(
          `${io.file}: the ${m.name} table is not in a form oa-bus can edit`,
        );
      const want = { ...(plain(cur) as Doc) };
      for (const k of OURS) delete want[k];
      const orig = plain(readTomlText(`[x]\n${m.lines.join("\n")}\n`).x) as Doc;
      io.write(
        m.original
          ? checked(io.file, doc, out, m.name, { ...want, ...orig })
          : out,
      );
      put = true;
    }
  }
  rmSync(io.moved, { force: true });
  rmSync(io.entries, { force: true });
  return put;
}

/** `text` as lines, without the empty piece after a final line ending. */
function linesOf(text: string): Line[] {
  const ls = splitLines(text);
  const last = ls.at(-1);
  if (last && last.text === "" && last.eol === "") ls.pop();
  return ls;
}

/**
 * The first program a Codex proxy entry runs that is not there: an absolute
 * path that does not exist, or a bare name not on PATH. Undefined when there
 * is no proxy entry or it is fine.
 */
export function proxyProgramMissing(
  doc: Doc,
  which: (cmd: string) => boolean,
): { name: string; missing: string } | undefined {
  for (const [name, e] of Object.entries(servers(doc))) {
    if (!isRecord(e) || e.enabled === false || typeof e.command !== "string")
      continue;
    const a = Array.isArray(e.args) ? (e.args as unknown[]) : [];
    const machine = pagesCommand(a)?.start ?? -1;
    const i = machine >= 0 ? machine : a.lastIndexOf(PROXY_CMD);
    if (
      i < 0 ||
      (machine < 0 && (a[i + 3] !== "--for" || a[i + 4] !== "codex"))
    )
      continue;
    for (const part of [e.command, ...a.slice(0, i)]) {
      if (typeof part !== "string") continue;
      if (isAbsolute(part) ? !existsSync(part) : !which(part))
        return { name, missing: part };
    }
  }
  return undefined;
}

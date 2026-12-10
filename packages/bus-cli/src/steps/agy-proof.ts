import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { mcpUrl } from "@oa/bus-adapter-claude-code";
import {
  agyEntryAt,
  agyEntryText,
  type Doc,
  insertAgyEntry,
  parseAgyMcp,
  removeAgyMcp,
  setAgyEntryText,
} from "@oa/bus-adapter-mcp-json";
import { setAgyPageGrants } from "./agy-rule.ts";
import {
  assertTrustedDir,
  assertTrustedFile,
  verifyTrustedDirChain,
} from "./antigravity.ts";
import { isProxy, proxyCommand } from "./machine-proxy.ts";

/** Antigravity supplies the conversation identity in MCP metadata. The
 * signed-in hub uses the local machine proxy for authentication. Older
 * installations without a machine credential keep their native HTTP path. */

/** The env variable the removed agy proxy read the entry's token from (kept for upgrade unwrap/restore). */
export const AGY_TOKEN_ENV = "OA_PAGES_TOKEN";
const PROXY_CMD = "mcp-proxy";
/** Stands for the token in the kept text: the token is never written twice. */
const TOKEN_MARK = "{{oa-bus:pages-token}}";
/** A bearer token as one JSON string holds it without escapes. */
const PLAIN_TOKEN = /^[A-Za-z0-9._~+/=-]{8,4096}$/;

export type AgyTarget = { origin: string; name?: string; create?: boolean };

export type AgyEntryIo = {
  /** agy's mcp_config.json. */
  file: string;
  settings?: string;
  /** Where installer-owned entries (and any legacy swapped originals) are recorded (0600). */
  moved: string;
  /** Optional trusted root directory for `file` and its sibling `.oa-bus-claims` directory. */
  fileRoot?: string;
  /**
   * Permit Linux UPG `umask 0002` (`0o775`) on standalone `file` ancestor dirs
   * (e.g. `~/.gemini` and `~/.gemini/config`) while still rejecting symlinks,
   * foreign ownership, world-writable (`0o002`), and any group/world-writable
   * `.oa-bus-claims` dir or claim file.
   */
  allowFileAncestorGroupWrite?: boolean;
  /** Allow creating missing parent dirs under `fileRoot` after verifying existing ancestors (standalone only). */
  createFileParentDir?: boolean;
  /** Optional trusted root directory for `moved` restore records. */
  movedRoot?: string;
  /** Optional custom reader (e.g. strict trust-chain + O_NOFOLLOW for T3 provider configs). */
  read?: () => string;
  write: (text: string) => void;
  writeMoved: (data: string) => void;
  /** OA_BUS_HOME when the bus lives elsewhere. */
  busHome?: string;
  machine?: { origin: string; busBin: string[] };
};

type Moved = {
  name: string;
  origin: string;
  instance?: string;
  /** The user's entry text, with TOKEN_MARK for the token when a legacy proxy swapped it. */
  original: string | null;
  /** Digest of an installer-created entry, to preserve later user edits. */
  createdDigest?: string;
  native?: boolean;
  proxy?: boolean;
};

const isRecord = (v: unknown): v is Doc =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function currentUid(): number | undefined {
  if (process.platform === "win32") return undefined;
  return process.getuid?.();
}

/**
 * Verifies every directory segment from `rootDir` down to `targetDir` when
 * `rootDir` is given (or `targetDir` itself otherwise). Returns `undefined` if
 * any segment does not yet exist (`ENOENT`); throws if any existing segment is
 * a symlink, non-directory, foreign-owned, or has unsafe write permissions.
 */
function verifyOptionalTrustedDirChain(
  targetDir: string,
  rootDir: string | undefined,
  expectedUid: number | undefined,
  opts?: { allowRootGroupWrite?: boolean; allowGroupWrite?: boolean },
): Stats | undefined {
  const target = resolve(targetDir);
  if (rootDir === undefined) {
    try {
      return assertTrustedDir(target, expectedUid, {
        allowGroupWrite: opts?.allowGroupWrite || opts?.allowRootGroupWrite,
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  }
  const root = resolve(rootDir);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `${target} is outside trusted root ${root}; left it untouched`,
    );
  }
  const rootOpts =
    opts?.allowGroupWrite || opts?.allowRootGroupWrite
      ? { allowGroupWrite: true }
      : undefined;
  const childOpts = opts?.allowGroupWrite
    ? { allowGroupWrite: true }
    : undefined;
  let cur = root;
  let lastStat: Stats;
  try {
    lastStat = assertTrustedDir(cur, expectedUid, rootOpts);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  if (rel !== "") {
    for (const segment of rel.split(sep)) {
      if (!segment || segment === ".") continue;
      cur = join(cur, segment);
      try {
        lastStat = assertTrustedDir(cur, expectedUid, childOpts);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw e;
      }
    }
  }
  return lastStat;
}

function readFdRegular(
  path: string,
  noFollow: boolean,
  strictPerms = false,
): string | undefined {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (noFollow ? (constants.O_NOFOLLOW ?? 0) : 0),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (strictPerms) {
      assertTrustedFile(path, st, currentUid());
    } else {
      if (!st.isFile()) {
        throw new Error(`${path} is not a regular file; left it untouched`);
      }
      const uid = currentUid();
      if (uid !== undefined && st.uid !== uid) {
        throw new Error(
          `${path} is not owned by the current user; left it untouched`,
        );
      }
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function readMoved(io: Pick<AgyEntryIo, "moved" | "movedRoot">): Moved[] {
  const uid = currentUid();
  if (
    !verifyOptionalTrustedDirChain(dirname(io.moved), io.movedRoot, uid, {
      allowRootGroupWrite: true,
    })
  ) {
    return [];
  }
  const raw = readFdRegular(io.moved, true, true);
  if (raw === undefined) return [];
  try {
    const v: unknown = JSON.parse(raw);
    const list = isRecord(v) && Array.isArray(v.entries) ? v.entries : [];
    return list.filter(
      (e): e is Moved =>
        isRecord(e) &&
        typeof e.name === "string" &&
        typeof e.origin === "string" &&
        (e.instance === undefined || typeof e.instance === "string") &&
        (typeof e.original === "string" ||
          (e.original === null && typeof e.createdDigest === "string")),
    );
  } catch {
    return [];
  }
}

function unlinkMovedSafe(io: Pick<AgyEntryIo, "moved" | "movedRoot">): void {
  const uid = currentUid();
  if (
    !verifyOptionalTrustedDirChain(dirname(io.moved), io.movedRoot, uid, {
      allowRootGroupWrite: true,
    })
  ) {
    return;
  }
  let st: Stats;
  try {
    st = lstatSync(io.moved);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  assertTrustedFile(io.moved, st, uid);
  try {
    unlinkSync(io.moved);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

function verifyClaimFile(
  claimPath: string,
  expectedUid: number | undefined,
  allowMissing = false,
): boolean {
  let fd: number;
  try {
    fd = openSync(
      claimPath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (e) {
    if (allowMissing && (e as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw e;
  }
  try {
    assertTrustedFile(claimPath, fstatSync(fd), expectedUid);
    return true;
  } finally {
    closeSync(fd);
  }
}

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const entryDigest = (text: string, name: string) => {
  const raw = agyEntryText(text, name);
  return raw === undefined ? undefined : digest(raw);
};

// All bus homes share agy's config. Store one claim per home beside it;
// the raw entry digest scopes claims to the exact installer-created value.
function nativeClaim(io: AgyEntryIo, name: string, fingerprint: string) {
  const dir = `${io.file}.oa-bus-claims`;
  const parentDir = dirname(io.file);
  const prefix = `${digest(JSON.stringify([name, fingerprint]))}.`;
  const mine = prefix + digest(io.moved);
  const path = join(dir, mine);
  const uid = currentUid();

  const parentOpts = io.allowFileAncestorGroupWrite
    ? { allowGroupWrite: true }
    : undefined;

  const verifyParent = (allowMissing: boolean): Stats | undefined => {
    if (io.fileRoot !== undefined) {
      if (allowMissing) {
        return verifyOptionalTrustedDirChain(
          parentDir,
          io.fileRoot,
          uid,
          parentOpts,
        );
      }
      return verifyTrustedDirChain(io.fileRoot, parentDir, uid, parentOpts);
    }
    try {
      return assertTrustedDir(parentDir, uid, { allowGroupWrite: true });
    } catch (e) {
      if (allowMissing && (e as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw e;
    }
  };

  const verifyClaimsDir = (
    allowMissing: boolean,
  ): { parent: Stats; claims: Stats } | undefined => {
    const parent = verifyParent(allowMissing);
    if (!parent) return undefined;
    try {
      const claims = assertTrustedDir(dir, uid);
      return { parent, claims };
    } catch (e) {
      if (allowMissing && (e as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw e;
    }
  };

  const assertSameDir = (expected: { parent: Stats; claims: Stats }) => {
    const curParent = verifyParent(false);
    if (
      !curParent ||
      curParent.dev !== expected.parent.dev ||
      curParent.ino !== expected.parent.ino
    ) {
      throw new Error(
        `${parentDir} changed during operation; left it untouched`,
      );
    }
    const curClaims = assertTrustedDir(dir, uid);
    if (
      curClaims.dev !== expected.claims.dev ||
      curClaims.ino !== expected.claims.ino
    ) {
      throw new Error(`${dir} changed during operation; left it untouched`);
    }
  };

  const owners = () => {
    const dirStat = verifyClaimsDir(true);
    if (!dirStat) return [];
    const matched = readdirSync(dir).filter(
      (f) =>
        f.startsWith(prefix) && /^[a-f0-9]{64}$/.test(f.slice(prefix.length)),
    );
    const verified: string[] = [];
    for (const f of matched) {
      if (verifyClaimFile(join(dir, f), uid, true)) {
        verified.push(f);
      }
    }
    assertSameDir(dirStat);
    return verified;
  };

  return {
    mine,
    owners,
    add() {
      let preParent: Stats | undefined;
      if (io.fileRoot === undefined || io.createFileParentDir) {
        preParent = verifyParent(true);
        if (!preParent) {
          mkdirSync(parentDir, { recursive: true, mode: 0o700 });
          preParent = verifyParent(false);
        }
      } else {
        preParent = verifyParent(false);
      }
      if (!preParent) {
        throw new Error(`${parentDir} is missing; left it untouched`);
      }
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const dirStat = verifyClaimsDir(false);
      if (!dirStat) {
        throw new Error(`${dir} is missing; left it untouched`);
      }
      if (
        dirStat.parent.dev !== preParent.dev ||
        dirStat.parent.ino !== preParent.ino
      ) {
        throw new Error(
          `${parentDir} changed during operation; left it untouched`,
        );
      }
      const expected = { parent: preParent, claims: dirStat.claims };
      try {
        const fd = openSync(
          path,
          constants.O_CREAT |
            constants.O_EXCL |
            constants.O_WRONLY |
            (constants.O_NOFOLLOW ?? 0) |
            (constants.O_NONBLOCK ?? 0),
          0o600,
        );
        try {
          if (process.platform !== "win32") fchmodSync(fd, 0o600);
        } finally {
          closeSync(fd);
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        verifyClaimFile(path, uid);
      }
      assertSameDir(expected);
    },
    release() {
      const dirStat = verifyClaimsDir(true);
      if (!dirStat) return;
      if (verifyClaimFile(path, uid, true)) {
        assertSameDir(dirStat);
        try {
          unlinkSync(path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
      assertSameDir(dirStat);
      try {
        rmdirSync(dir);
      } catch (e) {
        if (
          !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(
            (e as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw e;
      }
    },
  };
}

const movedText = (list: Moved[]) =>
  `${JSON.stringify({ entries: list }, null, 2)}\n`;

function readConfig(io: Pick<AgyEntryIo, "file" | "read">): string {
  if (io.read) return io.read();
  return readFdRegular(io.file, false) ?? "";
}

const servers = (doc: Doc): Doc =>
  isRecord(doc.mcpServers) ? doc.mcpServers : {};

/** The entry's address: agy writes `serverUrl`; `url` is read too. */
const urlOf = (e: Doc) =>
  typeof e.serverUrl === "string"
    ? e.serverUrl
    : typeof e.url === "string"
      ? e.url
      : undefined;

/** An http entry at this instance's /mcp (a trailing slash is fine). */
export function isAgyInstanceEntry(e: Doc, origin: string): boolean {
  const url = urlOf(e);
  if (url === undefined) return false;
  try {
    const u = new URL(url);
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
}

type Cred = { tokenEnv: true } | { tokenFile: string };

/**
 * Legacy `mcp-proxy --for antigravity` entry for this origin: recognized so
 * `install` migrates it back to direct HTTP, `doctor` warns, and `uninstall` restores it.
 */
export function ourAgyEntry(
  e: Doc,
  origin: string,
):
  | { cred: Cred; instance?: string; owner?: string; token?: string }
  | undefined {
  if (typeof e.command !== "string" || !Array.isArray(e.args)) return undefined;
  const a = e.args as unknown[];
  const i = a.lastIndexOf(PROXY_CMD);
  if (i < 0 || a[i + 1] !== "--instance" || a[i + 2] !== origin)
    return undefined;
  if (a[i + 3] !== "--for" || a[i + 4] !== "antigravity") return undefined;
  let j = i + 5;
  let instance: string | undefined;
  if (a[j] === "--name" && typeof a[j + 1] === "string") {
    instance = a[j + 1] as string;
    j += 2;
  }
  const env = isRecord(e.env) ? e.env : {};
  const owner =
    typeof env.OA_BUS_HOME === "string" ? env.OA_BUS_HOME : undefined;
  const token =
    typeof env[AGY_TOKEN_ENV] === "string"
      ? (env[AGY_TOKEN_ENV] as string)
      : undefined;
  const base = {
    ...(instance === undefined ? {} : { instance }),
    ...(owner === undefined ? {} : { owner }),
    ...(token === undefined ? {} : { token }),
  };
  if (a[j] === "--token-env" && a[j + 1] === AGY_TOKEN_ENV)
    return { cred: { tokenEnv: true }, ...base };
  if (a[j] === "--token-file" && typeof a[j + 1] === "string")
    return { cred: { tokenFile: a[j + 1] as string }, ...base };
  return undefined;
}

/** `v` as JSON text laid out like the entry it replaces (indented from its line). */
function render(text: string, name: string, v: unknown): string {
  const at = agyEntryAt(text, name);
  return JSON.stringify(v, null, 2)
    .split("\n")
    .join((at?.eol ?? "\n") + (at?.indent ?? ""));
}

/** Fallback direct http entry if a legacy proxy record is missing. */
const directFallback = (origin: string, cred: Cred) =>
  JSON.stringify(
    {
      disabled: false,
      ...("tokenEnv" in cred
        ? { headers: { Authorization: `Bearer ${TOKEN_MARK}` } }
        : {}),
      serverUrl: `${origin}/mcp`,
    },
    null,
    2,
  );

export type AgyOutcome = { notes: string[]; changed: string[] };

type LegacyMigrationPlan =
  | { kind: "left"; note: string }
  | {
      kind: "migrate";
      /** Exact replacement JSON text when restoring a swapped user entry byte-for-byte. */
      raw?: string;
      want: Doc;
      keepNative: boolean;
      note: string;
    };

/**
 * Decides whether a legacy `mcp-proxy --for antigravity` entry can be migrated
 * to direct HTTP (preserving user edits) or must be left with an actionable
 * note. Shared between `installAgyEntries` and `agyPagesState` so `doctor`
 * never reports `pending` unless `install` will actually migrate the entry.
 */
function planLegacyMigration(
  io: AgyEntryIo,
  name: string,
  e: Doc,
  ours: NonNullable<ReturnType<typeof ourAgyEntry>>,
  t: AgyTarget,
  prior: Moved | undefined,
  curDigest: string | undefined,
): LegacyMigrationPlan {
  if (ours.owner !== io.busHome) {
    return {
      kind: "left",
      note: `left the ${name} entry in ${io.file} as it is: it belongs to the bus at ${ours.owner ?? "the default home"}.`,
    };
  }
  const extraEnvKeys = isRecord(e.env)
    ? Object.keys(e.env).filter(
        (k) => k !== "OA_BUS_HOME" && k !== AGY_TOKEN_ENV,
      )
    : [];
  if (extraEnvKeys.length > 0) {
    return {
      kind: "left",
      note: `left the ${name} entry in ${io.file} as it is: it has custom env (${extraEnvKeys.join(", ")}) that a direct HTTP entry does not use. Replace it with {"serverUrl":"${t.origin}/mcp"} (keeping your other fields) to stop using the legacy proxy.`,
    };
  }
  if (e.headers !== undefined) {
    return {
      kind: "left",
      note: `left the ${name} entry in ${io.file} as it is: it has custom headers that oa-bus does not merge during migration. Replace it with a direct {"serverUrl":"${t.origin}/mcp"} entry keeping your headers (and Authorization from ${AGY_TOKEN_ENV}, if set) to stop using the legacy proxy.`,
    };
  }
  let url: URL;
  try {
    url = mcpUrl(t.origin);
  } catch {
    return {
      kind: "left",
      note: `left the ${name} entry in ${io.file} as it is: ${t.origin} requires HTTPS or localhost.`,
    };
  }
  const extraTop: Doc = {};
  for (const [k, v] of Object.entries(e)) {
    if (k === "command" || k === "args" || k === "env") continue;
    extraTop[k] = v;
  }
  const tokenGoneNote = `could not put the ${name} entry in ${io.file} back: its ${AGY_TOKEN_ENV} is gone. Add it again with: agy mcp add --header "Authorization: Bearer <your token>" ${name} ${t.origin}/mcp`;

  if (prior?.original === null) {
    // Untouched installer-created legacy `--token-file` proxy: convert to native direct HTTP.
    if (prior.createdDigest === curDigest) {
      return {
        kind: "migrate",
        want: { serverUrl: url.href },
        keepNative: true,
        note: `Antigravity's ${name} entry in ${io.file} now connects directly to ${t.origin} (no proxy needed).`,
      };
    }
    // User-edited installer-created proxy (e.g. added `timeout`): migrate to direct
    // HTTP while preserving all non-proxy fields and releasing installer ownership.
    const want: Doc = { ...extraTop, serverUrl: url.href };
    if ("tokenEnv" in ours.cred) {
      if (!ours.token || !PLAIN_TOKEN.test(ours.token))
        return { kind: "left", note: tokenGoneNote };
      want.headers = { Authorization: `Bearer ${ours.token}` };
    }
    return {
      kind: "migrate",
      want,
      keepNative: false,
      note: `Antigravity's ${name} entry in ${io.file} now connects directly to ${t.origin} (no proxy needed; kept your custom settings).`,
    };
  }

  // Swapped user entry (or legacy proxy with no moved record): restore direct HTTP, token intact.
  let raw = prior?.original ?? directFallback(t.origin, ours.cred);
  if (raw.includes(TOKEN_MARK)) {
    if (!ours.token || !PLAIN_TOKEN.test(ours.token))
      return { kind: "left", note: tokenGoneNote };
    raw = raw.replace(TOKEN_MARK, ours.token);
  }
  let parsed: unknown;
  try {
    parsed = parseAgyMcp(`{"x":${raw}}`, "kept entry").x;
  } catch {
    return {
      kind: "left",
      note: `could not put the ${name} entry in ${io.file} back: the kept original could not be parsed. Replace it with {"serverUrl":"${url.href}"} to stop using the legacy proxy.`,
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: "left",
      note: `could not put the ${name} entry in ${io.file} back: the kept original is not an object. Replace it with {"serverUrl":"${url.href}"} to stop using the legacy proxy.`,
    };
  }
  const hasEdits = Object.entries(extraTop).some(
    ([k, v]) => !isDeepStrictEqual(v, parsed[k]),
  );
  if (hasEdits) {
    return {
      kind: "migrate",
      want: { ...parsed, ...extraTop },
      keepNative: false,
      note: `Antigravity's ${name} entry in ${io.file} now connects directly to ${t.origin} (no proxy needed; kept your custom settings).`,
    };
  }
  return {
    kind: "migrate",
    raw,
    want: parsed,
    keepNative: false,
    note: `Antigravity's ${name} entry in ${io.file} now connects directly to ${t.origin} (no proxy needed).`,
  };
}

/** Install the signed-in hub's proxy and retain the original entry for uninstall. */
export function installAgyEntries(
  io: AgyEntryIo,
  targets: AgyTarget[],
): AgyOutcome {
  const out: AgyOutcome = { notes: [], changed: [] };
  const before = readConfig(io);
  let text = before;
  const moved = readMoved(io);
  let keep = [...moved];
  const releasedGrants: { name: string; digest?: string }[] = [];

  for (const t of targets) {
    const doc = parseAgyMcp(text, io.file);
    const entries = servers(doc);
    let hasInstance = false;
    const machine = io.machine?.origin === t.origin ? io.machine : undefined;

    for (const [name, e] of Object.entries(entries)) {
      if (!isRecord(e)) continue;
      const ours = ourAgyEntry(e, t.origin);
      if (isProxy(e, t.origin)) {
        hasInstance = true;
        continue;
      }
      if (machine && (ours || isAgyInstanceEntry(e, t.origin))) {
        hasInstance = true;
        if (e.disabled === true || (ours && ours.owner !== io.busHome))
          continue;
        const prior = keep.find(
          (m) => m.name === name && m.origin === t.origin,
        );
        const current = entryDigest(text, name);
        if (
          !ours &&
          current &&
          nativeClaim(io, name, current)
            .owners()
            .some((owner) => owner !== nativeClaim(io, name, current).mine)
        )
          continue;
        let original = agyEntryText(text, name) ?? null;
        if (ours) {
          const args = e.args as unknown[];
          if (
            !prior &&
            !isDeepStrictEqual(
              [e.command, ...args.slice(0, args.lastIndexOf(PROXY_CMD))],
              machine.busBin,
            )
          )
            continue;
          const plan = planLegacyMigration(
            io,
            name,
            e,
            ours,
            t,
            prior,
            current,
          );
          if (plan.kind === "left") {
            out.notes.push(plan.note);
            continue;
          }
          if (prior)
            original = plan.keepNative
              ? null
              : (plan.raw ?? render(text, name, plan.want));
        } else if (prior?.native && prior.createdDigest === current)
          original = null;
        const want = {
          ...Object.fromEntries(
            Object.entries(e).filter(
              ([k]) =>
                ![
                  "type",
                  "transport",
                  "oauth",
                  "serverUrl",
                  "url",
                  "headers",
                  "command",
                  "args",
                  "env",
                ].includes(k),
            ),
          ),
          ...proxyCommand(machine.busBin, t.origin, io.busHome),
        };
        const raw = render(text, name, want);
        text = setAgyEntryText(text, name, raw, want);
        keep = keep.filter((m) => m.name !== name);
        keep.push({
          name,
          origin: t.origin,
          original,
          proxy: true,
          createdDigest: digest(raw),
        });
        if (prior?.native && current) nativeClaim(io, name, current).release();
        out.changed.push(name);
        continue;
      }
      if (ours) {
        hasInstance = true;
        const prior = keep.find(
          (m) => m.name === name && m.origin === t.origin,
        );
        const curDigest = entryDigest(text, name);
        const plan = planLegacyMigration(
          io,
          name,
          e,
          ours,
          t,
          prior,
          curDigest,
        );
        if (plan.kind === "left") {
          out.notes.push(plan.note);
          continue;
        }
        const raw = plan.raw ?? render(text, name, plan.want);
        text = setAgyEntryText(text, name, raw, plan.want);
        if (plan.keepNative) {
          keep = keep.filter((m) => m.name !== name);
          keep.push({
            name,
            origin: t.origin,
            ...(t.name ? { instance: t.name } : {}),
            original: null,
            createdDigest: digest(raw),
            native: true,
          });
        } else {
          keep = keep.filter(
            (m) => !(m.name === name && m.origin === t.origin),
          );
          releasedGrants.push({ name, digest: curDigest });
        }
        out.changed.push(name);
        out.notes.push(plan.note);
        continue;
      }

      if (!isAgyInstanceEntry(e, t.origin)) continue;
      hasInstance = true;
      if (e.disabled === true) continue;
      const fingerprint = entryDigest(text, name);
      if (
        fingerprint &&
        nativeClaim(io, name, fingerprint).owners().length &&
        !keep.some(
          (m) => m.name === name && m.native && m.createdDigest === fingerprint,
        )
      ) {
        keep = keep.filter((m) => m.name !== name);
        keep.push({
          name,
          origin: t.origin,
          ...(t.name ? { instance: t.name } : {}),
          original: null,
          native: true,
          createdDigest: fingerprint,
        });
      }
    }

    if (!hasInstance && t.create !== false) {
      let url: URL;
      try {
        url = mcpUrl(t.origin);
      } catch {
        out.notes.push(
          `Skipped Antigravity page tools for ${t.origin}: requires HTTPS or localhost.`,
        );
        continue;
      }
      const base = t.name ? `open-artifacts-${t.name}` : "open-artifacts";
      let name = base;
      for (let suffix = 2; Object.hasOwn(entries, name); suffix++)
        name = `${base}-${suffix}`;
      const want = machine
        ? proxyCommand(machine.busBin, t.origin, io.busHome)
        : { serverUrl: url.href };
      text = insertAgyEntry(text, name, want);
      const body = agyEntryText(text, name) as string;
      keep = keep.filter((m) => m.name !== name);
      keep.push({
        name,
        origin: t.origin,
        ...(t.name ? { instance: t.name } : {}),
        original: null,
        createdDigest: digest(body),
        ...(machine ? { proxy: true } : { native: true }),
      });
      out.changed.push(name);
    }
  }

  if (!isDeepStrictEqual(keep, moved)) {
    if (keep.length > 0) io.writeMoved(movedText(keep));
    else unlinkMovedSafe(io);
  }
  // Persist intent and claims before publishing the entry to another home.
  for (const m of keep) {
    if (
      m.native &&
      m.createdDigest &&
      entryDigest(text, m.name) === m.createdDigest
    )
      nativeClaim(io, m.name, m.createdDigest).add();
  }
  if (text !== before) io.write(text);
  if (io.settings) {
    for (const r of releasedGrants)
      setAgyPageGrants(io.settings, r.name, io.moved, "release", r.digest);
    for (const m of keep) {
      if (m.proxy && m.original !== null) continue;
      const current = entryDigest(text, m.name);
      setAgyPageGrants(
        io.settings,
        m.name,
        io.moved,
        m.createdDigest && current === m.createdDigest ? "claim" : "invalidate",
        current,
      );
    }
  }
  return out;
}

/**
 * Removes installer-created native entries (once the last claiming bus
 * uninstalls) and restores any legacy proxy entries still present, byte for
 * byte. The kept file goes only once every entry is settled.
 */
export function restoreAgyEntries(io: AgyEntryIo): {
  restored: string[];
  notes: string[];
} {
  const moved = readMoved(io);
  const res = { restored: [] as string[], notes: [] as string[] };
  if (moved.length === 0) {
    unlinkMovedSafe(io);
    return res;
  }
  const before = readConfig(io);
  let text = before;
  const stay: Moved[] = [];
  for (const m of moved) {
    const doc = text.trim() === "" ? {} : parseAgyMcp(text, io.file);
    const cur = servers(doc)[m.name];
    const ours = isRecord(cur) ? ourAgyEntry(cur, m.origin) : undefined;
    if (m.proxy) {
      const entryOwner =
        isRecord(cur) &&
        isRecord(cur.env) &&
        typeof cur.env.OA_BUS_HOME === "string"
          ? cur.env.OA_BUS_HOME
          : undefined;
      if (
        isRecord(cur) &&
        isProxy(cur, m.origin) &&
        entryOwner === io.busHome &&
        entryDigest(text, m.name) === m.createdDigest
      ) {
        text =
          m.original === null
            ? removeAgyMcp(text, m.name)
            : setAgyEntryText(
                text,
                m.name,
                m.original,
                parseAgyMcp(`{"x":${m.original}}`, "kept entry").x,
              );
        res.restored.push(m.name);
      }
      continue;
    }
    if (!ours) {
      if (
        m.native &&
        m.createdDigest &&
        isRecord(cur) &&
        isAgyInstanceEntry(cur, m.origin) &&
        entryDigest(text, m.name) === m.createdDigest
      ) {
        const claim = nativeClaim(io, m.name, m.createdDigest);
        const owners = claim.owners();
        if (owners.length === 1 && owners[0] === claim.mine) {
          text = removeAgyMcp(text, m.name);
          res.restored.push(m.name);
        }
      }
      continue;
    }
    if (ours.owner !== io.busHome) {
      stay.push(m);
      continue;
    }
    if (m.original === null) {
      if (isRecord(cur) && entryDigest(text, m.name) === m.createdDigest) {
        text = removeAgyMcp(text, m.name);
        res.restored.push(m.name);
      }
      continue;
    }
    let raw = m.original;
    if (raw.includes(TOKEN_MARK)) {
      if (!ours.token || !PLAIN_TOKEN.test(ours.token)) {
        res.notes.push(
          `could not put the ${m.name} entry in ${io.file} back: its ${AGY_TOKEN_ENV} is gone. Add it again with: agy mcp add --header "Authorization: Bearer <your token>" ${m.name} ${m.origin}/mcp`,
        );
        stay.push(m);
        continue;
      }
      raw = raw.replace(TOKEN_MARK, ours.token);
    }
    let want: unknown;
    try {
      want = parseAgyMcp(`{"x":${raw}}`, "kept entry").x;
    } catch {
      stay.push(m);
      continue;
    }
    text = setAgyEntryText(text, m.name, raw, want);
    res.restored.push(m.name);
  }
  if (io.settings)
    for (const m of moved)
      setAgyPageGrants(
        io.settings,
        m.name,
        io.moved,
        "release",
        entryDigest(before, m.name),
      );
  if (text !== before) io.write(text);
  for (const m of moved) {
    if (m.native && m.createdDigest && !stay.includes(m))
      nativeClaim(io, m.name, m.createdDigest).release();
  }
  if (stay.length > 0) io.writeMoved(movedText(stay));
  else unlinkMovedSafe(io);
  return res;
}

export type AgyPagesLine =
  | { state: "linked"; name: string; origin: string; instance?: string }
  | { state: "left"; name: string; note: string }
  | { state: "pending"; name: string; origin: string };

/**
 * Read-only, for doctor: each instance entry in agy's config and its state.
 * `linked`: direct HTTP entry (links natively via `_meta` session ID).
 * `pending`: legacy `mcp-proxy --for antigravity` entry of this bus (`install` migrates it to direct HTTP).
 * `left`: legacy proxy entry owned by another bus home.
 */
export function agyPagesState(
  io: AgyEntryIo,
  targets: AgyTarget[],
): AgyPagesLine[] {
  const moved = readMoved(io);
  const text = readConfig(io);
  if (text.trim() === "") return [];
  const doc = parseAgyMcp(text, io.file);
  const out: AgyPagesLine[] = [];
  for (const t of targets) {
    for (const [name, e] of Object.entries(servers(doc))) {
      if (!isRecord(e)) continue;
      if (isProxy(e, t.origin)) {
        if (
          e.disabled === true ||
          (isRecord(e.env) ? e.env.OA_BUS_HOME : undefined) !== io.busHome
        )
          out.push({
            state: "left",
            name,
            note: `the ${name} proxy is disabled or configured for a different bus home.`,
          });
        else out.push({ state: "linked", name, origin: t.origin });
        continue;
      }
      const ours = ourAgyEntry(e, t.origin);
      if (ours) {
        const prior = moved.find(
          (m) => m.name === name && m.origin === t.origin,
        );
        const plan = planLegacyMigration(
          io,
          name,
          e,
          ours,
          t,
          prior,
          entryDigest(text, name),
        );
        if (plan.kind === "left") {
          out.push({ state: "left", name, note: plan.note });
        } else {
          out.push({ state: "pending", name, origin: t.origin });
        }
        continue;
      }
      if (!isAgyInstanceEntry(e, t.origin) || e.disabled === true) continue;
      out.push({
        state: io.machine?.origin === t.origin ? "pending" : "linked",
        name,
        origin: t.origin,
        ...(t.name === undefined ? {} : { instance: t.name }),
      });
    }
  }
  return out;
}

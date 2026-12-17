import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { instanceSlug } from "@oa/bus-adapter-claude-code";
import { BUS_CMD, isMachineToken } from "@oa/bus-protocol";
import {
  type Config,
  checkHub,
  cleanLabel,
  home,
  markerHolds,
  readConfig,
  readMachineFileText,
  StartError,
} from "./config.ts";

/** The local name of the instance in machine.json. */
export const MAIN_INSTANCE = "main";

/** One instance on this machine, named locally. The address is for display; never use it to pick a key. */
export type Instance = { name: string; hub: string; main: boolean };

/** Where a folder's agents connect: an instance by local name, or nowhere yet. */
export type HomeLookup = (
  cwd: string,
) => { instance: string } | { unmapped: true };

/** The file checks, injectable so a test can play another owner. */
export const instanceChecks = {
  lstat: lstatSync,
  uid: (): number | undefined => process.getuid?.(),
};

const posix = () => process.platform !== "win32";

/**
 * instances/ must be a real directory (never a link), ours, mode 0700 (POSIX).
 * Throws a StartError; a missing folder throws ENOENT for the caller.
 */
function checkDir(dir: string, fixMode = false): void {
  const st = instanceChecks.lstat(dir, { bigint: true });
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new StartError(
      "CREDENTIALS_UNREADABLE",
      `${dir} must be a real folder, not a link: remove it and run \`${BUS_CMD} add\` again`,
    );
  if (!posix()) return;
  const uid = instanceChecks.uid();
  if (uid !== undefined && BigInt(st.uid) !== BigInt(uid))
    throw new StartError("CREDENTIALS_UNREADABLE", `${dir} must belong to you`);
  if (!fixMode && (BigInt(st.mode) & 0o077n) !== 0n)
    throw new StartError(
      "CREDENTIALS_OPEN",
      `${dir} is open to other users: run \`chmod 700 ${dir}\``,
    );
}

/** The text of one instance file, after the folder and file checks. Never follows a link. */
function readInstanceFile(file: string): string {
  checkDir(dirname(file));
  const st = instanceChecks.lstat(file, { bigint: true });
  const stDev = BigInt(st.dev);
  const stIno = BigInt(st.ino);
  if (st.isSymbolicLink() || !st.isFile() || stIno === 0n)
    throw new StartError(
      "CREDENTIALS_UNREADABLE",
      `${file} must be a regular file, not a link`,
    );
  if (posix()) {
    const uid = instanceChecks.uid();
    if (uid !== undefined && BigInt(st.uid) !== BigInt(uid))
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `cannot read ${file}: it must belong to you`,
      );
    if ((BigInt(st.mode) & 0o077n) !== 0n)
      throw new StartError(
        "CREDENTIALS_OPEN",
        `${file} is readable by other users: run \`chmod 600 ${file}\``,
      );
  }
  // O_NOFOLLOW (POSIX) + handle-identity binding (POSIX + win32) close the gap
  // between the check and the read. O_NONBLOCK keeps a swapped-in FIFO from hanging.
  const fd = openSync(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const fs = fstatSync(fd, { bigint: true });
    const owner = instanceChecks.uid();
    if (
      !fs.isFile() ||
      fs.ino === 0n ||
      fs.dev !== stDev ||
      fs.ino !== stIno ||
      (posix() &&
        ((owner !== undefined && fs.uid !== BigInt(owner)) ||
          (fs.mode & 0o077n) !== 0n))
    )
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `${file} changed while it was being read: run \`${BUS_CMD} add\` again`,
      );
    const after = instanceChecks.lstat(file, { bigint: true });
    if (
      after.isSymbolicLink() ||
      !after.isFile() ||
      BigInt(after.dev) !== fs.dev ||
      BigInt(after.ino) !== fs.ino
    )
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `${file} changed while it was being read: run \`${BUS_CMD} add\` again`,
      );
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

const NAME_RE = /^[a-z0-9-]{1,32}$/;

/** A reason the name is not usable, or undefined when it is. */
export function nameProblem(name: string): string | undefined {
  if (name === MAIN_INSTANCE) return `"${MAIN_INSTANCE}" is reserved`;
  if (!NAME_RE.test(name))
    return "a name uses lowercase letters, digits and dashes, 1 to 32 characters";
  return undefined;
}

export const instancesDir = (h: string = home()): string =>
  join(h, "instances");
export const instanceFile = (name: string, h: string = home()): string =>
  join(instancesDir(h), `${name}.json`);

/** One address in one form, so the same server never counts twice. ws and http name the same server. */
export function canonicalAddress(address: string): string | undefined {
  try {
    const u = new URL(address.replace(/^ws(s?):/, "http$1:"));
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}

/** The address in machine.json, read via checked descriptor: never follows a symlink. */
function mainAddress(h: string): string | undefined {
  try {
    const r = JSON.parse(readMachineFileText(h)) as {
      hub?: unknown;
    };
    return typeof r.hub === "string" ? r.hub : undefined;
  } catch {
    return undefined;
  }
}

function addedNames(h: string): string[] {
  let files: string[];
  try {
    // A folder that fails the checks still lists its names, so a folder is
    // never mapped to main by guess; credentialsFor says why it fails.
    try {
      checkDir(instancesDir(h));
    } catch (e) {
      if (!(e instanceof StartError)) throw e;
    }
    files = readdirSync(instancesDir(h));
  } catch {
    return [];
  }
  return files
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .filter((n) => NAME_RE.test(n) && n !== MAIN_INSTANCE)
    .sort();
}

/**
 * Main first, then the added instances by name. A home with no instances
 * folder lists only main, as it always has. A file that cannot be read still
 * lists (with an empty address); credentialsFor says why it cannot be used.
 */
export function listInstances(h: string = home()): Instance[] {
  const list: Instance[] = [];
  const main = mainAddress(h);
  // Main is listed when it is logged in, or when there is nothing else.
  const added = addedNames(h);
  if (main !== undefined || added.length === 0)
    list.push({ name: MAIN_INSTANCE, hub: main ?? "", main: true });
  for (const name of added) {
    let hub = "";
    try {
      const r = JSON.parse(readInstanceFile(instanceFile(name, h))) as {
        hub?: unknown;
      };
      if (typeof r.hub === "string") hub = r.hub;
    } catch {}
    list.push({ name, hub, main: false });
  }
  return list;
}

/**
 * The credentials of one instance, from that instance's own file only. The
 * key and the address never come from another file, and never from the
 * environment: OA_BUS_INSTANCE applies to main alone.
 */
export function credentialsFor(name: string, h: string = home()): Config {
  if (name === MAIN_INSTANCE) return readConfig(h);
  const c = readAddedConfig(name, h);
  // A revoked key can be replaced, but must never be returned to a caller.
  if (markerHolds(join(instancesDir(h), `${name}.revoked`), c.machine_token))
    throw new StartError(
      "NOT_LOGGED_IN",
      `instance ${name} was revoked by its hub: run \`${BUS_CMD} login --instance <url>\``,
    );
  return c;
}

function readAddedConfig(name: string, h: string): Config {
  if (nameProblem(name))
    throw new StartError("NOT_LOGGED_IN", `no instance named ${name}`);
  const file = instanceFile(name, h);
  const notThere = () =>
    new StartError(
      "NOT_LOGGED_IN",
      `no instance named ${name}: run \`${BUS_CMD} add <address>\``,
    );
  let text: string;
  try {
    text = readInstanceFile(file);
  } catch (e) {
    if (e instanceof StartError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw notThere();
    if (code === "ELOOP")
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `${file} must be a regular file, not a link`,
      );
    if (code === "EACCES" || code === "EPERM")
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `cannot read ${file} (${code}): it must belong to you`,
      );
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the source, which holds the token.
    throw notThere();
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw notThere();
  const r = raw as Record<string, unknown>;
  if (typeof r.hub !== "string" || !r.hub || r.name !== name) throw notThere();
  if (!isMachineToken(r.machine_token))
    throw new StartError(
      "NOT_LOGGED_IN",
      `instance ${name} has a malformed machine token: run \`${BUS_CMD} add\` again`,
    );
  checkHub(r.hub);
  return {
    hub: r.hub,
    machine_id: typeof r.machine_id === "string" ? r.machine_id : "",
    label: cleanLabel(r.label),
    machine_token: r.machine_token,
  };
}

/**
 * @deprecated Use `folderHomeLookup` (folders.ts), which reads the folder
 * map. Kept only for its tests. Until the folder map (slice S2): a lone main instance serves every folder;
 * with more than one, a folder is unmapped and gets no connection by guess.
 */
export const defaultHomeLookup: HomeLookup = (_cwd) => {
  const l = listInstances();
  return l.length === 1 && l[0]?.main
    ? { instance: MAIN_INSTANCE }
    : { unmapped: true };
};

/** Why `name` at `address` cannot be added, or undefined when it can. */
export function addProblem(
  name: string,
  address: string,
  h: string = home(),
): string | undefined {
  const bad = nameProblem(name);
  if (bad) return bad;
  if (existsSync(instanceFile(name, h)))
    return `an instance named ${name} already exists`;
  const want = canonicalAddress(address);
  const main = mainAddress(h);
  if (
    want !== undefined &&
    main !== undefined &&
    canonicalAddress(main) === want
  )
    return `that address is already this machine's main instance`;
  for (const i of listInstances(h)) {
    if (!i.main && !i.hub) {
      try {
        credentialsFor(i.name, h);
      } catch (e) {
        if (e instanceof StartError) return e.message;
      }
      return `instance ${i.name} cannot be read, so the address cannot be checked: fix or remove ${instanceFile(i.name, h)} first`;
    }
    if (!i.main && want !== undefined && canonicalAddress(i.hub) === want)
      return `that address is already the instance ${i.name}`;
  }
  return undefined;
}

/** A name for an address that has none: the first label of its host, made fit. */
export function suggestName(address: string, h: string = home()): string {
  const base = instanceSlug(address);
  let name = base;
  for (let n = 2; existsSync(instanceFile(name, h)); n++) name = `${base}-${n}`;
  return name;
}

/** Writes instances/<name>.json, mode 0600, atomically. Refuses a duplicate name or address. */
export function saveInstance(
  c: Config & { name: string },
  h: string = home(),
): void {
  const problem = addProblem(c.name, c.hub, h);
  if (problem) throw new Error(problem);
  checkHub(c.hub);
  const dir = instancesDir(h);
  mkdirSync(h, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Check before chmod: chmod follows a link. Our own looser folder is fixed.
  checkDir(dir, true);
  chmodSync(dir, 0o700);
  writeInstance(c, h, "add");
}

/** Re-approve an existing secondary only if its checked file still names this hub. */
export function renewInstance(
  c: Config & { name: string },
  h: string = home(),
): void {
  const current = readAddedConfig(c.name, h);
  if (canonicalAddress(current.hub) !== canonicalAddress(c.hub))
    throw new Error(`instance ${c.name} changed during login`);
  writeInstance({ ...c, hub: current.hub }, h, "renew");
  rmSync(join(instancesDir(h), `${c.name}.revoked`), { force: true });
}

function writeInstance(
  c: Config & { name: string },
  h: string,
  mode: "add" | "renew",
): void {
  const dir = instancesDir(h);
  const tmp = join(dir, `.${c.name}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(
      fd,
      `${JSON.stringify(
        {
          name: c.name,
          hub: c.hub,
          machine_id: c.machine_id,
          label: c.label,
          machine_token: c.machine_token,
        },
        null,
        2,
      )}\n`,
    );
  } catch (e) {
    closeSync(fd);
    unlinkSync(tmp);
    throw e;
  }
  closeSync(fd);
  try {
    chmodSync(tmp, 0o600);
    if (mode === "renew") {
      renameSync(tmp, instanceFile(c.name, h));
      return;
    }
    // linkSync refuses to overwrite, so a concurrent add of the same name loses.
    linkSync(tmp, instanceFile(c.name, h));
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
  unlinkSync(tmp);
}

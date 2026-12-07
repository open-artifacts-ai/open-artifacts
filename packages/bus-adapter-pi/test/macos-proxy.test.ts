import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { childHoldsMarker } from "../assets/oa-bus.ts";

const run = vi.hoisted(() =>
  vi.fn<
    (file: string, args: string[]) => Promise<{ stdout: string | Buffer }>
  >(),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: run }),
}));

const pid = 123;
const fd = 9;
let dir: string;
let home: string;
let alias: string;
let marker: string;
let runtime: { raw: string; canonical: string };
let image: string;
let argv: string[];
let parent: number;
let records: string;
let rejected: string | undefined;

function check() {
  return childHoldsMarker(
    async () => runtime,
    "https://example.test",
    pid,
    fd,
    marker,
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oa-proxy-"));
  home = join(realpathSync(dir), "bus home");
  alias = join(dir, "alias");
  mkdirSync(home);
  symlinkSync(home, alias);
  vi.stubEnv("OA_BUS_HOME", alias);
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  runtime = {
    raw: join(dir, "node alias"),
    canonical: realpathSync(process.execPath),
  };
  symlinkSync(runtime.canonical, runtime.raw);
  marker = join(alias, "claim");
  writeFileSync(marker, "");
  parent = process.pid;
  image = runtime.canonical;
  argv = [
    "node",
    join(home, "bin", "oa-bus.js"),
    "mcp-artifacts",
    "--home",
    alias,
  ];
  records = `p123\0\nf9\0n${realpathSync(marker)}\0\n`;
  rejected = undefined;
  run.mockImplementation(async (file, args) => {
    if (file === rejected) throw Error("command failed");
    if (file === "/bin/ps" && args.join(" ") === "-o ppid= -p 123")
      return { stdout: String(parent) };
    if (file === "/usr/bin/ruby" && args.at(-1) === "123")
      return { stdout: Buffer.from([image, ...argv, ""].join("\0")) };
    if (file === "/usr/sbin/lsof" && args.join(" ") === "-a -p 123 -d 9 -F0fn")
      return { stdout: Buffer.from(records) };
    throw Error("unexpected command");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("accepts bare node and either trusted launcher path, preserving spaces", async () => {
  expect(await check()).toBe(true);
  for (const exe of [runtime.raw, runtime.canonical]) {
    argv = [
      exe,
      join(alias, "bin", "dist", "index.js"),
      "mcp",
      "open-artifacts",
      "--home",
      home,
    ];
    expect(await check()).toBe(true);
  }
});

it("rejects ambiguous executable prefixes and split entry paths", async () => {
  const extraAlias = join(dir, "untrusted name");
  symlinkSync(runtime.canonical, extraAlias);
  argv[0] = extraAlias;
  expect(await check()).toBe(false);
  argv.splice(0, 1, ...extraAlias.split(" "));
  expect(await check()).toBe(false);
  argv = [
    "node",
    ...join(home, "bin", "oa-bus.js").split(" "),
    "mcp-artifacts",
    "--home",
    alias,
  ];
  expect(await check()).toBe(false);
});

it("rejects a different image even with an allowed argv and open marker", async () => {
  image = join(dir, "other-node");
  symlinkSync(marker, image);
  expect(await check()).toBe(false);
});

it("rejects a marker symlink", async () => {
  const link = join(alias, "other-claim");
  symlinkSync(marker, link);
  marker = link;
  expect(await check()).toBe(false);
});

it("rejects the wrong parent, relative argv[0], or trailing argument", async () => {
  parent = 1;
  expect(await check()).toBe(false);
  parent = process.pid;
  argv[0] = "./node";
  expect(await check()).toBe(false);
  argv[0] = "node";
  argv.push("extra");
  expect(await check()).toBe(false);
});

it.each([
  "p999\0\nf9",
  "p123\0\nf8",
  "p123\0\nf9\0nother\0\nf8",
  "p123\0\np999\0\nf9",
])(
  "requires the marker in the requested process and fd record (%j)",
  async (prefix) => {
    records = `${prefix}\0n${realpathSync(marker)}\0\n`;
    expect(await check()).toBe(false);
  },
);

it.each(["/bin/ps", "/usr/bin/ruby", "/usr/sbin/lsof"])(
  "fails closed when %s rejects",
  async (file) => {
    rejected = file;
    expect(await check()).toBe(false);
  },
);

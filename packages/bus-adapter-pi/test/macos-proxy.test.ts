import { spawnSync } from "node:child_process";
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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { childHoldsMarker, readDarwinProcessInfo } from "../assets/oa-bus.ts";

const run = vi.hoisted(() =>
  vi.fn<
    (file: string, args: string[]) => Promise<{ stdout: string | Buffer }>
  >(),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), {
    [(await import("node:util")).promisify.custom]: run,
  }),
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

// Exercise the shipped Ruby reader with native-style writes into its buffers.
const fixtureBindings = `
require "fiddle"
module Darwin
  def self.proc_pidpath(pid, path, capacity)
    image = ARGV.fetch(1).b
    Fiddle::Pointer[path][0, image.bytesize] = image
    image.bytesize
  end

  def self.sysctl(mib, count, data, size, newp, newlen)
    @record ||= STDIN.binmode.read
    size.replace([@record.bytesize].pack("J"))
    Fiddle::Pointer[data][0, @record.bytesize] = @record if data
    0
  end
end
`;

const rubyTest = it.skipIf(
  process.platform !== "darwin" &&
    spawnSync("ruby", ["--version"]).error?.message.includes("ENOENT"),
);

function readRecord(execPath: string, args: string[], corruptPadding = false) {
  const count = Buffer.alloc(4);
  count.writeInt32LE(args.length);
  const path = Buffer.from(`${execPath}\0`);
  const padding = Buffer.alloc(
    (8 - (path.length % 8)) % 8,
    corruptPadding ? 1 : 0,
  );
  return spawnSync(
    "ruby",
    [
      "--disable=gems",
      "-e",
      fixtureBindings + readDarwinProcessInfo,
      "123",
      execPath,
    ],
    {
      env: { ...process.env, LC_ALL: "C" },
      input: Buffer.concat([
        count,
        path,
        padding,
        Buffer.from([...args, "environment-entry", ""].join("\0")),
      ]),
    },
  );
}

rubyTest(
  "preserves UTF-8 paths and excludes envp at every path alignment",
  () => {
    for (let i = 0; i < 8; i++) {
      const path = `/José/node${"x".repeat(i)}`;
      const args = [path, "/用戶/bus.js"];
      const result = readRecord(path, args);
      expect(result.status, result.stderr.toString()).toBe(0);
      expect(result.stdout).toEqual(
        Buffer.from([path, ...args, ""].join("\0")),
      );
    }
  },
);

rubyTest("rejects empty argv[0] before envp can spill into argv", () => {
  const result = readRecord("/bin/node", ["", "argument"]);
  expect(result.status).toBe(1);
  expect(result.stdout.length).toBe(0);
});

rubyTest("rejects nonzero bytes in the exec path padding", () => {
  const result = readRecord("/bin/node", ["node"], true);
  expect(result.status).toBe(1);
  expect(result.stdout.length).toBe(0);
});

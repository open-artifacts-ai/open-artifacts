import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINK_PROOF_HEADER } from "@oa/bus-ipc";
import { afterEach, expect, it } from "vitest";
import {
  ArtifactsMcpProxy,
  SingleFlightTokenStore,
} from "../src/artifacts-proxy.ts";
import { bindPiArtifacts, piArtifactsPeer } from "../src/pi-artifacts.ts";

const dirs: string[] = [];
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "oa-pi-peer-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { force: true, recursive: true });
});

it("requires a native Unix socket under a private bus home", async () => {
  const dir = tmp();
  const socket = join(dir, `p${process.pid.toString(16)}.s`);
  writeFileSync(socket, "");
  expect(await piArtifactsPeer(dir, process.pid)).toBeUndefined();
  rmSync(socket);
  const srv = createServer().listen(socket);
  try {
    await once(srv, "listening");
    expect(await piArtifactsPeer(dir, process.pid)).toEqual({
      kind: "pi",
      socket,
    });
    expect(await piArtifactsPeer(dir, process.pid + 1)).toBeUndefined();
    chmodSync(dir, 0o755);
    expect(await piArtifactsPeer(dir, process.pid)).toBeUndefined();
  } finally {
    srv.close();
  }
});

it("skips a stale Pi inode for a reused PID and discovers a live omp listener", async () => {
  const dir = tmp();
  const suffix = process.pid.toString(16);
  const old = join(dir, "old.sock");
  const server = createServer().listen(old);
  await once(server, "listening");
  renameSync(old, join(dir, `p${suffix}.s`));
  await new Promise<void>((done) => server.close(() => done()));
  expect(await piArtifactsPeer(dir, process.pid)).toBeUndefined();
  const socket = join(dir, `o${suffix}.s`);
  const omp = createServer().listen(socket);
  try {
    await once(omp, "listening");
    expect(await piArtifactsPeer(dir, process.pid)).toEqual({
      kind: "omp",
      socket,
    });
  } finally {
    omp.close();
  }
});

it("offers only a hash scoped to the host generation and destination, closing the marker after refusal", async () => {
  const dir = tmp();
  const socket = join(dir, `o${process.pid.toString(16)}.s`);
  const origin = "https://instance.example";
  const generation = "1".repeat(64);
  const proof = "in-memory-test-value";
  const hash = createHash("sha256").update(proof).digest("hex");
  let offered: unknown;
  const srv = createServer((req, res) => {
    if (req.method === "GET") {
      res.end(generation);
      return;
    }
    const salt = req.headers["oa-salt"];
    const claim = createHash("sha256")
      .update(JSON.stringify([generation, origin, hash, salt]))
      .digest("hex");
    offered = {
      hash: req.headers["oa-hash"],
      origin: req.headers["oa-origin"],
      generation: req.headers["oa-generation"],
      held: existsSync(join(dir, `.pi-proof-${claim}`)),
      leaked: JSON.stringify(req.headers).includes(proof),
    };
    res.writeHead(409);
    res.end();
  }).listen(socket);
  try {
    await once(srv, "listening");
    const result = await bindPiArtifacts(
      { kind: "omp", socket },
      origin,
      (key) => {
        expect(key).toBe(`omp:${generation}`);
        return proof;
      },
    );
    expect(result).toEqual({ refused: true });
    expect(offered).toEqual({
      hash,
      origin,
      generation,
      held: true,
      leaked: false,
    });
    expect(
      readdirSync(dir).filter((name) => name.startsWith(".pi-proof-")),
    ).toEqual([]);
  } finally {
    srv.close();
  }
});

it("tells a bind, a refusal and a stall apart (#4463)", async () => {
  const dir = tmp();
  const socket = join(dir, `p${process.pid.toString(16)}.s`);
  const generation = "2".repeat(64);
  let answer: "bound" | "refuse" | "unavailable" | "cut" = "bound";
  const srv = createServer((req, res) => {
    if (req.method === "GET") return res.end(generation);
    if (answer === "cut") return req.socket.destroy();
    res.writeHead(
      answer === "bound" ? 200 : answer === "unavailable" ? 503 : 409,
    );
    res.end(answer === "bound" ? "bound" : "");
  }).listen(socket);
  try {
    await once(srv, "listening");
    const bind = () =>
      bindPiArtifacts({ kind: "pi", socket }, "https://i.example", () => "p");
    expect(await bind()).toEqual({ proof: "p" });
    answer = "refuse";
    expect(await bind()).toEqual({ refused: true });
    answer = "unavailable";
    expect(await bind()).toEqual({});
    answer = "cut";
    expect(await bind()).toEqual({});
  } finally {
    srv.close();
  }
});

it("keeps a Pi session's confirmed proof through a stalled bind, never across generations, and drops it on refusal (#4463)", async () => {
  const dir = tmp();
  const socket = join(dir, `p${process.pid.toString(16)}.s`);
  let generation = "3".repeat(64);
  let answer: "bound" | "refuse" | "unavailable" | "cut" = "bound";
  const srv = createServer((req, res) => {
    if (req.method === "GET") return res.end(generation);
    if (answer === "cut") return req.socket.destroy();
    res.writeHead(
      answer === "bound" ? 200 : answer === "unavailable" ? 503 : 409,
    );
    res.end(answer === "bound" ? "bound" : "");
  }).listen(socket);
  let n = 0;
  const proxy = new ArtifactsMcpProxy({
    instance: "https://artifacts.example.com",
    tokens: new SingleFlightTokenStore({ getToken: () => "oa_machine_test" }),
    random: () => Buffer.alloc(32, ++n),
    connect: () => {
      throw new Error("the Pi host owns the daemon connection");
    },
    resolveSession: () => ({ kind: "pi", socket }),
    fetch: async (_input, init) =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { proof: new Headers(init?.headers).get(LINK_PROOF_HEADER) },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  });
  const call = async () =>
    ((await proxy.call({ name: "create_upload" })) as { proof: string | null })
      .proof;
  const first = Buffer.alloc(32, 1).toString("base64url");
  try {
    await once(srv, "listening");
    // Never bound: a stall sends nothing.
    answer = "unavailable";
    expect(await call()).toBeNull();
    // Bound once, then the host's daemon stalls: the same proof goes out.
    answer = "bound";
    expect(await call()).toBe(first);
    for (const a of ["unavailable", "cut"] as const) {
      answer = a;
      expect(await call()).toBe(first);
    }
    // A new generation (/new, /resume) never borrows the old one's proof.
    generation = "4".repeat(64);
    answer = "cut";
    expect(await call()).toBeNull();
    // A refusal forgets the confirmation until a new bind.
    generation = "3".repeat(64);
    answer = "refuse";
    expect(await call()).toBeNull();
    answer = "unavailable";
    expect(await call()).toBeNull();
    answer = "bound";
    expect(await call()).toBe(first);
  } finally {
    srv.close();
  }
});

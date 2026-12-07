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
import { afterEach, expect, it } from "vitest";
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
    expect(result).toBeUndefined();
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

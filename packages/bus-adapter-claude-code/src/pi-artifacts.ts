import { createHash, randomBytes } from "node:crypto";
import { closeSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import {
  daemonSocketPath,
  isNamedPipePath,
  unsafeSocketDir,
} from "./socket-path.ts";

export type PiArtifactsPeer = {
  kind: "pi" | "omp";
  socket: string;
  key?: never;
  hello?: never;
};

/** The native extension owns this listener for its lifetime, including link flaps. */
export async function piArtifactsPeer(
  home: string,
  parent: number,
): Promise<PiArtifactsPeer | undefined> {
  const sock = daemonSocketPath(home);
  if (isNamedPipePath(sock) || process.platform === "win32") return undefined;
  const dir = dirname(sock);
  if (unsafeSocketDir(dir)) return undefined;
  for (const kind of ["pi", "omp"] as const) {
    const socket = join(
      dir,
      `${kind === "pi" ? "p" : "o"}${parent.toString(16)}.s`,
    );
    try {
      const st = lstatSync(socket);
      if (!st.isSocket() || st.uid !== process.getuid?.()) continue;
      // A killed host can leave its socket inode behind after its PID is reused.
      const live = await new Promise<boolean>((resolve) => {
        const probe = createConnection(socket);
        probe.once("connect", () => {
          probe.destroy();
          resolve(true);
        });
        probe.once("error", () => resolve(false));
        probe.setTimeout(500, () =>
          probe.destroy(new Error("probe timed out")),
        );
      });
      if (live) return { kind, socket };
    } catch {}
  }
  return undefined;
}

function exchange(
  socketPath: string,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const req = request(
      {
        socketPath,
        method: headers ? "POST" : "GET",
        headers,
        agent: false,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(2000)])
          : AbortSignal.timeout(2000),
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 128) res.destroy();
        });
        res.on("end", () => resolve(res.statusCode === 200 ? body : undefined));
        res.on("close", () => resolve(undefined));
        res.on("error", () => resolve(undefined));
      },
    );
    req.on("error", () => resolve(undefined));
    req.end();
  });
}

/**
 * The public session generation pins both halves of this exchange across /new
 * and /resume. Only the hash is offered. Holding its empty marker on this fd
 * allows the host to verify that its own MCP child chose that hash.
 */
export async function bindPiArtifacts(
  peer: PiArtifactsPeer,
  origin: string,
  proofFor: (key: string) => string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const generation = await exchange(peer.socket, signal);
  if (!generation || !/^[a-f0-9]{64}$/.test(generation)) return undefined;
  const proof = proofFor(`${peer.kind}:${generation}`);
  const hash = createHash("sha256").update(proof).digest("hex");
  const salt = randomBytes(8).toString("hex");
  const claim = createHash("sha256")
    .update(JSON.stringify([generation, origin, hash, salt]))
    .digest("hex");
  const marker = join(dirname(peer.socket), `.pi-proof-${claim}`);
  const fd = openSync(marker, "wx", 0o600);
  try {
    const bound = await exchange(peer.socket, signal, {
      "oa-generation": generation,
      "oa-hash": hash,
      "oa-salt": salt,
      "oa-origin": origin,
      "oa-pid": String(process.pid),
      "oa-fd": String(fd),
    });
    return bound === "bound" ? proof : undefined;
  } finally {
    closeSync(fd);
    unlinkSync(marker);
  }
}

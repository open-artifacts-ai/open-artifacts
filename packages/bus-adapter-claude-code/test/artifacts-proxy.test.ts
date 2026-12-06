import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactsMcpProxy,
  MachineRevokedError,
  readMachineCredential,
  SingleFlightTokenStore,
  withCrossProcessLock,
} from "../src/artifacts-proxy.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-artifacts-proxy-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function jsonRpcResponse(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ArtifactsMcpProxy (#3995)", () => {
  it("handles concurrent proxy calls from multiple sessions without invalidating tokens", async () => {
    const seenCalls: Array<{
      method: string;
      tool?: string;
      auth: string | null;
      meta?: unknown;
    }> = [];
    const fetchMock: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        method: string;
        params?: { name?: string; _meta?: unknown };
      };
      const auth = new Headers(init?.headers).get("authorization");
      seenCalls.push({
        method: body.method,
        tool: body.params?.name,
        auth,
        meta: body.params?._meta,
      });
      return jsonRpcResponse({
        content: [
          { type: "text", text: `ok:${body.params?.name ?? body.method}` },
        ],
      });
    };

    const store = new SingleFlightTokenStore({
      getToken: () => "oa_machine_11111111111111111111111111111111",
    });

    // Two concurrent Antigravity sessions sharing the same machine credential
    const sessionA = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      fetch: fetchMock,
    });
    const sessionB = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      fetch: fetchMock,
    });

    const [resA, resB] = await Promise.all([
      sessionA.call({
        name: "publish_artifact",
        arguments: { title: "Doc A", content: "hello" },
        _meta: { "antigravity.google/conversation_id": "conv-A" },
      }),
      sessionB.call({
        name: "list_comments",
        arguments: { artifactId: "art-1" },
        _meta: { "antigravity.google/conversation_id": "conv-B" },
      }),
    ]);

    expect(resA).toEqual({
      content: [{ type: "text", text: "ok:publish_artifact" }],
    });
    expect(resB).toEqual({
      content: [{ type: "text", text: "ok:list_comments" }],
    });
    expect(seenCalls).toHaveLength(2);
    expect(
      seenCalls.every(
        (c) => c.auth === "Bearer oa_machine_11111111111111111111111111111111",
      ),
    ).toBe(true);
    expect(seenCalls.map((c) => c.meta)).toEqual([
      { "antigravity.google/conversation_id": "conv-A" },
      { "antigravity.google/conversation_id": "conv-B" },
    ]);
  });

  it("serializes concurrent token refreshes via single-flight lock (only one refresh runs)", async () => {
    let activeToken = "oa_machine_old11111111111111111111111111111";
    const freshToken = "oa_machine_new22222222222222222222222222222";
    let refreshCount = 0;

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const dir = makeTmpDir();
    const lockPath = join(dir, "mcp-auth.lock");

    const store = new SingleFlightTokenStore({
      getToken: () => activeToken,
      lockPath,
      refreshToken: async () => {
        refreshCount++;
        await refreshGate;
        activeToken = freshToken;
        return freshToken;
      },
    });

    const fetchMock: typeof fetch = async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth !== `Bearer ${freshToken}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      const body = JSON.parse(String(init?.body)) as {
        params?: { name?: string };
      };
      return jsonRpcResponse({ ok: body.params?.name });
    };

    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      fetch: fetchMock,
    });

    const calls = Promise.all([
      proxy.call({ name: "publish_artifact" }),
      proxy.call({ name: "list_comments" }),
      proxy.call({ name: "list_artifacts" }),
    ]);

    // Release the single in-flight refresh once all 3 concurrent callers have hit 401
    await Promise.resolve();
    await Promise.resolve();
    releaseRefresh();

    const results = await calls;
    expect(results).toEqual([
      { ok: "publish_artifact" },
      { ok: "list_comments" },
      { ok: "list_artifacts" },
    ]);
    expect(refreshCount).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("handles machine revocation cleanly with MachineRevokedError and invokes onRevoked", async () => {
    const revokedTokens: Array<string | undefined> = [];
    const store = new SingleFlightTokenStore({
      getToken: () => "oa_machine_revoked1111111111111111111111111",
      refreshToken: async () => undefined,
    });

    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      fetch: async () => new Response("Unauthorized", { status: 401 }),
      onRevoked: (t) => revokedTokens.push(t),
    });

    await expect(proxy.call({ name: "publish_artifact" })).rejects.toThrow(
      MachineRevokedError,
    );
    expect(revokedTokens).toEqual([
      "oa_machine_revoked1111111111111111111111111",
    ]);
  });

  it("refuses HTTP redirects so credentials never leak to another origin", async () => {
    const store = new SingleFlightTokenStore({
      getToken: () => "oa_machine_11111111111111111111111111111111",
    });
    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/mcp" },
        }),
    });
    await expect(proxy.list({})).rejects.toThrow(/never redirects/);
  });

  it("reads 0600 machine.json and detects overly open permissions", () => {
    const dir = makeTmpDir();
    const file = join(dir, "machine.json");
    writeFileSync(
      file,
      JSON.stringify({
        hub: "https://artifacts.example.com",
        label: "mac-studio",
        machine_token: "oa_machine_11111111111111111111111111111111",
      }),
      { mode: 0o600 },
    );
    chmodSync(file, 0o600);
    const cred = readMachineCredential(dir);
    expect(cred).toEqual({
      hub: "https://artifacts.example.com",
      label: "mac-studio",
      token: "oa_machine_11111111111111111111111111111111",
      open: false,
    });

    chmodSync(file, 0o644);
    const openCred = readMachineCredential(dir);
    expect(openCred?.open).toBe(process.platform !== "win32");
  });

  it("recovers stale cross-process lockfiles without sleeping", async () => {
    const dir = makeTmpDir();
    const lockPath = join(dir, "mcp-auth.lock");
    writeFileSync(lockPath, "99999\n", { mode: 0o600 });

    const result = await withCrossProcessLock(
      lockPath,
      async () => "recovered",
      {
        now: () => Date.now() + 60_000,
        wait: async () => {},
      },
    );
    expect(result).toBe("recovered");
    expect(existsSync(lockPath)).toBe(false);
  });
});

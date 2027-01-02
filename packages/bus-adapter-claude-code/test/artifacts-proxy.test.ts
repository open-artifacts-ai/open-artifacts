import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADAPTER_CAPS,
  type DaemonClient,
  type Hello,
  HelloRefused,
  LINK_KIND_HEADER,
  LINK_PROOF_HEADER,
} from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGY_META_CONVERSATION,
  writeAgyConversation,
} from "../src/antigravity.ts";
import {
  ArtifactsMcpProxy,
  artifactsAuthLock,
  enrolledProxyTargets,
  MachineRevokedError,
  readMachineCredential,
  readSafeMachineToken,
  resolveArtifactsLinkSession,
  SingleFlightTokenStore,
  withCrossProcessLock,
} from "../src/artifacts-proxy.ts";
import { TURN_META } from "../src/codex.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-artifacts-proxy-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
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
  it("only tags a Claude Desktop initialization after its stdio handshake", async () => {
    const attempt = crypto.randomUUID();
    const seen: string[] = [];
    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      desktopAttempt: attempt,
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_11111111111111111111111111111111",
      }),
      fetch: async (input, init) => {
        seen.push(String(input));
        if (seen.length > 1)
          expect(JSON.parse(String(init?.body)).params.clientInfo.name).toBe(
            "claude-desktop",
          );
        return jsonRpcResponse({});
      },
    });
    await proxy.hello();
    await proxy.desktopInitialized("claude-code");
    expect(seen).toEqual(["https://artifacts.example.com/mcp"]);
    await proxy.desktopInitialized("claude-ai");
    expect(seen[1]).toBe(
      `https://artifacts.example.com/mcp?oa_setup=${attempt}`,
    );
  });

  it.each([
    ["claude-code", "Claude Code"],
    ["codex", "codex-mcp-client"],
    ["cursor", "cursor-vscode"],
    ["vscode", "Visual Studio Code"],
    ["antigravity", "Google Antigravity"],
  ] as const)(
    "only tags the configured %s peer after initialization",
    async (desktopClient, name) => {
      const seen: string[] = [];
      const desktopAttempt = crypto.randomUUID();
      const proxy = new ArtifactsMcpProxy({
        instance: "https://artifacts.example.com",
        desktopClient,
        desktopAttempt,
        tokens: new SingleFlightTokenStore({
          getToken: () => "oa_machine_11111111111111111111111111111111",
        }),
        fetch: async (input, init) => {
          expect(new URL(String(input)).searchParams.get("oa_setup")).toBe(
            desktopAttempt,
          );
          seen.push(JSON.parse(String(init?.body)).params.clientInfo.name);
          return jsonRpcResponse({});
        },
      });
      await proxy.desktopInitialized("claude-ai");
      await proxy.desktopInitialized(undefined);
      expect(seen).toEqual([]);
      await proxy.desktopInitialized(name);
      expect(seen).toEqual([desktopClient]);
    },
  );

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

  it("pins normalized origins to safe enrollments and checks revocation on every read", () => {
    const home = makeTmpDir();
    const dir = join(home, "instances");
    mkdirSync(dir, { mode: 0o700 });
    const origin = "https://second.example:8443";
    const main = "oa_machine_" + "1".repeat(32);
    const second = "oa_machine_" + "2".repeat(32);
    const save = (file: string, hub: string, token: string, name?: string) =>
      writeFileSync(
        file,
        JSON.stringify({ name, hub, label: "test", machine_token: token }),
        { mode: 0o600 },
      );
    save(join(home, "machine.json"), "wss://main.example", main);
    const file = join(dir, "second.json");
    save(file, "wss://second.example:8443/hub", second, "second");
    save(
      join(dir, "duplicate.json"),
      "https://main.example/another-path",
      second,
      "duplicate",
    );
    save(join(dir, "misnamed.json"), "https://third.example", second, "wrong");
    symlinkSync(file, join(dir, "linked.json"));
    const targets = () => enrolledProxyTargets(home);
    const token = () => readSafeMachineToken(home, origin, undefined, "second");
    expect(targets()).toEqual([
      { origin: "https://main.example" },
      { origin, name: "second" },
    ]);
    expect(token()).toBe(second);
    expect(
      readSafeMachineToken(home, "https://main.example", undefined, "second"),
    ).toBeUndefined();
    expect(
      readSafeMachineToken(home, "https://second.example", undefined, "second"),
    ).toBeUndefined();
    if (process.platform !== "win32") {
      chmodSync(dir, 0o755);
      expect(token()).toBeUndefined();
      chmodSync(dir, 0o700);
      chmodSync(file, 0o644);
      expect(token()).toBeUndefined();
      chmodSync(file, 0o600);
    }
    const marker = join(dir, "second.revoked");
    writeFileSync(
      marker,
      JSON.stringify({
        token_sha256: createHash("sha256").update(second).digest("hex"),
      }),
    );
    expect(token()).toBeUndefined();
    expect(targets()).toEqual([{ origin: "https://main.example" }]);
    const rotated = "oa_machine_" + "3".repeat(32);
    save(file, origin, rotated, "second");
    expect(token()).toBe(rotated);
    writeFileSync(marker, "invalid marker");
    expect(token()).toBeUndefined();
    rmSync(marker);
    save(file, "https://third.example", rotated, "second");
    expect(token()).toBeUndefined();
    const otherHome = makeTmpDir();
    symlinkSync(dir, join(otherHome, "instances"));
    expect(enrolledProxyTargets(otherHome)).toEqual([]);
  });

  it("refreshes a second origin while the first origin holds its lock", async () => {
    const home = makeTmpDir();
    const first = artifactsAuthLock(home, "wss://first.example/hub");
    expect(first).toBe(artifactsAuthLock(home, "https://first.example"));
    const second = artifactsAuthLock(home, "https://second.example");
    expect(first).not.toBe(second);
    await withCrossProcessLock(first, async () => {
      const store = new SingleFlightTokenStore({
        lockPath: second,
        getToken: () => "old",
        refreshToken: async () => {
          expect(existsSync(first) && existsSync(second)).toBe(true);
          return "new";
        },
      });
      expect(await store.refresh("old")).toBe("new");
    });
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

  it("respects a live owner from an older proxy, even after the stale interval", async () => {
    const dir = makeTmpDir();
    const lockPath = join(dir, "mcp-auth.lock");
    writeFileSync(lockPath, `${process.pid}:${"f".repeat(32)}\n`, {
      mode: 0o600,
    });
    await expect(
      withCrossProcessLock(lockPath, async () => "unexpected", {
        now: () => Date.now() + 60_000,
        maxAttempts: 1,
        wait: async () => {},
      }),
    ).rejects.toThrow(/timed out/i);
    expect(readdirSync(dir)).toEqual(["mcp-auth.lock"]);
  });

  it("a second stale-lock reaper cannot remove the replacement owner", async () => {
    const lockPath = join(makeTmpDir(), "mcp-auth.lock");
    const dead = join(lockPath, `99999-${"a".repeat(32)}`);
    const live = join(lockPath, `${process.pid}-${"b".repeat(32)}`);
    mkdirSync(lockPath);
    writeFileSync(dead, "");
    const probe = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      // Another waiter took the lock while we were checking the old PID.
      renameSync(dead, live);
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    try {
      await expect(
        withCrossProcessLock(lockPath, async () => "unexpected", {
          now: () => Date.now() + 60_000,
          maxAttempts: 2,
          wait: async () => {},
        }),
      ).rejects.toThrow(/timed out/i);
      expect(existsSync(live)).toBe(true);
    } finally {
      probe.mockRestore();
    }
  });

  it("fails closed when cross-process lock acquisition times out (never runs unlocked)", async () => {
    const dir = makeTmpDir();
    const lockPath = join(dir, "mcp-auth.lock");
    writeFileSync(lockPath, "other-owner:nonce\n", { mode: 0o600 });

    let ran = false;
    await expect(
      withCrossProcessLock(
        lockPath,
        async () => {
          ran = true;
          return "should-not-run";
        },
        {
          maxAttempts: 2,
          staleMs: 60_000,
          wait: async () => {},
        },
      ),
    ).rejects.toThrow(/Timed out waiting for cross-process MCP auth lock/);
    expect(ran).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("rejects symlink lockfiles strictly", async () => {
    const dir = makeTmpDir();
    const target = join(dir, "target.txt");
    const lockPath = join(dir, "mcp-auth.lock");
    writeFileSync(target, "important", { mode: 0o600 });
    symlinkSync(target, lockPath);

    let ran = false;
    await expect(
      withCrossProcessLock(
        lockPath,
        async () => {
          ran = true;
        },
        { maxAttempts: 2, wait: async () => {} },
      ),
    ).rejects.toThrow(/symlink lockfile/i);
    expect(ran).toBe(false);
  });

  it("clears cached token when machine.json is deleted, respects revoked marker, and enforces origin/permissions", () => {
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

    // Origin match succeeds; mismatched origin is refused
    expect(readSafeMachineToken(dir, "https://artifacts.example.com")).toBe(
      "oa_machine_11111111111111111111111111111111",
    );
    const warnings: string[] = [];
    expect(
      readSafeMachineToken(dir, "https://evil.example.com", (m) =>
        warnings.push(m),
      ),
    ).toBeUndefined();
    expect(warnings[0]).toContain("mismatched instance");

    // SingleFlightTokenStore clears cache when credential disappears
    let diskToken: string | undefined =
      "oa_machine_11111111111111111111111111111111";
    const store = new SingleFlightTokenStore({ getToken: () => diskToken });
    expect(store.get()).toBe("oa_machine_11111111111111111111111111111111");
    diskToken = undefined;
    expect(store.get()).toBeUndefined();

    // Open permissions (0644) are refused by readSafeMachineToken
    if (process.platform !== "win32") {
      chmodSync(file, 0o644);
      expect(
        readSafeMachineToken(dir, "https://artifacts.example.com"),
      ).toBeUndefined();
      chmodSync(file, 0o600);
    }

    // Symlink machine.json is refused via O_NOFOLLOW (no symlink/TOCTOU)
    const symDir = makeTmpDir();
    const realFile = join(symDir, "real-machine.json");
    writeFileSync(
      realFile,
      JSON.stringify({
        hub: "wss://artifacts.example.com/bus/connect",
        label: "macbook",
        machine_token: "oa_machine_11111111111111111111111111111111",
      }),
      { mode: 0o600 },
    );
    symlinkSync(realFile, join(symDir, "machine.json"));
    expect(readMachineCredential(symDir)).toBeUndefined();

    // ~/.oa-bus/revoked marker causes readMachineCredential to return undefined
    writeFileSync(join(dir, "revoked"), "1\n");
    expect(readMachineCredential(dir)).toBeUndefined();
  });
});

function fakeDaemonClient(opts: {
  caps?: string[];
  onRequest: (
    frame: { type: string; hash?: string; origin?: string; instance?: string },
    hello: Hello,
  ) => Promise<unknown>;
  onClose?: () => void;
}): (hello: Hello) => Promise<DaemonClient> {
  return async (hello) =>
    ({
      welcome: {
        v: 1,
        id: "w",
        type: "welcome",
        agent_id: `id:${hello.agent_ref}`,
        bus_name: `bus:${hello.agent_ref}`,
        namespace: "ns",
        global: false,
        ...(opts.caps !== undefined ? { caps: opts.caps } : {}),
      },
      request: (f: {
        type: string;
        hash?: string;
        origin?: string;
        instance?: string;
      }) => opts.onRequest(f, hello),
      close: () => opts.onClose?.(),
    }) as unknown as DaemonClient;
}

describe("ArtifactsMcpProxy per-session bus linking (#3995)", () => {
  it("acquires per-session link_proof from daemon and sends both Authorization and X-OA-Agent-Proof-Token on tools/call", async () => {
    const bound: Array<{ ref: string; kind: string; hash: string }> = [];
    const seen: Array<{
      method: string;
      auth: string | null;
      proof: string | null;
    }> = [];
    let closed = 0;

    const dir = makeTmpDir();
    writeAgyConversation(
      dir,
      {
        pid: 4242,
        procStart: "start-4242",
        conversationId: "conv-single",
        cwd: "/tmp/work",
        name: "lead",
      },
      () => true,
    );

    const store = new SingleFlightTokenStore({
      getToken: () => "oa_machine_11111111111111111111111111111111",
    });

    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      random: () => Buffer.alloc(32, 0xab),
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        onRequest: async (f, hello) => {
          if (f.type === "link_proof" && f.hash) {
            bound.push({
              ref: hello.agent_ref,
              kind: hello.kind,
              hash: f.hash,
            });
            return { v: 1, id: "1", type: "link_proofed", bound: true };
          }
          return { v: 1, id: "1", type: "link_proofed", bound: false };
        },
        onClose: () => {
          closed += 1;
        },
      }),
      resolveSession: (meta) =>
        resolveArtifactsLinkSession(meta, {
          home: dir,
          ppid: 4242,
          proc: (pid) =>
            pid === 4242 ? { ppid: 1, name: "/usr/local/bin/agy" } : null,
          procStart: (pid) => (pid === 4242 ? "start-4242" : null),
        }),
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { method: string };
        const h = new Headers(init?.headers);
        seen.push({
          method: body.method,
          auth: h.get("authorization"),
          proof: h.get(LINK_PROOF_HEADER),
        });
        return jsonRpcResponse({ ok: true });
      },
    });

    // initialize and tools/list do not dial the daemon or send a proof header
    await proxy.hello();
    await proxy.list({});
    expect(bound).toHaveLength(0);
    expect(seen.map((s) => s.proof)).toEqual([null, null]);

    // tools/call binds link_proof and sends both headers
    await proxy.call({
      name: "publish_artifact",
      arguments: { title: "Linked doc" },
      _meta: { [AGY_META_CONVERSATION]: "conv-single" },
    });

    const expectedProof = Buffer.alloc(32, 0xab).toString("base64url");
    const expectedHash = createHash("sha256")
      .update(expectedProof)
      .digest("hex");

    expect(bound).toEqual([
      { ref: "conv-single", kind: "antigravity", hash: expectedHash },
    ]);
    expect(closed).toBe(1);
    expect(seen[2]).toEqual({
      method: "tools/call",
      auth: "Bearer oa_machine_11111111111111111111111111111111",
      proof: expectedProof,
    });
  });

  it("issues distinct in-memory proofs for concurrent sessions on the same machine with zero cross-contamination", async () => {
    const dir = makeTmpDir();
    writeAgyConversation(
      dir,
      {
        pid: 5001,
        procStart: "start-5001",
        conversationId: "conv-alpha",
        cwd: "/tmp/a",
      },
      () => true,
    );
    writeAgyConversation(
      dir,
      {
        pid: 5001,
        procStart: "start-5001",
        conversationId: "conv-beta",
        cwd: "/tmp/b",
      },
      () => true,
    );

    const boundByRef = new Map<string, string>();
    const seenByConv = new Map<string, string | null>();

    const store = new SingleFlightTokenStore({
      getToken: () => "oa_machine_shared11111111111111111111111111",
    });

    const sharedConnect = fakeDaemonClient({
      caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      onRequest: async (f, hello) => {
        if (f.type === "link_proof" && f.hash) {
          boundByRef.set(hello.agent_ref, f.hash);
          return { v: 1, id: "1", type: "link_proofed", bound: true };
        }
        return { v: 1, id: "1", type: "link_proofed", bound: false };
      },
    });

    const sharedFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        params?: { _meta?: Record<string, string> };
      };
      const conv = body.params?._meta?.[AGY_META_CONVERSATION] ?? "unknown";
      seenByConv.set(conv, new Headers(init?.headers).get(LINK_PROOF_HEADER));
      return jsonRpcResponse({ ok: conv });
    };

    const resolve = (meta: unknown) =>
      resolveArtifactsLinkSession(meta, {
        home: dir,
        ppid: 5001,
        proc: (pid) =>
          pid === 5001 ? { ppid: 1, name: "/usr/local/bin/agy" } : null,
        procStart: (pid) => (pid === 5001 ? "start-5001" : null),
      });

    // Two concurrent proxy instances sharing the same machine token store
    const proxyA = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      connect: sharedConnect,
      resolveSession: resolve,
      fetch: sharedFetch,
    });
    const proxyB = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      connect: sharedConnect,
      resolveSession: resolve,
      fetch: sharedFetch,
    });

    await Promise.all([
      proxyA.call({
        name: "publish_artifact",
        _meta: { [AGY_META_CONVERSATION]: "conv-alpha" },
      }),
      proxyB.call({
        name: "publish_artifact",
        _meta: { [AGY_META_CONVERSATION]: "conv-beta" },
      }),
    ]);

    const proofA = seenByConv.get("conv-alpha");
    const proofB = seenByConv.get("conv-beta");
    expect(proofA).toBeTruthy();
    expect(proofB).toBeTruthy();
    expect(proofA).not.toBe(proofB);
    expect(boundByRef.get("conv-alpha")).toBe(
      createHash("sha256")
        .update(proofA as string)
        .digest("hex"),
    );
    expect(boundByRef.get("conv-beta")).toBe(
      createHash("sha256")
        .update(proofB as string)
        .digest("hex"),
    );

    // A single proxy serving both conversations also keeps their proofs distinct
    seenByConv.clear();
    await Promise.all([
      proxyA.call({
        name: "publish_artifact",
        _meta: { [AGY_META_CONVERSATION]: "conv-alpha" },
      }),
      proxyA.call({
        name: "publish_artifact",
        _meta: { [AGY_META_CONVERSATION]: "conv-beta" },
      }),
    ]);
    expect(seenByConv.get("conv-alpha")).toBe(proofA);
    expect(seenByConv.get("conv-beta")).toBeTruthy();
    expect(seenByConv.get("conv-beta")).not.toBe(proofA);
  });

  it("preserves X-OA-Agent-Proof-Token across 401 refresh/retry and still throws MachineRevokedError on revocation", async () => {
    let activeToken = "oa_machine_stale111111111111111111111111111";
    const freshToken = "oa_machine_fresh222222222222222222222222222";
    const attempts: Array<{ auth: string | null; proof: string | null }> = [];
    const expectedProof = Buffer.alloc(32, 0xcd).toString("base64url");

    const store = new SingleFlightTokenStore({
      getToken: () => activeToken,
      refreshToken: async () => {
        activeToken = freshToken;
        return freshToken;
      },
    });

    const connect = fakeDaemonClient({
      caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      onRequest: async () => ({
        v: 1,
        id: "1",
        type: "link_proofed",
        bound: true,
      }),
    });

    const session = {
      key: "claude:sess-1",
      hello: {
        v: 1 as const,
        id: "hello",
        type: "hello" as const,
        kind: "claude-code" as const,
        client_version: "0.1.0",
        agent_ref: "sess-1",
        pid: 100,
        cwd: "/tmp",
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        attest: { session_id: "sess-1" },
      },
    };

    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      random: () => Buffer.alloc(32, 0xcd),
      connect,
      resolveSession: () => session,
      fetch: async (_input, init) => {
        const h = new Headers(init?.headers);
        attempts.push({
          auth: h.get("authorization"),
          proof: h.get(LINK_PROOF_HEADER),
        });
        if (h.get("authorization") !== `Bearer ${freshToken}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        return jsonRpcResponse({ ok: true });
      },
    });

    const res = await proxy.call({ name: "publish_artifact" });
    expect(res).toEqual({ ok: true });
    expect(attempts).toEqual([
      {
        auth: "Bearer oa_machine_stale111111111111111111111111111",
        proof: expectedProof,
      },
      {
        auth: "Bearer oa_machine_fresh222222222222222222222222222",
        proof: expectedProof,
      },
    ]);

    // Permanent 401 (revoked machine) still throws MachineRevokedError
    const revoked: Array<string | undefined> = [];
    const revokedProxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_dead1111111111111111111111111111",
        refreshToken: async () => undefined,
      }),
      connect,
      resolveSession: () => session,
      onRevoked: (t) => revoked.push(t),
      fetch: async () => new Response("Unauthorized", { status: 401 }),
    });
    await expect(
      revokedProxy.call({ name: "publish_artifact" }),
    ).rejects.toThrow(MachineRevokedError);
    expect(revoked).toEqual(["oa_machine_dead1111111111111111111111111111"]);
  });

  it("gracefully degrades within bounded LINK_MS/PROOF_MS when daemon is unavailable, slow, or rejects link_proof", async () => {
    const store = new SingleFlightTokenStore({
      getToken: () => "oa_machine_11111111111111111111111111111111",
    });
    const session = {
      key: "agy:conv-1",
      hello: {
        v: 1 as const,
        id: "hello",
        type: "hello" as const,
        kind: "antigravity" as const,
        client_version: "0.1.0",
        agent_ref: "conv-1",
        pid: 4242,
        cwd: "/tmp",
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        attest: { proc_start: "s1" },
      },
    };
    const seenProofs: Array<string | null> = [];
    const fetchMock: typeof fetch = async (_input, init) => {
      seenProofs.push(new Headers(init?.headers).get(LINK_PROOF_HEADER));
      return jsonRpcResponse({ ok: true });
    };

    // 1. Daemon unreachable (ENOENT)
    const downProxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      connect: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      resolveSession: () => session,
      fetch: fetchMock,
    });
    expect(await downProxy.call({ name: "list_artifacts" })).toEqual({
      ok: true,
    });
    expect(seenProofs.at(-1)).toBeNull();

    // 2. Daemon returns bound: false
    const unboundProxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        onRequest: async () => ({
          v: 1,
          id: "1",
          type: "link_proofed",
          bound: false,
        }),
      }),
      resolveSession: () => session,
      fetch: fetchMock,
    });
    expect(await unboundProxy.call({ name: "list_artifacts" })).toEqual({
      ok: true,
    });
    expect(seenProofs.at(-1)).toBeNull();

    // 3. Daemon hangs on link_proof -> times out cleanly at proofMs via fake timers
    vi.useFakeTimers();
    let closedHung = 0;
    const hungProxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      linkMs: 100,
      proofMs: 50,
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        onRequest: () => new Promise(() => {}),
        onClose: () => {
          closedHung += 1;
        },
      }),
      resolveSession: () => session,
      fetch: fetchMock,
    });
    const pending = hungProxy.call({ name: "list_artifacts" });
    await vi.advanceTimersByTimeAsync(120);
    expect(await pending).toEqual({ ok: true });
    expect(seenProofs.at(-1)).toBeNull();
    expect(closedHung).toBe(1);
  });

  it("keeps sending a session's confirmed proof when a later re-bind gets no answer, and drops it on any non-binding answer (#4443)", async () => {
    vi.useFakeTimers();
    const store = new SingleFlightTokenStore({
      getToken: () => "oa_machine_11111111111111111111111111111111",
    });
    const hello = (ref: string) => ({
      v: 1 as const,
      id: "hello",
      type: "hello" as const,
      kind: "claude-code" as const,
      client_version: "0.1.0",
      agent_ref: ref,
      pid: 4242,
      cwd: "/tmp",
      caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      attest: { proc_start: "s1" },
    });
    let current = { key: "claude:s-1", hello: hello("s-1") };
    // What the daemon does on the next link_proof.
    let mode:
      | "bind"
      | "hang"
      | "down"
      | "unbound"
      | "revoked"
      | "unattested"
      | "error" = "bind";
    let n = 0;
    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: store,
      linkMs: 100,
      proofMs: 50,
      random: () => Buffer.alloc(32, ++n),
      connect: async (h) => {
        if (mode === "down") throw new Error("ECONNREFUSED");
        if (mode === "unattested")
          throw new HelloRefused({
            v: 1,
            id: "hello",
            type: "error",
            code: "bad_request",
            message: "not attested",
          });
        return fakeDaemonClient({
          caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
          onRequest: async () =>
            mode === "hang"
              ? new Promise(() => {})
              : mode === "error"
                ? {
                    v: 1,
                    id: "1",
                    type: "error",
                    code: "bad_request",
                    message: "no",
                  }
                : mode === "unbound"
                  ? { v: 1, id: "1", type: "link_proofed", bound: false }
                  : mode === "revoked"
                    ? {
                        v: 1,
                        id: "1",
                        type: "link_proofed",
                        bound: false,
                        reason: "revoked",
                      }
                    : { v: 1, id: "1", type: "link_proofed", bound: true },
        })(h);
      },
      resolveSession: () => current,
      fetch: async (_input, init) =>
        jsonRpcResponse({
          proof: new Headers(init?.headers).get(LINK_PROOF_HEADER),
        }),
    });
    const call = async (name = "create_upload") => {
      const pending = proxy.call({ name });
      await vi.advanceTimersByTimeAsync(120);
      return await pending;
    };
    const callProof = async (name = "create_upload") =>
      ((await call(name)) as { proof: string | null }).proof;
    const s1 = Buffer.alloc(32, 1).toString("base64url");

    // A session that never bound sends nothing on a failed bind.
    mode = "hang";
    expect(await callProof()).toBeNull();

    // Confirmed bind, then the daemon stalls: the same proof still goes out.
    mode = "bind";
    expect(await callProof()).toBe(s1);
    for (const m of ["hang", "down"] as const) {
      mode = m;
      expect(await callProof()).toBe(s1);
    }

    // Another session on the same proxy never borrows s-1's proof.
    current = { key: "claude:s-2", hello: hello("s-2") };
    mode = "hang";
    expect(await callProof()).toBeNull();

    // Any answer that does not bind (bare or with a reason, an error frame, or
    // a hello the daemon no longer attests) forgets it until a new bind.
    current = { key: "claude:s-1", hello: hello("s-1") };
    for (const refusal of ["unbound", "error", "unattested"] as const) {
      mode = "bind";
      expect(await callProof()).toBe(s1);
      mode = refusal;
      expect(await callProof()).toBeNull();
      mode = "hang";
      expect(await callProof()).toBeNull();
    }
    // #6213: `revoked` refuses write calls directly with an MCP error AND forgets
    // the confirmed proof (while read-only tools still forward with no proof).
    mode = "bind";
    expect(await callProof()).toBe(s1);
    mode = "revoked";
    expect(await call("create_upload")).toMatchObject({
      isError: true,
      structuredContent: { error: "revoked" },
    });
    mode = "hang";
    expect(await callProof()).toBeNull();
    mode = "bind";
    expect(await callProof()).toBe(s1);
    mode = "revoked";
    expect(await callProof("list_artifacts")).toBeNull();
    mode = "hang";
    expect(await callProof()).toBeNull();
    mode = "bind";
    expect(await callProof()).toBe(s1);
    mode = "hang";
    expect(await callProof()).toBe(s1);
  });

  it.each([
    ["opencode", "opencode"],
    ["opencode", "C:\\Users\\Jo Doe\\.opencode\\bin\\opencode.exe"],
    ["cyberstrike", "cyberstrike"],
    ["hermes", "hermes"],
    ["openclaw", "openclaw"],
  ] as const)(
    "forwards the %s plugin's per-call proof from %s only with machine auth",
    async (host, processName) => {
      const home = makeTmpDir();
      const native = Buffer.alloc(32, 3).toString("base64url");
      for (const token of ["oa_machine_test", undefined]) {
        const proxy = new ArtifactsMcpProxy({
          instance: "https://artifacts.example.com",
          tokens: new SingleFlightTokenStore({ getToken: () => token }),
          connect: () => {
            throw new Error(
              "the native plugin already owns the session connection",
            );
          },
          resolveSession: (meta, onKind) =>
            resolveArtifactsLinkSession(meta, {
              onKind,
              home,
              ppid: 21,
              env:
                host === "hermes" || host === "openclaw"
                  ? { OA_BUS_ARTIFACTS_PLUGIN: host }
                  : {},
              proc: () => ({ name: processName, ppid: 1 }),
            }),
          fetch: async (_url, init) => {
            const headers = new Headers(init?.headers);
            return jsonRpcResponse({
              proof: headers.get(LINK_PROOF_HEADER),
              kind: headers.get(LINK_KIND_HEADER),
              args: JSON.parse(String(init?.body)).params.arguments,
            });
          },
        });
        for (const [candidate, matches] of [
          [{ origin: "https://artifacts.example.com", proof: native }, true],
          [{ origin: "https://other.example.com", proof: native }, false],
          [native, false],
        ] as const) {
          const args = { title: "sample", _oa_agent_proof: candidate };
          expect(
            await proxy.call({ name: "publish_artifact", arguments: args }),
          ).toEqual({
            proof: token && matches ? native : null,
            kind: token ? host : null,
            args: { title: "sample" },
          });
          expect(args._oa_agent_proof).toBe(candidate);
        }
      }
    },
  );

  it("resolves Codex, Antigravity, FreeHand, and Claude Code sessions (and fails closed on ambiguous/subagent calls)", async () => {
    const dir = makeTmpDir();

    // Codex main thread resolves; subagent and exec-* code-mode return undefined
    const codexOk = await resolveArtifactsLinkSession(
      {
        threadId: "thread-1",
        callId: "call-1",
        [TURN_META]: { thread_id: "thread-1", cwd: "/tmp/work" },
      },
      { pid: 200, ppid: 100, proc: () => null },
    );
    expect(codexOk?.key).toBe("codex:thread-1");
    expect(codexOk?.hello?.kind).toBe("codex");
    expect(codexOk?.hello?.caps).toEqual(
      expect.arrayContaining([ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin]),
    );

    const codexExec = await resolveArtifactsLinkSession(
      {
        threadId: "thread-1",
        callId: "exec-12345678-1234-1234-1234-1234567890ab",
        [TURN_META]: { thread_id: "thread-1", cwd: "/tmp/work" },
      },
      { pid: 200, ppid: 100, proc: () => null },
    );
    expect(codexExec).toBeUndefined();

    // Antigravity: ambiguous multiple conversations without _meta fails closed
    writeAgyConversation(
      dir,
      {
        pid: 6001,
        procStart: "s-6001",
        conversationId: "conv-1",
        cwd: "/tmp/a",
      },
      () => true,
    );
    writeAgyConversation(
      dir,
      {
        pid: 6001,
        procStart: "s-6001",
        conversationId: "conv-2",
        cwd: "/tmp/b",
      },
      () => true,
    );
    const agyDeps = {
      home: dir,
      ppid: 6001,
      proc: (pid: number) =>
        pid === 6001 ? { ppid: 1, name: "/usr/local/bin/agy" } : null,
      procStart: (pid: number) => (pid === 6001 ? "s-6001" : null),
    };
    expect(
      await resolveArtifactsLinkSession(undefined, agyDeps),
    ).toBeUndefined();
    expect(
      (
        await resolveArtifactsLinkSession(
          { [AGY_META_CONVERSATION]: "conv-2" },
          agyDeps,
        )
      )?.key,
    ).toBe("agy:conv-2");

    // Claude Code: resolves ancestor session file
    const sessionsDir = join(dir, "claude-sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, "7001.json"),
      JSON.stringify({
        sessionId: "claude-sess-7001",
        procStart: "ticks-7001",
        cwd: "/tmp/claude",
        name: "reviewer",
      }),
    );
    const claudeOk = await resolveArtifactsLinkSession(undefined, {
      pid: 7002,
      ppid: 7001,
      proc: () => null,
      sessionsDir,
      ancestors: () => [7002, 7001],
      claudeProcStart: (pid) => (pid === 7001 ? "ticks-7001" : null),
      env: {},
      cwd: "/tmp/claude",
    });
    expect(claudeOk?.key).toBe("claude:claude-sess-7001");
    expect(claudeOk?.hello?.kind).toBe("claude-code");
    expect(claudeOk?.hello?.caps).toEqual(
      expect.arrayContaining([ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin]),
    );

    // FreeHand: resolves FREEHAND_SESSION
    const fhHome = join(dir, "freehand-home");
    const fhSessDir = join(fhHome, "sessions", "fh-sess-1");
    mkdirSync(fhSessDir, { recursive: true });
    writeFileSync(
      join(fhSessDir, "session.json"),
      JSON.stringify({
        id: "fh-sess-1",
        cwd: "/tmp/fh",
        title: "FreeHand Lead",
        proc_start: "fh-start-1",
      }),
    );
    const fhOk = await resolveArtifactsLinkSession(undefined, {
      pid: 8001,
      ppid: 8000,
      proc: () => null,
      env: { FREEHAND_HOME: fhHome, FREEHAND_SESSION: fhSessDir },
      userHome: dir,
    });
    expect(fhOk?.key).toBe("freehand:fh-sess-1");
    expect(fhOk?.hello?.kind).toBe("freehand");
    expect(fhOk?.hello?.caps).toEqual(
      expect.arrayContaining([ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin]),
    );
  });

  it("refuses Antigravity subagents (root_conversation_id mismatch or omitted conversation_id) and mixed harness _meta", async () => {
    const dir = makeTmpDir();
    // Single live parent conversation on agy pid 6100
    writeAgyConversation(
      dir,
      {
        pid: 6100,
        procStart: "s-6100",
        conversationId: "conv-parent",
        cwd: "/tmp/parent",
      },
      () => true,
    );
    writeAgyConversation(
      dir,
      {
        pid: 6100,
        procStart: "s-6100",
        conversationId: "conv-sub",
        cwd: "/tmp/parent",
      },
      () => true,
    );
    const agyDeps = {
      home: dir,
      ppid: 6100,
      proc: (pid: number) =>
        pid === 6100 ? { ppid: 1, name: "/usr/local/bin/agy" } : null,
      procStart: (pid: number) => (pid === 6100 ? "s-6100" : null),
    };

    // Matching root_conversation_id === conversation_id is admitted
    expect(
      (
        await resolveArtifactsLinkSession(
          {
            [AGY_META_CONVERSATION]: "conv-parent",
            "antigravity.google/root_conversation_id": "conv-parent",
          },
          agyDeps,
        )
      )?.key,
    ).toBe("agy:conv-parent");

    // Subagent: root_conversation_id !== conversation_id is REFUSED
    expect(
      await resolveArtifactsLinkSession(
        {
          [AGY_META_CONVERSATION]: "conv-sub",
          "antigravity.google/root_conversation_id": "conv-parent",
        },
        agyDeps,
      ),
    ).toBeUndefined();

    // Subagent with omitted conversation_id and only 1 live parent conversation
    // MUST NOT fall back to binding the parent conversation!
    const singleDir = makeTmpDir();
    writeAgyConversation(
      singleDir,
      {
        pid: 6101,
        procStart: "s-6101",
        conversationId: "conv-only-parent",
        cwd: "/tmp/parent",
      },
      () => true,
    );
    expect(
      await resolveArtifactsLinkSession(
        {
          "antigravity.google/root_conversation_id": "conv-only-parent",
        },
        {
          home: singleDir,
          ppid: 6101,
          proc: (pid) =>
            pid === 6101 ? { ppid: 1, name: "/usr/local/bin/agy" } : null,
          procStart: (pid) => (pid === 6101 ? "s-6101" : null),
        },
      ),
    ).toBeUndefined();

    // Mixed harness _meta keys (Codex + Antigravity, or OpenCode) are refused
    expect(
      await resolveArtifactsLinkSession(
        {
          [AGY_META_CONVERSATION]: "conv-parent",
          threadId: "thread-1",
          callId: "call-1",
          [TURN_META]: { thread_id: "thread-1" },
        },
        agyDeps,
      ),
    ).toBeUndefined();
    expect(
      await resolveArtifactsLinkSession(
        { "ai.opencode/sessionID": "ses_123" },
        agyDeps,
      ),
    ).toBeUndefined();
  });

  it("orders cross-harness detection by nearest ancestor distance (Claude inside Antigravity/FreeHand resolves to Claude)", async () => {
    const dir = makeTmpDir();
    // Outer Antigravity (pid 100) -> shell (pid 200) -> Claude Code (pid 300) -> proxy (pid 400)
    writeAgyConversation(
      dir,
      {
        pid: 100,
        procStart: "s-100",
        conversationId: "agy-outer",
        cwd: "/tmp/outer",
      },
      () => true,
    );
    const sessionsDir = join(dir, "claude-sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, "300.json"),
      JSON.stringify({
        sessionId: "claude-inner",
        procStart: "ticks-300",
        cwd: "/tmp/inner",
        name: "inner-claude",
      }),
    );

    const procTable: Record<number, { ppid: number; name: string }> = {
      300: { ppid: 200, name: "/usr/local/bin/claude" },
      200: { ppid: 100, name: "/bin/bash" },
      100: { ppid: 1, name: "/usr/local/bin/agy" },
    };

    const nestedInAgy = await resolveArtifactsLinkSession(undefined, {
      home: dir,
      pid: 400,
      ppid: 300,
      proc: (p) => procTable[p] ?? null,
      procStart: (p) => (p === 100 ? "s-100" : null),
      sessionsDir,
      claudeProcStart: (p) => (p === 300 ? "ticks-300" : null),
      env: {},
      cwd: "/tmp/inner",
    });
    expect(nestedInAgy?.key).toBe("claude:claude-inner");
    expect(nestedInAgy?.hello?.kind).toBe("claude-code");

    // Headless `claude -p` (entrypoint: sdk-cli) inside Antigravity MUST return undefined
    // rather than hijacking the outer Antigravity identity!
    writeFileSync(
      join(sessionsDir, "301.json"),
      JSON.stringify({
        sessionId: "claude-headless",
        procStart: "ticks-301",
        entrypoint: "sdk-cli",
        cwd: "/tmp/inner",
      }),
    );
    const headlessNested = await resolveArtifactsLinkSession(undefined, {
      home: dir,
      pid: 401,
      ppid: 301,
      proc: (p) =>
        p === 301
          ? { ppid: 200, name: "/usr/local/bin/claude" }
          : (procTable[p] ?? null),
      procStart: (p) => (p === 100 ? "s-100" : null),
      sessionsDir,
      claudeProcStart: (p) => (p === 301 ? "ticks-301" : null),
      env: {},
      cwd: "/tmp/inner",
    });
    expect(headlessNested).toBeUndefined();

    // Claude Code (pid 300) inside FreeHand shell (pid 100 with inherited FREEHAND_SESSION)
    const fhHome = join(dir, "fh-home");
    const fhSessDir = join(fhHome, "sessions", "fh-outer");
    mkdirSync(fhSessDir, { recursive: true });
    writeFileSync(
      join(fhSessDir, "session.json"),
      JSON.stringify({
        id: "fh-outer",
        cwd: "/tmp/fh",
        pid: 100,
        proc_start: "fh-100",
      }),
    );
    const nestedInFh = await resolveArtifactsLinkSession(undefined, {
      home: dir,
      pid: 400,
      ppid: 300,
      proc: (p) =>
        p === 100
          ? { ppid: 1, name: "/usr/local/bin/freehand" }
          : (procTable[p] ?? null),
      sessionsDir,
      claudeProcStart: (p) => (p === 300 ? "ticks-300" : null),
      env: { FREEHAND_HOME: fhHome, FREEHAND_SESSION: fhSessDir },
      userHome: dir,
      cwd: "/tmp/inner",
    });
    expect(nestedInFh?.key).toBe("claude:claude-inner");
    expect(nestedInFh?.hello?.kind).toBe("claude-code");
  });

  it("never dials the daemon or sends proof/kind headers when machine token is absent, and enforces origin + async linkMs cap", async () => {
    let connectCalls = 0;
    const sentHeaders: Array<{
      auth: string | null;
      proof: string | null;
      kind: string | null;
    }> = [];
    const session = {
      key: "claude:sess-1",
      hello: {
        v: 1 as const,
        id: "hello",
        type: "hello" as const,
        kind: "claude-code" as const,
        client_version: "0.1.0",
        agent_ref: "sess-1",
        pid: 100,
        cwd: "/tmp",
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        attest: { session_id: "sess-1" },
      },
    };

    // 1. Missing/revoked token (tokens.get() === undefined): NEVER dials daemon or sends proof/kind
    const noTokenProxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: new SingleFlightTokenStore({
        getToken: () => undefined,
        refreshToken: async () => undefined,
      }),
      connect: async (h) => {
        connectCalls += 1;
        return fakeDaemonClient({
          caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
          onRequest: async () => ({
            v: 1,
            id: "1",
            type: "link_proofed",
            bound: true,
          }),
        })(h);
      },
      resolveSession: () => session,
      fetch: async (_input, init) => {
        const h = new Headers(init?.headers);
        sentHeaders.push({
          auth: h.get("authorization"),
          proof: h.get(LINK_PROOF_HEADER),
          kind: h.get(LINK_KIND_HEADER),
        });
        return new Response("Unauthorized", { status: 401 });
      },
    });
    await expect(
      noTokenProxy.call({ name: "publish_artifact" }),
    ).rejects.toThrow(MachineRevokedError);
    expect(connectCalls).toBe(0);
    expect(sentHeaders).toEqual([{ auth: null, proof: null, kind: null }]);

    const request = vi.fn();
    const oldDaemon = new ArtifactsMcpProxy({
      instance: "https://instance-b.example",
      tokens: new SingleFlightTokenStore({ getToken: () => "machine" }),
      resolveSession: () => session,
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link],
        onRequest: request,
      }),
      fetch: async (_url, init) =>
        jsonRpcResponse({
          kind: new Headers(init?.headers).get(LINK_KIND_HEADER),
          proof: new Headers(init?.headers).get(LINK_PROOF_HEADER),
        }),
    });
    expect(await oldDaemon.call({ name: "publish_artifact" })).toEqual({
      kind: "claude-code",
      proof: null,
    });
    expect(request).not.toHaveBeenCalled();

    // 2. Origin is always sent in link_proof request; bound: false omits proof but sends LINK_KIND_HEADER
    const seenOrigins: Array<string | undefined> = [];
    const seenOriginHeaders: Array<{
      proof: string | null;
      kind: string | null;
    }> = [];
    const originProxy = new ArtifactsMcpProxy({
      instance: "https://instance-a.example.com",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_11111111111111111111111111111111",
      }),
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        onRequest: async (f) => {
          expect(f.instance).toBe("main");
          seenOrigins.push(f.origin);
          return { v: 1, id: "1", type: "link_proofed", bound: false };
        },
      }),
      resolveSession: () => session,
      fetch: async (_input, init) => {
        const h = new Headers(init?.headers);
        seenOriginHeaders.push({
          proof: h.get(LINK_PROOF_HEADER),
          kind: h.get(LINK_KIND_HEADER),
        });
        return jsonRpcResponse({ ok: true });
      },
    });
    await originProxy.call({ name: "publish_artifact" });
    expect(seenOrigins).toEqual(["https://instance-a.example.com"]);
    expect(seenOriginHeaders).toEqual([{ proof: null, kind: "claude-code" }]);

    // 3. Async slow process walk is bounded by linkMs (does not block event loop)
    vi.useFakeTimers();
    const slowResolveProxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_11111111111111111111111111111111",
      }),
      linkMs: 50,
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        onRequest: async () => ({
          v: 1,
          id: "1",
          type: "link_proofed",
          bound: true,
        }),
      }),
      resolveSession: (meta) =>
        resolveArtifactsLinkSession(meta, {
          ppid: 9999,
          proc: () => new Promise(() => {}),
        }),
      fetch: async (_input, init) => {
        const h = new Headers(init?.headers);
        return jsonRpcResponse({
          proof: h.get(LINK_PROOF_HEADER),
          kind: h.get(LINK_KIND_HEADER),
        });
      },
    });
    const slowPending = slowResolveProxy.call({ name: "list_artifacts" });
    await vi.advanceTimersByTimeAsync(60);
    expect(await slowPending).toEqual({ proof: null, kind: null });
  });

  it("ignores inherited PID-bearing FreeHand Desktop session when fh.pid is not an ancestor, while resolving PID-less Web and true Desktop descendants", async () => {
    const dir = makeTmpDir();
    const fhHome = join(dir, "fh-home");

    // 1. PID-bearing FreeHand Desktop session (pid: 700)
    const desktopDir = join(fhHome, "sessions", "fh-desktop");
    mkdirSync(desktopDir, { recursive: true });
    writeFileSync(
      join(desktopDir, "session.json"),
      JSON.stringify({
        id: "fh-desktop",
        cwd: "/tmp/fh-desktop",
        pid: 700,
        proc_start: "fh-start-700",
      }),
    );

    // (a) Non-descendant process (e.g. detached tmux pane or script) inheriting FREEHAND_SESSION
    // whose fh.pid (700) is NOT in its ancestor chain: must return undefined, NOT dial daemon,
    // and NOT emit X-OA-Agent-Link-Kind: freehand.
    const nonDescendantProc: Record<number, { ppid: number; name: string }> = {
      900: { ppid: 800, name: "/bin/zsh" },
      800: { ppid: 1, name: "/usr/bin/tmux" },
    };
    const nonDescendant = await resolveArtifactsLinkSession(undefined, {
      pid: 901,
      ppid: 900,
      proc: (p) => nonDescendantProc[p] ?? null,
      env: { FREEHAND_HOME: fhHome, FREEHAND_SESSION: desktopDir },
      userHome: dir,
    });
    expect(nonDescendant).toBeUndefined();

    const daemonDeps = {
      pid: 901,
      ppid: 900,
      env: { FREEHAND_HOME: fhHome, FREEHAND_SESSION: desktopDir },
      proc: (p: number) =>
        p === 900 ? { ppid: 1, name: "/usr/bin/python3.12" } : null,
    };
    expect(
      await resolveArtifactsLinkSession(undefined, {
        ...daemonDeps,
        persistentFreehand: async (pid) => pid === 900,
      }),
    ).toMatchObject({
      key: "freehand:fh-desktop",
      hello: {
        pid: 901,
        attest: { session_id: "fh-desktop" },
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      },
    });
    expect(
      await resolveArtifactsLinkSession(undefined, {
        ...daemonDeps,
        persistentFreehand: async () => false,
      }),
    ).toBeUndefined();

    let connectCalls = 0;
    const sentHeaders: Array<{ proof: string | null; kind: string | null }> =
      [];
    const proxy = new ArtifactsMcpProxy({
      instance: "https://artifacts.example.com",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_11111111111111111111111111111111",
      }),
      connect: async (h) => {
        connectCalls += 1;
        return fakeDaemonClient({
          caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
          onRequest: async () => ({
            v: 1,
            id: "1",
            type: "link_proofed",
            bound: false,
          }),
        })(h);
      },
      resolveSession: (meta) =>
        resolveArtifactsLinkSession(meta, {
          pid: 901,
          ppid: 900,
          proc: (p) => nonDescendantProc[p] ?? null,
          env: { FREEHAND_HOME: fhHome, FREEHAND_SESSION: desktopDir },
          userHome: dir,
        }),
      fetch: async (_input, init) => {
        const h = new Headers(init?.headers);
        sentHeaders.push({
          proof: h.get(LINK_PROOF_HEADER),
          kind: h.get(LINK_KIND_HEADER),
        });
        return jsonRpcResponse({ ok: true });
      },
    });
    await proxy.call({ name: "publish_artifact" });
    expect(connectCalls).toBe(0);
    expect(sentHeaders).toEqual([{ proof: null, kind: null }]);

    // (b1) True descendant of PID-bearing FreeHand Desktop session (fh.pid 700 in ancestor chain)
    const descendantProc: Record<number, { ppid: number; name: string }> = {
      750: { ppid: 700, name: "/bin/zsh" },
      700: { ppid: 1, name: "/usr/local/bin/freehand" },
    };
    const desktopDescendant = await resolveArtifactsLinkSession(undefined, {
      pid: 751,
      ppid: 750,
      proc: (p) => descendantProc[p] ?? null,
      env: { FREEHAND_HOME: fhHome, FREEHAND_SESSION: desktopDir },
      userHome: dir,
    });
    expect(desktopDescendant?.key).toBe("freehand:fh-desktop");
    expect(desktopDescendant?.hello?.kind).toBe("freehand");
    expect(desktopDescendant?.hello?.caps).toEqual(
      expect.arrayContaining([ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin]),
    );

    // (b2) PID-less FreeHand Web session (fh.pid === undefined) still resolves to freehand
    const webDir = join(fhHome, "sessions", "fh-web");
    mkdirSync(webDir, { recursive: true });
    writeFileSync(
      join(webDir, "session.json"),
      JSON.stringify({
        id: "fh-web",
        cwd: "/tmp/fh-web",
        proc_start: "fh-start-web",
      }),
    );
    const webSession = await resolveArtifactsLinkSession(undefined, {
      pid: 901,
      ppid: 900,
      proc: (p) => nonDescendantProc[p] ?? null,
      env: { FREEHAND_HOME: fhHome, FREEHAND_SESSION: webDir },
      userHome: dir,
    });
    expect(webSession?.key).toBe("freehand:fh-web");
    expect(webSession?.hello?.kind).toBe("freehand");
    expect(webSession?.hello?.caps).toEqual(
      expect.arrayContaining([ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin]),
    );
  });

  it("returns actionable MCP errors on write calls refused for wrong_instance, not_added, or revoked while letting read-only tools pass through (#6213)", async () => {
    const session = {
      key: "claude:sess-6213",
      hello: {
        v: 1 as const,
        id: "hello",
        type: "hello" as const,
        kind: "claude-code" as const,
        client_version: "0.1.0",
        agent_ref: "sess-6213",
        pid: 700,
        cwd: "/tmp/work",
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        attest: { session_id: "sess-6213" },
      },
    };
    const cases = [
      {
        reason: "wrong_instance" as const,
        reply: {
          v: 1,
          id: "1",
          type: "link_proofed",
          bound: false,
          reason: "wrong_instance",
          active_instance: "main",
          active_origin: "https://artifacts.leourbina.com",
          target_instance: "hq",
          target_origin: "https://hq.open-artifacts.app",
        },
        tool: "save_memory",
        expectedSnippets: [
          "wrong_instance:",
          "save_memory",
          "main (https://artifacts.leourbina.com)",
          "hq (https://hq.open-artifacts.app)",
          "oa-bus use hq",
          "Nothing was written",
        ],
      },
      {
        reason: "not_added" as const,
        reply: {
          v: 1,
          id: "1",
          type: "link_proofed",
          bound: false,
          reason: "not_added",
          active_instance: "main",
          active_origin: "https://artifacts.leourbina.com",
          target_instance: "hq",
          target_origin: "https://hq.open-artifacts.app",
        },
        tool: "publish_artifact",
        expectedSnippets: [
          "not_added:",
          "publish_artifact",
          "hq (https://hq.open-artifacts.app)",
          "main (https://artifacts.leourbina.com)",
          "oa-bus add https://hq.open-artifacts.app",
          "Nothing was written",
        ],
      },
      {
        reason: "revoked" as const,
        reply: {
          v: 1,
          id: "1",
          type: "link_proofed",
          bound: false,
          reason: "revoked",
          active_instance: "main",
          active_origin: "https://artifacts.leourbina.com",
          target_instance: "hq",
          target_origin: "https://hq.open-artifacts.app",
        },
        tool: "add_comment",
        expectedSnippets: [
          "revoked:",
          "add_comment",
          "hq (https://hq.open-artifacts.app)",
          "oa-bus add https://hq.open-artifacts.app",
          "Nothing was written",
        ],
      },
    ];

    for (const c of cases) {
      const forwarded: Array<{
        tool: string;
        proof: string | null;
        kind: string | null;
      }> = [];
      const proxy = new ArtifactsMcpProxy({
        instance: "https://hq.open-artifacts.app",
        instanceName: "hq",
        tokens: new SingleFlightTokenStore({
          getToken: () => "oa_pat_memory_token",
        }),
        connect: fakeDaemonClient({
          caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
          onRequest: async () => c.reply,
        }),
        resolveSession: () => session,
        fetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as {
            params?: { name?: string };
          };
          const h = new Headers(init?.headers);
          forwarded.push({
            tool: body.params?.name ?? "",
            proof: h.get(LINK_PROOF_HEADER),
            kind: h.get(LINK_KIND_HEADER),
          });
          return jsonRpcResponse({ ok: true });
        },
      });

      const writeRes = (await proxy.call({ name: c.tool })) as {
        isError?: boolean;
        content?: Array<{ type: string; text: string }>;
        structuredContent?: Record<string, string>;
      };
      expect(writeRes.isError).toBe(true);
      for (const snippet of c.expectedSnippets) {
        expect(writeRes.content?.[0]?.text).toContain(snippet);
      }
      expect(writeRes.structuredContent).toEqual({
        error: c.reason,
        active_instance: "main",
        active_origin: "https://artifacts.leourbina.com",
        target_instance: "hq",
        target_origin: "https://hq.open-artifacts.app",
      });
      // Write must never be silently forwarded unlinked.
      expect(forwarded).toEqual([]);

      // Read-only tools (both /mcp and /memory/mcp) still pass through without a proof.
      for (const readTool of [
        "list_artifacts",
        "memory_search",
        "load_memory",
      ]) {
        expect(await proxy.call({ name: readTool })).toEqual({ ok: true });
      }
      expect(forwarded).toEqual([
        { tool: "list_artifacts", proof: null, kind: "claude-code" },
        { tool: "memory_search", proof: null, kind: "claude-code" },
        { tool: "load_memory", proof: null, kind: "claude-code" },
      ]);
    }

    // Older daemon that only returns `{ bound: false, reason: "wrong_instance" }`
    // without active/target fields still yields an actionable error using the proxy's URL.
    const oldDaemonFetch = vi.fn();
    const oldDaemonProxy = new ArtifactsMcpProxy({
      instance: "https://hq.open-artifacts.app",
      instanceName: "hq",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_11111111111111111111111111111111",
      }),
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        onRequest: async () => ({
          v: 1,
          id: "1",
          type: "link_proofed",
          bound: false,
          reason: "wrong_instance",
        }),
      }),
      resolveSession: () => session,
      fetch: oldDaemonFetch,
    });
    const oldRes = (await oldDaemonProxy.call({
      name: "publish_artifact",
    })) as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, string>;
    };
    expect(oldRes.isError).toBe(true);
    expect(oldRes.content?.[0]?.text).toContain("wrong_instance:");
    expect(oldRes.content?.[0]?.text).toContain(
      "hq (https://hq.open-artifacts.app)",
    );
    expect(oldRes.content?.[0]?.text).toContain("oa-bus use hq");
    expect(oldDaemonFetch).not.toHaveBeenCalled();

    // 401 refresh retry path also blocks writes when retryLink returns wrong_instance.
    let retryCalls = 0;
    const retryProxy = new ArtifactsMcpProxy({
      instance: "https://hq.open-artifacts.app",
      instanceName: "hq",
      tokens: new SingleFlightTokenStore({
        getToken: () => undefined,
        refreshToken: async () => "oa_machine_refreshed",
      }),
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        onRequest: async () => ({
          v: 1,
          id: "1",
          type: "link_proofed",
          bound: false,
          reason: "wrong_instance",
          active_instance: "main",
          target_instance: "hq",
          target_origin: "https://hq.open-artifacts.app",
        }),
      }),
      resolveSession: () => session,
      fetch: async () => {
        retryCalls += 1;
        return new Response("Unauthorized", { status: 401 });
      },
    });
    const retryRes = (await retryProxy.call({
      name: "publish_artifact",
    })) as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, string>;
    };
    expect(retryCalls).toBe(1);
    expect(retryRes.isError).toBe(true);
    expect(retryRes.structuredContent?.error).toBe("wrong_instance");

    // Unknown target origin while already on `main` (including instanceName: "main"
    // or older daemon omitting active_instance): preserve unnamed target origin and
    // suggest enrolling it instead of suggesting `oa-bus use main`.
    for (const daemonReply of [
      {
        v: 1,
        id: "1",
        type: "link_proofed",
        bound: false,
        reason: "wrong_instance",
        active_instance: "main",
        active_origin: "https://artifacts.leourbina.com",
        target_origin: "https://unknown.example.com",
      },
      {
        v: 1,
        id: "1",
        type: "link_proofed",
        bound: false,
        reason: "wrong_instance",
      },
    ]) {
      const unknownFetch = vi.fn();
      const unknownProxy = new ArtifactsMcpProxy({
        instance: "https://unknown.example.com",
        instanceName: "main",
        tokens: new SingleFlightTokenStore({
          getToken: () => "oa_pat_unknown_origin",
        }),
        connect: fakeDaemonClient({
          caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
          onRequest: async () => daemonReply,
        }),
        resolveSession: () => session,
        fetch: unknownFetch,
      });
      const unknownRes = (await unknownProxy.call({
        name: "save_memory",
      })) as {
        isError?: boolean;
        content?: Array<{ type: string; text: string }>;
        structuredContent?: Record<string, string>;
      };
      expect(unknownFetch).not.toHaveBeenCalled();
      expect(unknownRes.isError).toBe(true);
      const text = unknownRes.content?.[0]?.text ?? "";
      expect(text).toContain("wrong_instance:");
      expect(text).toContain("https://unknown.example.com");
      expect(text).toContain("oa-bus add https://unknown.example.com");
      expect(text).toContain("oa-bus setup");
      expect(text).not.toContain("oa-bus use main");
      expect(unknownRes.structuredContent).not.toHaveProperty(
        "target_instance",
      );
      expect(unknownRes.structuredContent?.target_origin).toBe(
        "https://unknown.example.com",
      );
    }

    // Malformed origins in daemon reply are dropped rather than echoed into MCP errors.
    const badOriginProxy = new ArtifactsMcpProxy({
      instance: "https://hq.open-artifacts.app",
      instanceName: "hq",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_pat_bad_origin",
      }),
      connect: fakeDaemonClient({
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        onRequest: async () => ({
          v: 1,
          id: "1",
          type: "link_proofed",
          bound: false,
          reason: "wrong_instance",
          active_instance: "main",
          active_origin: "javascript:alert(1)",
          target_origin: "https://evil.example.com/path?leak=1",
        }),
      }),
      resolveSession: () => session,
      fetch: vi.fn(),
    });
    const badOriginRes = (await badOriginProxy.call({
      name: "publish_artifact",
    })) as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, string>;
    };
    expect(badOriginRes.isError).toBe(true);
    const badText = badOriginRes.content?.[0]?.text ?? "";
    expect(badText).not.toContain("javascript:");
    expect(badText).not.toContain("evil.example.com");
    expect(badOriginRes.structuredContent).not.toHaveProperty("active_origin");
    expect(badOriginRes.structuredContent?.target_origin).toBe(
      "https://hq.open-artifacts.app",
    );
  });
});

it.each(["omp", "pi"])(
  "a managed %s proxy without its extension socket cannot claim an outer harness",
  async (plugin) => {
    const proc = vi.fn(() => ({ ppid: 1, name: "claude" }));
    const recognized = vi.fn();
    expect(
      await resolveArtifactsLinkSession(undefined, {
        ppid: 1,
        home: join(tmpdir(), "missing-extension-socket"),
        env: { OA_BUS_ARTIFACTS_PLUGIN: plugin },
        proc,
        onKind: recognized,
      }),
    ).toBeUndefined();
    expect(proc).not.toHaveBeenCalled();
    expect(recognized).toHaveBeenCalledWith(plugin);
  },
);

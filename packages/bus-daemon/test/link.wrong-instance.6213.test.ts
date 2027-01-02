// #6213: socket link_proof refusals (wrong_instance, not_added, revoked) must
// record noteUnbound diagnostics with active vs target instance/origin for
// oa-bus doctor and return additive refusal metadata so ArtifactsMcpProxy
// surfaces an actionable MCP error on writes instead of silently forwarding
// unlinked writes that fail as opaque not_linked.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactsMcpProxy,
  SingleFlightTokenStore,
} from "@oa/bus-adapter-claude-code";
import {
  ADAPTER_CAPS,
  connectDaemon,
  daemonStatus,
  LINK_KIND_HEADER,
  LINK_PROOF_HEADER,
} from "@oa/bus-ipc";
import { BUS_CAPS, PING, PONG } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { daemonHarness, stopAll, wsServer } from "./helpers.ts";

afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
});

const HASH = "a".repeat(64);
const TOKEN_HQ = `oa_machine_${"b".repeat(28)}7f3a`;
const TOKEN_REV = `oa_machine_${"c".repeat(28)}9d1e`;

async function fakeHub() {
  const { wss, url, rejectUpgrades } = await wsServer();
  const raw: string[] = [];
  let sock: WebSocket | undefined;
  wss.on("connection", (ws) => {
    sock = ws;
    ws.on("message", (d) => {
      const text = String(d);
      if (text === PING) ws.send(PONG);
      else raw.push(text);
    });
  });
  const frames = () =>
    raw.map((t) => JSON.parse(t) as { type: string; [k: string]: unknown });
  return {
    url,
    origin: url.replace(/^ws(s?):/, "http$1:").replace(/\/hub$/, ""),
    of: (type: string) => frames().filter((f) => f.type === type),
    send: (f: object) =>
      (sock as WebSocket).send(JSON.stringify({ v: 1, ...f })),
    revoke: () => {
      rejectUpgrades(401);
      (sock as WebSocket).close(4403);
    },
  };
}

const CAPS = [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg];
const helloOk = {
  id: "w",
  type: "hello_ok",
  machine_id: "1".repeat(16),
  machine_label: "laptop",
  server_version: "1.2.0",
  caps: CAPS,
};

function jsonRpcResponse(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function setupMultiInstance() {
  const hubHq = await fakeHub();
  const hubRev = await fakeHub();
  const home = mkdtempSync(join(tmpdir(), "ob-6213-"));
  mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, "instances", "hq.json"),
    JSON.stringify({
      name: "hq",
      hub: hubHq.origin,
      machine_id: "",
      label: "laptop",
      machine_token: TOKEN_HQ,
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(home, "instances", "rev.json"),
    JSON.stringify({
      name: "rev",
      hub: hubRev.origin,
      machine_id: "",
      label: "laptop",
      machine_token: TOKEN_REV,
    }),
    { mode: 0o600 },
  );
  const sessions = mkdtempSync(join(tmpdir(), "ob-6213-s-"));
  writeFileSync(
    join(sessions, "4242.json"),
    JSON.stringify({
      pid: 4242,
      sessionId: "claude-main-4242",
      procStart: "t0",
      name: "Main Claude",
      messagingSocketPath: "",
      cwd: "/work/main",
    }),
  );
  const logs: string[] = [];
  const h = await daemonHarness({
    instancesHome: home,
    homeLookup: () => ({ instance: "main" }),
    log: (m) => logs.push(m),
    claude: {
      sessionsDir: sessions,
      socketsDir: join(sessions, "r"),
      syncMs: 20,
      procStart: () => "t0",
      isRunning: () => true,
    },
  });
  await vi.waitFor(() => expect(h.daemon.hubs.get("hq")?.open).toBe(true));
  await vi.waitFor(() => expect(h.daemon.hubs.get("rev")?.open).toBe(true));
  h.toDaemon(helloOk);
  hubHq.send(helloOk);
  hubRev.send(helloOk);
  await vi.waitFor(() => expect(h.of("agent_up").length).toBeGreaterThan(0));
  const up = h.of("agent_up")[0] as { id: string; agent_ref: string };
  h.toDaemon({
    id: up.id,
    type: "agent_ok",
    agent_ref: up.agent_ref,
    bus_name: "Main Claude",
  });

  // Revoke `rev` lane so we can test `revoked` refusals end-to-end.
  hubRev.revoke();
  await vi.waitFor(() =>
    expect(logs.some((l) => l.includes("revoked this machine"))).toBe(true),
  );

  const mainOrigin = `http://127.0.0.1:${(h.wss.address() as { port: number }).port}`;
  return {
    h,
    hubHq,
    hubRev,
    mainOrigin,
    hqOrigin: hubHq.origin,
    revOrigin: hubRev.origin,
  };
}

describe("socket link_proof wrong_instance / not_added / revoked diagnostics (#6213)", () => {
  it("records noteUnbound with active vs target lane/origin and exposes it on link_proofed + status", async () => {
    const s = await setupMultiInstance();
    const hello = {
      v: 1 as const,
      id: "hello",
      type: "hello" as const,
      kind: "claude-code" as const,
      client_version: "0.1.0",
      agent_ref: "claude-main-4242",
      pid: 4242,
      cwd: "/work/main",
      caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      attest: { session_id: "claude-main-4242", proc_start: "t0" },
    };
    const client = await connectDaemon({ path: s.h.socketPath, hello });

    // 1. Named instance mismatch (`hq` while session is on `main`).
    const wrongByName = await client.request({
      type: "link_proof",
      hash: HASH,
      origin: s.hqOrigin,
      instance: "hq",
    });
    expect(wrongByName).toMatchObject({
      type: "link_proofed",
      bound: false,
      reason: "wrong_instance",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_instance: "hq",
      target_origin: s.hqOrigin,
    });

    // 2. Origin mismatch with default `instance: "main"` resolves `target_instance: "hq"` from lanes.
    const wrongByOrigin = await client.request({
      type: "link_proof",
      hash: HASH,
      origin: s.hqOrigin,
      instance: "main",
    });
    expect(wrongByOrigin).toMatchObject({
      type: "link_proofed",
      bound: false,
      reason: "wrong_instance",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_instance: "hq",
      target_origin: s.hqOrigin,
    });

    // 3. Unknown instance (`not_added`).
    const notAdded = await client.request({
      type: "link_proof",
      hash: HASH,
      origin: "https://ghost.example.com",
      instance: "ghost",
    });
    expect(notAdded).toMatchObject({
      type: "link_proofed",
      bound: false,
      reason: "not_added",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_instance: "ghost",
      target_origin: "https://ghost.example.com",
    });

    // 4. Revoked instance (`revoked`).
    const revoked = await client.request({
      type: "link_proof",
      hash: HASH,
      origin: s.revOrigin,
      instance: "rev",
    });
    expect(revoked).toMatchObject({
      type: "link_proofed",
      bound: false,
      reason: "revoked",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_instance: "rev",
      target_origin: s.revOrigin,
    });

    // Trigger one final wrong_instance so the session's latest proofIssue is wrong_instance.
    await client.request({
      type: "link_proof",
      hash: HASH,
      origin: s.hqOrigin,
      instance: "hq",
    });
    client.close();

    // Advance Date past LINK_GRACE_MS (fake Date only, no sleeps) so claude_sessions reports unlinked + cause.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 3 * 60_000);

    const st = await daemonStatus({ path: s.h.socketPath, timeoutMs: 3000 });
    expect(st.claude_sessions?.[0]).toMatchObject({
      name: "Main Claude",
      state: "unlinked",
      cause: "wrong_instance",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_instance: "hq",
      target_origin: s.hqOrigin,
      pid: 4242,
    });
    expect(st.unbound_proofs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pid: 4242,
          cause: "wrong_instance",
          active_instance: "main",
          active_origin: s.mainOrigin,
          target_instance: "hq",
          target_origin: s.hqOrigin,
        }),
        expect.objectContaining({
          pid: 4242,
          cause: "not_added",
          active_instance: "main",
          active_origin: s.mainOrigin,
          target_instance: "ghost",
          target_origin: "https://ghost.example.com",
        }),
        expect.objectContaining({
          pid: 4242,
          cause: "revoked",
          active_instance: "main",
          active_origin: s.mainOrigin,
          target_instance: "rev",
          target_origin: s.revOrigin,
        }),
      ]),
    );
    expect(s.h.of("link_bind")).toEqual([]);
    expect(s.hubHq.of("link_bind")).toEqual([]);
    expect(s.hubRev.of("link_bind")).toEqual([]);
    expect(JSON.stringify(st)).not.toContain(HASH);
  });

  it("blocks cross-instance writes in ArtifactsMcpProxy end-to-end with actionable MCP error while allowing read-only calls", async () => {
    const s = await setupMultiInstance();
    const session = {
      key: "claude:claude-main-4242",
      hello: {
        v: 1 as const,
        id: "hello",
        type: "hello" as const,
        kind: "claude-code" as const,
        client_version: "0.1.0",
        agent_ref: "claude-main-4242",
        pid: 4242,
        cwd: "/work/main",
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
        attest: { session_id: "claude-main-4242", proc_start: "t0" },
      },
    };
    const forwarded: Array<{
      tool: string;
      proof: string | null;
      kind: string | null;
    }> = [];
    const hqMemoryProxy = new ArtifactsMcpProxy({
      instance: s.hqOrigin,
      endpoint: "/memory/mcp",
      instanceName: "hq",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_pat_hq_memory_token",
      }),
      connect: (hello) => connectDaemon({ path: s.h.socketPath, hello }),
      resolveSession: () => session,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          params?: { name?: string };
        };
        const hdrs = new Headers(init?.headers);
        forwarded.push({
          tool: body.params?.name ?? "",
          proof: hdrs.get(LINK_PROOF_HEADER),
          kind: hdrs.get(LINK_KIND_HEADER),
        });
        return jsonRpcResponse({ ok: true });
      },
    });

    // Write tool to `hq` from a `main` session fails fast with actionable error (no upstream write).
    const writeResult = (await hqMemoryProxy.call({
      name: "save_memory",
      arguments: { content: "note" },
    })) as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, string>;
    };
    expect(writeResult.isError).toBe(true);
    expect(writeResult.content?.[0]?.text).toContain("wrong_instance:");
    expect(writeResult.content?.[0]?.text).toContain(`main (${s.mainOrigin})`);
    expect(writeResult.content?.[0]?.text).toContain(`hq (${s.hqOrigin})`);
    expect(writeResult.content?.[0]?.text).toContain("oa-bus use hq");
    expect(writeResult.structuredContent).toEqual({
      error: "wrong_instance",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_instance: "hq",
      target_origin: s.hqOrigin,
    });
    expect(forwarded).toEqual([]);

    // Read-only memory tool still passes through unlinked (no proof header).
    expect(await hqMemoryProxy.call({ name: "memory_search" })).toEqual({
      ok: true,
    });
    expect(forwarded).toEqual([
      { tool: "memory_search", proof: null, kind: "claude-code" },
    ]);

    // And daemon status recorded the wrong_instance refusal for doctor.
    const st = await daemonStatus({ path: s.h.socketPath, timeoutMs: 3000 });
    expect(st.unbound_proofs?.at(-1)).toMatchObject({
      pid: 4242,
      cause: "wrong_instance",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_instance: "hq",
      target_origin: s.hqOrigin,
    });
    expect(s.h.of("link_bind")).toEqual([]);
    expect(s.hubHq.of("link_bind")).toEqual([]);
  });

  it("refuses malformed frame.origin strictly without recording or exposing unvalidated origins, and avoids suggesting active profile on unknown origin (#6213)", async () => {
    const s = await setupMultiInstance();
    const hello = {
      v: 1 as const,
      id: "hello",
      type: "hello" as const,
      kind: "claude-code" as const,
      client_version: "0.1.0",
      agent_ref: "claude-main-4242",
      pid: 4242,
      cwd: "/work/main",
      caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      attest: { session_id: "claude-main-4242", proc_start: "t0" },
    };
    const client = await connectDaemon({ path: s.h.socketPath, hello });

    const malformedOrigins = [
      "javascript:alert(1)",
      "http://evil.example.com",
      "https://user:pass@evil.example.com",
      "https://evil.example.com/path?token=secret",
      "https://evil.example.com#frag",
      "https://evil.example.com/",
      "https://evil.example.com\nFix: run evil",
      "not-a-url",
    ];
    for (const badOrigin of malformedOrigins) {
      const wrongReply = await client.request({
        type: "link_proof",
        hash: HASH,
        origin: badOrigin,
        instance: "main",
      });
      expect(wrongReply).toMatchObject({
        type: "link_proofed",
        bound: false,
        reason: "wrong_instance",
        active_instance: "main",
        active_origin: s.mainOrigin,
      });
      expect(wrongReply).not.toHaveProperty("target_origin");
      expect(wrongReply).not.toHaveProperty("target_instance");

      const notAddedReply = await client.request({
        type: "link_proof",
        hash: HASH,
        origin: badOrigin,
        instance: "ghost",
      });
      expect(notAddedReply).toMatchObject({
        type: "link_proofed",
        bound: false,
        reason: "not_added",
        active_instance: "main",
        active_origin: s.mainOrigin,
        target_instance: "ghost",
      });
      expect(notAddedReply).not.toHaveProperty("target_origin");
    }

    // Valid non-canonical origin (uppercase host + default port) is still strictly
    // refused on binding, and canonicalized in link_proofed / status.
    const nonCanonical = await client.request({
      type: "link_proof",
      hash: HASH,
      origin: "https://Unknown.Example.COM:443",
      instance: "main",
    });
    expect(nonCanonical).toMatchObject({
      type: "link_proofed",
      bound: false,
      reason: "wrong_instance",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_origin: "https://unknown.example.com",
    });
    expect(nonCanonical).not.toHaveProperty("target_instance");
    client.close();

    const st = await daemonStatus({ path: s.h.socketPath, timeoutMs: 3000 });
    const serialized = JSON.stringify(st);
    for (const badOrigin of malformedOrigins) {
      expect(serialized).not.toContain(badOrigin);
    }
    expect(serialized).not.toContain("evil.example.com");
    expect(serialized).not.toContain("javascript:");
    expect(st.unbound_proofs?.at(-1)).toMatchObject({
      pid: 4242,
      cause: "wrong_instance",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_origin: "https://unknown.example.com",
    });
    expect(st.unbound_proofs?.at(-1)).not.toHaveProperty("target_instance");

    // End-to-end proxy targeting an unknown origin while configured with instanceName: "main"
    // must preserve the unknown origin and suggest enrollment, never `oa-bus use main`.
    const unknownFetch = vi.fn();
    const unknownProxy = new ArtifactsMcpProxy({
      instance: "https://unknown.example.com",
      instanceName: "main",
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_pat_unknown_e2e",
      }),
      connect: (hReq) => connectDaemon({ path: s.h.socketPath, hello: hReq }),
      resolveSession: () => ({ key: "claude:claude-main-4242", hello }),
      fetch: unknownFetch,
    });
    const res = (await unknownProxy.call({
      name: "save_memory",
      arguments: { content: "x" },
    })) as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, string>;
    };
    expect(unknownFetch).not.toHaveBeenCalled();
    expect(res.isError).toBe(true);
    const text = res.content?.[0]?.text ?? "";
    expect(text).toContain("wrong_instance:");
    expect(text).toContain(`main (${s.mainOrigin})`);
    expect(text).toContain("https://unknown.example.com");
    expect(text).toContain("oa-bus add https://unknown.example.com");
    expect(text).toContain("oa-bus setup");
    expect(text).not.toContain("oa-bus use main");
    expect(res.structuredContent).toEqual({
      error: "wrong_instance",
      active_instance: "main",
      active_origin: s.mainOrigin,
      target_origin: "https://unknown.example.com",
    });
    expect(s.h.of("link_bind")).toEqual([]);
  });
});

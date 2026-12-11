// #2688: Claude Code running inside T3 Code (`T3CODE_THREAD_ID` set) joins the
// daemon as `kind: "t3code"` (`agent_ref: "t3code:<threadId>"`), not
// `kind: "claude-code"`. `oa-bus mcp-proof` must bind proofs over a hello'd
// `t3code` daemon connection instead of standalone Claude PID IPC. Zero sleeps.
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  daemonSocketPath,
  shortSocketDir,
  T3CODE_THREAD_ENV,
} from "@oa/bus-adapter-claude-code";
import {
  ADAPTER_CAPS,
  type DaemonClient,
  type Hello,
  HelloRefused,
} from "@oa/bus-ipc";
import {
  BUS_CAPS,
  LINK_PROOF_HEADER,
  LINK_WHY_HEADER,
  PING,
  PONG,
} from "@oa/bus-protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  daemonHarness,
  stopAll,
  wsServer,
} from "../../bus-daemon/test/helpers.ts";
import { mcpProof, type ProofDeps } from "../src/commands/mcp-proof.ts";
import { UNBOUND_EVENT } from "../src/steps/claude-sessions.ts";
import { type Fake, fakeCtx } from "./fake.ts";

const SECRET = "oa_pat_NOT_A_REAL_TOKEN";
const PROOF = Buffer.alloc(32, 11).toString("base64url");
const HASH = createHash("sha256").update(PROOF).digest("hex");
const TOKEN_B = `oa_machine_${"b".repeat(28)}7f3a`;

const tree: Record<number, { ppid: number; name: string }> = {
  50: { ppid: 40, name: "sh" },
  40: { ppid: 30, name: "claude" },
  30: { ppid: 1, name: "zsh" },
};

const proofDeps = (over: Partial<ProofDeps> = {}): ProofDeps => ({
  proc: (pid) => tree[pid] ?? null,
  link: async () => true,
  random: () => Buffer.alloc(32, 11),
  ppid: 50,
  pid: 9999,
  cwd: () => "/work/repo",
  ...over,
});

const readEvents = (ctx: Fake): string => {
  try {
    return readFileSync(join(ctx.home, "logs", "events.log"), "utf8");
  } catch {
    return "";
  }
};

const makeTokenFile = (ctx: Fake): string => {
  const f = join(ctx.userHome, "token");
  writeFileSync(f, `${SECRET}\n`);
  return f;
};

function makeFakeClient(opts: {
  caps?: string[];
  request: DaemonClient["request"];
}): { client: DaemonClient; close: ReturnType<typeof vi.fn> } {
  const close = vi.fn();
  const client: DaemonClient = {
    welcome: {
      v: 1,
      id: "hello",
      type: "welcome",
      agent_ref: "t3code:thr-123",
      bus_name: "t3code",
      namespace: "ns",
      global: false,
      ...(opts.caps !== undefined ? { caps: opts.caps } : {}),
    },
    state: "open",
    request: opts.request,
    ack: vi.fn(),
    onDeliver: vi.fn(),
    onNotice: vi.fn(),
    onAgyDeliver: vi.fn(),
    agyFailed: vi.fn(),
    agyUnknown: vi.fn(),
    onClose: vi.fn(),
    close,
  };
  return { client, close };
}

function linkSocketIntoHome(home: string, targetSocket: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const sock = daemonSocketPath(home);
  if (dirname(sock) === shortSocketDir(home)) {
    mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
    onTestFinished(() =>
      rmSync(dirname(sock), { recursive: true, force: true }),
    );
  }
  symlinkSync(targetSocket, sock);
}

async function fakeHub() {
  const { wss, url } = await wsServer();
  const raw: string[] = [];
  let sendRaw: ((payload: string) => void) | undefined;
  wss.on("connection", (ws) => {
    sendRaw = (payload) => ws.send(payload);
    ws.on("message", (d) => {
      const text = String(d);
      if (text === PING) {
        ws.send(PONG);
        return;
      }
      raw.push(text);
      const parsed = JSON.parse(text) as {
        id?: string;
        type?: string;
      };
      if (parsed.type === "link_bind" && parsed.id) {
        ws.send(
          JSON.stringify({
            v: 1,
            id: parsed.id,
            type: "link_bound",
          }),
        );
      }
    });
  });
  const frames = () =>
    raw.map((t) => JSON.parse(t) as { type: string; [k: string]: unknown });
  return {
    origin: url.replace(/\/hub$/, ""),
    raw,
    of: (type: string) => frames().filter((f) => f.type === type),
    send: (f: object) => sendRaw?.(JSON.stringify({ v: 1, ...f })),
  };
}

afterEach(async () => {
  await stopAll();
});

describe("oa-bus mcp-proof inside T3 Code (#2688)", () => {
  it("binds t3code:<threadId> via hello-based link_proof and emits X-OA-Agent-Proof-Token", async () => {
    const proc = vi.fn((pid: number) => tree[pid] ?? null);
    const link = vi.fn(async () => true);
    const linkT3Code = vi.fn(async () => ({ bound: true }));
    const ctx = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    const f = makeTokenFile(ctx);

    const code = await mcpProof(
      { tokenFile: f },
      ctx,
      proofDeps({ proc, link, linkT3Code }),
    );

    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
      [LINK_PROOF_HEADER]: PROOF,
    });
    expect(proc).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalled();
    expect(linkT3Code).toHaveBeenCalledTimes(1);
    const [hello, hash, inst] = linkT3Code.mock.calls[0] as unknown as [
      Hello,
      string,
      string | undefined,
    ];
    expect(hello).toMatchObject({
      type: "hello",
      kind: "t3code",
      agent_ref: "t3code:thr-123",
      pid: 9999,
      cwd: "/work/repo",
      caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      attest: { session_id: "thr-123" },
      t3code: { thread_id: "thr-123", provider: "claude-code" },
    });
    expect(hash).toBe(HASH);
    expect(inst).toBeUndefined();
    expect(readEvents(ctx)).toBe("");
  });

  it("never prints Authorization for an OAuth entry inside T3 Code", async () => {
    const linkT3Code = vi.fn(async () => true);
    const ctx = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-oauth" } });

    const code = await mcpProof({}, ctx, proofDeps({ linkT3Code }));

    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({ [LINK_PROOF_HEADER]: PROOF });
    expect(readEvents(ctx)).toBe("");
  });

  it("fails cleanly with invalid_t3code_thread and never falls back to standalone Claude PID", async () => {
    for (const bad of ["../escape", "foo/bar", "a:b", "..", "has space"]) {
      const proc = vi.fn((pid: number) => tree[pid] ?? null);
      const link = vi.fn(async () => true);
      const linkT3Code = vi.fn(async () => true);
      const connectT3Code = vi.fn();
      const ctx = fakeCtx({ env: { [T3CODE_THREAD_ENV]: bad } });
      const f = makeTokenFile(ctx);

      const code = await mcpProof(
        { tokenFile: f },
        ctx,
        proofDeps({ proc, link, linkT3Code, connectT3Code }),
      );

      expect(code).toBe(0);
      expect(JSON.parse(ctx.raw())).toEqual({
        Authorization: `Bearer ${SECRET}`,
      });
      expect(proc).not.toHaveBeenCalled();
      expect(link).not.toHaveBeenCalled();
      expect(linkT3Code).not.toHaveBeenCalled();
      expect(connectT3Code).not.toHaveBeenCalled();
      const log = readEvents(ctx);
      expect(log).toContain(`${UNBOUND_EVENT} reason=invalid_t3code_thread`);
      expect(log).not.toContain(PROOF);
      expect(log).not.toContain(SECRET);
    }
  });

  it("keeps standalone Claude Code behavior unchanged when T3CODE_THREAD_ID is absent or empty", async () => {
    for (const env of [
      {},
      { [T3CODE_THREAD_ENV]: "" },
      { [T3CODE_THREAD_ENV]: "   " },
    ]) {
      const link = vi.fn(async () => true);
      const linkT3Code = vi.fn(async () => true);
      const ctx = fakeCtx({ env });

      const code = await mcpProof({}, ctx, proofDeps({ link, linkT3Code }));

      expect(code).toBe(0);
      expect(JSON.parse(ctx.raw())).toEqual({ [LINK_PROOF_HEADER]: PROOF });
      expect(link).toHaveBeenCalledWith(40, HASH);
      expect(linkT3Code).not.toHaveBeenCalled();
    }
  });

  it("handles named --instance and rejects invalid --instance before touching T3 Code", async () => {
    const linkT3Code = vi.fn<NonNullable<ProofDeps["linkT3Code"]>>(
      async () => ({
        bound: true,
      }),
    );
    const ctxB = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    expect(
      await mcpProof({ instance: "staging" }, ctxB, proofDeps({ linkT3Code })),
    ).toBe(0);
    expect(JSON.parse(ctxB.raw())).toEqual({ [LINK_PROOF_HEADER]: PROOF });
    expect(linkT3Code.mock.calls[0]?.[2]).toBe("staging");

    const linkMain = vi.fn(async () => ({ bound: true }));
    const ctxMain = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    expect(
      await mcpProof(
        { instance: "main" },
        ctxMain,
        proofDeps({ linkT3Code: linkMain }),
      ),
    ).toBe(0);
    expect(linkMain.mock.calls[0]?.length).toBe(2);

    const badLink = vi.fn(async () => ({ bound: true }));
    const ctxBad = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    expect(
      await mcpProof(
        { instance: "B/../x" },
        ctxBad,
        proofDeps({ linkT3Code: badLink }),
      ),
    ).toBe(0);
    expect(badLink).not.toHaveBeenCalled();
    expect(JSON.parse(ctxBad.raw())).toEqual({});
    expect(readEvents(ctxBad)).toContain("reason=bad_instance");
  });

  it("sends instance on link_proof via connectT3Code and always closes client in finally", async () => {
    // 1. Success with named instance
    const requestOk = vi.fn(async () => ({
      v: 1 as const,
      id: "1",
      type: "link_proofed" as const,
      bound: true,
    }));
    const okClient = makeFakeClient({
      caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      request: requestOk,
    });
    const ctxOk = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    expect(
      await mcpProof(
        { instance: "staging" },
        ctxOk,
        proofDeps({ connectT3Code: async () => okClient.client }),
      ),
    ).toBe(0);
    expect(requestOk).toHaveBeenCalledWith({
      type: "link_proof",
      hash: HASH,
      instance: "staging",
    });
    expect(okClient.close).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ctxOk.raw())).toEqual({ [LINK_PROOF_HEADER]: PROOF });

    // 2. Default instance sends "main"
    const requestMain = vi.fn(async () => ({
      v: 1 as const,
      id: "1",
      type: "link_proofed" as const,
      bound: true,
    }));
    const mainClient = makeFakeClient({
      caps: [ADAPTER_CAPS.link],
      request: requestMain,
    });
    const ctxMain = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    expect(
      await mcpProof(
        {},
        ctxMain,
        proofDeps({ connectT3Code: async () => mainClient.client }),
      ),
    ).toBe(0);
    expect(requestMain).toHaveBeenCalledWith({
      type: "link_proof",
      hash: HASH,
      instance: "main",
    });
    expect(mainClient.close).toHaveBeenCalledTimes(1);

    // 3. Missing link cap closes client and logs link_unsupported
    const requestUnused = vi.fn();
    const oldClient = makeFakeClient({ caps: [], request: requestUnused });
    const ctxOld = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    expect(
      await mcpProof(
        {},
        ctxOld,
        proofDeps({ connectT3Code: async () => oldClient.client }),
      ),
    ).toBe(0);
    expect(requestUnused).not.toHaveBeenCalled();
    expect(oldClient.close).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ctxOld.raw())).toEqual({});
    expect(readEvents(ctxOld)).toContain("reason=link_unsupported");

    // 4. Request throw still closes client and fails open
    const errClient = makeFakeClient({
      caps: [ADAPTER_CAPS.link],
      request: async () => {
        throw new Error("daemon request link_proof timed out after 2000 ms");
      },
    });
    const ctxErr = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    const f = makeTokenFile(ctxErr);
    expect(
      await mcpProof(
        { tokenFile: f },
        ctxErr,
        proofDeps({ connectT3Code: async () => errClient.client }),
      ),
    ).toBe(0);
    expect(errClient.close).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ctxErr.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
    });
    const log = readEvents(ctxErr);
    expect(log).toContain("reason=daemon_unreachable");
    expect(log).toContain("code=timeout");
    expect(log).not.toContain(PROOF);
    expect(log).not.toContain(SECRET);
  });

  it("fails open on not_added, revoked, wrong_instance, bound:false, HelloRefused, and unreachable daemon", async () => {
    // not_added / revoked emit X-OA-Agent-Link-Why
    for (const reason of ["not_added", "revoked"] as const) {
      const ctx = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
      const f = makeTokenFile(ctx);
      const code = await mcpProof(
        { tokenFile: f, instance: "staging" },
        ctx,
        proofDeps({ linkT3Code: async () => ({ bound: false, reason }) }),
      );
      expect(code).toBe(0);
      expect(JSON.parse(ctx.raw())).toEqual({
        Authorization: `Bearer ${SECRET}`,
        [LINK_WHY_HEADER]: reason,
      });
      const log = readEvents(ctx);
      expect(log).toContain(`${UNBOUND_EVENT} reason=${reason}`);
      expect(log).not.toContain(PROOF);
      expect(log).not.toContain(SECRET);
    }

    // wrong_instance emits no proof and no X-OA-Agent-Link-Why
    const ctxWrong = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    expect(
      await mcpProof(
        { instance: "staging" },
        ctxWrong,
        proofDeps({
          linkT3Code: async () => ({ bound: false, reason: "wrong_instance" }),
        }),
      ),
    ).toBe(0);
    expect(JSON.parse(ctxWrong.raw())).toEqual({});
    expect(readEvents(ctxWrong)).toContain(
      `${UNBOUND_EVENT} reason=wrong_instance`,
    );

    // Generic bound:false
    const ctxUnbound = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    expect(
      await mcpProof(
        {},
        ctxUnbound,
        proofDeps({ linkT3Code: async () => ({ bound: false }) }),
      ),
    ).toBe(0);
    expect(JSON.parse(ctxUnbound.raw())).toEqual({});
    expect(readEvents(ctxUnbound)).toContain(
      `${UNBOUND_EVENT} reason=t3code_not_bound`,
    );

    // HelloRefused logs t3code_hello_refused (never leaks refusal details)
    const ctxRefused = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    const fRefused = makeTokenFile(ctxRefused);
    expect(
      await mcpProof(
        { tokenFile: fRefused },
        ctxRefused,
        proofDeps({
          connectT3Code: async () => {
            throw new HelloRefused({
              v: 1,
              id: "hello",
              type: "error",
              code: "unauthorized",
              message: "secret-path-never-logged",
            });
          },
        }),
      ),
    ).toBe(0);
    expect(JSON.parse(ctxRefused.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
    });
    const refusedLog = readEvents(ctxRefused);
    expect(refusedLog).toContain(
      `${UNBOUND_EVENT} reason=t3code_hello_refused`,
    );
    expect(refusedLog).not.toContain("secret-path-never-logged");
    expect(refusedLog).not.toContain(SECRET);

    // ECONNREFUSED
    const ctxDown = fakeCtx({ env: { [T3CODE_THREAD_ENV]: "thr-123" } });
    const fDown = makeTokenFile(ctxDown);
    expect(
      await mcpProof(
        { tokenFile: fDown },
        ctxDown,
        proofDeps({
          connectT3Code: async () => {
            throw Object.assign(new Error("connect ECONNREFUSED"), {
              code: "ECONNREFUSED",
            });
          },
        }),
      ),
    ).toBe(0);
    expect(JSON.parse(ctxDown.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
    });
    const downLog = readEvents(ctxDown);
    expect(downLog).toContain("reason=daemon_unreachable");
    expect(downLog).toContain("code=ECONNREFUSED");
  });
});

describe("oa-bus mcp-proof T3 Code end-to-end daemon round-trip (#2688)", () => {
  it("binds proof on real daemon + hub for t3code:<threadId> and emits X-OA-Agent-Proof-Token", async () => {
    const h = await daemonHarness({
      attest: (hello) => {
        if (hello.kind !== "t3code" || hello.agent_ref !== "t3code:thr-e2e-1") {
          return { ok: false, reason: "unexpected hello" };
        }
        return { ok: true, pid: 7777, cwd: "/work/repo" };
      },
    });
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
    });
    await vi.waitFor(() => expect(h.daemon.hub.open).toBe(true));

    const ctx = fakeCtx({
      cwd: "/work/repo",
      env: { [T3CODE_THREAD_ENV]: "thr-e2e-1" },
    });
    linkSocketIntoHome(ctx.home, h.socketPath);
    const f = makeTokenFile(ctx);

    // Real connectDaemon over the daemon Unix socket (no linkT3Code/connectT3Code stub).
    const code = await mcpProof({ tokenFile: f }, ctx, proofDeps());

    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
      [LINK_PROOF_HEADER]: PROOF,
    });
    const bind = await h.next("link_bind");
    expect(bind).toMatchObject({
      agent_ref: "t3code:thr-e2e-1",
      hash: HASH,
    });
    expect(h.daemon.agents.byRef("t3code:thr-e2e-1")?.linkHashes).toContain(
      HASH,
    );
    expect(readEvents(ctx)).toBe("");
  });

  it("enforces named --instance end-to-end: binds matching lane, refuses wrong_instance and not_added", async () => {
    const hubB = await fakeHub();
    const instHome = mkdtempSync(join(tmpdir(), "ob-2688-t3-inst-"));
    onTestFinished(() => rmSync(instHome, { recursive: true, force: true }));
    mkdirSync(join(instHome, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(instHome, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: hubB.origin,
        machine_id: "",
        label: "laptop",
        machine_token: TOKEN_B,
      }),
      { mode: 0o600 },
    );

    const h = await daemonHarness({
      instancesHome: instHome,
      homeLookup: (cwd) =>
        cwd.startsWith("/b/") ? { instance: "b" } : { instance: "main" },
      attest: (hello) =>
        hello.kind === "t3code"
          ? {
              ok: true,
              pid: 7777,
              ...(hello.cwd ? { cwd: hello.cwd } : {}),
            }
          : { ok: false, reason: "unexpected hello" },
    });
    await vi.waitFor(() => expect(h.daemon.hubs.get("b")?.open).toBe(true));
    const helloOk = {
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
    };
    h.toDaemon(helloOk);
    hubB.send(helloOk);

    // 1. Thread homed on "b" + --instance b -> binds on hub B only.
    const ctxB = fakeCtx({
      cwd: "/b/proj",
      env: { [T3CODE_THREAD_ENV]: "thr-b" },
    });
    linkSocketIntoHome(ctxB.home, h.socketPath);
    expect(
      await mcpProof(
        { instance: "b" },
        ctxB,
        proofDeps({ cwd: () => "/b/proj" }),
      ),
    ).toBe(0);
    expect(JSON.parse(ctxB.raw())).toEqual({ [LINK_PROOF_HEADER]: PROOF });
    await vi.waitFor(() => expect(hubB.of("link_bind")).toHaveLength(1));
    expect(hubB.of("link_bind")[0]).toMatchObject({
      agent_ref: "t3code:thr-b",
      hash: HASH,
    });
    expect(h.of("link_bind")).toEqual([]);

    // 2. Thread homed on "b" + main helper (no --instance) -> wrong_instance, never binds on main or B.
    const ctxMainWrong = fakeCtx({
      cwd: "/b/proj",
      env: { [T3CODE_THREAD_ENV]: "thr-b" },
    });
    linkSocketIntoHome(ctxMainWrong.home, h.socketPath);
    expect(
      await mcpProof({}, ctxMainWrong, proofDeps({ cwd: () => "/b/proj" })),
    ).toBe(0);
    expect(JSON.parse(ctxMainWrong.raw())).toEqual({});
    expect(readEvents(ctxMainWrong)).toContain(
      `${UNBOUND_EVENT} reason=wrong_instance`,
    );
    expect(h.of("link_bind")).toEqual([]);
    expect(hubB.of("link_bind")).toHaveLength(1);

    // 3. Unknown --instance nope -> not_added + X-OA-Agent-Link-Why.
    const ctxNope = fakeCtx({
      cwd: "/b/proj",
      env: { [T3CODE_THREAD_ENV]: "thr-b" },
    });
    linkSocketIntoHome(ctxNope.home, h.socketPath);
    expect(
      await mcpProof(
        { instance: "nope" },
        ctxNope,
        proofDeps({ cwd: () => "/b/proj" }),
      ),
    ).toBe(0);
    expect(JSON.parse(ctxNope.raw())).toEqual({
      [LINK_WHY_HEADER]: "not_added",
    });
    expect(readEvents(ctxNope)).toContain(`${UNBOUND_EVENT} reason=not_added`);
  });

  it("real client fails open with ENOENT when no daemon socket exists", async () => {
    const ctx = fakeCtx({
      cwd: "/work/repo",
      env: { [T3CODE_THREAD_ENV]: "thr-down" },
    });
    const f = makeTokenFile(ctx);

    const code = await mcpProof({ tokenFile: f }, ctx);

    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
    });
    const log = readEvents(ctx);
    expect(log).toContain(`${UNBOUND_EVENT} reason=daemon_unreachable`);
    expect(log).toContain("code=ENOENT");
    expect(log).not.toContain(SECRET);
  });
});

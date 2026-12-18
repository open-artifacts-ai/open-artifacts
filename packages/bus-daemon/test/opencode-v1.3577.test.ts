// #3577: OpenCode v1 and v1 forks (CyberStrike) run as in-process plugins
// speaking the Pi-style socket protocol, coexisting cleanly with OpenCode v2
// (presence + `opencode api` transport).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import {
  createOaBusPlugin,
  type V1Bus,
  type V1SdkClient,
} from "@oa/bus-adapter-opencode";
import { ADAPTER_CAPS, type DaemonFrame, rotatePipeSecret } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { attest, isSocketOpenCodeHello, procStartOf } from "../src/attest.ts";
import { REF_BOUND } from "../src/index.ts";
import { daemonHarness, deliverFrame, hello, stopAll } from "./helpers.ts";

afterEach(stopAll);

type Deliver = Extract<DaemonFrame, { type: "deliver" }>;

describe("OpenCode v1 & CyberStrike attestation (#3577)", () => {
  const cs = (proc_start?: string) =>
    hello({
      kind: "cyberstrike",
      agent_ref: "ses_cs_1",
      attest: proc_start === undefined ? {} : { proc_start },
    });

  const ocV1 = (proc_start?: string) =>
    hello({
      kind: "opencode",
      agent_ref: "ses_v1_1",
      attest: proc_start === undefined ? {} : { proc_start },
    });

  const ocV2 = (session_id = "ses_v2_1") =>
    hello({
      kind: "opencode",
      agent_ref: session_id,
      attest: { session_id },
    });

  it("attests cyberstrike by comm === 'cyberstrike' and proc_start", () => {
    expect(
      attest(cs("t1"), {
        comm: () => "/opt/bin/cyberstrike",
        procStart: () => "t1",
      }),
    ).toEqual({ ok: true });
    expect(
      attest(cs("t1"), { comm: () => "cyberstrike", procStart: () => "t1" }),
    ).toEqual({ ok: true });
    expect(
      attest(cs(), { comm: () => "cyberstrike", procStart: () => "t1" }),
    ).toEqual({
      ok: false,
      reason: "cyberstrike hello has no proc_start",
    });
    for (const bad of ["node", "opencode", "/bin/cyberstrike-helper", null]) {
      expect(
        attest(cs("t1"), { comm: () => bad, procStart: () => "t1" }),
      ).toEqual({
        ok: false,
        reason: "cyberstrike pid does not run cyberstrike",
      });
    }
    expect(
      attest(cs("t1"), { comm: () => "cyberstrike", procStart: () => null }),
    ).toEqual({
      ok: false,
      reason: "cyberstrike process is not running",
    });
    expect(
      attest(cs("old"), { comm: () => "cyberstrike", procStart: () => "new" }),
    ).toEqual({
      ok: false,
      reason: "cyberstrike process start time moved",
    });
  });

  it("attests OpenCode v1 (proc_start, no session_id) without disturbing v2 (session_id)", () => {
    expect(isSocketOpenCodeHello(ocV1("t1"))).toBe(true);
    expect(isSocketOpenCodeHello(ocV2())).toBe(false);
    expect(isSocketOpenCodeHello(ocV1())).toBe(false);

    // v1 succeeds with comm === "opencode" + matching proc_start
    for (const executable of [
      "/usr/local/bin/opencode",
      "/Users/Jo Doe/.opencode/bin/opencode",
      "C:\\Users\\Jo Doe\\.opencode\\bin\\opencode.exe",
    ]) {
      expect(
        attest(ocV1("t1"), {
          comm: () => executable,
          procStart: () => "t1",
        }),
      ).toEqual({ ok: true });
    }
    expect(
      attest(ocV1("t1"), { comm: () => "node", procStart: () => "t1" }),
    ).toEqual({
      ok: false,
      reason: "opencode pid does not run opencode",
    });
    expect(
      attest(ocV1("old"), { comm: () => "opencode", procStart: () => "new" }),
    ).toEqual({
      ok: false,
      reason: "opencode process start time moved",
    });

    // Empty attest still takes v2 refusal message
    expect(attest(ocV1())).toEqual({
      ok: false,
      reason: "opencode hello has no session_id",
    });

    // v2 with session_id still uses TUI presence attestation
    expect(
      attest(ocV2("ses_v2_1"), {
        ancestors: () => [process.pid, 999],
        comm: (p) => (p === 999 ? "/usr/local/bin/opencode" : "node"),
        openSessions: () => new Set(["ses_v2_1"]),
      }),
    ).toEqual({ ok: true, pid: 999 });
  });

  it("reads the real process name by default, refusing this test runner", () => {
    const mine = procStartOf(process.pid) as string;
    expect(attest(cs(mine))).toEqual({
      ok: false,
      reason: "cyberstrike pid does not run cyberstrike",
    });
    expect(attest(ocV1(mine))).toEqual({
      ok: false,
      reason: "opencode pid does not run opencode",
    });
  });
});

describe("OpenCode v1 & CyberStrike socket mode coexisting with OpenCode v2 (#3577)", () => {
  it("delivers to cyberstrike and OpenCode v1 over sockets while OpenCode v2 uses OpenCodeTransport", async () => {
    const v2Spawn = vi.fn(async (_cmd: string, _args: string[]) => ({
      code: 0,
      stdout: "",
      stderr: "",
    }));
    const openV2 = new Set(["ses_v2"]);
    const h = await daemonHarness({
      opencode: {
        openSessions: () => openV2,
        spawn: v2Spawn,
        version: async () => "2.0.5",
      },
      claude: { syncMs: 25 },
    });
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox],
    });
    await h.quiet();

    const cs = await h.adapter("ses_cs", {
      kind: "cyberstrike",
      pid: 5001,
      attest: { proc_start: "t-cs" },
      caps: ["mailbox", "pending", ADAPTER_CAPS.rename, ADAPTER_CAPS.link],
    });
    const v1 = await h.adapter("ses_v1", {
      kind: "opencode",
      pid: 5002,
      attest: { proc_start: "t-v1" },
      caps: ["mailbox", "pending", ADAPTER_CAPS.rename, ADAPTER_CAPS.link],
    });
    const v2 = await h.adapter("ses_v2", {
      kind: "opencode",
      pid: 5003,
      attest: { session_id: "ses_v2" },
    });

    expect(cs.welcome.bind_token).toEqual(expect.any(String));
    expect(cs.welcome.caps).toContain(ADAPTER_CAPS.rename);
    expect(v1.welcome.bind_token).toEqual(expect.any(String));
    expect(v1.welcome.caps).toContain(ADAPTER_CAPS.rename);
    expect(v2.welcome.bind_token).toBeUndefined();

    const gotCs: Deliver[] = [];
    const gotV1: Deliver[] = [];
    cs.onDeliver((f) => {
      gotCs.push(f);
      cs.ack(f.msg_id);
    });
    v1.onDeliver((f) => {
      gotV1.push(f);
      v1.ack(f.msg_id);
    });

    // Deliver to all three: cs & v1 over socket, v2 via opencode api spawn.
    h.toDaemon(deliverFrame("mmmmmmmmmmmmmmm1", "ses_cs"));
    h.toDaemon(deliverFrame("mmmmmmmmmmmmmmm2", "ses_v1"));
    h.toDaemon(deliverFrame("mmmmmmmmmmmmmmm3", "ses_v2"));
    await h.next("ack", 3);

    expect(gotCs.map((f) => f.msg_id)).toEqual(["mmmmmmmmmmmmmmm1"]);
    expect(gotV1.map((f) => f.msg_id)).toEqual(["mmmmmmmmmmmmmmm2"]);
    expect(v2Spawn).toHaveBeenCalledTimes(1);
    expect(v2Spawn.mock.calls[0]?.[0]).toBe("opencode");

    // Rename works on both cyberstrike and OpenCode v1 socket connections.
    cs.rename?.("audit-lead");
    v1.rename?.("v1-builder");
    await vi.waitFor(() => {
      const renames = h.of("rename");
      expect(
        renames.some(
          (f) => f.agent_ref === "ses_cs" && f.proposed_name === "audit-lead",
        ),
      ).toBe(true);
      expect(
        renames.some(
          (f) => f.agent_ref === "ses_v1" && f.proposed_name === "v1-builder",
        ),
      ).toBe(true);
    });

    // Closing OpenCode v2 presence removes ONLY ses_v2; ses_v1 and ses_cs stay live!
    const sessionsBefore = h.of("sessions").length;
    openV2.clear();
    const afterV2Close = await h.next("sessions", sessionsBefore + 1);
    expect(afterV2Close).toMatchObject({ closed: ["ses_v2"] });

    // Closing v1 socket closes ses_v1 immediately while ses_cs stays live.
    const sessionsBeforeV1 = h.of("sessions").length;
    v1.close();
    const afterV1Close = await h.next("sessions", sessionsBeforeV1 + 1);
    expect(afterV1Close.closed).toEqual(
      expect.arrayContaining(["ses_v1", "ses_v2"]),
    );
    expect(afterV1Close.closed).not.toContain("ses_cs");
  });

  it("prevents an OpenCode v2 hello from hijacking a bound OpenCode v1 ref", async () => {
    const h = await daemonHarness({
      opencode: {
        openSessions: () => new Set(["ses_shared"]),
      },
    });
    await h.adapter("ses_shared", {
      kind: "opencode",
      pid: 6001,
      attest: { proc_start: "t-v1" },
    });
    await expect(
      h.adapter("ses_shared", {
        kind: "opencode",
        pid: 6002,
        attest: { session_id: "ses_shared" },
      }),
    ).rejects.toThrow(REF_BOUND);
  });

  it.each(["cyberstrike", "opencode"] as const)(
    "end-to-end: %s v1 plugin gets a live name via oa_bus_self and wakes on a comment mention",
    async (kind) => {
      const spawn = vi.fn();
      const home = mkdtempSync(join(tmpdir(), "v1 bus "));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      if (process.platform === "win32") rotatePipeSecret(home);
      const h = await daemonHarness({
        socketPath: daemonSocketPath(home),
        opencode: { version: async () => "1.19.6", spawn },
        // The plugin runs inside Vitest. Override only the host binary name.
        attest: (hello) => attest(hello, { comm: () => kind }),
      });
      h.toDaemon({
        id: "w",
        type: "hello_ok",
        machine_id: "1".repeat(16),
        machine_label: "laptop",
        server_version: "1",
        caps: [
          BUS_CAPS.ids,
          BUS_CAPS.mailbox,
          BUS_CAPS.noticeMeta,
          BUS_CAPS.nameChosen,
        ],
      });
      await h.quiet();
      h.onFrame((frame) => {
        if (frame.type === "list")
          h.toDaemon({ id: frame.id, type: "roster", agents: [] });
      });
      const cwd = process.cwd();
      const prompts: Array<{ id: string; text: string }> = [];
      const sdk: V1SdkClient = {
        session: {
          get: async ({ path }) => ({
            data: { id: path.id, directory: cwd },
          }),
          promptAsync: async (req) => {
            prompts.push({
              id: req.path.id,
              text: req.body.parts.map((p) => p.text).join("\n"),
            });
            return { data: {} };
          },
        },
      };
      let busRef: V1Bus | undefined;
      const plugin = createOaBusPlugin({
        kind,
        env: { OA_BUS_HOME: home },
        busDeps: { reconnectMs: 0 },
        onBus: (b) => {
          busRef = b;
        },
      });
      const hooks = await plugin({ client: sdk, directory: cwd });

      try {
        await hooks.event({
          event: {
            type: "session.created",
            properties: {
              info: { id: "ses_e2e_1", directory: cwd, title: "oc-test" },
            },
          },
        });
        const up = await h.next("agent_up");
        expect(up).toMatchObject({
          kind,
          agent_ref: "ses_e2e_1",
          proposed_name: "oc-test",
        });
        if (kind === "opencode") expect(up.name_chosen).toBe(true);
        else expect(up.name_chosen).toBeUndefined();
        h.toDaemon({
          id: up.id,
          type: "agent_ok",
          agent_ref: up.agent_ref,
          bus_name: "oc-test",
        });
        await h.quiet();
        const selfOut = await hooks.tool.oa_bus_self?.execute(
          {},
          { sessionID: "ses_e2e_1", directory: cwd },
        );
        expect(JSON.parse(selfOut ?? "{}")).toMatchObject({
          kind,
          name: "oc-test",
          live: true,
        });

        // Push incoming mail from hub -> daemon -> v1 plugin -> promptAsync -> ack!
        h.toDaemon({
          ...deliverFrame("mmmmmmmmmmmmmmm9", "ses_e2e_1"),
          from_name: "open-artifacts",
          body: "@oc-test hi from a comment",
          meta: {
            kind: "comment",
            artifact_id: "a".repeat(16),
            comment_id: "c".repeat(16),
            thread_id: "t".repeat(16),
          },
        });
        expect(await h.next("ack")).toMatchObject({
          msg_id: "mmmmmmmmmmmmmmm9",
        });
        expect(prompts).toHaveLength(1);
        expect(prompts[0]?.id).toBe("ses_e2e_1");
        expect(prompts[0]?.text).toContain("@oc-test hi from a comment");
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        busRef?.closeAll();
      }
    },
    // Both sides query CIM on Windows for the real process start time.
    20_000,
  );
});

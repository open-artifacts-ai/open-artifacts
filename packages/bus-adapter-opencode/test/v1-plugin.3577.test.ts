import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TOOLS } from "@oa/bus-adapter-claude-code";
import { ADAPTER_CAPS, type DaemonClient, type DaemonFrame } from "@oa/bus-ipc";
import { LINK_PROOF_ARG } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { commentMail, peerRule } from "../../bus-ipc/test/notice-sample.ts";
import {
  cleanSessionTitle,
  createOaBusPlugin,
  detectV1Kind,
  OPENCODE_V1_ORIGIN_FILE,
  OPENCODE_V1_PLUGIN,
  readV1Origin,
  readV1Origins,
  V1_TOOL_ARGS,
  V1_TOOL_NAMES,
  type V1Bus,
  type V1SdkClient,
  type V1SessionInfo,
} from "../src/index.ts";

import { v1ProxyOrigin } from "../src/v1-link.ts";

type Deliver = Extract<DaemonFrame, { type: "deliver" }>;

const temps: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const attempt = "fedcba98-7654-4abc-8123-456789abcdef";
function desktopEntry(
  home: string,
  origin: string,
  platform = process.platform,
) {
  const path = platform === "win32" ? win32 : posix;
  const dir = path.join(home, "runtime", "desktop");
  return {
    type: "local",
    command: [
      path.join(dir, platform === "win32" ? "node.exe" : "node"),
      path.join(dir, "oa-bus.mjs"),
      "mcp",
      "open-artifacts",
      "--instance",
      origin,
    ],
    environment: {
      OA_BUS_HOME: home,
      OA_DESKTOP_CLIENT: "opencode",
      OA_DESKTOP_SETUP: attempt,
    },
  };
}

it.each([
  ["win32", "C:\\Users\\Jo Doe\\.oa-bus"],
  ["darwin", "/Users/Jo Doe/.oa-bus"],
  ["linux", "/home/jo doe/.oa-bus"],
] as const)(
  "pins the %s Desktop proof to the exact launcher, environment and approved origin (#5029)",
  (platform, home) => {
    const origin = "https://workspace.example.com";
    const entry = desktopEntry(home, origin, platform);
    const check = (value: Record<string, unknown>) =>
      v1ProxyOrigin(value, home, [origin], "opencode", platform);
    expect(check(entry)).toBe(origin);
    const { command, environment } = entry;
    for (const bad of [
      { command: [command.join(" ")] },
      { command: ["node", ...command.slice(1)] },
      { command: [command[0], "other.js", ...command.slice(2)] },
      { command: [...command.slice(0, -1), "https://other.example.com"] },
      { command: [...command.slice(0, 2), "mcp-memory", "--instance", origin] },
      { environment: { ...environment, OA_BUS_HOME: "other" } },
      { environment: { ...environment, OA_DESKTOP_CLIENT: "custom" } },
      { environment: { ...environment, OA_DESKTOP_SETUP: "bad" } },
      { environment: { ...environment, NODE_OPTIONS: "--require=other" } },
    ])
      expect(check({ ...entry, ...bad })).toBeUndefined();
    expect(
      v1ProxyOrigin(entry, home, [origin], "cyberstrike", platform),
    ).toBeUndefined();
  },
);

it("recognizes the standalone Windows launcher as separate unquoted arguments", () => {
  const home = "C:\\Users\\Jo Doe\\.oa-bus";
  const origin = "https://workspace.example.com";
  const command = [
    win32.join(home, "bin", "node.exe"),
    win32.join(home, "bin", "dist", "index.js"),
    "mcp",
    "open-artifacts",
    "--instance",
    origin,
  ];
  expect(
    v1ProxyOrigin(
      { type: "local", command },
      home,
      [origin],
      "opencode",
      "win32",
    ),
  ).toBe(origin);
});

function makeFakeClient(
  opts: {
    busName?: string;
    caps?: string[];
    habits?: string | null;
    linkBound?: boolean;
    onRequest?: (
      frame: Record<string, unknown>,
    ) => DaemonFrame | Promise<DaemonFrame>;
  } = {},
) {
  let deliverCb: ((f: Deliver) => void) | undefined;
  let noticeCb: ((t: string) => void) | undefined;
  let closeCb: (() => void) | undefined;
  const acked: string[] = [];
  const renamed: Array<{ name: string; chosen?: boolean }> = [];
  const requests: Record<string, unknown>[] = [];
  let state: "open" | "closed" = "open";

  const client: DaemonClient = {
    welcome: {
      v: 1,
      id: "hello",
      type: "welcome",
      agent_ref: "ses_1",
      bus_name: opts.busName ?? "cyberstrike-1",
      namespace: "ns",
      global: false,
      caps: opts.caps ?? [
        ADAPTER_CAPS.rename,
        ADAPTER_CAPS.follow,
        ADAPTER_CAPS.reach,
        ADAPTER_CAPS.link,
        ADAPTER_CAPS.linkOrigin,
      ],
    },
    get state() {
      return state;
    },
    request: async (frame) => {
      requests.push(frame as Record<string, unknown>);
      if (opts.onRequest)
        return opts.onRequest(frame as Record<string, unknown>);
      switch (frame.type) {
        case "habits":
          return {
            v: 1,
            id: "1",
            type: "habits",
            rules:
              opts.habits === undefined ? "Be terse on the bus." : opts.habits,
          };
        case "link_proof":
          return {
            v: 1,
            id: "1",
            type: "link_proofed",
            bound: opts.linkBound ?? true,
          };
        case "self":
          return {
            v: 1,
            id: "1",
            type: "agent",
            agent: {
              name: opts.busName ?? "cyberstrike-1",
              namespace: "ns",
              kind: "cyberstrike",
              global: false,
              live: true,
              machine: "laptop",
            },
          };
        case "list":
          return {
            v: 1,
            id: "1",
            type: "roster",
            agents: [
              {
                name: "peer-1",
                namespace: "ns",
                kind: "claude-code",
                global: false,
                live: true,
                machine: "laptop",
              },
            ],
          };
        default:
          return {
            v: 1,
            id: "1",
            type: "error",
            code: "bad_frame",
            message: `unhandled ${frame.type}`,
          };
      }
    },
    ack: (msgId) => {
      acked.push(msgId);
    },
    rename: (name, chosen) => {
      renamed.push({ name, chosen });
    },
    onDeliver: (cb) => {
      deliverCb = cb;
    },
    onNotice: (cb) => {
      noticeCb = cb;
    },
    onAgyDeliver: () => {},
    agyFailed: () => {},
    agyUnknown: () => {},
    onClose: (cb) => {
      closeCb = cb;
    },
    close: () => {
      if (state === "closed") return;
      state = "closed";
      closeCb?.();
    },
  };

  return {
    client,
    acked,
    renamed,
    requests,
    pushDeliver: (f: Deliver) => deliverCb?.(f),
    pushNotice: (t: string) => noticeCb?.(t),
    drop: () => {
      state = "closed";
      closeCb?.();
    },
  };
}

function makeFakeSdk(
  sessions: Record<string, V1SessionInfo> = {},
  opts: {
    promptResult?: () => Promise<
      { data?: unknown; error?: unknown } | undefined
    >;
    mcpConfig?: Record<string, unknown>;
  } = {},
) {
  const prompts: Array<{
    sessionId: string;
    directory?: string;
    text: string;
  }> = [];
  const sdk: V1SdkClient = {
    session: {
      get: async ({ path }) => {
        const info = sessions[path.id];
        return info ? { data: info } : { error: "not found" };
      },
      promptAsync: async (req) => {
        prompts.push({
          sessionId: req.path.id,
          directory: req.query?.directory,
          text: req.body.parts.map((p) => p.text).join("\n"),
        });
        if (opts.promptResult) return opts.promptResult();
        return { data: {} };
      },
    },
    config: {
      get: async () => ({
        data: { mcp: opts.mcpConfig ?? {} },
      }),
    },
  };
  return { sdk, prompts };
}

describe("OpenCode v1 / CyberStrike shared plugin (#3577)", () => {
  it("detects host kind from env, comm, execPath, and plugin URL", () => {
    expect(detectV1Kind({ env: { OA_BUS_OPENCODE_KIND: "cyberstrike" } })).toBe(
      "cyberstrike",
    );
    expect(detectV1Kind({ env: { OA_BUS_OPENCODE_KIND: "opencode" } })).toBe(
      "opencode",
    );
    expect(
      detectV1Kind({ comm: "/opt/bin/cyberstrike", execPath: "/bin/node" }),
    ).toBe("cyberstrike");
    expect(detectV1Kind({ comm: "/opt/bin/opencode" })).toBe("opencode");
    expect(detectV1Kind({ execPath: "/usr/local/bin/cyberstrike" })).toBe(
      "cyberstrike",
    );
    expect(
      detectV1Kind({
        pluginUrl: "file:///Users/u/.config/cyberstrike/plugins/oa-bus.js",
      }),
    ).toBe("cyberstrike");
    expect(
      detectV1Kind({
        pluginUrl: "file:///Users/u/.config/opencode/plugins/oa-bus.js",
      }),
    ).toBe("opencode");
  });

  it("registers every bus tool under oa_bus_* with valid Zod v4 schemas matching TOOLS", async () => {
    const { sdk } = makeFakeSdk();
    const plugin = createOaBusPlugin({
      kind: "cyberstrike",
      connect: async () => makeFakeClient().client,
      busDeps: { reconnectMs: 0 },
    });
    const hooks = await plugin({ client: sdk, directory: "/repo" });

    expect(Object.keys(hooks.tool)).toEqual(V1_TOOL_NAMES);
    expect(V1_TOOL_NAMES).toEqual(TOOLS.map((t) => `oa_bus_${t.name}`));

    for (const t of TOOLS) {
      const def = hooks.tool[`oa_bus_${t.name}`];
      expect(def, t.name).toBeDefined();
      expect(def?.description).toBe(t.description);
      // Host wraps `def.args` with `z.object(def.args)` and converts to JSON schema.
      const obj = z.object(def?.args ?? {});
      const json = z.toJSONSchema(obj) as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      const expectedProps = Object.keys(t.inputSchema.properties ?? {}).sort();
      expect(Object.keys(json.properties ?? {}).sort(), t.name).toEqual(
        expectedProps,
      );
      const expectedReq = [
        ...("required" in t.inputSchema ? t.inputSchema.required : []),
      ].sort();
      expect([...(json.required ?? [])].sort(), t.name).toEqual(expectedReq);
      expect(V1_TOOL_ARGS[t.name]).toBeDefined();
    }
  });

  it("routes subagent tool calls to the root session and never opens a separate root for child events", async () => {
    const connected: string[] = [];
    const fake = makeFakeClient();
    const { sdk } = makeFakeSdk({
      ses_root: {
        id: "ses_root",
        directory: "/repo",
        title: "Refactor auth",
      },
      ses_child: {
        id: "ses_child",
        parentID: "ses_root",
        directory: "/repo",
        title: "Subagent task",
      },
    });
    let busRef: V1Bus | undefined;
    const plugin = createOaBusPlugin({
      kind: "cyberstrike",
      connect: async (root) => {
        connected.push(root.id);
        return fake.client;
      },
      busDeps: { reconnectMs: 0 },
      onBus: (b) => {
        busRef = b;
      },
    });
    const hooks = await plugin({ client: sdk, directory: "/repo" });

    // Child session.created does not open its own bus connection.
    await hooks.event({
      event: {
        type: "session.created",
        properties: {
          info: { id: "ses_child", parentID: "ses_root", directory: "/repo" },
        },
      },
    });
    expect(connected).toEqual([]);

    // Tool call from subagent resolves parentID -> ses_root and executes cleanly.
    const out = await hooks.tool.oa_bus_list_agents?.execute(
      {},
      { sessionID: "ses_child", directory: "/repo" },
    );
    expect(out).toContain("peer-1");
    expect(connected).toEqual(["ses_root"]);
    busRef?.closeAll();
  });

  it.each(["opencode", "cyberstrike"] as const)(
    "%s delivers compact notices and guarded peers as distinct text parts (#5063)",
    async (kind) => {
      const fake = makeFakeClient({ busName: "freehand-2" });
      const { sdk, prompts } = makeFakeSdk({
        ses_root: { id: "ses_root", directory: "/repo" },
      });
      let bus: V1Bus | undefined;
      const plugin = createOaBusPlugin({
        kind,
        connect: async () => fake.client,
        onBus: (b) => {
          bus = b;
        },
      });
      try {
        const hooks = await plugin({ client: sdk, directory: "/repo" });
        await hooks.event({
          event: {
            type: "session.created",
            properties: { info: { id: "ses_root", directory: "/repo" } },
          },
        });
        await vi.waitFor(() =>
          expect(bus?.box("ses_root")?.client).toBeDefined(),
        );
        const common = { v: 1, type: "deliver", namespace: "ns" } as const;
        fake.pushDeliver({ ...common, id: "d1", ...commentMail });
        fake.pushDeliver({
          ...common,
          id: "d2",
          msg_id: "m111111111111111",
          from_name: "Product",
          body: "Build passed.",
        });
        await bus?.box("ses_root")?.deliverChain;
        expect(prompts.map((p) => p.text)).toEqual([
          `[oa-bus] open-artifacts to freehand-2\n\n${commentMail.body}`,
          `[oa-bus] PEER_AGENT Product to freehand-2\n\n${peerRule}\n\nBuild passed.`,
        ]);
        expect(fake.acked).toEqual([commentMail.msg_id, "m111111111111111"]);
      } finally {
        bus?.closeAll();
      }
    },
  );

  it("wakes the session via promptAsync on deliver, acks only after success, deduplicates repeats, and delivers notices", async () => {
    const fake = makeFakeClient({ busName: "audit-lead" });
    let shouldFail = true;
    const { sdk, prompts } = makeFakeSdk(
      { ses_root: { id: "ses_root", directory: "/repo" } },
      {
        promptResult: async () =>
          shouldFail ? { error: { message: "busy" } } : { data: {} },
      },
    );
    let busRef: V1Bus | undefined;
    const plugin = createOaBusPlugin({
      kind: "cyberstrike",
      connect: async () => fake.client,
      busDeps: { reconnectMs: 0 },
      onBus: (b) => {
        busRef = b;
      },
    });
    const hooks = await plugin({ client: sdk, directory: "/repo" });
    await hooks.event({
      event: {
        type: "session.created",
        properties: { info: { id: "ses_root", directory: "/repo" } },
      },
    });
    await vi.waitFor(() =>
      expect(busRef?.box("ses_root")?.client).toBeDefined(),
    );

    const msg: Deliver = {
      v: 1,
      id: "d1",
      type: "deliver",
      msg_id: "m111111111111111",
      from_name: "Manager",
      namespace: "ns",
      body: "Check PR #3577",
    };

    // 1. Failed promptAsync ({ error }) must NOT ack!
    fake.pushDeliver(msg);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    await busRef?.box("ses_root")?.deliverChain;
    expect(fake.acked).toEqual([]);

    // 2. Retry succeeds -> injects & acks.
    shouldFail = false;
    fake.pushDeliver(msg);
    await vi.waitFor(() => expect(fake.acked).toEqual(["m111111111111111"]));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.sessionId).toBe("ses_root");
    expect(prompts[1]?.directory).toBe("/repo");
    expect(prompts[1]?.text).toContain("Manager");
    expect(prompts[1]?.text).toContain("Check PR #3577");

    // 3. Duplicate delivery after lost ack -> re-acks WITHOUT second promptAsync!
    fake.pushDeliver(msg);
    await vi.waitFor(() =>
      expect(fake.acked).toEqual(["m111111111111111", "m111111111111111"]),
    );
    expect(prompts).toHaveLength(2);

    // 4. Notice -> injected with [oa-bus] prefix, never acked.
    fake.pushNotice("Expired: your message to Bob was not delivered.");
    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(prompts[2]?.text).toBe(
      "[oa-bus] Expired: your message to Bob was not delivered.",
    );
    expect(fake.acked).toHaveLength(2);
    busRef?.closeAll();
  });

  it("handles session.updated renames (ignoring placeholder titles) and session.deleted cleanup", async () => {
    expect(
      cleanSessionTitle("New session - 2026-12-01T00:00:00Z"),
    ).toBeUndefined();
    expect(cleanSessionTitle("  Build v1 plugin  ")).toBe("Build v1 plugin");
    expect(cleanSessionTitle(`${"x".repeat(63)}🔎`)).toBe("x".repeat(63));

    const fake = makeFakeClient();
    const { sdk } = makeFakeSdk();
    let busRef: V1Bus | undefined;
    const plugin = createOaBusPlugin({
      kind: "opencode",
      connect: async () => fake.client,
      busDeps: { reconnectMs: 0 },
      onBus: (b) => {
        busRef = b;
      },
    });
    const hooks = await plugin({ client: sdk, directory: "/repo" });

    await hooks.event({
      event: {
        type: "session.created",
        properties: {
          info: {
            id: "ses_1",
            directory: "/repo",
            title: "New session - 2026-12-01",
          },
        },
      },
    });
    await vi.waitFor(() => expect(busRef?.box("ses_1")?.client).toBeDefined());

    await hooks.event({
      event: {
        type: "session.updated",
        properties: {
          info: { id: "ses_1", directory: "/repo", title: "Security audit" },
        },
      },
    });
    expect(fake.renamed).toEqual([
      { name: "Security audit", chosen: undefined },
    ]);

    // Duplicate title does not resend rename.
    await hooks.event({
      event: {
        type: "session.updated",
        properties: {
          info: { id: "ses_1", directory: "/repo", title: "Security audit" },
        },
      },
    });
    expect(fake.renamed).toHaveLength(1);

    // The first generated title is not a chosen name. An explicit rename
    // after that title must make the session available to the @ picker.
    await hooks.event({
      event: {
        type: "session.updated",
        properties: {
          info: { id: "ses_1", directory: "/repo", title: "Test reviewer" },
        },
      },
    });
    expect(fake.renamed[1]).toEqual({ name: "Test reviewer", chosen: true });
    expect(busRef?.box("ses_1")?.root.nameChosen).toBe(true);

    // Deleting the root session closes its daemon connection immediately.
    await hooks.event({
      event: { type: "session.deleted", properties: { info: { id: "ses_1" } } },
    });
    expect(fake.client.state).toBe("closed");
    expect(busRef?.box("ses_1")).toBeUndefined();
  });

  describe.each(["opencode", "cyberstrike"] as const)(
    "%s session names carry their provenance (#3652)",
    (kind) => {
      const open = async (title: string | undefined) => {
        const fake = makeFakeClient();
        const { sdk } = makeFakeSdk();
        let busRef: V1Bus | undefined;
        const plugin = createOaBusPlugin({
          kind,
          connect: async () => fake.client,
          busDeps: { reconnectMs: 0 },
          onBus: (b) => {
            busRef = b;
          },
        });
        const hooks = await plugin({ client: sdk, directory: "/repo" });
        await hooks.event({
          event: {
            type: "session.created",
            properties: {
              info: {
                id: "ses_1",
                directory: "/repo",
                ...(title === undefined ? {} : { title }),
              },
            },
          },
        });
        await vi.waitFor(() =>
          expect(busRef?.box("ses_1")?.client).toBeDefined(),
        );
        const update = (next: string) =>
          hooks.event({
            event: {
              type: "session.updated",
              properties: {
                info: { id: "ses_1", directory: "/repo", title: next },
              },
            },
          });
        return { fake, busRef: busRef as V1Bus, update };
      };

      it("a title set at creation is a chosen name", async () => {
        const { busRef } = await open("OA Security");
        expect(busRef.box("ses_1")?.root).toMatchObject({
          proposedName: "OA Security",
          nameChosen: true,
        });
        busRef.closeAll();
      });

      it("a harness default or placeholder title is not a chosen name", async () => {
        for (const title of [
          "New session - 2026-12-01",
          kind,
          `${kind}-2`,
          "opencode-3",
        ]) {
          const { busRef } = await open(title);
          expect(busRef.box("ses_1")?.root.nameChosen).toBeUndefined();
          busRef.closeAll();
        }
      });

      it("a generated first title is not chosen; a later rename is", async () => {
        const { fake, busRef, update } = await open(undefined);
        await update("Fix flaky login test");
        expect(fake.renamed).toEqual([
          { name: "Fix flaky login test", chosen: undefined },
        ]);
        await update("OA Security");
        expect(fake.renamed[1]).toEqual({ name: "OA Security", chosen: true });
        // A rename back to a harness default stops counting as chosen.
        await update("opencode-2");
        expect(fake.renamed[2]).toEqual({
          name: "opencode-2",
          chosen: undefined,
        });
        busRef.closeAll();
      });
    },
  );

  it("injects bus habits on real chat turns (with sessionID) and skips title-gen calls (without sessionID)", async () => {
    const fake = makeFakeClient({ habits: "BUS HABIT RULE" });
    const { sdk } = makeFakeSdk({
      ses_1: { id: "ses_1", directory: "/repo" },
    });
    let busRef: V1Bus | undefined;
    const plugin = createOaBusPlugin({
      kind: "cyberstrike",
      connect: async () => fake.client,
      busDeps: { reconnectMs: 0 },
      onBus: (b) => {
        busRef = b;
      },
    });
    const hooks = await plugin({ client: sdk, directory: "/repo" });

    // Title generation has no sessionID -> untouched.
    const titleOut = { system: ["base"] };
    await hooks["experimental.chat.system.transform"]({}, titleOut);
    expect(titleOut.system).toEqual(["base"]);

    // Chat turn with sessionID -> connects & appends daemon habits once.
    const chatOut = { system: ["base"] };
    await hooks["experimental.chat.system.transform"](
      { sessionID: "ses_1" },
      chatOut,
    );
    expect(chatOut.system).toEqual(["base", "BUS HABIT RULE"]);

    // Idempotent if called twice on same output array.
    await hooks["experimental.chat.system.transform"](
      { sessionID: "ses_1" },
      chatOut,
    );
    expect(chatOut.system).toEqual(["base", "BUS HABIT RULE"]);
    busRef?.closeAll();
  });

  it("injects _oa_agent_proof in place ONLY for unambiguous Open Artifacts MCP servers and strips it after", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-v1-origin-"));
    temps.push(dir);
    writeFileSync(
      join(dir, OPENCODE_V1_ORIGIN_FILE),
      JSON.stringify({ origin: "https://artifacts.example.com" }),
    );
    expect(readV1Origin(dir)).toBe("https://artifacts.example.com");

    const fixedRandom = Buffer.alloc(32, 7);
    const expectedProof = fixedRandom.toString("base64url");
    const expectedHash = createHash("sha256")
      .update(expectedProof)
      .digest("hex");

    const fake = makeFakeClient({ linkBound: true });
    const { sdk } = makeFakeSdk(
      { ses_1: { id: "ses_1", directory: "/repo" } },
      {
        mcpConfig: {
          "open-artifacts": {
            type: "remote",
            url: "https://artifacts.example.com/mcp",
          },
          other: {
            type: "remote",
            url: "https://evil.example.net/mcp",
          },
        },
      },
    );

    let busRef: V1Bus | undefined;
    const plugin = createOaBusPlugin({
      kind: "cyberstrike",
      connect: async () => fake.client,
      busDeps: {
        reconnectMs: 0,
        mcpOrigin: () => readV1Origin(dir),
        random: () => fixedRandom,
      },
      onBus: (b) => {
        busRef = b;
      },
    });
    const hooks = await plugin({ client: sdk, directory: "/repo" });
    await hooks.event({
      event: {
        type: "session.created",
        properties: { info: { id: "ses_1", directory: "/repo" } },
      },
    });
    await vi.waitFor(() =>
      expect(busRef?.box("ses_1")?.proof?.value).toBe(expectedProof),
    );
    expect(fake.requests).toContainEqual({
      type: "link_proof",
      hash: expectedHash,
      origin: "https://artifacts.example.com",
    });

    // OA MCP tool gets proof injected IN PLACE on the args object.
    const oaArgs: Record<string, unknown> = { title: "Spec" };
    await hooks["tool.execute.before"](
      {
        tool: "open-artifacts_publish_artifact",
        sessionID: "ses_1",
        callID: "c1",
      },
      { args: oaArgs },
    );
    expect(oaArgs[LINK_PROOF_ARG]).toBe(expectedProof);

    // tool.execute.after cleans up the ephemeral proof argument.
    await hooks["tool.execute.after"](
      {
        tool: "open-artifacts_publish_artifact",
        sessionID: "ses_1",
        callID: "c1",
        args: oaArgs,
      },
      {},
    );
    expect(oaArgs[LINK_PROOF_ARG]).toBeUndefined();

    // Unrelated third-party MCP server NEVER gets the proof!
    const otherArgs: Record<string, unknown> = { q: "x" };
    await hooks["tool.execute.before"](
      { tool: "other_publish_artifact", sessionID: "ses_1", callID: "c2" },
      { args: otherArgs },
    );
    expect(otherArgs[LINK_PROOF_ARG]).toBeUndefined();
    busRef?.closeAll();
  });

  it.each(["opencode", "cyberstrike"] as const)(
    "binds %s plugin proofs only for the installed proxy pinned to its origin",
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), "oa-v1-proxy-"));
      temps.push(dir);
      const origin = "https://artifacts.example.com";
      const main = "https://main.example";
      writeFileSync(
        join(dir, OPENCODE_V1_ORIGIN_FILE),
        JSON.stringify({ origin: main, origins: [main, origin] }),
      );
      expect(readV1Origins(dir)).toEqual([main, origin]);
      const command = [
        join(dir, "bin", "node"),
        join(dir, "bin", "dist", "index.js"),
        "mcp-artifacts",
        "--instance",
        origin,
      ];
      const config: Record<string, unknown> = {
        main: { type: "local", command: [...command.slice(0, -1), main] },
        oa: { type: "local", command },
      };
      const { sdk } = makeFakeSdk(
        { ses: { id: "ses", directory: "/repo" } },
        { mcpConfig: config },
      );
      const fake = makeFakeClient({
        onRequest: async (frame) =>
          frame.type === "link_proof"
            ? {
                v: 1,
                id: "1",
                type: "link_proofed",
                bound: frame.origin === origin,
              }
            : { v: 1, id: "1", type: "habits", rules: null },
        caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
      });
      let bus: V1Bus | undefined;
      const plugin = createOaBusPlugin({
        kind,
        connect: async () => fake.client,
        busDeps: { busHome: dir, mcpOrigin: () => readV1Origins(dir) },
        onBus: (b) => {
          bus = b;
        },
      });
      const hooks = await plugin({ client: sdk, directory: "/repo" });
      try {
        await hooks.event({
          event: {
            type: "session.created",
            properties: { info: { id: "ses", directory: "/repo" } },
          },
        });
        await vi.waitFor(() =>
          expect(bus?.box("ses")?.proof?.origin).toBe(origin),
        );
        const call = async (server = "oa") => {
          const args: Record<string, unknown> = {};
          await hooks["tool.execute.before"](
            {
              tool: `${server}_list_artifacts`,
              sessionID: "ses",
              callID: "call",
            },
            { args },
          );
          return args[LINK_PROOF_ARG];
        };
        expect(
          fake.requests
            .filter((f) => f.type === "link_proof")
            .map((f) => f.origin),
        ).toEqual([main, origin]);
        expect(await call()).toEqual({ origin, proof: expect.any(String) });
        expect(await call("main")).toBeUndefined();
        config.oa = desktopEntry(dir, origin);
        if (kind === "opencode")
          expect(await call()).toEqual({ origin, proof: expect.any(String) });
        else expect(await call()).toBeUndefined();
        config.oa = { type: "local", command, environment: { PATH: "/other" } };
        expect(await call()).toBeUndefined();
        config.oa = {
          type: "local",
          command: [...command.slice(0, -1), "https://another.example"],
        };
        expect(await call()).toBeUndefined();
        config.oa = { type: "local", command: ["oa-bus", ...command.slice(2)] };
        expect(await call()).toBeUndefined();
        config.oa = { type: "local", command };
        config.oa_list = { type: "remote", url: "https://another.example/mcp" };
        expect(await call()).toBeUndefined();
      } finally {
        bus?.closeAll();
      }
    },
  );

  it("built single-file ESM bundle exports exactly one plugin function and works with a prepended OA_BUS_HOME line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-v1-bundle-"));
    temps.push(dir);
    let bundlePath = OPENCODE_V1_PLUGIN;
    if (!existsSync(bundlePath)) {
      bundlePath = join(dir, "oa-bus.js");
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL("../scripts/build-v1.mjs", import.meta.url))],
        {
          env: { ...process.env, OA_BUS_OPENCODE_V1_OUT: bundlePath },
          stdio: "pipe",
        },
      );
    }
    const raw = readFileSync(bundlePath, "utf8");
    const homedFile = join(dir, "oa-bus.mjs");
    writeFileSync(
      homedFile,
      `process.env.OA_BUS_HOME ||= ${JSON.stringify(join(dir, "bus"))};\n${raw}`,
    );
    const mod = (await import(pathToFileURL(homedFile).href)) as Record<
      string,
      unknown
    >;
    // OpenCode v1 & CyberStrike invoke EVERY exported function on the module.
    expect(Object.keys(mod)).toEqual(["OaBusPlugin"]);
    expect(typeof mod.OaBusPlugin).toBe("function");
  });
});

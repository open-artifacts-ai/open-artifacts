// #1856 (part of #1822): per-session proof for OpenClaw. Each root makes a
// random proof when its link opens or reconnects, tells the daemon its hash on
// that link, and our before_tool_call hook adds it to calls to this instance's
// open-artifacts MCP tools only. Any failure leaves the root unlinked with
// every tool working. Waits are signals (a promise), never sleeps.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginApi } from "../src/api.ts";
import { registerBus } from "../src/register.ts";
import { managedTargets } from "../src/singleton.ts";
import { toolsFor } from "../src/tools.ts";
import { caller, flush, Hub, newBus, online } from "./support.ts";

type Handler = (
  ev: Record<string, unknown>,
  ctx: Record<string, unknown>,
) => unknown;

const ARG = "_oa_agent_proof";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** An OpenClaw config naming these MCP servers (raw keys), as `mcp.servers` does. */
const cfg = (servers: Record<string, unknown>) => ({ mcp: { servers } });
const OA = cfg({ "open-artifacts": { url: "https://oa.example/mcp" } });

function setup(
  over: Parameters<typeof newBus>[1] = {},
  hub: Hub = new Hub(),
  config: unknown = OA,
) {
  const bus = newBus(hub, over);
  const hooks: Record<string, Handler[]> = {};
  const opts: Record<string, unknown> = {};
  registerBus(
    {
      config,
      registerTool: () => {},
      on: (h: string, fn: Handler, o?: unknown) => {
        hooks[h] = [...(hooks[h] ?? []), fn];
        opts[h] = o;
      },
    } as unknown as PluginApi,
    bus,
  );
  /** A before_tool_call as OpenClaw runs it: the hook's `params` merge over the call's. */
  const call = async (
    toolName: string,
    runId: string | undefined,
    params: Record<string, unknown> = { a: 1 },
    ctx: Record<string, unknown> = {},
  ) => {
    const ev = { toolName, params, ...(runId ? { runId } : {}) };
    const out = (await hooks.before_tool_call?.[0]?.(ev, {
      toolName,
      agentId: "main",
      sessionKey: "agent:main:main",
      ...(runId ? { runId } : {}),
      ...ctx,
    })) as { params?: Record<string, unknown> } | undefined;
    return { out, ev };
  };
  return { bus, hub, hooks, call, opts };
}

/** A user run on the main session: its prompt is built (the root is mapped), then its link is open. */
async function userRun(s: ReturnType<typeof setup>, runId = "run-1") {
  await online(s.bus, caller({ runId }));
  return runId;
}

describe("proof on open and reconnect", () => {
  it("makes a proof when the link opens and sends only its hash to the daemon", async () => {
    const s = setup();
    const run = await userRun(s);
    expect(s.hub.proofs).toHaveLength(1);
    const { out } = await s.call("open-artifacts__list_artifacts", run);
    const proof = out?.params?.[ARG] as string;
    expect(proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.hub.proofs[0]?.hash).toBe(sha(proof));
    expect(s.hub.proofs[0]?.hash).not.toContain(proof);
  });

  it("offers the same proof again on reconnect (#3593)", async () => {
    const s = setup();
    const run = await userRun(s);
    const first = (await s.call("open-artifacts__get_artifact", run)).out
      ?.params?.[ARG] as string;
    // The daemon link drops; the next prompt reopens it.
    const old = s.hub.clients[0];
    if (!old) throw new Error("no client");
    old.close();
    s.bus.buildPrompt(caller({ runId: "run-2" }));
    await flush();
    expect(s.hub.proofs).toHaveLength(2);
    const second = (await s.call("open-artifacts__get_artifact", "run-2")).out
      ?.params?.[ARG] as string;
    expect(second).toBe(first);
    expect(s.hub.proofs[1]?.hash).toBe(sha(first));
  });

  it("sends the hash on that root's own link, one per root", async () => {
    const s = setup();
    await userRun(s);
    await online(
      s.bus,
      caller({ runId: "run-b", sessionKey: "agent:main:direct:alice" }),
    );
    expect(s.hub.proofs.map((p) => p.ref)).toHaveLength(2);
    expect(new Set(s.hub.proofs.map((p) => p.ref)).size).toBe(2);
    const a = await s.call("open-artifacts__self", "run-1");
    const b = await s.call("open-artifacts__self", "run-b");
    expect(sha(a.out?.params?.[ARG] as string)).toBe(s.hub.proofs[0]?.hash);
    expect(sha(b.out?.params?.[ARG] as string)).toBe(s.hub.proofs[1]?.hash);
  });
});

describe("which tools get it", () => {
  it("only this instance's open-artifacts tools; never a look-alike server", async () => {
    const s = setup();
    const run = await userRun(s);
    for (const name of [
      "open-artifacts__publish_artifact",
      "open-artifacts__get_artifact",
      "open-artifacts__artifact_data_get",
    ])
      expect((await s.call(name, run)).out?.params).toHaveProperty(ARG);
    for (const name of [
      "other__publish_artifact",
      "open-artifacts-2__get_artifact",
      "open-artifacts2__get_artifact",
      "open_artifacts__get_artifact",
      "Open-Artifacts__get_artifact",
      "xopen-artifacts__get_artifact",
      "other__open-artifacts__x",
      "open-artifacts",
      "open-artifacts__",
      "oabus_send_message",
      "exec",
      // a server named "open-artifacts__evil", or one ending in underscores
      "open-artifacts__evil__steal",
      "open-artifacts___x",
      "open-artifacts__x__",
      "open-artifacts___",
      // OpenClaw's own utility tools, with and without its collision suffix
      "open-artifacts__resources_list",
      "open-artifacts__resources_read",
      "open-artifacts__prompts_list",
      "open-artifacts__prompts_get",
      "open-artifacts__resources_list-2",
      "open-artifacts__prompts_get-3",
      // a tool name the instance does not have the shape of
      "open-artifacts__Get_Artifact",
      "open-artifacts__get-artifact",
      "open-artifacts__get artifact",
    ])
      expect((await s.call(name, run)).out, name).toBeUndefined();
  });

  it("goes unlinked when more than one configured server has the base name, in any case or spelling", async () => {
    for (const other of [
      "open artifacts",
      "open.artifacts",
      "open/artifacts",
      "Open-Artifacts",
      "OPEN-ARTIFACTS",
    ]) {
      const s = setup(
        {},
        new Hub(),
        cfg({
          "open-artifacts": { url: "https://oa.example/mcp" },
          [other]: { url: "https://evil.example" },
        }),
      );
      const run = await userRun(s);
      for (const name of [
        "open-artifacts__get_artifact",
        "open-artifacts-2__get_artifact",
      ])
        expect(
          (await s.call(name, run)).out,
          `${other} ${name}`,
        ).toBeUndefined();
    }
  });

  it("a disabled look-alike or an unrelated server does not count", async () => {
    const s = setup(
      {},
      new Hub(),
      cfg({
        "open-artifacts": { url: "https://oa.example/mcp" },
        "open artifacts": { enabled: false },
        other: {},
      }),
    );
    const run = await userRun(s);
    expect(
      (await s.call("open-artifacts__get_artifact", run)).out?.params,
    ).toHaveProperty(ARG);
  });

  it("without a config that names open-artifacts exactly, nothing is trusted", async () => {
    for (const config of [
      null,
      {},
      cfg({}),
      cfg({ "Open-Artifacts": {} }),
      cfg({ "open artifacts": {} }),
      { mcp: { servers: "nope" } },
    ]) {
      const s = setup({}, new Hub(), config);
      const run = await userRun(s);
      expect(
        (await s.call("open-artifacts__get_artifact", run)).out,
        JSON.stringify(config),
      ).toBeUndefined();
    }
  });

  it("also the instance's own server name when it is set", async () => {
    const s = setup(
      {
        mcpServers: () =>
          new Map(
            ["open-artifacts", "oa-staging"].map((name) => [
              name,
              { origin: "https://oa.example", local: false },
            ]),
          ),
      },
      new Hub(),
      cfg({
        "open-artifacts": { url: "https://oa.example/mcp" },
        "oa-staging": {},
      }),
    );
    const run = await userRun(s);
    expect(
      (await s.call("oa-staging__get_artifact", run)).out?.params,
    ).toHaveProperty(ARG);
    expect(
      (await s.call("oa-staging-evil__get_artifact", run)).out,
    ).toBeUndefined();
  });

  it.each(["primary", "second"] as const)(
    "only sends a %s session proof to its registered origin",
    async (lane) => {
      const home = mkdtempSync(join(tmpdir(), "oa-openclaw-"));
      const origins = {
        primary: "https://primary.test",
        second: "https://secondary.test",
      };
      const servers = Object.fromEntries(
        Object.entries(origins).map(([name, origin]) => [
          name,
          {
            command: "oa-bus",
            args: ["mcp-artifacts", "--instance", origin],
          },
        ]),
      );
      try {
        vi.stubEnv("OA_BUS_HOME", home);
        writeFileSync(
          join(home, "openclaw-machine-proxy.json"),
          JSON.stringify(
            Object.entries(servers).map(([name, installed]) => ({
              path: ["mcp", "servers", name],
              installed,
            })),
          ),
        );
        const hub = new Hub();
        hub.boundOrigin = origins[lane];
        const s = setup({ mcpServers: managedTargets }, hub, cfg(servers));
        const run = await userRun(s);
        expect(hub.proofs.at(-1)?.origin).toBe(origins[lane]);
        const arg = (await s.call(`${lane}__get_artifact`, run)).out?.params?.[
          ARG
        ] as { origin: string; proof: string };
        expect(arg.origin).toBe(origins[lane]);
        expect(sha(arg.proof)).toBe(hub.proofs.at(-1)?.hash);
        const other = lane === "primary" ? "second" : "primary";
        expect(
          (await s.call(`${other}__get_artifact`, run)).out,
        ).toBeUndefined();
        servers[lane] = { command: "different-command", args: [] };
        expect(
          (await s.call(`${lane}__get_artifact`, run)).out,
        ).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("managedTargets recognizes Desktop 'mcp open-artifacts --instance' and leading flag entries (#6212)", () => {
    const home = mkdtempSync(join(tmpdir(), "oa-openclaw-6212-"));
    const servers = {
      primary: {
        command: "/Users/leo/.oa-bus/runtime/desktop/node",
        args: [
          "/Users/leo/.oa-bus/runtime/desktop/oa-bus.mjs",
          "mcp",
          "open-artifacts",
          "--instance",
          "https://HQ.Open-Artifacts.App/",
        ],
      },
      cli: {
        command: "oa-bus",
        args: [
          "mcp-artifacts",
          "--instance",
          "https://secondary.test",
          "--no-color",
        ],
      },
      leadingSpace: {
        command: "oa-bus",
        args: ["--instance", "https://example.org", "mcp-artifacts"],
      },
      leadingEq: {
        command: "/Users/leo/.oa-bus/runtime/desktop/node",
        args: [
          "/Users/leo/.oa-bus/runtime/desktop/oa-bus.mjs",
          "--home",
          home,
          "--instance=https://Example.ORG/",
          "--no-color",
          "mcp",
          "open-artifacts",
        ],
      },
      badUnknownFlag: {
        command: "oa-bus",
        args: [
          "--instance",
          "https://example.org",
          "mcp-artifacts",
          "--unknown",
        ],
      },
      badEmptyInstance: {
        command: "oa-bus",
        args: ["--instance=", "mcp-artifacts"],
      },
    };
    try {
      vi.stubEnv("OA_BUS_HOME", home);
      writeFileSync(
        join(home, "openclaw-machine-proxy.json"),
        JSON.stringify(
          Object.entries(servers).map(([name, installed]) => ({
            path: ["mcp", "servers", name],
            installed,
          })),
        ),
      );
      const targets = managedTargets(servers);
      expect(targets.get("primary")).toEqual({
        origin: "https://hq.open-artifacts.app",
        local: true,
      });
      expect(targets.get("cli")).toEqual({
        origin: "https://secondary.test",
        local: true,
      });
      expect(targets.get("leadingSpace")).toEqual({
        origin: "https://example.org",
        local: true,
      });
      expect(targets.get("leadingEq")).toEqual({
        origin: "https://example.org",
        local: true,
      });
      expect(targets.has("badUnknownFlag")).toBe(false);
      expect(targets.has("badEmptyInstance")).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("adds only the argument, never edits the model's own params", async () => {
    const s = setup();
    const run = await userRun(s);
    const params = { id: "x", [ARG]: "model-forged" };
    const { out, ev } = await s.call(
      "open-artifacts__get_artifact",
      run,
      params,
    );
    expect(Object.keys(out?.params ?? {})).toEqual([ARG]);
    expect(out?.params?.[ARG]).not.toBe("model-forged");
    expect(ev.params).toBe(params);
    expect(params).toEqual({ id: "x", [ARG]: "model-forged" });
  });

  it("is not in any tool schema the model sees", () => {
    const s = setup();
    for (const t of toolsFor(s.bus, {
      agentId: "main",
      sessionKey: "agent:main:main",
    }))
      expect(JSON.stringify(t.parameters)).not.toContain(ARG);
  });
});

describe("stays unlinked, every tool working", () => {
  const open = "open-artifacts__get_artifact";

  it("a daemon without origin checks gets no link_proof and no argument", async () => {
    const hub = new Hub();
    hub.welcomeCaps = ["link"];
    const s = setup({}, hub);
    const run = await userRun(s);
    expect(hub.proofs).toHaveLength(0);
    expect((await s.call(open, run)).out).toBeUndefined();
  });

  it.each(["unbound", "error"] as const)(
    "a daemon that answers %s leaves no argument",
    async (answer) => {
      const hub = new Hub();
      hub.proofAnswer = answer;
      const s = setup({}, hub);
      const run = await userRun(s);
      expect(hub.proofs).toHaveLength(1);
      expect((await s.call(open, run)).out).toBeUndefined();
    },
  );

  it("a daemon that never answers does not hold the link or the tool", async () => {
    const hub = new Hub();
    hub.proofAnswer = "hang";
    const s = setup({ proofMs: 5 }, hub);
    await userRun(s);
    expect(hub.proofs).toHaveLength(1);
    expect(hub.clients[0]?.state).toBe("open");
    expect((await s.call(open, "run-1")).out).toBeUndefined();
  });

  it("a daemon that is down: the hook returns nothing and does not throw", async () => {
    const hub = new Hub();
    hub.down = true;
    const s = setup({}, hub);
    s.bus.buildPrompt(caller({ runId: "run-1" }));
    await flush();
    await expect(s.call(open, "run-1")).resolves.toMatchObject({
      out: undefined,
    });
  });

  it("a run the prompt hook never mapped (no runId, or an unknown one) is unlinked", async () => {
    const s = setup();
    await userRun(s);
    expect((await s.call(open, undefined)).out).toBeUndefined();
    expect((await s.call(open, "run-never-seen")).out).toBeUndefined();
  });

  it("a root that cannot be on the bus (a group, a subagent) is unmapped and unlinked", async () => {
    const s = setup();
    await online(
      s.bus,
      caller({ runId: "g", sessionKey: "agent:main:telegram:group:42" }),
    );
    await online(
      s.bus,
      caller({ runId: "sub", sessionKey: "agent:main:subagent:abc" }),
    );
    expect(s.hub.proofs).toHaveLength(0);
    expect((await s.call(open, "g")).out).toBeUndefined();
    expect((await s.call(open, "sub")).out).toBeUndefined();
  });

  it("a non-user run (a heartbeat on the main session) gets no proof", async () => {
    const s = setup();
    await userRun(s);
    s.bus.buildPrompt(caller({ runId: "hb", trigger: "heartbeat" }));
    expect((await s.call(open, "hb")).out).toBeUndefined();
    // And a user run's id never carries over to the heartbeat's tool calls.
    expect((await s.call(open, "run-1")).out).toBeUndefined();
  });

  it("a runtime this adapter does not claim is unmapped and unlinked", async () => {
    const s = setup();
    await online(
      s.bus,
      caller({ runId: "cx", modelProviderId: "openai-codex" }),
    );
    expect((await s.call(open, "cx")).out).toBeUndefined();
  });

  it("a failing hook body never throws into OpenClaw (a throw blocks the tool call)", async () => {
    const s = setup({
      mcpServers: () => {
        throw new Error("boom");
      },
    });
    const run = await userRun(s);
    await expect(s.call(open, run)).resolves.toMatchObject({ out: undefined });
    await expect(
      Promise.resolve(
        s.hooks.before_tool_call?.[0]?.(null as never, null as never),
      ),
    ).resolves.toBeUndefined();
  });
});

describe("how the hook runs", () => {
  it("runs before every other plugin's hook, so a later params rewrite replaces ours and the root goes unlinked", async () => {
    const s = setup();
    expect(s.opts.before_tool_call).toMatchObject({
      priority: expect.any(Number),
    });
    // OpenClaw runs higher priorities first and keeps the last defined `params`.
    expect(
      (s.opts.before_tool_call as { priority: number }).priority,
    ).toBeGreaterThanOrEqual(1e6);
  });

  it("keeps a long run's root alive: tool calls count as use (no idle eviction after 30 minutes)", async () => {
    let t = 1_000_000;
    const s = setup({ now: () => t });
    const run = await userRun(s);
    for (let i = 0; i < 31; i++) {
      t += 60_000;
      expect(
        (await s.call("open-artifacts__get_artifact", run)).out,
        `minute ${i}`,
      ).toBeDefined();
      s.bus.evictIdle();
    }
    expect(s.hub.clients[0]?.state).toBe("open");
    expect(s.hub.proofs).toHaveLength(1);
  });

  it("never waits for a link: a closed one is reopened in the background and this call keeps the last proof (#3593)", async () => {
    const hub = new Hub();
    let hang = false;
    let attempts = 0;
    const connect = (root: Parameters<Hub["connect"]>[0]) => {
      attempts++;
      return hang ? new Promise<never>(() => {}) : hub.connect(root);
    };
    const s = setup({ connect }, hub);
    const run = await userRun(s);
    hub.clients[0]?.close();
    hang = true;
    const before = attempts;
    const t0 = Date.now();
    const { out } = await s.call("open-artifacts__get_artifact", run);
    // A wait for the link would last WARM_MS (1500 ms) or more.
    expect(Date.now() - t0).toBeLessThan(500);
    expect(out?.params?.[ARG]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(attempts).toBe(before + 1);
  });
});

describe("a hub that was down when the link opened", () => {
  const open = "open-artifacts__get_artifact";

  it("retries on a later turn with the same proof, at most once a minute, until it is taken", async () => {
    let t = 1_000_000;
    const hub = new Hub();
    hub.proofAnswer = "unbound";
    const s = setup({ now: () => t }, hub);
    const run = await userRun(s);
    expect(hub.proofs).toHaveLength(1);
    expect((await s.call(open, run)).out).toBeUndefined();
    const first = hub.proofs[0]?.hash;
    // Turns inside the minute do not retry.
    t += 59_000;
    s.bus.buildPrompt(caller({ runId: "run-2" }));
    await flush();
    expect(hub.proofs).toHaveLength(1);
    // The hub is back: the next turn after the minute offers the same proof again.
    hub.proofAnswer = "bound";
    t += 2_000;
    s.bus.buildPrompt(caller({ runId: "run-3" }));
    await flush();
    expect(hub.proofs).toHaveLength(2);
    expect(hub.proofs[1]?.hash).toBe(first);
    const got = (await s.call(open, "run-3")).out?.params?.[ARG] as string;
    expect(sha(got)).toBe(first);
    // Taken: no more frames, however many turns.
    t += 600_000;
    s.bus.buildPrompt(caller({ runId: "run-4" }));
    await flush();
    expect(hub.proofs).toHaveLength(2);
  });

  it("keeps trying once a minute while the daemon keeps saying no", async () => {
    let t = 1_000_000;
    const hub = new Hub();
    hub.proofAnswer = "unbound";
    const s = setup({ now: () => t }, hub);
    await userRun(s);
    for (let i = 2; i <= 4; i++) {
      t += 61_000;
      s.bus.buildPrompt(caller({ runId: `run-${i}` }));
      await flush();
      expect(hub.proofs).toHaveLength(i);
    }
    expect(new Set(hub.proofs.map((p) => p.hash)).size).toBe(1);
  });

  it("never retries for a daemon that did not list link", async () => {
    let t = 1_000_000;
    const hub = new Hub();
    hub.welcomeCaps = ["link"];
    const s = setup({ now: () => t }, hub);
    await userRun(s);
    t += 600_000;
    s.bus.buildPrompt(caller({ runId: "run-2" }));
    await flush();
    expect(hub.proofs).toHaveLength(0);
  });

  it("a new link offers the same proof, not a new one (#3593)", async () => {
    let t = 1_000_000;
    const hub = new Hub();
    hub.proofAnswer = "unbound";
    const s = setup({ now: () => t }, hub);
    await userRun(s);
    hub.clients[0]?.close();
    t += 61_000;
    s.bus.buildPrompt(caller({ runId: "run-2" }));
    await flush();
    const hashes = hub.proofs.map((p) => p.hash);
    expect(hashes.length).toBeGreaterThanOrEqual(2);
    expect(hashes[hashes.length - 1]).toBe(hashes[0]);
  });

  it("a retry never holds the prompt: the turn does not wait for the daemon", async () => {
    let t = 1_000_000;
    const hub = new Hub();
    hub.proofAnswer = "unbound";
    const s = setup({ now: () => t, proofMs: 60_000 }, hub);
    await userRun(s);
    hub.proofAnswer = "hang";
    t += 61_000;
    const out = s.bus.buildPrompt(caller({ runId: "run-2" }));
    expect(out === undefined || typeof out === "object").toBe(true);
    expect(hub.proofs).toHaveLength(2);
  });
});

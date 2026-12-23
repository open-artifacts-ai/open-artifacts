import { describe, expect, it } from "vitest";
import {
  AGENT_ACTIONS_FLAG,
  AgentActionRequestSchema,
  ArtifactEventSchema,
  CapabilitiesPatchSchema,
  CapabilitiesSchema,
  DEFAULT_RUNTIME_FLAGS,
  METHOD_CAPABILITY,
  PROTOCOL_AGENT_ACTIONS,
  PROTOCOL_VERSION,
  parseShellMessage,
  RUNTIME_PARAMS,
  RUNTIME_RESULTS,
} from "../src/index.js";

describe("agent actions (#5034)", () => {
  it("is opt-in, preserves partial changes and negotiates protocol 16", () => {
    expect(DEFAULT_RUNTIME_FLAGS[AGENT_ACTIONS_FLAG]).toBe(false);
    expect(CapabilitiesSchema.parse({}).agent).toBe(false);
    expect(CapabilitiesSchema.parse({ agent: true }).agent).toBe(true);
    expect(CapabilitiesPatchSchema.parse({ viewer: true })).toEqual({
      viewer: true,
    });
    expect(CapabilitiesPatchSchema.safeParse({ agent: "true" }).success).toBe(
      false,
    );
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(PROTOCOL_AGENT_ACTIONS);
    expect(PROTOCOL_AGENT_ACTIONS).toBe(16);
    for (const method of [
      "agent.status",
      "agent.request",
      "agent.cancel",
      "agent.recent",
    ] as const) {
      expect(METHOD_CAPABILITY[method]).toBe("agent");
      expect(RUNTIME_PARAMS[method]).toBeDefined();
      expect(RUNTIME_RESULTS[method]).toBeDefined();
    }
  });

  it("normalizes the exact text the host and server both receive", () => {
    const proposal = {
      label: "  A\u202e\n\tB\u200b ",
      prompt: " a\u0000\u2066b\r\n \n\n\n c\u00ad ",
    };
    const parsed = AgentActionRequestSchema.parse(proposal);
    expect(parsed).toEqual({ label: "A B", prompt: "ab\n\n c" });
    expect(AgentActionRequestSchema.parse(parsed)).toEqual(parsed);
  });

  it("bounds bytes, depth and text and refuses authority, routing and non-JSON values", () => {
    const valid = (overrides: object) =>
      AgentActionRequestSchema.safeParse({ label: "Run", ...overrides })
        .success;
    expect(
      valid({
        label: "x".repeat(120),
        prompt: "y".repeat(4000),
        data: "a".repeat(16382),
      }),
    ).toBe(true);
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const bad of [
      { label: " " },
      { label: "\u200b" },
      { label: "x".repeat(121) },
      { prompt: "p".repeat(4001) },
      { typed: true },
      { answer: { yes: true } },
      { tier: "artifact_confirmed" },
      { agentKey: "spoof" },
      {
        selectedAgent: {
          key: "agent:spoof",
          startedAt: new Date(0).toISOString(),
        },
      },
      { action: "bad\nname" },
      { clientKey: " " },
      { expect: "trigger" },
      { data: "é".repeat(8192) },
      { data: { hidden: "\u202e" } },
      { data: cycle },
      { data: new Map() },
      { data: 1n },
      { data: [Infinity] },
      { data: { bad: undefined } },
      { data: JSON.parse(`${"[".repeat(50)}0${"]".repeat(50)}`) },
    ])
      expect(valid(bad)).toBe(false);
  });

  it("only accepts public run and status projections on the wire", () => {
    const at = new Date(0).toISOString();
    const run = {
      runId: "123456789ABCDEFG",
      state: "completed",
      version: 1,
      newVersion: 2,
      createdAt: at,
      updatedAt: at,
    };
    const status = { available: true, state: "ready", agentName: "Codex" };
    const frame = { oa: 1, type: "event", event: "agent.run", run };
    expect(parseShellMessage(frame)).toEqual(frame);
    const withThread = { ...run, threadId: "123456789ABCDEFG" };
    expect(
      ArtifactEventSchema.safeParse({ type: "agent_run", run: withThread })
        .success,
    ).toBe(true);
    expect(parseShellMessage({ ...frame, run: withThread })).toBeNull();
    expect(
      ArtifactEventSchema.safeParse({
        type: "agent_run",
        run: { ...run, threadId: "../other" },
      }).success,
    ).toBe(false);
    expect(
      ArtifactEventSchema.safeParse({ type: "agent_run", run }).success,
    ).toBe(true);
    for (const key of [
      "prompt",
      "data",
      "identity",
      "email",
      "userId",
      "machine",
    ]) {
      expect(
        parseShellMessage({ ...frame, run: { ...run, [key]: "private" } }),
      ).toBeNull();
      expect(
        RUNTIME_RESULTS["agent.status"].safeParse({
          ...status,
          [key]: "private",
        }).success,
      ).toBe(false);
    }
    for (const agentName of ["me@example.org", "github.com/user/repo"])
      expect(
        RUNTIME_RESULTS["agent.status"].safeParse({ ...status, agentName })
          .success,
      ).toBe(false);
  });
});

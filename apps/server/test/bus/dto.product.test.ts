// agy S6: the dashboard's agent list names each agent's app, by its hub kind.
import { AGENT_KINDS } from "@oa/bus-protocol";
import { type BusAgent, BusAgentSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { agentDto, validAgents } from "../../src/bus/dto.js";

const row = (kind: string) => ({
  id: "BaA1nPqRsTu4vWxY",
  namespace: "notes",
  name: "planner",
  lastName: null,
  kind,
  machineId: "BmA1nPqRsTu4vWxY",
  nativeRef: "r1",
  global: 0,
  live: 1,
  updatedAt: Date.UTC(2026, 0, 3),
  machineLabel: "leo-work",
});

describe("agent list app (agy S6)", () => {
  it.each([
    ["claude-code", "Claude Code"],
    ["codex", "Codex"],
    ["opencode", "OpenCode"],
    ["cyberstrike", "CyberStrike"],
    ["pi", "pi"],
    ["omp", "oh-my-pi"],
    ["hermes", "Hermes"],
    ["openclaw", "OpenClaw"],
    ["antigravity", "Antigravity"],
    ["freehand", "FreeHand"],
    ["t3code", "T3 Code"],
  ])("a %s agent lists its app as %s", (kind, product) => {
    const d = agentDto(row(kind), true);
    expect(d).toMatchObject({ kind, product });
    expect(BusAgentSchema.parse(d)).toEqual(d);
  });

  it("every kind the protocol names has an app", () => {
    for (const k of AGENT_KINDS)
      expect(agentDto(row(k), true).product, k).toEqual(expect.any(String));
  });

  it("a kind the server doesn't know has no app, and its row still lists", () => {
    const d = agentDto(row("kiro"), true);
    expect(d).not.toHaveProperty("product");
    expect(d.kind).toBe("kiro");
    expect(validAgents([d])).toEqual([d]);
  });

  it("carries startedAt from sessionStartedAt, falling back to updatedAt (#3143)", () => {
    const started = Date.UTC(2026, 0, 2, 8, 10);
    const withStart = agentDto(
      { ...row("claude-code"), sessionStartedAt: started },
      true,
    );
    expect(withStart.startedAt).toBe(new Date(started).toISOString());
    expect(BusAgentSchema.parse(withStart)).toEqual(withStart);

    const legacy = agentDto(
      { ...row("claude-code"), sessionStartedAt: 0 },
      true,
    );
    expect(legacy.startedAt).toBe(
      new Date(row("claude-code").updatedAt).toISOString(),
    );
  });

  it("carries roleAutoName only when the held role has auto_name = 1 (#3479)", () => {
    const autoRole = agentDto(
      {
        ...row("codex"),
        roleName: "Cedar Exit",
        roleId: "BrA1nPqRsTu4vWxY",
        roleAutoName: 1,
      },
      true,
    );
    expect(autoRole.roleAutoName).toBe(true);
    expect(BusAgentSchema.parse(autoRole)).toEqual(autoRole);

    const explicitRole = agentDto(
      {
        ...row("codex"),
        roleName: "Manager",
        roleId: "BrA1nPqRsTu4vWxY",
        roleAutoName: 0,
      },
      true,
    );
    expect(explicitRole).not.toHaveProperty("roleAutoName");
    expect(BusAgentSchema.parse(explicitRole)).toEqual(explicitRole);

    const noRole = agentDto({ ...row("codex"), roleAutoName: 1 }, true);
    expect(noRole).not.toHaveProperty("roleAutoName");
    expect(BusAgentSchema.parse(noRole)).toEqual(noRole);
  });

  it("strips unexpected fields from agent DTOs in validAgents", () => {
    const d = agentDto(row("claude-code"), true);
    const withExtra = { ...d, unexpectedField: "should-not-leak" } as BusAgent;
    const out = validAgents([withExtra]);
    expect(out).toEqual([d]);
    expect("unexpectedField" in (out[0] ?? {})).toBe(false);
  });
});

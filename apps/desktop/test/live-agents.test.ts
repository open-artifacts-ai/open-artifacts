import { describe, expect, it } from "vitest";
import {
  EMPTY_LIVE_AGENTS,
  MAX_POPOVER_AGENTS,
  parseLiveAgentSummaries,
  parseLiveAgentsRoster,
  sameLiveAgentsSnapshot,
} from "../src/live-agents.ts";

describe("live-agents snapshot parser & sorter (#5236)", () => {
  it("returns empty snapshot when roster is missing, malformed, or not live", () => {
    expect(parseLiveAgentsRoster(null)).toEqual(EMPTY_LIVE_AGENTS);
    expect(parseLiveAgentsRoster({})).toEqual(EMPTY_LIVE_AGENTS);
    expect(
      parseLiveAgentsRoster({ live: false, agents: [{ state: "live" }] }),
    ).toEqual(EMPTY_LIVE_AGENTS);
    expect(parseLiveAgentsRoster({ live: true, agents: "bad" })).toEqual(
      EMPTY_LIVE_AGENTS,
    );
  });

  it("filters non-live rows, deduplicates by id/fallback key, maps product labels, and sorts working-first", () => {
    const snapshot = parseLiveAgentsRoster({
      live: true,
      agents: [
        {
          id: "a1",
          name: "Runtime",
          kind: "codex",
          namespace: "open-artifacts",
          state: "live",
          status: "idle",
        },
        {
          id: "a1",
          name: "Runtime Dup",
          kind: "codex",
          namespace: "open-artifacts",
          state: "live",
          status: "working",
        },
        {
          id: "a2",
          name: "Away Bot",
          kind: "claude-code",
          state: "away",
          status: "idle",
        },
        {
          id: "a3",
          name: "Queued Bot",
          kind: "claude-code",
          state: "queued",
          status: "idle",
        },
        {
          id: "a4",
          name: "Manager",
          kind: "claude-code",
          namespace: "open-artifacts",
          state: "live",
          status: "working",
        },
        {
          id: "a5",
          name: "Design",
          kind: "antigravity",
          product: "Antigravity",
          namespace: "open-artifacts",
          state: "live",
          status: "working",
        },
        {
          id: "a6",
          name: "Product\u0000\n",
          kind: "custom-tool",
          namespace: "open-artifacts",
          state: "live",
        },
        {
          name: "Fallback",
          kind: "gemini-cli",
          namespace: "ns",
          state: "live",
          status: "idle",
        },
        {
          name: "Fallback",
          kind: "gemini-cli",
          namespace: "ns",
          state: "live",
          status: "idle",
        },
      ],
    });

    expect(snapshot.count).toBe(5);
    expect(snapshot.agents).toEqual([
      {
        id: "a5",
        name: "Design",
        product: "Antigravity",
        namespace: "open-artifacts",
        state: "working",
      },
      {
        id: "a4",
        name: "Manager",
        product: "Claude Code",
        namespace: "open-artifacts",
        state: "working",
      },
      {
        id: "fb:ns:Fallback:gemini-cli",
        name: "Fallback",
        product: "Gemini CLI",
        namespace: "ns",
        state: "idle",
      },
      {
        id: "a6",
        name: "Product",
        product: "custom-tool",
        namespace: "open-artifacts",
        state: "idle",
      },
      {
        id: "a1",
        name: "Runtime",
        product: "Codex",
        namespace: "open-artifacts",
        state: "idle",
      },
    ]);
    // Fallback IDs contain no control chars and round-trip cleanly across IPC.
    expect(parseLiveAgentSummaries(snapshot.agents)).toEqual(snapshot.agents);
  });

  it("produces printable, collision-free fallback IDs for long names/namespaces and round-trips through IPC", () => {
    const ns = "very-long-namespace-".repeat(6);
    const snapshot = parseLiveAgentsRoster({
      live: true,
      agents: [
        {
          name: "Agent Alpha",
          namespace: ns,
          kind: "claude-code",
          state: "live",
          status: "working",
        },
        {
          name: "Agent Beta",
          namespace: ns,
          kind: "claude-code",
          state: "live",
          status: "idle",
        },
      ],
    });
    expect(snapshot.count).toBe(2);
    expect(snapshot.agents).toHaveLength(2);
    for (const agent of snapshot.agents) {
      expect(agent.id).not.toMatch(/\p{Cc}/u);
      expect(agent.id.length).toBeLessThanOrEqual(128);
    }
    expect(snapshot.agents[0]?.id).not.toBe(snapshot.agents[1]?.id);
    expect(parseLiveAgentSummaries(snapshot.agents)).toEqual(snapshot.agents);
  });

  it("caps returned agent rows at 5 while keeping exact deduplicated total count", () => {
    const agents = Array.from({ length: 12 }, (_, idx) => ({
      id: `id-${idx + 1}`,
      name: `Agent ${String(idx + 1).padStart(2, "0")}`,
      kind: idx % 2 === 0 ? "claude-code" : "codex",
      namespace: "open-artifacts",
      state: "live",
      status: idx === 11 ? "working" : "idle",
    }));

    const snapshot = parseLiveAgentsRoster({ live: true, agents });
    expect(snapshot.count).toBe(12);
    expect(snapshot.agents).toHaveLength(MAX_POPOVER_AGENTS);
    expect(snapshot.agents[0]?.name).toBe("Agent 12");
    expect(snapshot.agents[0]?.state).toBe("working");
  });

  it("sanitizes IPC liveAgents payloads and clamps length", () => {
    const parsed = parseLiveAgentSummaries([
      { id: "", name: "", product: "Codex", state: "working" },
      {
        id: "x1",
        name: `  ${"A".repeat(120)}  `,
        product: "Claude Code\t",
        namespace: "open-artifacts",
        state: "bogus",
      },
      { id: "x1", name: "Duplicate", product: "Codex", state: "working" },
      { id: "x2", name: "Alpha", product: "Antigravity", state: "working" },
      { id: "x3", name: "Beta", product: "Codex", state: "idle" },
      { id: "x4", name: "Gamma", product: "Codex", state: "idle" },
      { id: "x5", name: "Delta", product: "Codex", state: "idle" },
      { id: "x6", name: "Epsilon", product: "Codex", state: "idle" },
    ]);

    expect(parsed).toHaveLength(MAX_POPOVER_AGENTS);
    expect(parsed[0]).toEqual({
      id: "x2",
      name: "Alpha",
      product: "Antigravity",
      state: "working",
    });
    expect(
      parsed.some(
        (item) =>
          item.id === "x1" && item.name.length === 80 && item.state === "idle",
      ),
    ).toBe(true);
  });

  it("detects changes accurately in sameLiveAgentsSnapshot", () => {
    const a = {
      count: 2,
      agents: [
        {
          id: "1",
          name: "Design",
          product: "Antigravity",
          state: "idle" as const,
        },
        {
          id: "2",
          name: "Manager",
          product: "Claude Code",
          state: "idle" as const,
        },
      ],
    };
    const same = {
      count: 2,
      agents: [
        {
          id: "1",
          name: "Design",
          product: "Antigravity",
          state: "idle" as const,
        },
        {
          id: "2",
          name: "Manager",
          product: "Claude Code",
          state: "idle" as const,
        },
      ],
    };
    const flipped = {
      count: 2,
      agents: [
        {
          id: "1",
          name: "Design",
          product: "Antigravity",
          state: "working" as const,
        },
        {
          id: "2",
          name: "Manager",
          product: "Claude Code",
          state: "idle" as const,
        },
      ],
    };
    const recounted = { ...a, count: 3 };

    expect(sameLiveAgentsSnapshot(a, same)).toBe(true);
    expect(sameLiveAgentsSnapshot(a, flipped)).toBe(false);
    expect(sameLiveAgentsSnapshot(a, recounted)).toBe(false);
  });
});

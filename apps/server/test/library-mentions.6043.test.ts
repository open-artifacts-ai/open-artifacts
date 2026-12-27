// #6043: unit tests for Library composer outbound @mention parsing & resolution.
import type { BusAgent, BusRole } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  extractLibraryMentionSites,
  isAutoNamedBusAgent,
  isEligibleNamedLiveAgent,
  resolveLibraryMentions,
  resolveRoleNamespaceForDirectTarget,
} from "../src/ai/library-mentions.js";
import { ApiError } from "../src/http/errors.js";

const now = new Date().toISOString();

function makeRole(overrides: Partial<BusRole> & { name: string }): BusRole {
  return {
    id: `role-${overrides.name.toLowerCase()}`,
    namespace: "project",
    agentId: `agent-${overrides.name.toLowerCase()}`,
    holderName: overrides.name,
    vacant: false,
    lastHolderName: null,
    freedAt: null,
    setAt: now,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<BusAgent> & { name: string }): BusAgent {
  return {
    id: `agent-${overrides.name.toLowerCase()}`,
    namespace: "project",
    kind: "opencode",
    machineId: "mach-1",
    machineLabel: "MacBook",
    global: false,
    state: "live",
    running: true,
    since: null,
    startedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("extractLibraryMentionSites (#6043)", () => {
  it("extracts explicit @mentions with punctuation and delimiters", () => {
    expect(
      extractLibraryMentionSites("@Product check this").map((s) =>
        s.kind === "quoted" ? s.name : s.token,
      ),
    ).toEqual(["Product"]);
    expect(
      extractLibraryMentionSites("Hey @product, (@Design) and @Manager!").map(
        (s) => (s.kind === "quoted" ? s.name : s.token),
      ),
    ).toEqual(["product", "Design", "Manager"]);
    expect(
      extractLibraryMentionSites("Ping @Runtime. Also @v1.2.").map((s) =>
        s.kind === "quoted" ? s.name : s.token,
      ),
    ).toEqual(["Runtime", "v1.2"]);
  });

  it("extracts quoted multi-word mentions", () => {
    expect(
      extractLibraryMentionSites('@"OA Design" check the spacing').map((s) =>
        s.kind === "quoted" ? s.name : s.token,
      ),
    ).toEqual(["OA Design"]);
    expect(
      extractLibraryMentionSites("Ask @'Release Lead' about 0.684").map((s) =>
        s.kind === "quoted" ? s.name : s.token,
      ),
    ).toEqual(["Release Lead"]);
  });

  it("ignores emails, @Assistant, npm scoped packages, and code spans/blocks", () => {
    expect(
      extractLibraryMentionSites(
        "Email me@example.com or a.b+c@sub.domain.co.uk about logo@2x.png",
      ),
    ).toEqual([]);
    expect(
      extractLibraryMentionSites("@Assistant summarize my latest notes"),
    ).toEqual([]);
    expect(
      extractLibraryMentionSites('Hey @assistant, or @"Assistant", help out'),
    ).toEqual([]);
    expect(
      extractLibraryMentionSites(
        "Where is @oa/shared and @cloudflare/workers-types used?",
      ),
    ).toEqual([]);
    expect(
      extractLibraryMentionSites(
        "Use `@Product` inline or:\n```\n@Design\n@Manager\n```",
      ),
    ).toEqual([]);
    expect(extractLibraryMentionSites("Ignore @@Product and @-bad")).toEqual(
      [],
    );
  });

  it("extracts real @mentions alongside emails and @Assistant", () => {
    expect(
      extractLibraryMentionSites(
        "Hey @Assistant, forward leo@example.com to @Product please",
      ).map((s) => (s.kind === "quoted" ? s.name : s.token)),
    ).toEqual(["Product"]);
  });
});

describe("isAutoNamedBusAgent / isEligibleNamedLiveAgent (#6043)", () => {
  it("flags unnamed and harness-default handles as auto-named", () => {
    expect(
      isAutoNamedBusAgent(
        makeAgent({ name: "Design", kind: "opencode", unnamed: true }),
      ),
    ).toBe(true);
    expect(
      isAutoNamedBusAgent(makeAgent({ name: "agy-2", kind: "antigravity" })),
    ).toBe(true);
    expect(
      isAutoNamedBusAgent(makeAgent({ name: "agy-7", kind: "antigravity" })),
    ).toBe(true);
    expect(
      isAutoNamedBusAgent(makeAgent({ name: "agent", kind: "opencode" })),
    ).toBe(true);
    expect(
      isAutoNamedBusAgent(makeAgent({ name: "agent-2", kind: "claude-code" })),
    ).toBe(true);
    expect(isAutoNamedBusAgent(makeAgent({ name: "pi-2", kind: "pi" }))).toBe(
      true,
    );
    expect(
      isAutoNamedBusAgent(makeAgent({ name: "codex-3", kind: "codex" })),
    ).toBe(true);
    expect(
      isAutoNamedBusAgent(makeAgent({ name: "claude-1", kind: "claude-code" })),
    ).toBe(true);
  });

  it("accepts explicitly named live agents and rejects offline/hidden/auto-named ones", () => {
    expect(
      isEligibleNamedLiveAgent(makeAgent({ name: "SpecWriter", kind: "pi" })),
    ).toBe(true);
    expect(
      isEligibleNamedLiveAgent(
        makeAgent({ name: "SpecWriter", state: "away" }),
      ),
    ).toBe(false);
    expect(
      isEligibleNamedLiveAgent(
        makeAgent({ name: "SpecWriter", state: "queued" }),
      ),
    ).toBe(false);
    expect(
      isEligibleNamedLiveAgent(
        makeAgent({ name: "SpecWriter", unnamed: true }),
      ),
    ).toBe(false);
    expect(
      isEligibleNamedLiveAgent(
        makeAgent({ name: "SpecWriter", handedOver: true }),
      ),
    ).toBe(false);
    expect(
      isEligibleNamedLiveAgent(
        makeAgent({ name: "SpecWriter", pendingRole: "Product" }),
      ),
    ).toBe(false);
    expect(
      isEligibleNamedLiveAgent(
        makeAgent({ name: "SpecWriter", privateSessionName: true }),
      ),
    ).toBe(false);
  });
});

describe("resolveLibraryMentions (#6043)", () => {
  it("resolves explicit roles case-insensitively and enforces Role-wins-on-collision", () => {
    const view = {
      live: true,
      roles: [
        makeRole({
          name: "Runtime",
          namespace: "ns-role",
          agentId: "role-holder-1",
        }),
      ],
      agents: [
        makeAgent({
          id: "role-holder-1",
          name: "Runtime",
          namespace: "ns-role",
          role: "Runtime",
        }),
        makeAgent({
          id: "shadow-agent-2",
          name: "Runtime",
          namespace: "ns-other",
        }),
      ],
    };
    const targets = resolveLibraryMentions(
      extractLibraryMentionSites("@runtime check latency"),
      view,
    );
    expect(targets).toEqual([
      {
        kind: "role",
        name: "Runtime",
        namespace: "ns-role",
        agentId: "role-holder-1",
      },
    ]);
  });

  it("never falls through to a shadowed agent when the colliding Role is vacant or offline", () => {
    const vacantView = {
      live: true,
      roles: [
        makeRole({
          name: "Runtime",
          namespace: "ns-role",
          agentId: null,
          holderName: null,
          vacant: true,
        }),
      ],
      agents: [
        makeAgent({
          id: "shadow-agent-2",
          name: "Runtime",
          namespace: "ns-other",
        }),
      ],
    };
    expect(() =>
      resolveLibraryMentions(
        extractLibraryMentionSites("@Runtime check logs"),
        vacantView,
      ),
    ).toThrowError(ApiError);
    try {
      resolveLibraryMentions(
        extractLibraryMentionSites("@Runtime check logs"),
        vacantView,
      );
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe("conflict");
      expect((err as ApiError).message).toContain("@Runtime");
      expect((err as ApiError).message).toContain("no active agent");
    }
  });

  it("resolves unquoted and quoted multi-word role/agent names", () => {
    const view = {
      live: true,
      roles: [
        makeRole({
          name: "OA Design",
          namespace: "project",
          agentId: "design-1",
        }),
      ],
      agents: [
        makeAgent({
          id: "triage-1",
          name: "Bug Triage",
          namespace: "project",
        }),
      ],
    };
    expect(
      resolveLibraryMentions(
        extractLibraryMentionSites("@OA Design and @Bug Triage please check"),
        view,
      ),
    ).toEqual([
      {
        kind: "role",
        name: "OA Design",
        namespace: "project",
        agentId: "design-1",
      },
      {
        kind: "agent",
        name: "Bug Triage",
        namespace: "project",
        agentId: "triage-1",
      },
    ]);
  });

  it("deduplicates repeated mentions and dual roles held by the same agent", () => {
    const view = {
      live: true,
      roles: [
        makeRole({
          name: "Product",
          namespace: "project",
          agentId: "shared-1",
        }),
        makeRole({
          name: "Manager",
          namespace: "project",
          agentId: "shared-1",
        }),
      ],
      agents: [],
    };
    expect(
      resolveLibraryMentions(
        extractLibraryMentionSites("@Product @product and @Manager check"),
        view,
      ),
    ).toEqual([
      {
        kind: "role",
        name: "Product",
        namespace: "project",
        agentId: "shared-1",
      },
    ]);
  });

  it("rejects auto-named handles, offline agents, unknown names, ambiguity, and hub outage", () => {
    const view = {
      live: true,
      roles: [
        makeRole({ name: "DupRole", namespace: "ns-a", agentId: "a1" }),
        makeRole({ name: "DupRole", namespace: "ns-b", agentId: "a2" }),
      ],
      agents: [
        makeAgent({
          id: "auto-1",
          name: "agy-2",
          kind: "antigravity",
          unnamed: true,
        }),
        makeAgent({
          id: "off-1",
          name: "OfflineWorker",
          state: "away",
        }),
        makeAgent({ id: "dup-1", name: "DupAgent", namespace: "ns-a" }),
        makeAgent({ id: "dup-2", name: "DupAgent", namespace: "ns-b" }),
      ],
    };

    expect(() =>
      resolveLibraryMentions(extractLibraryMentionSites("@agy-2 hi"), view),
    ).toThrow(/isn't a named agent or role/);

    expect(() =>
      resolveLibraryMentions(
        extractLibraryMentionSites("@OfflineWorker hi"),
        view,
      ),
    ).toThrow(/is offline right now/);

    expect(() =>
      resolveLibraryMentions(extractLibraryMentionSites("@Prodct hi"), view),
    ).toThrow(/No agent or role named @Prodct/);

    expect(() =>
      resolveLibraryMentions(extractLibraryMentionSites("@DupRole hi"), view),
    ).toThrow(/Multiple roles are named @DupRole/);

    expect(() =>
      resolveLibraryMentions(extractLibraryMentionSites("@DupAgent hi"), view),
    ).toThrow(/Multiple live agents are named @DupAgent/);

    expect(() =>
      resolveLibraryMentions(extractLibraryMentionSites("@Product hi"), {
        live: false,
        agents: [],
        roles: [],
      }),
    ).toThrow(/Couldn't reach your agents right now/);
  });

  it("enforces max 5 unique targets per message", () => {
    const roles = ["One", "Two", "Three", "Four", "Five", "Six"].map((name) =>
      makeRole({ name, namespace: "project", agentId: `id-${name}` }),
    );
    expect(() =>
      resolveLibraryMentions(
        extractLibraryMentionSites("@One @Two @Three @Four @Five @Six ping"),
        { live: true, roles, agents: [] },
      ),
    ).toThrow(/up to 5 agents/);
  });

  it("enriches direct Reply-to target with unique explicit role namespace", () => {
    const view = {
      live: true,
      roles: [makeRole({ name: "Runtime", namespace: "ns-role" })],
    };
    expect(
      resolveRoleNamespaceForDirectTarget({ name: "runtime" }, view),
    ).toEqual({ name: "Runtime", namespace: "ns-role" });
    expect(
      resolveRoleNamespaceForDirectTarget(
        { name: "Runtime", namespace: "ns-explicit" },
        view,
      ),
    ).toEqual({ name: "Runtime", namespace: "ns-explicit" });
  });
});

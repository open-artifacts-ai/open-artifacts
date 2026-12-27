// #6043: unit tests for shared Library composer @mention parsing & resolution
// (covering Blockers 1 & 2 from Codex R1 review).
import {
  type BusAgent,
  type BusRole,
  isAutoNamedLibraryAgent,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  extractLibraryMentionSites,
  isAutoNamedBusAgent,
  isEligibleNamedLiveAgent,
  resolveExplicitLibraryTargets,
  resolveLibraryMentions,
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
  it("extracts explicit @mentions with punctuation, parens, quotes, CJK punctuation, and Unicode names", () => {
    expect(
      extractLibraryMentionSites("@Product check this").map((s) => s.name),
    ).toEqual(["Product"]);
    expect(
      extractLibraryMentionSites("Hey @product, (@Design) and @Manager!").map(
        (s) => s.name,
      ),
    ).toEqual(["product", "Design", "Manager"]);
    expect(
      extractLibraryMentionSites("Ping @Runtime. Also @v1.2.").map(
        (s) => s.name,
      ),
    ).toEqual(["Runtime", "v1.2"]);
    expect(
      extractLibraryMentionSites("Ask '@Product' or \"@Design\" now").map(
        (s) => s.name,
      ),
    ).toEqual(["Product", "Design"]);
    expect(
      extractLibraryMentionSites(
        "确认 @Product，以及 @Design。谢谢 @Café 和 @日本語！",
      ).map((s) => s.name),
    ).toEqual(["Product", "Design", "Café", "日本語"]);
  });

  it("extracts quoted multi-word mentions", () => {
    expect(
      extractLibraryMentionSites('@"OA Design" check the spacing').map(
        (s) => s.name,
      ),
    ).toEqual(["OA Design"]);
    expect(
      extractLibraryMentionSites("Ask @'Release Lead' about 0.684").map(
        (s) => s.name,
      ),
    ).toEqual(["Release Lead"]);
    expect(
      extractLibraryMentionSites('(@"Design") please check').map((s) => s.name),
    ).toEqual(["Design"]);
  });

  it("ignores emails, @Assistant, npm scoped packages, tilde/unclosed fences, and multi-backtick inline code", () => {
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
        "Use `@Product` or ``@Design with `backtick` `` inline or:\n```\n@Design\n@Manager\n```",
      ),
    ).toEqual([]);
    expect(
      extractLibraryMentionSites("Tilde fence:\n~~~\n@Product\n@Design\n~~~\n"),
    ).toEqual([]);
    expect(
      extractLibraryMentionSites(
        "Unclosed backtick fence:\n```ts\n@Product\n@Design",
      ),
    ).toEqual([]);
    expect(
      extractLibraryMentionSites(
        "Unclosed tilde fence:\n~~~\n@Product\n@Design",
      ),
    ).toEqual([]);
    expect(extractLibraryMentionSites("Ignore @@Product and @-bad")).toEqual(
      [],
    );
  });

  it("extracts real @mentions alongside emails, code fences, and @Assistant", () => {
    expect(
      extractLibraryMentionSites(
        "Hey @Assistant, forward leo@example.com (`@Design`) to @Product please",
      ).map((s) => s.name),
    ).toEqual(["Product"]);
  });
});

describe("isAutoNamedBusAgent / isAutoNamedLibraryAgent parity (#6043)", () => {
  it("flags unnamed and harness-default handles identically on server and shared client filter", () => {
    const cases: Pick<BusAgent, "name" | "kind" | "unnamed">[] = [
      { name: "Design", kind: "opencode", unnamed: true },
      { name: "agy-2", kind: "antigravity" },
      { name: "agy-7", kind: "antigravity" },
      { name: "agent", kind: "opencode" },
      { name: "agent-2", kind: "claude-code" },
      { name: "pi-2", kind: "pi" },
      { name: "codex-3", kind: "codex" },
      { name: "claude-1", kind: "claude-code" },
      { name: "claude-2", kind: "opencode" },
    ];
    for (const c of cases) {
      expect(isAutoNamedBusAgent(c), c.name).toBe(true);
      expect(isAutoNamedLibraryAgent(c), c.name).toBe(true);
    }
    expect(isAutoNamedLibraryAgent({ name: "SpecWriter", kind: "pi" })).toBe(
      false,
    );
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

describe("resolveLibraryMentions & resolveExplicitLibraryTargets (#6043)", () => {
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

  it("resolveExplicitLibraryTargets respects exclusions, rejects unknown body mentions, and enforces strict eligibility even with namespace", () => {
    const view = {
      live: true,
      roles: [
        makeRole({ name: "Product", namespace: "ns-a", agentId: "prod-1" }),
        makeRole({ name: "Design", namespace: "ns-a", agentId: "des-1" }),
        makeRole({ name: "Manager", namespace: "ns-a", agentId: "mgr-1" }),
        makeRole({
          name: "VacantRole",
          namespace: "ns-a",
          agentId: null,
          holderName: null,
          vacant: true,
        }),
      ],
      agents: [
        makeAgent({
          id: "auto-claude",
          name: "claude-2",
          kind: "claude-code",
          namespace: "ns-a",
        }),
        makeAgent({
          id: "handed-1",
          name: "OldWorker",
          namespace: "ns-a",
          handedOver: true,
        }),
      ],
    };

    // Unticking Design from "@Product @Design @Manager" routes ONLY to Product + Manager.
    expect(
      resolveExplicitLibraryTargets(
        [
          { name: "Product", namespace: "ns-a" },
          { name: "Manager", namespace: "ns-a" },
        ],
        view,
        "@Product @Design @Manager check release",
      ),
    ).toEqual([
      { kind: "role", name: "Product", namespace: "ns-a", agentId: "prod-1" },
      { kind: "role", name: "Manager", namespace: "ns-a", agentId: "mgr-1" },
    ]);

    // Unknown @Typo in the body still fails closed even when explicit targets are supplied.
    expect(() =>
      resolveExplicitLibraryTargets(
        [{ name: "Product", namespace: "ns-a" }],
        view,
        "@Product @Typo check release",
      ),
    ).toThrow(/No agent or role named @Typo/);

    // Auto-named handle rejected EVEN when namespace is explicitly provided.
    expect(() =>
      resolveExplicitLibraryTargets(
        [{ name: "claude-2", namespace: "ns-a" }],
        view,
      ),
    ).toThrow(/isn't a named agent or role/);

    // Vacant role and handed-over agent rejected EVEN with namespace.
    expect(() =>
      resolveExplicitLibraryTargets(
        [{ name: "VacantRole", namespace: "ns-a" }],
        view,
      ),
    ).toThrow(/no active agent/);
    expect(() =>
      resolveExplicitLibraryTargets(
        [{ name: "OldWorker", namespace: "ns-a" }],
        view,
      ),
    ).toThrow(/No agent or role named @OldWorker/);

    // Hub outage fails closed (no raw fallback).
    expect(() =>
      resolveExplicitLibraryTargets([{ name: "Product", namespace: "ns-a" }], {
        live: false,
        roles: [],
        agents: [],
      }),
    ).toThrow(/Couldn't reach your agents right now/);
  });
});

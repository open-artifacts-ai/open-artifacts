import { describe, expect, it } from "vitest";
import {
  betaCatalogEntry,
  DEFAULT_RUNTIME_FLAGS,
  EarlyAccessPatchSchema,
  earlyAccessFlagKeys,
  flagRequires,
  GA_RUNTIME_FLAGS,
  isRuntimeFlagKey,
  parseFlagOverrides,
  RUNTIME_FLAG_CATALOG,
  RUNTIME_FLAGS,
  type RuntimeFlagKey,
  RuntimeFlagsSchema,
  runtimeFlagTier,
} from "../src/flags.js";

describe("runtime flag registry (#3947)", () => {
  it("names every runtime flag, compiles GA flags on and every other flag off", () => {
    expect(RUNTIME_FLAGS).toEqual([
      "docs.enabled",
      "design.enabled",
      "design.html_artboards",
      "slides.manual_edit",
      "comments.permalinks",
      "comments.freehand_drawings",
      "agents.consolidated_view",
      "auth.readonly_tokens",
      "auth.scoped_pats",
      "auth.dafny_policy",
      "artifacts.streams",
      "artifacts.slug_urls",
      "artifacts.esigning",
      "asks.system",
      "inbox.slide_over_tray",
      "artifacts.agent_actions",
      "artifacts.viewer_presence",
      "memory.semantic_recall",
      "analytics.mcp_tracking",
      "desktop.app",
      "desktop.local_sync",
      "library.pins",
      "sharing.cross_instance",
      "artifacts.relink_agent",
      "docs.images",
      "docs.unify_markdown",
      "onboarding.inspiration_v1",
      "artifacts.react_runtime",
      "mobile.apns_push",
      "mobile.native_comments",
      "mobile.native_triage",
      "viewer.permission_requests",
      "app.command_palette",
      "dashboard.auto_reload",
      "dashboard.sticky_top_bar",
      "auth.v10_screens",
      "billing.referral_invites",
      "billing.grandfathered_pricing",
      "folders.project_links",
      "folders.bulk_mcp_move",
      "asks.decision_subscriptions",
      "settings.directory",
      "settings.redesign",
      "agents.hosted_ai",
      "ai.connectors",
      "ai.local_stdio_connectors",
      "ai.ask_resume",
      "ai.workspace_reads",
      "ai.guarded_authoring",
      "ai.tool_search",
      "ai.member_credits",
      "ai.byok",
      "ai.library_thread",
      "ai.assistant_personalization",
      "ai.frontier_models",
      "mcp.instance_config",
      "mcp.unified_memory",
      "onboarding.context_bootstrap",
      "onboarding.desktop_first",
      "onboarding.wizard_v1",
      "search.semantic_library",
      "capture.email",
      "capture.url",
      "capture.meetings",
      "capture.chrome_extension",
      "knowledge.graph",
      "admin.support_access",
    ]);
    expect(Object.keys(DEFAULT_RUNTIME_FLAGS).sort()).toEqual(
      [...RUNTIME_FLAGS].sort(),
    );
    expect([...GA_RUNTIME_FLAGS].sort()).toEqual([]);
    const ga = new Set<string>(GA_RUNTIME_FLAGS);
    for (const key of RUNTIME_FLAGS)
      expect(DEFAULT_RUNTIME_FLAGS[key], key).toBe(ga.has(key));
  });

  it("keeps the Inbox tray off on older servers and out of Early Access", () => {
    const key = "inbox.slide_over_tray";
    const { [key]: _, ...older } = DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(older)[key]).toBe(false);
    expect(runtimeFlagTier(key)).toBe("internal");
    expect(parseFlagOverrides(key)[key]).toBe(true);
  });

  it("keeps comments.freehand_drawings off by default, on older servers, and out of Early Access (#1468)", () => {
    const key = "comments.freehand_drawings";
    expect(DEFAULT_RUNTIME_FLAGS[key]).toBe(false);
    const { [key]: _, ...older } = DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(older)[key]).toBe(false);
    expect(runtimeFlagTier(key)).toBe("internal");
    expect(parseFlagOverrides(key)[key]).toBe(true);
    expect(parseFlagOverrides(`${key}=false`)[key]).toBe(false);
  });

  it("keeps mcp.unified_memory off by default, on older servers, and out of Early Access (#6135)", () => {
    const key = "mcp.unified_memory";
    expect(DEFAULT_RUNTIME_FLAGS[key]).toBe(false);
    const { [key]: _, ...older } = DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(older)[key]).toBe(false);
    expect(runtimeFlagTier(key)).toBe("internal");
    expect(parseFlagOverrides(key)[key]).toBe(true);
    expect(parseFlagOverrides(`${key}=false`)[key]).toBe(false);
  });

  it.each([
    "agents.hosted_ai",
    "ai.connectors",
    "ai.local_stdio_connectors",
    "ai.ask_resume",
    "ai.workspace_reads",
    "ai.guarded_authoring",
    "ai.tool_search",
    "ai.member_credits",
    "ai.byok",
    "ai.library_thread",
    "ai.assistant_personalization",
    "ai.frontier_models",
    "onboarding.wizard_v1",
    "admin.support_access",
    "settings.redesign",
    "auth.dafny_policy",
  ] as const)(
    "keeps %s off by default, on older servers, and out of Early Access",
    (key) => {
      expect(DEFAULT_RUNTIME_FLAGS[key]).toBe(false);
      const { [key]: _, ...older } = DEFAULT_RUNTIME_FLAGS;
      expect(RuntimeFlagsSchema.parse(older)[key]).toBe(false);
      expect(runtimeFlagTier(key)).toBe("internal");
      expect(parseFlagOverrides(key)[key]).toBe(true);
      expect(parseFlagOverrides(`${key}=false`)[key]).toBe(false);
    },
  );

  it("keeps every GA flag a kill-switch: FLAG_OVERRIDES=<key>=false parses to off", () => {
    for (const key of GA_RUNTIME_FLAGS) {
      const merged = {
        ...DEFAULT_RUNTIME_FLAGS,
        ...parseFlagOverrides(`${key}=false`),
      };
      expect(merged[key], key).toBe(false);
    }
  });

  it("isRuntimeFlagKey accepts only runtime flag keys", () => {
    expect(isRuntimeFlagKey("design.enabled")).toBe(true);
    expect(isRuntimeFlagKey("folders.enabled")).toBe(false);
    expect(isRuntimeFlagKey("comments.reaction_cards")).toBe(false);
    expect(isRuntimeFlagKey("inbox.search_v2")).toBe(false);
    expect(isRuntimeFlagKey("usage_off")).toBe(false);
    expect(isRuntimeFlagKey("")).toBe(false);
  });

  it("defaults a missing Design key off when reading flags from an older server", () => {
    const { "design.enabled": _design, ...legacy } = DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(legacy)).toEqual(DEFAULT_RUNTIME_FLAGS);
    expect(
      RuntimeFlagsSchema.safeParse({
        ...DEFAULT_RUNTIME_FLAGS,
        "design.enabled": "true",
      }).success,
    ).toBe(false);
  });

  it("RuntimeFlagsSchema parses the full set and never keeps a leaked extra", () => {
    expect(RuntimeFlagsSchema.safeParse(DEFAULT_RUNTIME_FLAGS).success).toBe(
      true,
    );
    // An extra key (a rule, segment or secret) is stripped, never kept.
    const leaked = RuntimeFlagsSchema.parse({
      ...DEFAULT_RUNTIME_FLAGS,
      sdkKey: "qf_sk_leak",
    });
    expect(leaked).toEqual(DEFAULT_RUNTIME_FLAGS);
    expect("sdkKey" in leaked).toBe(false);
    expect(
      RuntimeFlagsSchema.safeParse({
        ...DEFAULT_RUNTIME_FLAGS,
        "agents.consolidated_view": "true",
      }).success,
    ).toBe(false);
    expect(
      RuntimeFlagsSchema.safeParse({
        ...DEFAULT_RUNTIME_FLAGS,
        "slides.manual_edit": "true",
      }).success,
    ).toBe(false);
  });

  it("RuntimeFlagsSchema defaults slides.manual_edit and design.enabled to false when omitted (deploy skew)", () => {
    const {
      "slides.manual_edit": _omittedSlides,
      "asks.system": _omittedSystemAsks,
      "design.enabled": _omittedDesign,
      "artifacts.viewer_presence": _omittedViewerPresence,
      ...olderServerFlags
    } = DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual({
      ...DEFAULT_RUNTIME_FLAGS,
      "slides.manual_edit": false,
      "asks.system": false,
      "design.enabled": false,
    });
  });

  it("RuntimeFlagsSchema defaults slides.manual_edit to false when omitted (deploy skew)", () => {
    const { "slides.manual_edit": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
  });
  it("RuntimeFlagsSchema defaults analytics.mcp_tracking to false when omitted (deploy skew)", () => {
    const { "analytics.mcp_tracking": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
  });
  it("RuntimeFlagsSchema defaults desktop.app to false when omitted (deploy skew)", () => {
    const { "desktop.app": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
  });
  it("RuntimeFlagsSchema defaults desktop.local_sync to false when omitted (deploy skew)", () => {
    const { "desktop.local_sync": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
  });
  it("RuntimeFlagsSchema defaults billing.referral_invites to false when omitted (deploy skew)", () => {
    const { "billing.referral_invites": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
  });
  it("RuntimeFlagsSchema defaults billing.grandfathered_pricing to false when omitted (deploy skew)", () => {
    const { "billing.grandfathered_pricing": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
  });
  it("RuntimeFlagsSchema defaults dashboard.auto_reload to false when omitted (deploy skew)", () => {
    const { "dashboard.auto_reload": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
  });
});

describe("parseFlagOverrides", () => {
  it("is empty on unset, blank and unknown keys", () => {
    expect(parseFlagOverrides(undefined)).toEqual({});
    expect(parseFlagOverrides("")).toEqual({});
    expect(parseFlagOverrides("   ")).toEqual({});
    expect(parseFlagOverrides("bogus, usage_off, spaces")).toEqual({});
  });

  it("turns a bare key on and honours explicit values", () => {
    expect(parseFlagOverrides("design.enabled")).toEqual({
      "design.enabled": true,
    });
    expect(
      parseFlagOverrides("design.enabled=true, analytics.mcp_tracking=false"),
    ).toEqual({
      "design.enabled": true,
      "analytics.mcp_tracking": false,
    });
    expect(
      parseFlagOverrides("design.enabled=0, agents.consolidated_view=on"),
    ).toEqual({
      "design.enabled": false,
      "agents.consolidated_view": true,
    });
    expect(parseFlagOverrides("design.enabled=TRUE, x=off, y=no")).toEqual({
      "design.enabled": true,
    });
  });

  it("drops unknown keys but keeps the known ones, and trims", () => {
    expect(
      parseFlagOverrides(" design.enabled = true , junk , artifacts.streams "),
    ).toEqual({
      "design.enabled": true,
      "artifacts.streams": true,
    });
  });

  it("reads a bare key with an empty value as on", () => {
    expect(parseFlagOverrides("design.enabled=")).toEqual({
      "design.enabled": true,
    });
  });
});

describe("Early Access catalog (#4308)", () => {
  it("places every runtime flag, and nothing else", () => {
    expect(Object.keys(RUNTIME_FLAG_CATALOG).sort()).toEqual(
      [...RUNTIME_FLAGS].sort(),
    );
  });

  it("keeps rollout plumbing, retired and WIP flags internal", () => {
    for (const key of [
      "docs.enabled",
      "memory.semantic_recall",
      "search.semantic_library",
      "capture.email",
      "capture.url",
      "capture.chrome_extension",
      "analytics.mcp_tracking",
      "design.html_artboards",
      "agents.consolidated_view",
      "auth.readonly_tokens",
      "auth.scoped_pats",
      "auth.dafny_policy",
      "artifacts.agent_actions",
      "artifacts.viewer_presence",
    ] as const)
      expect(RUNTIME_FLAG_CATALOG[key].tier, key).toBe("internal");
  });

  it("offers the curated user-facing features as beta", () => {
    expect(earlyAccessFlagKeys()).toEqual([
      "design.enabled",
      "slides.manual_edit",
      "artifacts.streams",
      "artifacts.slug_urls",
      "artifacts.esigning",
    ]);
  });

  it("graduates any GA beta flags out of Early Access", () => {
    for (const key of GA_RUNTIME_FLAGS) {
      expect(runtimeFlagTier(key), key).toBe("ga");
      expect(betaCatalogEntry(key), key).toBeNull();
    }
  });

  it("gives every beta flag a plain title, one sentence and a stage", () => {
    for (const key of RUNTIME_FLAGS) {
      const entry = RUNTIME_FLAG_CATALOG[key];
      if (entry.tier !== "beta") continue;
      expect(entry.title.trim().length, key).toBeGreaterThan(0);
      expect(entry.title.length, key).toBeLessThanOrEqual(40);
      expect(entry.description, key).toMatch(/^[A-Z].*\.$/);
      // One sentence: a single full stop, at the end.
      expect(entry.description.split(". ").length, key).toBe(1);
      expect(["beta", "preview"], key).toContain(entry.stage);
    }
  });

  it("marks ga exactly the flags compiled on", () => {
    for (const key of RUNTIME_FLAGS)
      if (RUNTIME_FLAG_CATALOG[key].tier === "ga")
        expect(DEFAULT_RUNTIME_FLAGS[key], key).toBe(true);
  });

  it("graduates a beta flag out of Early Access once compiled on", () => {
    const key = "slides.manual_edit";
    expect(runtimeFlagTier(key)).toBe("beta");
    const saved = DEFAULT_RUNTIME_FLAGS[key];
    try {
      (DEFAULT_RUNTIME_FLAGS as Record<string, boolean>)[key] = true;
      expect(runtimeFlagTier(key)).toBe("ga");
      expect(betaCatalogEntry(key)).toBeNull();
      expect(earlyAccessFlagKeys()).not.toContain(key);
    } finally {
      (DEFAULT_RUNTIME_FLAGS as Record<string, boolean>)[key] = saved;
    }
  });

  it("has slides.manual_edit require nothing now that Slides is GA", () => {
    expect(flagRequires("slides.manual_edit")).toEqual([]);
  });

  it("only requires existing beta flags, with no cycles", () => {
    for (const key of RUNTIME_FLAGS) {
      for (const parent of flagRequires(key)) {
        expect(isRuntimeFlagKey(parent), `${key} -> ${parent}`).toBe(true);
        expect(RUNTIME_FLAG_CATALOG[parent].tier, `${key} -> ${parent}`).toBe(
          "beta",
        );
      }
    }
    const state = new Map<RuntimeFlagKey, "visiting" | "done">();
    const visit = (key: RuntimeFlagKey, path: RuntimeFlagKey[]) => {
      if (state.get(key) === "done") return;
      if (state.get(key) === "visiting")
        throw new Error(`requires cycle: ${[...path, key].join(" -> ")}`);
      state.set(key, "visiting");
      for (const parent of flagRequires(key)) visit(parent, [...path, key]);
      state.set(key, "done");
    };
    for (const key of RUNTIME_FLAGS) expect(() => visit(key, [])).not.toThrow();
  });

  it("refuses a patch with fields it does not know", () => {
    expect(EarlyAccessPatchSchema.safeParse({ probe: 1 }).success).toBe(false);
    expect(
      EarlyAccessPatchSchema.safeParse({
        autoEnroll: true,
        flags: { "slides.manual_edit": true },
      }).success,
    ).toBe(true);
    expect(
      EarlyAccessPatchSchema.safeParse({
        flags: { "slides.manual_edit": "yes" },
      }).success,
    ).toBe(false);
  });
});

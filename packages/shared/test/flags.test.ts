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
      "slides.enabled",
      "slides.manual_edit",
      "slides.live_present",
      "folders.enabled",
      "comments.ask_cards_v2",
      "comments.permalinks",
      "comments.reaction_cards",
      "agents.consolidated_view",
      "auth.readonly_tokens",
      "bus.send_only",
      "artifacts.pdf_export",
      "artifacts.streams",
      "asks.phase2",
      "artifacts.slug_urls",
      "artifacts.esigning",
      "docs.suggesting_and_ask_bar",
      "inbox.search_v2",
      "asks.system",
      "inbox.slide_over_tray",
      "artifacts.inline_edit",
      "artifacts.agent_actions",
      "artifacts.viewer_presence",
      "library.header_v2",
      "library.dnd_context_menu",
      "memory.enabled",
      "memory.semantic_recall",
      "analytics.mcp_tracking",
      "analytics.onboarding",
      "labs.early_access",
      "desktop.app",
      "desktop.local_sync",
      "library.pins",
      "artifacts.attachments",
      "share.panel_v2",
      "sharing.cross_instance",
      "artifacts.relink_agent",
      "docs.images",
      "onboarding.inspiration_v1",
      "artifacts.react_runtime",
      "mobile.apns_push",
      "mobile.native_comments",
      "mobile.native_triage",
      "mobile.native_actions",
      "viewer.top_nav_v2",
      "app.command_palette",
      "app.stale_tab_reload",
      "billing.referral_invites",
      "folders.project_links",
      "folders.bulk_mcp_move",
      "asks.undo_send",
      "asks.decision_subscriptions",
      "settings.theme_picker",
      "settings.directory",
      "agents.hosted_ai",
      "ai.connectors",
      "ai.ask_resume",
      "ai.workspace_reads",
      "ai.assistant_watches",
      "ai.guarded_authoring",
      "ai.tool_search",
      "mcp.instance_config",
    ]);
    expect(Object.keys(DEFAULT_RUNTIME_FLAGS).sort()).toEqual(
      [...RUNTIME_FLAGS].sort(),
    );
    expect([...GA_RUNTIME_FLAGS].sort()).toEqual(
      [
        "artifacts.pdf_export",
        "asks.phase2",
        "comments.ask_cards_v2",
        "docs.suggesting_and_ask_bar",
        "folders.enabled",
        "inbox.search_v2",
        "library.dnd_context_menu",
        "library.header_v2",
      ].sort(),
    );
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

  it.each([
    "agents.hosted_ai",
    "ai.connectors",
    "ai.ask_resume",
    "ai.workspace_reads",
    "ai.assistant_watches",
    "ai.guarded_authoring",
    "ai.tool_search",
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
    expect(isRuntimeFlagKey("folders.enabled")).toBe(true);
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
        "folders.enabled": "true",
      }).success,
    ).toBe(false);
    expect(
      RuntimeFlagsSchema.safeParse({
        ...DEFAULT_RUNTIME_FLAGS,
        "slides.enabled": "true",
      }).success,
    ).toBe(false);
  });

  it("RuntimeFlagsSchema defaults slides.enabled, inbox.search_v2, and artifacts.inline_edit to false when omitted (deploy skew)", () => {
    const {
      "slides.enabled": _omittedSlides,
      "inbox.search_v2": _omittedInbox,
      "asks.system": _omittedSystemAsks,
      "artifacts.inline_edit": _omittedInlineEdit,
      "artifacts.viewer_presence": _omittedViewerPresence,
      ...olderServerFlags
    } = DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual({
      ...DEFAULT_RUNTIME_FLAGS,
      "slides.enabled": false,
      "inbox.search_v2": false,
      "asks.system": false,
      "artifacts.inline_edit": false,
    });
  });

  it("RuntimeFlagsSchema defaults docs.suggesting_and_ask_bar to false when omitted (deploy skew)", () => {
    const { "docs.suggesting_and_ask_bar": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    // An older server without the key lacks the feature: off, even for a GA flag.
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual({
      ...DEFAULT_RUNTIME_FLAGS,
      "docs.suggesting_and_ask_bar": false,
    });
  });
  it("RuntimeFlagsSchema defaults library.header_v2 to false when omitted (deploy skew)", () => {
    const { "library.header_v2": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    // An older server without the key lacks the feature: off, even for a GA flag.
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual({
      ...DEFAULT_RUNTIME_FLAGS,
      "library.header_v2": false,
    });
  });
  it("RuntimeFlagsSchema defaults library.dnd_context_menu to false when omitted (deploy skew)", () => {
    const { "library.dnd_context_menu": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual({
      ...DEFAULT_RUNTIME_FLAGS,
      "library.dnd_context_menu": false,
    });
  });
  it("RuntimeFlagsSchema defaults memory.enabled to false when omitted (deploy skew)", () => {
    const { "memory.enabled": _omitted, ...olderServerFlags } =
      DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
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
  it("RuntimeFlagsSchema defaults viewer.top_nav_v2 to false when omitted (deploy skew)", () => {
    const { "viewer.top_nav_v2": _omitted, ...olderServerFlags } =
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
    expect(parseFlagOverrides("folders.enabled")).toEqual({
      "folders.enabled": true,
    });
    expect(
      parseFlagOverrides("folders.enabled=true, analytics.mcp_tracking=false"),
    ).toEqual({
      "folders.enabled": true,
      "analytics.mcp_tracking": false,
    });
    expect(
      parseFlagOverrides("folders.enabled=0, agents.consolidated_view=on"),
    ).toEqual({
      "folders.enabled": false,
      "agents.consolidated_view": true,
    });
    expect(parseFlagOverrides("folders.enabled=TRUE, x=off, y=no")).toEqual({
      "folders.enabled": true,
    });
  });

  it("drops unknown keys but keeps the known ones, and trims", () => {
    expect(
      parseFlagOverrides(
        " folders.enabled = true , junk , comments.ask_cards_v2 ",
      ),
    ).toEqual({
      "folders.enabled": true,
      "comments.ask_cards_v2": true,
    });
  });

  it("reads a bare key with an empty value as on", () => {
    expect(parseFlagOverrides("folders.enabled=")).toEqual({
      "folders.enabled": true,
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
      "analytics.mcp_tracking",
      "analytics.onboarding",
      "design.html_artboards",
      "labs.early_access",
      "comments.ask_cards_v2",
      "agents.consolidated_view",
      "auth.readonly_tokens",
      "bus.send_only",
      "artifacts.agent_actions",
      "artifacts.viewer_presence",
      "asks.phase2",
      "library.header_v2",
      "library.dnd_context_menu",
    ] as const)
      expect(RUNTIME_FLAG_CATALOG[key].tier, key).toBe("internal");
  });

  it("offers the curated user-facing features as beta", () => {
    expect(earlyAccessFlagKeys()).toEqual([
      "design.enabled",
      "slides.enabled",
      "slides.manual_edit",
      "artifacts.streams",
      "artifacts.slug_urls",
      "artifacts.esigning",
      "artifacts.inline_edit",
      "memory.enabled",
    ]);
  });

  it("graduates the GA beta flags out of Early Access", () => {
    for (const key of [
      "folders.enabled",
      "artifacts.pdf_export",
      "docs.suggesting_and_ask_bar",
      "inbox.search_v2",
    ] as const) {
      expect(GA_RUNTIME_FLAGS, key).toContain(key);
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
    const key = "slides.enabled";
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

  it("has slides.manual_edit require slides.enabled", () => {
    expect(flagRequires("slides.manual_edit")).toEqual(["slides.enabled"]);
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
        flags: { "slides.enabled": true },
      }).success,
    ).toBe(true);
    expect(
      EarlyAccessPatchSchema.safeParse({ flags: { "slides.enabled": "yes" } })
        .success,
    ).toBe(false);
  });
});

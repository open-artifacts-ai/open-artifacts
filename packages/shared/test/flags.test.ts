import { describe, expect, it } from "vitest";
import {
  DEFAULT_RUNTIME_FLAGS,
  GA_RUNTIME_FLAGS,
  isRuntimeFlagKey,
  parseFlagOverrides,
  RUNTIME_FLAGS,
  RuntimeFlagsSchema,
} from "../src/flags.js";

describe("runtime flag registry (#3947)", () => {
  it("names every runtime flag, compiles GA flags on and every other flag off", () => {
    expect(RUNTIME_FLAGS).toEqual([
      "design.enabled",
      "slides.enabled",
      "slides.manual_edit",
      "folders.enabled",
      "comments.page_chat",
      "comments.ask_cards_v2",
      "agents.consolidated_view",
      "auth.readonly_tokens",
      "artifacts.pdf_export",
      "artifacts.streams",
      "asks.phase2",
      "artifacts.slug_urls",
      "artifacts.esigning",
      "docs.suggesting_and_ask_bar",
      "inbox.search_v2",
      "artifacts.inline_edit",
      "library.header_v2",
      "library.dnd_context_menu",
      "memory.enabled",
      "analytics.mcp_tracking",
      "desktop.app",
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
        "library.header_v2",
      ].sort(),
    );
    const ga = new Set<string>(GA_RUNTIME_FLAGS);
    for (const key of RUNTIME_FLAGS)
      expect(DEFAULT_RUNTIME_FLAGS[key], key).toBe(ga.has(key));
  });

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
    expect(isRuntimeFlagKey("comments.page_chat")).toBe(true);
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
      "artifacts.inline_edit": _omittedInlineEdit,
      ...olderServerFlags
    } = DEFAULT_RUNTIME_FLAGS;
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual({
      ...DEFAULT_RUNTIME_FLAGS,
      "slides.enabled": false,
      "inbox.search_v2": false,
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
    expect(RuntimeFlagsSchema.parse(olderServerFlags)).toEqual(
      DEFAULT_RUNTIME_FLAGS,
    );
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
});

describe("parseFlagOverrides", () => {
  it("is empty on unset, blank and unknown keys", () => {
    expect(parseFlagOverrides(undefined)).toEqual({});
    expect(parseFlagOverrides("")).toEqual({});
    expect(parseFlagOverrides("   ")).toEqual({});
    expect(parseFlagOverrides("bogus, usage_off, page_chat")).toEqual({});
  });

  it("turns a bare key on and honours explicit values", () => {
    expect(parseFlagOverrides("folders.enabled")).toEqual({
      "folders.enabled": true,
    });
    expect(
      parseFlagOverrides("folders.enabled=true, comments.page_chat=false"),
    ).toEqual({
      "folders.enabled": true,
      "comments.page_chat": false,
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

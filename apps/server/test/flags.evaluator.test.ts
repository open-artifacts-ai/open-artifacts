// Pure evaluation of the Quonfig delivery snapshot: top-to-bottom rule order,
// context-key and attribute matching, deterministic percentage rollouts and
// the catch-all fallback. No network, cache or clock involved.
import { describe, expect, it } from "vitest";
import {
  evaluateSnapshot,
  type FlagConfig,
  type FlagContexts,
  type FlagCriterion,
  type FlagRule,
  type FlagValue,
} from "../src/flags/evaluator.js";

const bool = (v: boolean): FlagValue => ({ type: "bool", value: v });
const oneOf = (propertyName: string, values: string[]): FlagCriterion => ({
  propertyName,
  operator: "PROP_IS_ONE_OF",
  valueToMatch: { type: "string_list", value: values },
});
const rule = (value: FlagValue, criteria: FlagCriterion[] = []): FlagRule => ({
  criteria,
  value,
});
const config = (
  key: string,
  rules: FlagRule[],
  environment?: FlagConfig["environment"],
): FlagConfig => ({
  key,
  type: "feature_flag",
  valueType: "bool",
  default: { rules },
  ...(environment ? { environment } : {}),
});

const ctx = (
  over: Partial<{
    install: Partial<FlagContexts["install"]>;
    user: Partial<FlagContexts["user"]>;
  }> = {},
): FlagContexts => ({
  install: {
    key: "install-1",
    host: "app.example.com",
    hosted: true,
    plan: "paid",
    environment: "production",
    ...over.install,
  },
  user: {
    key: "user-1",
    role: "owner",
    emailDomain: "example.com",
    ...over.user,
  },
});

describe("evaluateSnapshot (#3947)", () => {
  it("keeps the compiled default when a key is absent", () => {
    const out = evaluateSnapshot({ configs: [] }, undefined, ctx());
    expect(out).toEqual({
      "docs.enabled": false,
      "design.enabled": false,
      "slides.enabled": false,
      "slides.manual_edit": false,
      "folders.enabled": false,
      "comments.page_chat": false,
      "comments.ask_cards_v2": false,
      "agents.consolidated_view": false,
      "auth.readonly_tokens": false,
      "artifacts.pdf_export": false,
      "artifacts.streams": false,
      "asks.phase2": false,
      "artifacts.slug_urls": false,
      "artifacts.esigning": false,
      "docs.suggesting_and_ask_bar": false,
      "inbox.search_v2": false,
      "artifacts.inline_edit": false,
      "library.header_v2": false,
      "library.dnd_context_menu": false,
      "memory.enabled": false,
      "analytics.mcp_tracking": false,
      "labs.early_access": false,
      "desktop.app": false,
      "desktop.local_sync": false,
    });
  });

  it("applies the first matching rule top-to-bottom", () => {
    const snapshot = {
      configs: [
        config("folders.enabled", [
          rule(bool(true), [oneOf("user.role", ["owner"])]),
          rule(bool(false), [oneOf("user.role", ["owner"])]),
        ]),
      ],
    };
    expect(
      evaluateSnapshot(snapshot, undefined, ctx())["folders.enabled"],
    ).toBe(true);
  });

  it("matches install.key and user.key", () => {
    const snapshot = {
      configs: [
        config("folders.enabled", [
          rule(bool(true), [oneOf("install.key", ["install-1"])]),
        ]),
        config("comments.ask_cards_v2", [
          rule(bool(true), [oneOf("user.key", ["user-1"])]),
        ]),
      ],
    };
    const out = evaluateSnapshot(snapshot, undefined, ctx());
    expect(out["folders.enabled"]).toBe(true);
    expect(out["comments.ask_cards_v2"]).toBe(true);
    // A different install/user falls through to the default (off).
    const other = evaluateSnapshot(
      snapshot,
      undefined,
      ctx({ install: { key: "other" }, user: { key: "other" } }),
    );
    expect(other["folders.enabled"]).toBe(false);
    expect(other["comments.ask_cards_v2"]).toBe(false);
  });

  it("matches user attributes (role, email domain) and install attributes", () => {
    const snapshot = {
      configs: [
        config("agents.consolidated_view", [
          rule(bool(true), [oneOf("user.role", ["owner", "admin"])]),
        ]),
        config("folders.enabled", [
          rule(bool(true), [
            oneOf("user.emailDomain", ["example.com"]),
            oneOf("install.environment", ["production"]),
          ]),
        ]),
      ],
    };
    const out = evaluateSnapshot(snapshot, undefined, ctx());
    expect(out["agents.consolidated_view"]).toBe(true);
    expect(out["folders.enabled"]).toBe(true);
    const member = evaluateSnapshot(
      snapshot,
      undefined,
      ctx({ user: { role: "member" } }),
    );
    expect(member["agents.consolidated_view"]).toBe(false);
    expect(member["folders.enabled"]).toBe(true);
  });

  it("is a deterministic percentage rollout (hash of config key + property)", () => {
    const rollout = (key: string): FlagConfig => ({
      key,
      type: "feature_flag",
      valueType: "weighted_values",
      default: {
        rules: [
          {
            criteria: [],
            value: {
              type: "weighted_values",
              value: {
                hashByPropertyName: "install.key",
                weightedValues: [
                  { weight: 50, value: bool(false) },
                  { weight: 50, value: bool(true) },
                ],
              },
            },
          },
        ],
      },
    });
    const snapshot = { configs: [rollout("folders.enabled")] };
    // Golden fractions from murmur3("folders.enabled" + install.key), the same
    // hash @quonfig/node uses, so the split matches its SDK.
    const at = (key: string) =>
      evaluateSnapshot(snapshot, undefined, ctx({ install: { key } }))[
        "folders.enabled"
      ];
    expect(at("abc123")).toBe(true);
    expect(at("u1")).toBe(false);
    expect(at("install-a")).toBe(true);
    expect(at("x")).toBe(false);
    // Deterministic: the same key always lands the same way.
    expect(at("abc123")).toBe(at("abc123"));
  });

  it("falls back to the catch-all (empty criteria) rule and default on no match", () => {
    const withFallback = (key: string): FlagConfig => ({
      key,
      default: {
        rules: [
          rule(bool(true), [oneOf("user.role", ["admin"])]),
          rule(bool(true), []), // catch-all
        ],
      },
    });
    const snapshot = {
      configs: [withFallback("folders.enabled")],
    };
    expect(
      evaluateSnapshot(snapshot, undefined, ctx({ user: { role: "member" } }))[
        "folders.enabled"
      ],
    ).toBe(true);
    // No catch-all: the default (off) holds.
    const noFallback = {
      configs: [
        config("folders.enabled", [
          rule(bool(true), [oneOf("user.role", ["admin"])]),
        ]),
      ],
    };
    expect(
      evaluateSnapshot(
        noFallback,
        undefined,
        ctx({ user: { role: "member" } }),
      )["folders.enabled"],
    ).toBe(false);
  });

  it("prefers the matching environment block, then the default rules", () => {
    const snapshot = {
      configs: [
        config("folders.enabled", [rule(bool(false), [])], {
          id: "staging",
          rules: [rule(bool(true), [])],
        }),
      ],
    };
    expect(
      evaluateSnapshot(snapshot, "staging", ctx())["folders.enabled"],
    ).toBe(true);
    expect(
      evaluateSnapshot(snapshot, "production", ctx())["folders.enabled"],
    ).toBe(false);
    expect(
      evaluateSnapshot(snapshot, undefined, ctx())["folders.enabled"],
    ).toBe(false);
  });

  it("fails closed when a value is not a boolean", () => {
    const snapshot = {
      configs: [
        {
          key: "folders.enabled",
          default: {
            rules: [{ criteria: [], value: { type: "string", value: "true" } }],
          },
        } as FlagConfig,
      ],
    };
    expect(
      evaluateSnapshot(snapshot, undefined, ctx())["folders.enabled"],
    ).toBe(false);
  });
});

describe("segments (#3948)", () => {
  const seg = (key: string, rules: FlagRule[]): FlagConfig => ({
    key,
    type: "segment",
    default: { rules },
  });
  const inSeg = (key: string): FlagCriterion => ({
    operator: "IN_SEG",
    valueToMatch: { type: "string", value: key },
  });
  const notInSeg = (key: string): FlagCriterion => ({
    operator: "NOT_IN_SEG",
    valueToMatch: { type: "string", value: key },
  });

  it("IN_SEG matches only while the segment's rules match", () => {
    const snapshot = {
      configs: [
        seg("owners", [rule(bool(true), [oneOf("user.role", ["owner"])])]),
        config("folders.enabled", [rule(bool(true), [inSeg("owners")])]),
      ],
    };
    expect(
      evaluateSnapshot(snapshot, undefined, ctx())["folders.enabled"],
    ).toBe(true);
    expect(
      evaluateSnapshot(snapshot, undefined, ctx({ user: { role: "member" } }))[
        "folders.enabled"
      ],
    ).toBe(false);
  });

  it("NOT_IN_SEG matches only when the segment is known and does not match", () => {
    const snapshot = {
      configs: [
        seg("owners", [rule(bool(true), [oneOf("user.role", ["owner"])])]),
        config("folders.enabled", [rule(bool(true), [notInSeg("owners")])]),
      ],
    };
    // The owner is inside "owners", so NOT_IN_SEG does not match.
    expect(
      evaluateSnapshot(snapshot, undefined, ctx())["folders.enabled"],
    ).toBe(false);
    // A member is outside "owners", so NOT_IN_SEG matches.
    expect(
      evaluateSnapshot(snapshot, undefined, ctx({ user: { role: "member" } }))[
        "folders.enabled"
      ],
    ).toBe(true);
  });

  it("a missing segment fails closed (false) for IN_SEG and NOT_IN_SEG", () => {
    const snapshot = {
      configs: [
        config("folders.enabled", [rule(bool(true), [inSeg("nope")])]),
        config("comments.ask_cards_v2", [rule(bool(true), [notInSeg("nope")])]),
      ],
    };
    const out = evaluateSnapshot(snapshot, undefined, ctx());
    expect(out["folders.enabled"]).toBe(false);
    expect(out["comments.ask_cards_v2"]).toBe(false);
  });

  it("a cyclic segment fails closed (false) for IN_SEG and NOT_IN_SEG", () => {
    const snapshot = {
      configs: [
        seg("a", [rule(bool(true), [inSeg("b")])]),
        seg("b", [rule(bool(true), [inSeg("a")])]),
        config("folders.enabled", [rule(bool(true), [inSeg("a")])]),
        config("comments.ask_cards_v2", [rule(bool(true), [notInSeg("a")])]),
      ],
    };
    const out = evaluateSnapshot(snapshot, undefined, ctx());
    expect(out["folders.enabled"]).toBe(false);
    expect(out["comments.ask_cards_v2"]).toBe(false);
  });
});

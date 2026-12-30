import { describe, expect, it } from "vitest";
import {
  AssistantIdentityPatchSchema,
  AssistantPrefsSchema,
  HOSTED_AI_DEFAULT_MODEL,
  scanLibraryMentions,
  validateAssistantHandleFormat,
} from "../src/index.js";

describe("assistant personalization shared helpers (#6108)", () => {
  it("validates handle length, charset, fallback alias, and reserved keywords", () => {
    expect(validateAssistantHandleFormat("Jarvis")).toEqual({
      ok: true,
      handle: "Jarvis",
      handleLower: "jarvis",
    });
    expect(validateAssistantHandleFormat("@Jarvis_99")).toEqual({
      ok: true,
      handle: "Jarvis_99",
      handleLower: "jarvis_99",
    });
    expect(validateAssistantHandleFormat("ab")).toEqual({
      ok: true,
      handle: "ab",
      handleLower: "ab",
    });
    expect(validateAssistantHandleFormat("a".repeat(24)).ok).toBe(true);
    expect(validateAssistantHandleFormat("a".repeat(25))).toMatchObject({
      ok: false,
      reason: "length",
    });
    expect(validateAssistantHandleFormat("a")).toMatchObject({
      ok: false,
      reason: "length",
    });
    expect(validateAssistantHandleFormat("   ")).toMatchObject({
      ok: false,
      reason: "empty",
    });
    expect(validateAssistantHandleFormat("Assistant")).toMatchObject({
      ok: false,
      reason: "fallback",
    });
    expect(validateAssistantHandleFormat("assistant")).toMatchObject({
      ok: false,
      reason: "fallback",
    });
    expect(validateAssistantHandleFormat("Jar-vis")).toMatchObject({
      ok: false,
      reason: "format",
    });
    expect(validateAssistantHandleFormat("Jar.vis")).toMatchObject({
      ok: false,
      reason: "format",
    });
    for (const kw of ["everyone", "HERE", "all", "system", "Admin"]) {
      expect(validateAssistantHandleFormat(kw), kw).toMatchObject({
        ok: false,
        reason: "reserved_keyword",
      });
    }
  });

  it("validates AssistantIdentityPatchSchema strictly", () => {
    expect(
      AssistantIdentityPatchSchema.safeParse({ handle: "Jarvis" }).success,
    ).toBe(true);
    expect(
      AssistantIdentityPatchSchema.safeParse({ handle: null }).success,
    ).toBe(true);
    expect(
      AssistantIdentityPatchSchema.safeParse({
        avatar: { kind: "animal", animal: "fox", color: 8 },
      }).success,
    ).toBe(true);
    expect(
      AssistantIdentityPatchSchema.safeParse({
        avatar: { kind: "animal", animal: "dragon", color: 0 },
      }).success,
    ).toBe(false);
    expect(
      AssistantIdentityPatchSchema.safeParse({
        avatar: { kind: "animal", animal: "fox", color: 99 },
      }).success,
    ).toBe(false);
    expect(
      AssistantIdentityPatchSchema.safeParse({ reset: true }).success,
    ).toBe(true);
    expect(
      AssistantIdentityPatchSchema.safeParse({ reset: true, handle: "Jarvis" })
        .success,
    ).toBe(false);
    expect(AssistantIdentityPatchSchema.safeParse({}).success).toBe(false);
  });

  it("accepts personalized handles in AssistantPrefsSchema", () => {
    expect(
      AssistantPrefsSchema.safeParse({
        handle: "@Assistant",
        model: HOSTED_AI_DEFAULT_MODEL,
        customInstructions: "",
        updatedAt: null,
      }).success,
    ).toBe(true);
    expect(
      AssistantPrefsSchema.safeParse({
        handle: "@Jarvis",
        model: HOSTED_AI_DEFAULT_MODEL,
        customInstructions: "Be concise.",
        updatedAt: "2026-12-30T00:00:00.000Z",
      }).success,
    ).toBe(true);
  });

  it("treats both @Assistant and caller custom handle (any case) as isAssistant in scanLibraryMentions", () => {
    const withoutCustom = scanLibraryMentions(
      "@Jarvis and @Assistant check @Design",
      {
        includeAssistant: false,
      },
    );
    expect(withoutCustom.map((t) => t.name)).toEqual(["Jarvis", "Design"]);

    const withCustom = scanLibraryMentions(
      "@jarvis and @JARVIS and @Assistant check @Design",
      {
        includeAssistant: false,
        assistantHandle: "Jarvis",
      },
    );
    expect(withCustom.map((t) => t.name)).toEqual(["Design"]);

    const included = scanLibraryMentions(
      "@jArViS and @Assistant check @Design",
      {
        includeAssistant: true,
        assistantHandle: "Jarvis",
      },
    );
    expect(
      included.map((t) => ({ name: t.name, isAssistant: t.isAssistant })),
    ).toEqual([
      { name: "jArViS", isAssistant: true },
      { name: "Assistant", isAssistant: true },
      { name: "Design", isAssistant: false },
    ]);
  });
});

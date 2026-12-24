import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DistillReceiptIdSchema,
  isSameMemory,
  MemoryDistillPacketSchema,
  MemoryProposalDraftSchema,
  MemoryProposalEditSchema,
  ReviewMemoryProposalsInputSchema,
  StageMemoryProposalsInputSchema,
} from "../src/index.js";

const draft = {
  title: "Prefers pnpm",
  summary: "Use pnpm, never npm",
  body: "Always use pnpm.",
  scope: "global",
  cadence: "onDemand",
};
const packet = {
  version: 1,
  generatedAt: "2026-12-22T00:00:00Z",
  since: "2026-09-22T00:00:00Z",
  until: "2026-12-22T00:00:00Z",
  redaction: { applied: true, count: 0 },
  provenance: { sessions: 1, files: 1, harnesses: [] },
  signals: [{ kind: "preference", text: "Use pnpm" }],
};
const ok = (s: z.ZodType, v: unknown) => s.safeParse(v).success;

describe("memory proposal contracts (#5643)", () => {
  it("caps a request at 15 and refuses unknown keys", () => {
    const S = StageMemoryProposalsInputSchema;
    expect(ok(S, { proposals: Array(15).fill(draft) })).toBe(true);
    expect(ok(S, { proposals: Array(16).fill(draft) })).toBe(false);
    expect(ok(S, { proposals: [] })).toBe(false);
    expect(ok(S, { proposals: [{ ...draft, transcript: "raw" }] })).toBe(false);
  });

  it("ties project to project scope", () => {
    const S = MemoryProposalDraftSchema;
    const project = "github.com/acme/app";
    expect(ok(S, { ...draft, scope: "project", project })).toBe(true);
    expect(ok(S, { ...draft, scope: "project" })).toBe(false);
    expect(ok(S, { ...draft, project })).toBe(false);
  });

  it("bounds text", () => {
    const S = MemoryProposalDraftSchema;
    expect(ok(S, { ...draft, title: "x".repeat(81) })).toBe(false);
    expect(ok(S, { ...draft, summary: "a\nb" })).toBe(false);
    expect(ok(S, { ...draft, body: "  " })).toBe(false);
    expect(ok(S, { ...draft, body: "x".repeat(16_385) })).toBe(false);
  });

  it("refuses an empty edit and a repeated id", () => {
    expect(ok(MemoryProposalEditSchema, {})).toBe(false);
    const id = "a1B2c3D4e5F6g7H8";
    expect(
      ok(ReviewMemoryProposalsInputSchema, {
        action: "dismiss",
        ids: [id, id],
      }),
    ).toBe(false);
  });

  it("takes a redacted v1 packet only", () => {
    const S = MemoryDistillPacketSchema;
    expect(ok(S, packet)).toBe(true);
    expect(ok(S, { ...packet, version: 2 })).toBe(false);
    expect(ok(S, { ...packet, signals: [] })).toBe(false);
    expect(ok(S, { ...packet, redaction: { applied: false, count: 0 } })).toBe(
      false,
    );
    expect(ok(S, { ...packet, transcript: "raw" })).toBe(false);
  });

  // The stage input is an MCP tool schema: these keywords break some providers.
  it("gives the staging tool a schema every provider accepts", () => {
    const json = JSON.stringify(
      z.toJSONSchema(StageMemoryProposalsInputSchema, { io: "input" }),
    );
    for (const k of [
      "const",
      "exclusiveMinimum",
      "oneOf",
      "$ref",
      "propertyNames",
    ])
      expect(json, k).not.toContain(`"${k}"`);
  });

  it("calls two items the same only when they nearly are", () => {
    const a = { title: "Prefers pnpm", summary: "Use pnpm, never npm" };
    expect(isSameMemory(a, { title: "prefers PNPM", summary: "other" })).toBe(
      true,
    );
    expect(
      isSameMemory(a, {
        title: "Prefers pnpm here",
        summary: "Use pnpm, never npm",
      }),
    ).toBe(true);
    expect(
      isSameMemory(a, { title: "Prefers tabs", summary: "Use tabs" }),
    ).toBe(false);
  });

  it("never falsely deduplicates negated or opposite rules", () => {
    expect(
      isSameMemory(
        { title: "Deploy timing", summary: "Always deploy on Friday" },
        { title: "Deploy timing", summary: "Never deploy on Friday" },
      ),
    ).toBe(false);
    expect(
      isSameMemory(
        { title: "Always use X", summary: "Use X in builds" },
        { title: "Never use X", summary: "Do not use X in builds" },
      ),
    ).toBe(false);
    expect(
      isSameMemory(
        { title: "Telemetry", summary: "Enable telemetry in production" },
        { title: "Telemetry", summary: "Disable telemetry in production" },
      ),
    ).toBe(false);
    expect(
      isSameMemory(
        {
          title: "Force push",
          summary: "Allow force push on feature branches",
        },
        {
          title: "Force push",
          summary: "Forbid force push on feature branches",
        },
      ),
    ).toBe(false);
    expect(
      isSameMemory(
        { title: "Package manager", summary: "Siempre usar pnpm" },
        { title: "Package manager", summary: "Nunca usar pnpm" },
      ),
    ).toBe(false);
    // "can" must not be misclassified as negation.
    expect(
      isSameMemory(
        { title: "Use pnpm", summary: "You can use pnpm here" },
        { title: "Use pnpm", summary: "You can use pnpm here" },
      ),
    ).toBe(true);
  });

  it("validates distill receipt IDs", () => {
    expect(ok(DistillReceiptIdSchema, "rcpt_2026-12-23:abc")).toBe(true);
    expect(ok(DistillReceiptIdSchema, "short")).toBe(false);
    expect(ok(DistillReceiptIdSchema, "bad key with spaces")).toBe(false);
  });
});

import type { ArtifactSummary } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { canComment } from "../src/viewer/comments/useComments";

const art = (
  can?: { comment: boolean },
  access: ArtifactSummary["access"] = "viewer",
) =>
  ({
    visibility: "private",
    access,
    ...(can ? { can } : {}),
  }) as unknown as ArtifactSummary;

describe("canComment for a capped account", () => {
  it("a guest with a Can comment share comments when the server says so", () => {
    expect(canComment(art({ comment: true }), true, true)).toBe(true);
  });
  it("a capped account the server refuses stays read-only", () => {
    expect(canComment(art({ comment: false }), true, true)).toBe(false);
  });
  it("with no answer from the server, a capped account stays read-only and pure Viewers fail closed (#4201)", () => {
    expect(canComment(art(undefined, "owner"), true, true)).toBe(false);
    expect(canComment(art(undefined, "owner"), true, false)).toBe(true);
    expect(canComment(art(undefined, "viewer"), true, false)).toBe(false);
  });
});

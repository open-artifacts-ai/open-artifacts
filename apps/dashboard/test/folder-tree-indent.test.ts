import { describe, expect, it } from "vitest";
import {
  compactRailInvalidReason,
  dragPadLeft,
  padLeft,
} from "../src/folders/FolderTree";

describe("FolderTree indentation taper & drag helpers (#5285)", () => {
  it("strictly increases padLeft across all server depths 0..20 (personal 0..19, shared 1..20) with bounded max", () => {
    for (let depth = 0; depth < 20; depth++) {
      expect(
        padLeft(depth + 1),
        `padLeft(${depth + 1}) should exceed padLeft(${depth})`,
      ).toBeGreaterThan(padLeft(depth));
    }
    expect(padLeft(0)).toBe(4);
    expect(padLeft(20)).toBeLessThanOrEqual(132);
  });

  it("preserves a subtle monotonic depth cue during active drag across depths 0..20", () => {
    for (let depth = 0; depth < 20; depth++) {
      expect(
        dragPadLeft(depth + 1),
        `dragPadLeft(${depth + 1}) should exceed dragPadLeft(${depth})`,
      ).toBeGreaterThan(dragPadLeft(depth));
      expect(dragPadLeft(depth)).toBeLessThanOrEqual(padLeft(depth));
    }
    expect(dragPadLeft(0)).toBe(4);
    expect(dragPadLeft(20)).toBeLessThanOrEqual(28);
  });

  it("compacts verbose invalid rail drop reason while keeping short reasons intact", () => {
    expect(compactRailInvalidReason("Different root folder")).toBe(
      "Different root",
    );
    expect(compactRailInvalidReason("Read-only")).toBe("Read-only");
    expect(compactRailInvalidReason("Already here")).toBe("Already here");
  });
});

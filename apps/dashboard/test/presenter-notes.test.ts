import { describe, expect, it } from "vitest";
import { noteForSlide } from "../src/viewer/presenterNotes";

describe("speaker note lookup", () => {
  it("does not render inherited Object members as notes", () => {
    expect(noteForSlide({}, "constructor")).toBe("No notes for this slide.");
    expect(noteForSlide({}, "toString")).toBe("No notes for this slide.");
    expect(noteForSlide({ constructor: "Actual note" }, "constructor")).toBe(
      "Actual note",
    );
  });
});

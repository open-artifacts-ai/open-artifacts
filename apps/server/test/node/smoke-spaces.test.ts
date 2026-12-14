import { describe, expect, it } from "vitest";
import { skillEtagPattern } from "../smoke-setup/spaces.ts";

// #829: staging runs without spaces, so the smoke follows the instance.
describe("smoke expectations follow the spaces feature", () => {
  const v = "0.115.0-dev+7f1de9f";
  const off = `"${v}-paid-nospaces-0123abcd"`;
  const on = `"${v}-paid-0123abcd"`;

  it("spaces off: only the nospaces ETag, weak or strong", () => {
    expect(off).toMatch(skillEtagPattern(v, false));
    expect(`W/${off}`).toMatch(skillEtagPattern(v, false));
    expect(on).not.toMatch(skillEtagPattern(v, false));
  });

  it("spaces on: only the plain ETag", () => {
    expect(on).toMatch(skillEtagPattern(v, true));
    expect(off).not.toMatch(skillEtagPattern(v, true));
  });

  it("unknown: either, but never another version", () => {
    expect(on).toMatch(skillEtagPattern(v, undefined));
    expect(off).toMatch(skillEtagPattern(v, undefined));
    expect(`"0.115.0-paid-0123abcd"`).not.toMatch(
      skillEtagPattern(v, undefined),
    );
  });

  it("accepts optional docs suffix and rejects flag-fingerprint suffixes", () => {
    expect(`"${v}-paid-docs-nospaces-0123abcd"`).toMatch(
      skillEtagPattern(v, false),
    );
    expect(`"${v}-paid-fsl-0123abcd"`).not.toMatch(skillEtagPattern(v, true));
    expect(`"${v}-paid-fsl-0123abcd"`).not.toMatch(skillEtagPattern(v, false));
  });

  it("accepts the bus suffix after docs (#1486)", () => {
    expect(`"${v}-paid-bus-nospaces-0123abcd"`).toMatch(
      skillEtagPattern(v, false),
    );
    expect(`"${v}-paid-docs-bus-0123abcd"`).toMatch(skillEtagPattern(v, true));
    expect(`"${v}-paid-bus-docs-0123abcd"`).not.toMatch(
      skillEtagPattern(v, true),
    );
  });
});

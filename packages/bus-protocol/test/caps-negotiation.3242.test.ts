// #3242: forward-compatible hello cap limit negotiation.
import { describe, expect, it } from "vitest";
import {
  BUS_MAX_CAPS_HEADER,
  CapsSchema,
  decodeClientFrame,
  decodeServerFrame,
  encodeFrame,
  LEGACY_MAX_CAPS,
  MAX_CAPS,
  PRIOR_MAX_CAPS,
  parseMaxCapsHeader,
} from "../src/index.ts";

describe("cap-limit negotiation primitives (#3242)", () => {
  it("exports legacy, prior and raised MAX_CAPS constants and header name", () => {
    expect(LEGACY_MAX_CAPS).toBe(16);
    expect(PRIOR_MAX_CAPS).toBe(32);
    expect(MAX_CAPS).toBe(128);
    expect(BUS_MAX_CAPS_HEADER).toBe("x-oa-bus-max-caps");
  });

  it("parseMaxCapsHeader accepts valid integers 16..1024 and rejects malformed values", () => {
    expect(parseMaxCapsHeader("16")).toBe(16);
    expect(parseMaxCapsHeader("32")).toBe(32);
    expect(parseMaxCapsHeader("128")).toBe(128);
    expect(parseMaxCapsHeader("1024")).toBe(1024);
    expect(parseMaxCapsHeader(" 64 ")).toBe(64);
    for (const bad of [
      undefined,
      null,
      "",
      "0",
      "15",
      "1025",
      "-16",
      "128.5",
      "128px",
      "abc",
      ["128"],
    ]) {
      expect(parseMaxCapsHeader(bad), String(bad)).toBeUndefined();
    }
  });

  it("CapsSchema accepts up to MAX_CAPS (128) distinct tokens and rejects 129", () => {
    const full = Array.from({ length: MAX_CAPS }, (_, i) => `cap_${i}`);
    expect(CapsSchema.safeParse(full).success).toBe(true);
    const over = Array.from({ length: MAX_CAPS + 1 }, (_, i) => `cap_${i}`);
    expect(CapsSchema.safeParse(over).success).toBe(false);
    const hello = encodeFrame({
      v: 1,
      id: "h1",
      type: "hello",
      machine_label: "laptop",
      client_version: "0.290.0",
      caps: full,
    });
    expect(decodeClientFrame(hello).ok).toBe(true);
  });

  it("HelloOk accepts optional max_caps in 16..1024 and rejects invalid values", () => {
    const base = {
      v: 1,
      id: "h1",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "0.290.0",
    };
    expect(decodeServerFrame(JSON.stringify(base)).ok).toBe(true);
    expect(
      decodeServerFrame(JSON.stringify({ ...base, max_caps: 128 })),
    ).toEqual({ ok: true, frame: { ...base, max_caps: 128 } });
    for (const bad of [0, 15, 1025, 16.5, "128", null]) {
      expect(
        decodeServerFrame(JSON.stringify({ ...base, max_caps: bad })).ok,
        String(bad),
      ).toBe(false);
    }
  });
});

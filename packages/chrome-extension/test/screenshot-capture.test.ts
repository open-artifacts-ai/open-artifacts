import { describe, expect, it } from "vitest";
import {
  hasPngSignature,
  normalizeScreenshotPayload,
} from "../src/lib/screenshot-capture.ts";

// Valid minimal PNG header bytes followed by dummy payload bytes.
const SAMPLE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52,
]);
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${Buffer.from(SAMPLE_PNG_BYTES).toString("base64")}`;

describe("normalizeScreenshotPayload", () => {
  it("normalizes a valid PNG data URL with sanitized source URL and deterministic filename", () => {
    const out = normalizeScreenshotPayload({
      dataUrl: SAMPLE_PNG_DATA_URL,
      sourceUrl: "https://app.example.com/dashboard?token=secret&tab=overview",
      pageTitle: "Metrics",
      capturedAt: "2026-12-24T04:15:30.000Z",
    });

    expect(out.format).toBe("image");
    expect(out.contentType).toBe("image/png");
    expect(out.filename).toBe("screenshot-2026-12-24T04-15-30.png");
    expect(out.title).toBe("Metrics (Screenshot)");
    expect(out.sourceUrl).toBe(
      "https://app.example.com/dashboard?tab=overview",
    );
    expect(out.byteLength).toBe(SAMPLE_PNG_BYTES.byteLength);
    expect(hasPngSignature(out.bytes)).toBe(true);
  });

  it("rejects non-PNG data URLs, spoofed PNG headers, and non-http(s) source URLs", () => {
    expect(() =>
      normalizeScreenshotPayload({
        dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      }),
    ).toThrow(/PNG/i);
    expect(() =>
      normalizeScreenshotPayload({
        dataUrl: "data:image/png;base64,bm90LWEtcG5n",
      }),
    ).toThrow(/not a valid PNG/i);
    expect(() =>
      normalizeScreenshotPayload({
        dataUrl: SAMPLE_PNG_DATA_URL,
        sourceUrl: "file:///tmp/page.html",
      }),
    ).toThrow(/protocol/i);
  });

  it("enforces byte-size caps on both dataUrl and raw bytes", () => {
    expect(() =>
      normalizeScreenshotPayload({
        dataUrl: SAMPLE_PNG_DATA_URL,
        maxBytes: 8,
      }),
    ).toThrow(/limit/i);
    expect(() =>
      normalizeScreenshotPayload({
        bytes: SAMPLE_PNG_BYTES,
        maxBytes: 8,
      }),
    ).toThrow(/limit/i);
  });
});

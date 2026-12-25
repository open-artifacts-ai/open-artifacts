import { describe, expect, it } from "vitest";
import {
  anchorInputSchema,
  anchorResponseSchema,
  anchorSchema,
  CommentThreadSchema,
  DEFAULT_DRAWING_COLOR,
  DEFAULT_DRAWING_WIDTH,
  DRAWING_LIMITS,
  DRAWING_STRINGS,
  DRAWING_STROKE_COLORS,
  DRAWING_STROKE_WIDTHS,
  detectDrawingDrift,
  drawingAnchorInputSchema,
  drawingAnchorSchema,
  drawingChangedMessage,
  drawingPayloadBytes,
  drawingPointCount,
} from "../src/index.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const stroke = (
  points: [number, number][] = [
    [0.1, 0.2],
    [0.4, 0.6],
  ],
  extra: Record<string, unknown> = {},
) => ({
  points,
  color: "red",
  width: "medium",
  ...extra,
});

const baseInput = (extra: Record<string, unknown> = {}) => ({
  kind: "drawing",
  strokes: [stroke()],
  ...extra,
});

describe("drawing anchor schemas & caps (#1468)", () => {
  it("accepts valid image and PDF drawing inputs and applies default color/width", () => {
    const img = drawingAnchorInputSchema.parse({
      kind: "drawing",
      strokes: [
        {
          points: [
            [0, 0],
            [0.5, 0.5],
            [1, 1],
          ],
        },
      ],
      dimensions: { width: 1200, height: 800 },
    });
    expect(img.strokes[0]).toEqual({
      points: [
        [0, 0],
        [0.5, 0.5],
        [1, 1],
      ],
      color: DEFAULT_DRAWING_COLOR,
      width: DEFAULT_DRAWING_WIDTH,
    });
    expect(img.page).toBeUndefined();

    const pdf = anchorInputSchema.parse(
      baseInput({
        version: 2,
        page: 3,
        contentHash: HASH_A,
        dimensions: { width: 612, height: 792 },
        quote: "  Quarterly revenue increased  ",
      }),
    );
    expect(pdf).toMatchObject({
      kind: "drawing",
      version: 2,
      page: 3,
      contentHash: HASH_A,
      dimensions: { width: 612, height: 792 },
      quote: "Quarterly revenue increased",
    });

    // Every allowed color and width enum token is accepted.
    for (const color of DRAWING_STROKE_COLORS) {
      for (const width of DRAWING_STROKE_WIDTHS) {
        expect(
          drawingAnchorInputSchema.safeParse({
            kind: "drawing",
            strokes: [{ points: [[0.5, 0.5]], color, width }],
          }).success,
        ).toBe(true);
      }
    }
  });

  it("rejects out-of-range, non-finite, and malformed coordinates", () => {
    const badPoints: unknown[] = [
      [[-0.001, 0.5]],
      [[1.001, 0.5]],
      [[0.5, -0.001]],
      [[0.5, 1.001]],
      [[Number.NaN, 0.5]],
      [[0.5, Number.POSITIVE_INFINITY]],
      [[Number.NEGATIVE_INFINITY, 0.5]],
      [[]],
      [[0.5]],
      [[0.5, 0.5, 0.5]],
      [["0.5", 0.5]],
    ];
    for (const points of badPoints) {
      expect(
        drawingAnchorInputSchema.safeParse({
          kind: "drawing",
          strokes: [{ points, color: "amber", width: "thin" }],
        }).success,
        JSON.stringify(points),
      ).toBe(false);
    }
  });

  it("rejects empty strokes, empty points, and raw CSS/SVG injection in color or width", () => {
    expect(
      drawingAnchorInputSchema.safeParse({ kind: "drawing", strokes: [] })
        .success,
    ).toBe(false);
    expect(
      drawingAnchorInputSchema.safeParse({
        kind: "drawing",
        strokes: [{ points: [], color: "red", width: "thin" }],
      }).success,
    ).toBe(false);

    for (const color of [
      "#ff0000",
      "rgb(255,0,0)",
      "red; background:url(javascript:alert(1))",
      "<svg onload=alert(1)>",
      "var(--x)",
      "",
    ]) {
      expect(
        drawingAnchorInputSchema.safeParse(
          baseInput({ strokes: [stroke([[0.1, 0.1]], { color })] }),
        ).success,
        color,
      ).toBe(false);
    }

    for (const width of ["2px", "calc(1px)", 4, "huge", ""]) {
      expect(
        drawingAnchorInputSchema.safeParse(
          baseInput({ strokes: [stroke([[0.1, 0.1]], { width })] }),
        ).success,
        String(width),
      ).toBe(false);
    }
  });

  it("enforces maxStrokes, maxPointsPerStroke, maxTotalPoints, and maxBytes caps", () => {
    // Exact maxStrokes passes; maxStrokes + 1 fails.
    const atMaxStrokes = Array.from({ length: DRAWING_LIMITS.maxStrokes }, () =>
      stroke([[0.2, 0.3]]),
    );
    expect(
      drawingAnchorInputSchema.safeParse(baseInput({ strokes: atMaxStrokes }))
        .success,
    ).toBe(true);
    expect(
      drawingAnchorInputSchema.safeParse(
        baseInput({ strokes: [...atMaxStrokes, stroke([[0.2, 0.3]])] }),
      ).success,
    ).toBe(false);

    // Exact maxPointsPerStroke passes; maxPointsPerStroke + 1 fails.
    const atMaxPts: [number, number][] = Array.from(
      { length: DRAWING_LIMITS.maxPointsPerStroke },
      (_, i) => [Number((i / 1000).toFixed(3)), 0.5],
    );
    expect(
      drawingAnchorInputSchema.safeParse(
        baseInput({ strokes: [stroke(atMaxPts)] }),
      ).success,
    ).toBe(true);
    expect(
      drawingAnchorInputSchema.safeParse(
        baseInput({ strokes: [stroke([...atMaxPts, [0.5, 0.5]])] }),
      ).success,
    ).toBe(false);

    // Total points across strokes cap (maxTotalPoints = 1000).
    const fiveOver = Array.from({ length: 5 }, () =>
      stroke(Array.from({ length: 201 }, () => [0.1, 0.2] as [number, number])),
    );
    expect(drawingPointCount(fiveOver)).toBe(1005);
    expect(
      drawingAnchorInputSchema.safeParse(baseInput({ strokes: fiveOver }))
        .success,
    ).toBe(false);

    // Payload byte cap (maxBytes = 16_384) even when stroke & point counts are within limits.
    const highPrecisionPoint: [number, number] = [
      0.1234567890123456, 0.9876543210987654,
    ];
    const heavyStrokes = Array.from({ length: 4 }, () =>
      stroke(Array.from({ length: 200 }, () => highPrecisionPoint)),
    );
    const heavyAnchor = baseInput({ strokes: heavyStrokes });
    expect(drawingPointCount(heavyStrokes)).toBe(800);
    expect(drawingPayloadBytes(heavyAnchor)).toBeGreaterThan(
      DRAWING_LIMITS.maxBytes,
    );
    expect(drawingAnchorInputSchema.safeParse(heavyAnchor).success).toBe(false);
  });

  it("rejects bad page, version, contentHash, dimensions, quote, and extra fields", () => {
    const bads: unknown[] = [
      baseInput({ page: 0 }),
      baseInput({ page: -1 }),
      baseInput({ page: 1.5 }),
      baseInput({ page: DRAWING_LIMITS.maxPage + 1 }),
      baseInput({ version: 0 }),
      baseInput({ version: 1.5 }),
      baseInput({ contentHash: "" }),
      baseInput({ contentHash: "bogus" }),
      baseInput({ contentHash: "A".repeat(64) }),
      baseInput({ contentHash: "a".repeat(63) }),
      baseInput({ dimensions: { width: 0, height: 100 } }),
      baseInput({ dimensions: { width: 100, height: -5 } }),
      baseInput({ dimensions: { width: Number.NaN, height: 100 } }),
      baseInput({
        dimensions: { width: DRAWING_LIMITS.maxDimension + 1, height: 100 },
      }),
      baseInput({ quote: "" }),
      baseInput({ quote: "   " }),
      baseInput({ quote: "x".repeat(DRAWING_LIMITS.quote + 1) }),
      baseInput({ quote: "line1\nline2" }),
      baseInput({ quote: "bad\u0000null" }),
      baseInput({ quote: "bad\u2028sep" }),
      baseInput({ extra: true }),
      baseInput({ strokes: [stroke([[0.1, 0.2]], { extra: 1 })] }),
      baseInput({ dimensions: { width: 100, height: 100, extra: 1 } }),
    ];
    for (const bad of bads) {
      expect(
        drawingAnchorInputSchema.safeParse(bad).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });

  it("parses stored drawing anchors strictly and strips unknown keys in responses", () => {
    const stored = {
      kind: "drawing" as const,
      version: 1,
      page: 1,
      strokes: [
        {
          points: [[0.2, 0.3]] as [number, number][],
          color: "blue" as const,
          width: "thick" as const,
        },
      ],
      contentHash: HASH_A,
      dimensions: { width: 612, height: 792 },
      quote: "Section 2",
    };
    expect(drawingAnchorSchema.parse(stored)).toEqual(stored);
    expect(anchorSchema.parse(stored)).toEqual(stored);

    // Stored schema is strict; response schema is forward-compatible.
    const withFuture = {
      ...stored,
      futureField: "ignored",
      strokes: [{ ...stored.strokes[0], pressure: [0.5] }],
    };
    expect(drawingAnchorSchema.safeParse(withFuture).success).toBe(false);
    expect(anchorResponseSchema.parse(withFuture)).toEqual(stored);

    // Round-trips cleanly inside CommentThreadSchema.
    const parsedThread = CommentThreadSchema.parse({
      id: "t1",
      anchor: withFuture,
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-25T00:00:00Z",
      comments: [
        {
          id: "c1",
          body: "Check this area",
          author: { kind: "user", name: "Ada", me: true },
          createdAt: "2026-12-25T00:00:00Z",
          editedAt: null,
          typed: true,
          can: { edit: true, delete: true },
        },
      ],
    });
    expect(parsedThread.anchor).toEqual(stored);
  });
});

describe("drawing version drift detection & spec wording (#1468)", () => {
  it("exports the exact spec fQDxUvo2UJanZTDy wording", () => {
    expect(DRAWING_STRINGS).toEqual({
      tool: "Draw",
      done: "Done",
      undo: "Undo",
      cancel: "Cancel",
      hint: "Draw on the page",
      marker: "Drawing",
      imageChanged: "The image changed since this was placed.",
      pdfPageChanged: "This page changed since this was placed.",
    });
    expect(drawingChangedMessage("image")).toBe(
      "The image changed since this was placed.",
    );
    expect(drawingChangedMessage("pdf")).toBe(
      "This page changed since this was placed.",
    );
  });

  it("detects contentHash drift for images and PDFs", () => {
    expect(
      detectDrawingDrift(
        { contentHash: HASH_A },
        { contentHash: HASH_B },
        "image",
      ),
    ).toEqual({
      changed: true,
      reason: "content_hash",
      message: "The image changed since this was placed.",
    });
    expect(
      detectDrawingDrift(
        { contentHash: HASH_A },
        { contentHash: HASH_B },
        "pdf",
      ),
    ).toEqual({
      changed: true,
      reason: "content_hash",
      message: "This page changed since this was placed.",
    });
  });

  it("detects dimensions drift even when hashes match or are unknown", () => {
    expect(
      detectDrawingDrift(
        { contentHash: HASH_A, dimensions: { width: 800, height: 600 } },
        { contentHash: HASH_A, dimensions: { width: 1024, height: 600 } },
        "image",
      ),
    ).toEqual({
      changed: true,
      reason: "dimensions",
      message: "The image changed since this was placed.",
    });
    expect(
      detectDrawingDrift(
        { contentHash: null, dimensions: { width: 612, height: 792 } },
        { contentHash: null, dimensions: { width: 792, height: 612 } },
        "pdf",
      ),
    ).toEqual({
      changed: true,
      reason: "dimensions",
      message: "This page changed since this was placed.",
    });
  });

  it("returns unchanged when hashes and dimensions match or are unknown", () => {
    expect(
      detectDrawingDrift(
        { contentHash: HASH_A, dimensions: { width: 800, height: 600 } },
        { contentHash: HASH_A, dimensions: { width: 800, height: 600 } },
        "image",
      ),
    ).toEqual({ changed: false, reason: null, message: null });
    expect(
      detectDrawingDrift({ contentHash: null }, { contentHash: HASH_A }, "pdf"),
    ).toEqual({ changed: false, reason: null, message: null });
    expect(
      detectDrawingDrift({ contentHash: HASH_A }, { contentHash: null }, "pdf"),
    ).toEqual({ changed: false, reason: null, message: null });
  });
});

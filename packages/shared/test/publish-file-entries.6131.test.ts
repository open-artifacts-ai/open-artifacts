import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  fileEntriesToFiles,
  LIMITS,
  newId,
  normalizePresenterNotes,
  PRESENTER_NOTES_LIMITS,
  PresenterNotesEntriesSchema,
  PublishFileEntrySchema,
  PublishInputSchema,
  PublishToolInputNoDocSchema,
  PublishToolInputSchema,
  SLIDES_LIMITS,
} from "../src/index.js";

const validId = newId();
const slidesFiles = {
  "index.html": "<html></html>",
  "slides.json": JSON.stringify({
    schemaVersion: 1,
    assets: [],
    slides: [{ id: "cover", title: "Cover", text: "Hi", alt: [] }],
  }),
};
const slidesEntries = [
  { path: "index.html", content: slidesFiles["index.html"] },
  { path: "slides.json", content: slidesFiles["slides.json"] },
];

describe("#6131: PublishFileEntrySchema & fileEntries", () => {
  it("accepts content, base64, uploadId, and empty inline content/base64", () => {
    expect(
      PublishFileEntrySchema.safeParse({ path: "a.html", content: "<p>hi</p>" })
        .success,
    ).toBe(true);
    expect(
      PublishFileEntrySchema.safeParse({ path: "empty.txt", content: "" })
        .success,
    ).toBe(true);
    expect(
      PublishFileEntrySchema.safeParse({ path: "a.png", base64: "YQ==" })
        .success,
    ).toBe(true);
    expect(
      PublishFileEntrySchema.safeParse({ path: "empty.bin", base64: "" })
        .success,
    ).toBe(true);
    expect(
      PublishFileEntrySchema.safeParse({ path: "a.pdf", uploadId: "u1" })
        .success,
    ).toBe(true);
  });

  it("rejects 0 or >=2 payload fields, empty path/uploadId, and extra properties", () => {
    for (const bad of [
      { path: "a.html" },
      { path: "", content: "x" },
      { path: "a.html", uploadId: "" },
      { path: "a.html", content: "x", base64: "YQ==" },
      { path: "a.html", content: "x", uploadId: "u1" },
      { path: "a.html", base64: "YQ==", uploadId: "u1" },
      { path: "a.html", content: "x", base64: "YQ==", uploadId: "u1" },
      { path: "a.html", content: "x", extra: true },
    ]) {
      expect(PublishFileEntrySchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates fileEntries paths, duplicates, case collisions, limits, and entry", () => {
    // Valid multi-file bundle with mixed sources and normalized entry
    expect(
      PublishInputSchema.safeParse({
        title: "Bundle",
        entry: "./index.html",
        fileEntries: [
          { path: "index.html", content: "<h1>Hi</h1>" },
          { path: "img/logo.png", base64: "YQ==" },
          { path: "data/report.pdf", uploadId: "up_123" },
        ],
      }).success,
    ).toBe(true);

    // Empty fileEntries rejected
    expect(
      PublishInputSchema.safeParse({ title: "t", fileEntries: [] }).success,
    ).toBe(false);

    // Too many entries rejected
    const tooMany = Array.from(
      { length: LIMITS.filesPerVersion + 1 },
      (_, i) => ({
        path: `f${i}.txt`,
        content: "x",
      }),
    );
    expect(
      PublishInputSchema.safeParse({ title: "t", fileEntries: tooMany })
        .success,
    ).toBe(false);

    // Exact duplicate path rejected
    const exactDup = PublishInputSchema.safeParse({
      title: "t",
      fileEntries: [
        { path: "a.html", content: "1" },
        { path: "a.html", content: "2" },
      ],
    });
    expect(exactDup.success).toBe(false);

    // Normalized duplicate path rejected
    const normDup = PublishInputSchema.safeParse({
      title: "t",
      fileEntries: [
        { path: "a.html", content: "1" },
        { path: "./a.html", content: "2" },
      ],
    });
    expect(normDup.success).toBe(false);

    // Case-colliding paths rejected
    const caseCol = PublishInputSchema.safeParse({
      title: "t",
      fileEntries: [
        { path: "Index.html", content: "1" },
        { path: "index.html", content: "2" },
      ],
    });
    expect(caseCol.success).toBe(false);

    // Invalid paths rejected
    for (const p of ["../evil.html", "/abs.html", "a\\b.html", ""]) {
      expect(
        PublishInputSchema.safeParse({
          title: "t",
          fileEntries: [{ path: p, content: "x" }],
        }).success,
      ).toBe(false);
    }

    // Entry missing from fileEntries rejected
    const missingEntry = PublishInputSchema.safeParse({
      title: "t",
      entry: "missing.html",
      fileEntries: [{ path: "index.html", content: "x" }],
    });
    expect(missingEntry.success).toBe(false);
    if (!missingEntry.success) {
      expect(missingEntry.error.issues[0]?.message).toContain("fileEntries");
    }
  });

  it("fileEntriesToFiles converts cleanly into a null-prototype map", () => {
    const rec = fileEntriesToFiles([
      { path: "a.txt", content: "hi" },
      { path: "b.bin", base64: "YQ==" },
      { path: "c.pdf", uploadId: "up1" },
    ]);
    expect(Object.getPrototypeOf(rec)).toBeNull();
    expect(rec["a.txt"]).toBe("hi");
    expect(rec["b.bin"]).toEqual({ base64: "YQ==" });
    expect(rec["c.pdf"]).toEqual({ uploadId: "up1" });
  });
});

describe("#6131: top-level uploadId", () => {
  it("accepts uploadId with/without id, entry, and format", () => {
    expect(
      PublishInputSchema.safeParse({ title: "Report", uploadId: "up1" })
        .success,
    ).toBe(true);
    expect(
      PublishInputSchema.safeParse({
        title: "Report",
        format: "pdf",
        uploadId: "up1",
      }).success,
    ).toBe(true);
    expect(
      PublishInputSchema.safeParse({
        id: validId,
        title: "Report",
        uploadId: "up1",
      }).success,
    ).toBe(true);
    expect(
      PublishInputSchema.safeParse({
        id: validId,
        entry: "report.pdf",
        uploadId: "up1",
      }).success,
    ).toBe(true);
    expect(
      PublishToolInputSchema.safeParse({ id: validId, uploadId: "up1" })
        .success,
    ).toBe(true);
  });

  it("rejects empty uploadId, missing title without id, and invalid entry", () => {
    expect(
      PublishInputSchema.safeParse({ title: "Report", uploadId: "" }).success,
    ).toBe(false);
    expect(PublishInputSchema.safeParse({ uploadId: "up1" }).success).toBe(
      false,
    );
    expect(
      PublishInputSchema.safeParse({
        title: "Report",
        entry: "../evil.pdf",
        uploadId: "up1",
      }).success,
    ).toBe(false);
  });
});

describe("#6131: presenterNotesEntries", () => {
  it("accepts valid presenterNotesEntries with slides fileEntries or files", () => {
    expect(
      PublishInputSchema.safeParse({
        title: "Deck",
        format: "slides",
        entry: "index.html",
        fileEntries: slidesEntries,
        presenterNotesEntries: [
          { slideId: "cover", notes: "Welcome everyone." },
        ],
      }).success,
    ).toBe(true);

    expect(
      PublishInputSchema.safeParse({
        title: "Deck",
        format: "slides",
        entry: "index.html",
        files: slidesFiles,
        presenterNotesEntries: [],
      }).success,
    ).toBe(true);

    // Backward-compatible presenterNotes map with fileEntries also works
    expect(
      PublishInputSchema.safeParse({
        title: "Deck",
        format: "slides",
        entry: "index.html",
        fileEntries: slidesEntries,
        presenterNotes: { cover: "Welcome" },
      }).success,
    ).toBe(true);
  });

  it("rejects duplicate slideId, non-slides, non-bundle, limits, and combining with presenterNotes", () => {
    // Duplicate slideId
    expect(
      PresenterNotesEntriesSchema.safeParse([
        { slideId: "cover", notes: "a" },
        { slideId: "cover", notes: "b" },
      ]).success,
    ).toBe(false);

    // Invalid slideId
    expect(
      PresenterNotesEntriesSchema.safeParse([{ slideId: "-bad", notes: "a" }])
        .success,
    ).toBe(false);

    // Per-slide note limit exceeded
    expect(
      PresenterNotesEntriesSchema.safeParse([
        {
          slideId: "cover",
          notes: "x".repeat(PRESENTER_NOTES_LIMITS.perSlideChars + 1),
        },
      ]).success,
    ).toBe(false);

    // Total 64 KiB limit exceeded
    const largeNotes = Array.from({ length: 10 }, (_, i) => ({
      slideId: `s${i}`,
      notes: "x".repeat(7_500),
    }));
    expect(PresenterNotesEntriesSchema.safeParse(largeNotes).success).toBe(
      false,
    );

    // Max slide count exceeded
    const tooManySlides = Array.from(
      { length: SLIDES_LIMITS.slides + 1 },
      (_, i) => ({ slideId: `s${i}`, notes: "ok" }),
    );
    expect(PresenterNotesEntriesSchema.safeParse(tooManySlides).success).toBe(
      false,
    );

    // Requires explicit format: slides
    expect(
      PublishInputSchema.safeParse({
        title: "Deck",
        format: "html",
        entry: "index.html",
        fileEntries: slidesEntries,
        presenterNotesEntries: [{ slideId: "cover", notes: "hi" }],
      }).success,
    ).toBe(false);

    // Requires a files/fileEntries bundle (not content or uploadId)
    expect(
      PublishInputSchema.safeParse({
        title: "Deck",
        format: "slides",
        uploadId: "up1",
        presenterNotesEntries: [{ slideId: "cover", notes: "hi" }],
      }).success,
    ).toBe(false);

    // Cannot combine presenterNotes and presenterNotesEntries
    expect(
      PublishInputSchema.safeParse({
        title: "Deck",
        format: "slides",
        entry: "index.html",
        fileEntries: slidesEntries,
        presenterNotes: { cover: "a" },
        presenterNotesEntries: [{ slideId: "cover", notes: "b" }],
      }).success,
    ).toBe(false);
  });

  it("normalizePresenterNotes produces canonical map", () => {
    expect(
      normalizePresenterNotes({
        presenterNotesEntries: [
          { slideId: "s1", notes: "Hello" },
          { slideId: "s2", notes: "World" },
        ],
      }),
    ).toEqual({ s1: "Hello", s2: "World" });
    expect(
      normalizePresenterNotes({ presenterNotes: { s1: "Legacy" } }),
    ).toEqual({ s1: "Legacy" });
    expect(normalizePresenterNotes({})).toBeUndefined();
  });
});

describe("#6131: mutual exclusion across all payload forms", () => {
  const payloads = {
    content: { format: "html" as const, content: "<p>a</p>" },
    files: { files: { "a.html": "<p>a</p>" } },
    fileEntries: { fileEntries: [{ path: "a.html", content: "<p>a</p>" }] },
    uploadId: { uploadId: "up1" },
  };
  const keys = Object.keys(payloads) as (keyof typeof payloads)[];

  it("rejects every pair of content, files, fileEntries, and uploadId", () => {
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const a = keys[i];
        const b = keys[j];
        if (!a || !b) continue;
        const combined = {
          title: "Conflict",
          ...payloads[a],
          ...payloads[b],
        };
        expect(
          PublishInputSchema.safeParse(combined).success,
          `REST should reject ${a}+${b}`,
        ).toBe(false);
        expect(
          PublishToolInputSchema.safeParse(combined).success,
          `MCP should reject ${a}+${b}`,
        ).toBe(false);
      }
    }
  });

  it("rejects edits combined with fileEntries or uploadId", () => {
    expect(
      PublishInputSchema.safeParse({
        id: validId,
        edits: [{ old: "a", new: "b" }],
        fileEntries: [{ path: "a.html", content: "x" }],
      }).success,
    ).toBe(false);
    expect(
      PublishInputSchema.safeParse({
        id: validId,
        edits: [{ old: "a", new: "b" }],
        uploadId: "up1",
      }).success,
    ).toBe(false);
  });

  it("preserves emptyDoc creation and backward-compatible files map", () => {
    expect(
      PublishInputSchema.safeParse({ title: "Blank doc", format: "doc" })
        .success,
    ).toBe(true);
    expect(
      PublishInputSchema.safeParse({
        title: "Legacy",
        files: { "index.html": "<p>ok</p>" },
      }).success,
    ).toBe(true);
  });
});

describe("#6131: generated JSON Schema has strictly declared properties (no additionalProperties maps)", () => {
  it.each([
    ["PublishToolInputSchema", PublishToolInputSchema],
    ["PublishToolInputNoDocSchema", PublishToolInputNoDocSchema],
  ])(
    "%s emits strict declared schemas for fileEntries, uploadId, and presenterNotesEntries",
    (_, schema) => {
      const js = z.toJSONSchema(schema, {
        io: "input",
        unrepresentable: "any",
      }) as {
        properties: Record<
          string,
          {
            type?: string;
            minLength?: number;
            anyOf?: unknown;
            oneOf?: unknown;
            items?: {
              type?: string;
              properties?: Record<string, unknown>;
              required?: string[];
              additionalProperties?: unknown;
              anyOf?: unknown;
              oneOf?: unknown;
            };
          }
        >;
      };

      const fe = js.properties.fileEntries;
      expect(fe?.type).toBe("array");
      expect(fe?.anyOf).toBeUndefined();
      expect(fe?.oneOf).toBeUndefined();
      expect(fe?.items?.type).toBe("object");
      expect(fe?.items?.additionalProperties).toBe(false);
      expect(fe?.items?.anyOf).toBeUndefined();
      expect(fe?.items?.oneOf).toBeUndefined();
      expect(Object.keys(fe?.items?.properties ?? {}).sort()).toEqual([
        "base64",
        "content",
        "path",
        "uploadId",
      ]);
      expect(fe?.items?.required).toEqual(["path"]);

      const uid = js.properties.uploadId;
      expect(uid?.type).toBe("string");
      expect(uid?.minLength).toBe(1);

      const pne = js.properties.presenterNotesEntries;
      expect(pne?.type).toBe("array");
      expect(pne?.items?.type).toBe("object");
      expect(pne?.items?.additionalProperties).toBe(false);
      expect(Object.keys(pne?.items?.properties ?? {}).sort()).toEqual([
        "notes",
        "slideId",
      ]);
      expect(pne?.items?.required).toEqual(["slideId", "notes"]);
    },
  );
});

import { SLIDES_LIMITS, type SlidesManifest } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  serializeSlidesManifestWithinLimit,
  syncSlidesManifestFromHtml,
} from "../../src/services/slides-manifest-sync.js";

const BASE_MANIFEST: SlidesManifest = {
  schemaVersion: 1,
  assets: ["hero.png"],
  slides: [
    {
      id: "title",
      title: "The context layer.",
      text: "Keep every artifact in one workspace.",
      alt: ["Hero mark"],
    },
    {
      id: "problem",
      title: "Problem",
      text: "Work gets lost in chat.",
      alt: [],
    },
  ],
};

const BASE_HTML = `<!doctype html>
<html>
<body>
  <div id="os-frame" class="os-frame" data-osd-canvas>
    <div class="os-page" data-idx="0">
      <section data-slide-id="title" class="slide">
        <header><span>Open Artifacts</span><span>01 / 02</span></header>
        <div>
          <h1>The live layer.</h1>
          <p>Keep every artifact in one workspace.</p>
          <svg><text>ignored-svg</text></svg>
        </div>
      </section>
    </div>
    <div class="os-page" data-idx="1" hidden>
      <section data-slide-id="problem" class="slide">
        <h2>Problem</h2>
        <p>Work gets lost in chat.</p>
      </section>
    </div>
  </div>
  <div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">2</span></div>
</body>
</html>`;

describe("syncSlidesManifestFromHtml (#5250 Phase 1)", () => {
  it("updates touched slide title/text while preserving untouched slides, assets, and alt", () => {
    const synced = syncSlidesManifestFromHtml(BASE_MANIFEST, BASE_HTML, [
      {
        locator: {
          kind: "element_path",
          path: "body > div:nth-of-type(1) > div:nth-of-type(1) > section:nth-of-type(1) > div:nth-of-type(1) > h1:nth-of-type(1)",
        },
        beforeText: "The context layer.",
        afterText: "The live layer.",
      },
    ]);
    expect(synced).not.toBeNull();
    expect(synced?.schemaVersion).toBe(1);
    expect(synced?.assets).toEqual(["hero.png"]);
    expect(synced?.slides[0]).toEqual({
      id: "title",
      title: "The live layer.",
      text: "Keep every artifact in one workspace.",
      alt: ["Hero mark"],
    });
    expect(synced?.slides[1]).toEqual(BASE_MANIFEST.slides[1]);
  });

  it("updates body text on a hidden slide without touching its heading title", () => {
    const updatedHtml = BASE_HTML.replace(
      "Work gets lost in chat.",
      "Work stays durable and versioned.",
    );
    const synced = syncSlidesManifestFromHtml(BASE_MANIFEST, updatedHtml, [
      {
        locator: {
          kind: "element_path",
          path: "body > div:nth-of-type(1) > div:nth-of-type(2) > section:nth-of-type(1) > p:nth-of-type(1)",
        },
        beforeText: "Work gets lost in chat.",
        afterText: "Work stays durable and versioned.",
      },
    ]);
    expect(synced?.slides[1]).toEqual({
      id: "problem",
      title: "Problem",
      text: "Work stays durable and versioned.",
      alt: [],
    });
    expect(synced?.slides[0]).toEqual(BASE_MANIFEST.slides[0]);
  });

  it("returns null when slide DOM count does not match slides.json", () => {
    const firstSlide = BASE_MANIFEST.slides[0];
    if (!firstSlide) throw new Error("missing fixture slide");
    const mismatched: SlidesManifest = {
      ...BASE_MANIFEST,
      slides: [firstSlide],
    };
    const synced = syncSlidesManifestFromHtml(mismatched, BASE_HTML, [
      {
        locator: {
          kind: "element_path",
          path: "body > div:nth-of-type(1) > div:nth-of-type(1) > section:nth-of-type(1) > div:nth-of-type(1) > h1:nth-of-type(1)",
        },
        beforeText: "The context layer.",
        afterText: "Changed",
      },
    ]);
    expect(synced).toBeNull();
  });

  it("preserves inline phrasing tags inside headings and paragraphs and updates title on descendant edit (#5250 review)", () => {
    const html = `<!doctype html>
<html><body>
  <div id="os-frame" class="os-frame" data-osd-canvas>
    <div class="os-page" data-idx="0">
      <section data-slide-id="hero" class="slide">
        <h1>Ideas<br><em>into action.</em></h1>
        <p>Ship <strong>faster</strong> with <span class="accent">clarity</span>.</p>
      </section>
    </div>
    <div class="os-page" data-idx="1" hidden>
      <section data-slide-id="build" class="slide">
        <h1>Build <span class="accent">better</span></h1>
        <p>Untouched second slide.</p>
      </section>
    </div>
  </div>
</body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "hero",
          title: "Ideas into motion.",
          text: "Ship faster with clarity.",
          alt: [],
        },
        {
          id: "build",
          title: "Build faster",
          text: "Untouched second slide.",
          alt: [],
        },
      ],
    };

    const synced = syncSlidesManifestFromHtml(manifest, html, [
      {
        locator: {
          kind: "element_path",
          path: "body > div:nth-of-type(1) > div:nth-of-type(1) > section:nth-of-type(1) > h1:nth-of-type(1) > em:nth-of-type(1)",
        },
        beforeText: "into motion.",
        afterText: "into action.",
      },
      {
        locator: {
          kind: "element_path",
          path: "body > div:nth-of-type(1) > div:nth-of-type(2) > section:nth-of-type(1) > h1:nth-of-type(1) > span:nth-of-type(1)",
        },
        beforeText: "faster",
        afterText: "better",
      },
    ]);
    expect(synced?.slides[0]).toEqual({
      id: "hero",
      title: "Ideas into action.",
      text: "Ship faster with clarity.",
      alt: [],
    });
    expect(synced?.slides[1]).toEqual({
      id: "build",
      title: "Build better",
      text: "Untouched second slide.",
      alt: [],
    });
  });

  it("falls back to compact JSON and trims only edited text to stay within 64 KiB manifestBytes (#5250 review)", () => {
    // Build a manifest whose pretty-printed JSON exceeds 64 KiB while compact fits.
    const filler = "a".repeat(200);
    const slides = Array.from({ length: 240 }, (_, i) => ({
      id: `s-${i}`,
      title: `Slide ${i}`,
      text: filler,
      alt: [] as string[],
    }));
    const manifest: SlidesManifest = { schemaVersion: 1, assets: [], slides };
    const prettyLen = new TextEncoder().encode(
      `${JSON.stringify(manifest, null, 2)}\n`,
    ).byteLength;
    const compactLen = new TextEncoder().encode(
      JSON.stringify(manifest),
    ).byteLength;
    expect(prettyLen).toBeGreaterThan(SLIDES_LIMITS.manifestBytes);
    expect(compactLen).toBeLessThanOrEqual(SLIDES_LIMITS.manifestBytes);

    const resCompact = serializeSlidesManifestWithinLimit(manifest, manifest);
    expect(resCompact).not.toBeNull();
    expect(resCompact?.bytes.byteLength).toBeLessThanOrEqual(
      SLIDES_LIMITS.manifestBytes,
    );
    expect(resCompact?.json).not.toContain("\n  ");

    // Heavily multibyte text pushing even compact JSON past 64 KiB: trims only edited slide text.
    const multiSlides = Array.from({ length: 24 }, (_, i) => ({
      id: `m-${i}`,
      title: `Slide ${i}`,
      text: i === 0 ? "é".repeat(1600) : "é".repeat(1300),
      alt: [] as string[],
    }));
    const prevMulti: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: multiSlides.map((s, i) =>
        i === 0 ? { ...s, text: "é".repeat(10) } : s,
      ),
    };
    const nextMulti: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: multiSlides,
    };
    const resTrim = serializeSlidesManifestWithinLimit(nextMulti, prevMulti);
    expect(resTrim).not.toBeNull();
    expect(resTrim?.bytes.byteLength).toBeLessThanOrEqual(
      SLIDES_LIMITS.manifestBytes,
    );
    expect(resTrim?.manifest.slides[1]?.text).toBe(multiSlides[1]?.text);
  });
});

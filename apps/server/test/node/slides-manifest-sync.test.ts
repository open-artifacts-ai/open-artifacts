import type { SlidesManifest } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { syncSlidesManifestFromHtml } from "../../src/services/slides-manifest-sync.js";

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
});

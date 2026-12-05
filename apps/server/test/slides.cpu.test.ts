import { SLIDES_LIMITS } from "@oa/shared";
import { expect, it } from "vitest";
import { parseSlidesManifest } from "../src/services/slides.js";
import { budget, medianMs } from "./cpu-time.js";

it("validates a 64 KiB manifest with 250 slides and 48,000 text characters", async ({
  annotate,
}) => {
  const deck = JSON.stringify({
    schemaVersion: 1,
    assets: [],
    slides: Array.from({ length: SLIDES_LIMITS.slides }, (_, index) => ({
      id: `slide-${index}`,
      title: "",
      text: `${"text ".repeat(38)}ok`,
      alt: [],
    })),
  });
  const manifest = new TextEncoder().encode(
    deck.padEnd(SLIDES_LIMITS.manifestBytes),
  );
  expect(manifest.length).toBe(SLIDES_LIMITS.manifestBytes);
  expect(parseSlidesManifest(manifest).slides).toHaveLength(
    SLIDES_LIMITS.slides,
  );
  const ms = await medianMs(async () => parseSlidesManifest(manifest));
  await budget(annotate, "maximum Slides manifest", ms, 10);
});

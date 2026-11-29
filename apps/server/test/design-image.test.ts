import { expect, it } from "vitest";
import { validateDesignImage } from "../src/services/design-image.js";

const fixtures = {
  "image/png":
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==",
  // Multi-scan progressive JPEG.
  "image/jpeg":
    "/9j/2wBDAAYGBgYHBgcICAcKCwoLCg8ODAwODxYQERAREBYiFRkVFRkVIh4kHhweJB42KiYmKjY+NDI0PkxERExfWl98fKf/2wBDAQYGBgYHBgcICAcKCwoLCg8ODAwODxYQERAREBYiFRkVFRkVIh4kHhweJB42KiYmKjY+NDI0PkxERExfWl98fKf/wgARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAVAQEBAAAAAAAAAAAAAAAAAAAAB//aAAwDAQACEAMQAAAAhhQH/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPwB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwB//9k=",
  // Lossless WebP.
  "image/webp": "UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAAAdQolZVtf+BiOh/AAA=",
};
const bytes = (base64: string) =>
  Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

it.each(Object.entries(fixtures))(
  "decodes complete %s and rejects truncation",
  async (type, fixture) => {
    const image = bytes(fixture);
    await expect(
      validateDesignImage(image, type, "image"),
    ).resolves.toBeUndefined();
    await expect(
      validateDesignImage(image.subarray(0, image.length - 2), type, "image"),
    ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
  },
);

it("rejects a PNG with complete, CRC-valid chunks but an invalid IDAT stream", async () => {
  const corrupt = bytes(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAFElEQVRpbnZhbGlkIHpsaWIgcGF5bG9hZNnlkwYAAAAASUVORK5CYII=",
  );
  await expect(
    validateDesignImage(corrupt, "image/png", "image"),
  ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
});

it("limits dimensions before the pixel decode", async () => {
  const wide = bytes(
    "iVBORw0KGgoAAAANSUhEUgAAIAEAAAABCAAAAAC84hSCAAAAH0lEQVR4nO3BAQ0AAADCoPdPbQ43oAAAAAAAAACAfwMgAgABp80LZwAAAABJRU5ErkJggg==",
  );
  await expect(
    validateDesignImage(wide, "image/png", "image"),
  ).rejects.toMatchObject({
    code: "too_large",
    details: { reason: "design_image_dimensions" },
  });
});

it("rejects JPEG entropy truncation even when an EOI marker is present", async () => {
  const jpeg = bytes(fixtures["image/jpeg"]);
  const scan = jpeg.findIndex(
    (byte, index) => byte === 0xff && jpeg[index + 1] === 0xda,
  );
  const headerLength = new DataView(jpeg.buffer).getUint16(scan + 2);
  const end = scan + 2 + headerLength;
  const damaged = new Uint8Array(end + 2);
  damaged.set(jpeg.subarray(0, end));
  damaged.set([0xff, 0xd9], end);
  await expect(
    validateDesignImage(damaged, "image/jpeg", "image"),
  ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
});

it("checks PNG checksums independently of decoder tolerance", async () => {
  const png = bytes(fixtures["image/png"]);
  png[29] ^= 1; // Only the IHDR checksum changed.
  await expect(
    validateDesignImage(png, "image/png", "image"),
  ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
});

it("rejects a bad PNG Adler-32 even when the IDAT CRC was recomputed", async () => {
  const png = bytes(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJC/RNXYQAAAABJRU5ErkJggg==",
  );
  await expect(
    validateDesignImage(png, "image/png", "image"),
  ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
});

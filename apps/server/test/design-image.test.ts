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

const validate = (data: Uint8Array, type: string) => {
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === data.length) controller.close();
      else {
        controller.enqueue(data.subarray(offset, offset + 3));
        offset = Math.min(offset + 3, data.length);
      }
    },
  });
  return validateDesignImage(stream, data.length, type, "image");
};

it.each(Object.entries(fixtures))(
  "validates complete %s and rejects truncation",
  async (type, fixture) => {
    const image = bytes(fixture);
    await expect(validate(image, type)).resolves.toBeUndefined();
    await expect(
      validate(image.subarray(0, image.length - 2), type),
    ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
  },
);

it("accepts a PNG with complete, CRC-valid chunks and opaque IDAT bytes", async () => {
  const corrupt = bytes(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAFElEQVRpbnZhbGlkIHpsaWIgcGF5bG9hZNnlkwYAAAAASUVORK5CYII=",
  );
  await expect(validate(corrupt, "image/png")).resolves.toBeUndefined();
});

it("limits dimensions before the pixel decode", async () => {
  const wide = bytes(
    "iVBORw0KGgoAAAANSUhEUgAAIAEAAAABCAAAAAC84hSCAAAAH0lEQVR4nO3BAQ0AAADCoPdPbQ43oAAAAAAAAACAfwMgAgABp80LZwAAAABJRU5ErkJggg==",
  );
  await expect(validate(wide, "image/png")).rejects.toMatchObject({
    code: "too_large",
    details: { reason: "design_image_dimensions" },
  });
});

it("accepts JPEG with complete framing without decoding entropy", async () => {
  const jpeg = bytes(fixtures["image/jpeg"]);
  const scan = jpeg.findIndex(
    (byte, index) => byte === 0xff && jpeg[index + 1] === 0xda,
  );
  const headerLength = new DataView(jpeg.buffer).getUint16(scan + 2);
  const end = scan + 2 + headerLength;
  const damaged = new Uint8Array(end + 2);
  damaged.set(jpeg.subarray(0, end));
  damaged.set([0xff, 0xd9], end);
  await expect(validate(damaged, "image/jpeg")).resolves.toBeUndefined();
});

it("checks PNG checksums independently of decoder tolerance", async () => {
  const png = bytes(fixtures["image/png"]);
  png[29] ^= 1; // Only the IHDR checksum changed.
  await expect(validate(png, "image/png")).rejects.toMatchObject({
    details: { reason: "design_image_invalid" },
  });
});

it("treats a PNG payload with matching chunk CRC as opaque", async () => {
  const png = bytes(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJC/RNXYQAAAABJRU5ErkJggg==",
  );
  await expect(validate(png, "image/png")).resolves.toBeUndefined();
});

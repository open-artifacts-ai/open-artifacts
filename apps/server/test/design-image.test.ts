import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import {
  DESIGN_IMAGE_VALIDATION_TIMEOUT_MS,
  validateDesignImage,
} from "../src/services/design-image.js";
import { deferred } from "./helpers.js";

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

it("bounds an incomplete decoder response body and cancels the stream", async () => {
  const started = deferred<void>();
  const cancelled = deferred<void>();
  const body = new ReadableStream<Uint8Array>({
    pull: () => started.resolve(),
    cancel: () => cancelled.resolve(),
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = validateDesignImage(
      {
        ...env,
        IMAGES: {
          info: async () => ({ format: "image/png", width: 1, height: 1 }),
          input: () => ({
            transform: () => ({
              output: async () => ({
                response: () =>
                  new Response(body, {
                    headers: { "content-type": "image/png" },
                  }),
              }),
            }),
          }),
        } as unknown as typeof env.IMAGES,
      },
      bytes(fixtures["image/png"]),
      "image/png",
      "image",
    );
    const rejection = expect(result).rejects.toMatchObject({
      details: { reason: "design_image_validation_unavailable" },
    });
    await started.promise;
    await vi.advanceTimersByTimeAsync(DESIGN_IMAGE_VALIDATION_TIMEOUT_MS);
    await rejection;
    await cancelled.promise;
  } finally {
    vi.useRealTimers();
  }
});

it.each(Object.entries(fixtures))(
  "decodes complete %s and rejects truncation",
  async (type, fixture) => {
    const image = bytes(fixture);
    await expect(
      validateDesignImage(env, image, type, "image"),
    ).resolves.toBeUndefined();
    await expect(
      validateDesignImage(
        env,
        image.subarray(0, image.length - 2),
        type,
        "image",
      ),
    ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
  },
);

it("rejects a PNG with complete, CRC-valid chunks but an invalid IDAT stream", async () => {
  const corrupt = bytes(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAFElEQVRpbnZhbGlkIHpsaWIgcGF5bG9hZNnlkwYAAAAASUVORK5CYII=",
  );
  await expect(
    validateDesignImage(env, corrupt, "image/png", "image"),
  ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
});

it("limits dimensions before the pixel decode and fails closed without the binding", async () => {
  const wide = bytes(
    "iVBORw0KGgoAAAANSUhEUgAAIAEAAAABCAAAAAC84hSCAAAAH0lEQVR4nO3BAQ0AAADCoPdPbQ43oAAAAAAAAACAfwMgAgABp80LZwAAAABJRU5ErkJggg==",
  );
  await expect(
    validateDesignImage(env, wide, "image/png", "image"),
  ).rejects.toMatchObject({
    code: "too_large",
    details: { reason: "design_image_dimensions" },
  });
  await expect(
    validateDesignImage(
      { ...env, IMAGES: undefined },
      bytes(fixtures["image/png"]),
      "image/png",
      "image",
    ),
  ).rejects.toMatchObject({
    details: { reason: "design_image_validation_unavailable" },
  });
});

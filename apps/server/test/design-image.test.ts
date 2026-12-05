import { env } from "cloudflare:workers";
import { crc32 } from "node:zlib";
import { expect, it } from "vitest";
import {
  validateDesignImage,
  validateDesignR2Image,
} from "../src/services/design-image.js";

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

it.each([
  [24, 0],
  [24, 4],
  [25, 1],
  [26, 1],
  [27, 1],
  [28, 2],
])(
  "rejects invalid PNG IHDR byte %s = %s even with valid CRC",
  async (offset, value) => {
    const png = bytes(fixtures["image/png"]);
    png[offset] = value;
    new DataView(png.buffer).setUint32(29, crc32(png.subarray(12, 29)));
    await expect(validate(png, "image/png")).rejects.toMatchObject({
      details: { reason: "design_image_invalid" },
    });
  },
);

it.each([
  [
    "SOF count mismatch",
    [255, 192, 0, 11, 8, 0, 1, 0, 1, 2, 1, 17, 0],
    [255, 218, 0, 8, 1, 1, 0, 0, 63, 0],
  ],
  [
    "empty SOS",
    [255, 192, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0],
    [255, 218, 0, 2],
  ],
  [
    "unknown SOS selector",
    [255, 192, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0],
    [255, 218, 0, 8, 1, 2, 0, 0, 63, 0],
  ],
  [
    "invalid SOS table selector",
    [255, 192, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0],
    [255, 218, 0, 8, 1, 1, 4, 0, 63, 0],
  ],
] as const)("rejects a JPEG with %s", async (_name, frame, scan) => {
  const jpeg = Uint8Array.of(255, 216, ...frame, ...scan, 255, 217);
  await expect(validate(jpeg, "image/jpeg")).rejects.toMatchObject({
    details: { reason: "design_image_invalid" },
  });
});

// These fixtures exercise frame and scan headers while leaving entropy opaque.
function jpegHeaders(
  marker: number,
  precision: number,
  scan: readonly number[],
  count = 1,
  tables = 0,
) {
  const data = [
    255,
    216,
    255,
    marker,
    0,
    8 + 3 * count,
    precision,
    0,
    1,
    0,
    1,
    count,
  ];
  for (let id = 1; id <= count; id++) data.push(id, 17, 0);
  data.push(255, 218, 0, 6 + 2 * count, count);
  for (let id = 1; id <= count; id++) data.push(id, tables);
  return Uint8Array.of(...data, ...scan, 255, 217);
}

it.each([
  [0xc0, [8], [0, 12], [0, 63, 0]],
  [0xc1, [8, 12], [0, 10], [0, 63, 0]],
  [0xc2, [8, 12], [0, 10], [0, 0, 0]],
  [0xc3, [2, 16], [1, 17], [1, 0, 0]],
  [0xc5, [8, 12], [0, 10], [0, 63, 0]],
  [0xc6, [8, 12], [0, 10], [0, 0, 0]],
  [0xc7, [2, 16], [1, 17], [0, 0, 0]],
  [0xc9, [8, 12], [0, 10], [0, 63, 0]],
  [0xca, [8, 12], [0, 10], [0, 0, 0]],
  [0xcb, [2, 16], [1, 17], [1, 0, 0]],
  [0xcd, [8, 12], [0, 10], [0, 63, 0]],
  [0xce, [8, 12], [0, 10], [0, 0, 0]],
  [0xcf, [2, 16], [1, 17], [0, 0, 0]],
] as const)(
  "checks sample precision for JPEG marker %i",
  async (marker, allowed, invalid, scan) => {
    for (const precision of allowed)
      await expect(
        validate(jpegHeaders(marker, precision, scan), "image/jpeg"),
      ).resolves.toBeUndefined();
    for (const precision of invalid)
      await expect(
        validate(jpegHeaders(marker, precision, scan), "image/jpeg"),
      ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
  },
);

it.each([
  ["sequential spectral bounds", 0xc0, 8, [1, 63, 0], 1, 0],
  ["sequential approximation", 0xc1, 12, [0, 63, 1], 1, 0],
  ["progressive DC range", 0xc2, 8, [0, 4, 0], 1, 0],
  ["progressive AC interleave", 0xca, 12, [1, 63, 0], 2, 0],
  ["progressive AC range", 0xc6, 8, [9, 8, 0], 1, 0],
  ["progressive refinement", 0xce, 12, [1, 63, 0x31], 1, 0],
  ["progressive approximation bound", 0xc2, 8, [0, 0, 14], 1, 0],
  ["lossless predictor", 0xc3, 8, [0, 0, 0], 1, 0],
  ["differential lossless predictor", 0xcf, 8, [1, 0, 0], 1, 0],
  ["lossless spectral end", 0xcb, 16, [1, 1, 0], 1, 0],
  ["lossless approximation high", 0xcb, 16, [1, 0, 16], 1, 0],
  ["lossless point transform", 0xcb, 8, [1, 0, 8], 1, 0],
  ["lossless AC selector", 0xc7, 16, [0, 0, 0], 1, 1],
] as const)(
  "rejects invalid JPEG %s",
  async (_name, marker, precision, scan, count, tables) => {
    await expect(
      validate(
        jpegHeaders(marker, precision, scan, count, tables),
        "image/jpeg",
      ),
    ).rejects.toMatchObject({ details: { reason: "design_image_invalid" } });
  },
);

it.each([
  [0xc0, 8, [0, 63, 0], 4, 0x11],
  [0xc2, 8, [0, 0, 0], 4, 0],
  [0xca, 12, [1, 63, 0x21], 1, 0x0f],
  [0xcb, 16, [7, 0, 15], 1, 0xf0],
] as const)(
  "accepts JPEG header combination for marker %i",
  async (marker, precision, scan, count, tables) => {
    await expect(
      validate(
        jpegHeaders(marker, precision, scan, count, tables),
        "image/jpeg",
      ),
    ).resolves.toBeUndefined();
  },
);

it("validates PNG chunks and a short tail across reusable R2 reader buffers", async () => {
  const original = bytes(fixtures["image/png"]);
  const payloadLength = 128 * 1024 - 43;
  const png = new Uint8Array(original.length + payloadLength + 12);
  const offset = 33; // After IHDR.
  png.set(original.subarray(0, offset));
  const view = new DataView(png.buffer);
  view.setUint32(offset, payloadLength);
  view.setUint32(offset + 4, 0x72614e64); // Private ancillary chunk.
  const crcOffset = offset + 8 + payloadLength;
  view.setUint32(crcOffset, crc32(png.subarray(offset + 4, crcOffset)));
  png.set(original.subarray(offset), crcOffset + 4);

  const key = `test/design-image/${crypto.randomUUID()}`;
  async function store(data: Uint8Array) {
    await env.FILES.put(key, data);
    const object = await env.FILES.get(key);
    if (!object) throw new Error("Missing test object");
    return object;
  }

  try {
    const valid = await store(png);
    await expect(
      validateDesignR2Image(valid, "image/png", "image"),
    ).resolves.toBeUndefined();
    expect(valid.body.locked).toBe(false);

    const badCrc = png.slice();
    badCrc[crcOffset] ^= 1;
    for (const data of [badCrc, png.subarray(0, -1)]) {
      const invalid = await store(data);
      await expect(
        validateDesignR2Image(invalid, "image/png", "image"),
      ).rejects.toMatchObject({
        details: { reason: "design_image_invalid" },
      });
      expect(invalid.body.locked).toBe(false);
    }
  } finally {
    await env.FILES.delete(key);
  }
});

function largePng() {
  const original = bytes(fixtures["image/png"]);
  const png = new Uint8Array(131_073);
  const offset = 33;
  const payloadLength = png.length - original.length - 12;
  const crcOffset = offset + 8 + payloadLength;
  const view = new DataView(png.buffer);
  png.set(original.subarray(0, offset));
  view.setUint32(offset, payloadLength);
  view.setUint32(offset + 4, 0x72614e64);
  view.setUint32(crcOffset, crc32(png.subarray(offset + 4, crcOffset)));
  png.set(original.subarray(offset), crcOffset + 4);
  return png;
}

function imageObject(body: unknown, size: number): R2ObjectBody {
  return { body, size } as R2ObjectBody;
}

it("uses the default reader on a large ordinary non-byte stream", async () => {
  const png = largePng();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(png);
      controller.close();
    },
  });
  await expect(
    validateDesignR2Image(imageObject(body, png.length), "image/png", "image"),
  ).resolves.toBeUndefined();
  expect(body.locked).toBe(false);
});

it("releases an unused BYOB reader without readAtLeast before falling back", async () => {
  const png = largePng();
  const body = new ReadableStream({
    type: "bytes",
    start(controller) {
      controller.enqueue(png.slice());
      controller.close();
    },
  });
  const withoutExtension = {
    getReader(options?: ReadableStreamGetReaderOptions) {
      if (!options) return body.getReader();
      const reader = body.getReader({ mode: "byob" });
      return { releaseLock: () => reader.releaseLock() };
    },
  };
  await expect(
    validateDesignR2Image(
      imageObject(withoutExtension, png.length),
      "image/png",
      "image",
    ),
  ).resolves.toBeUndefined();
  expect(body.locked).toBe(false);
});

it("preserves locked-stream acquisition errors without attempting another reader", async () => {
  const body = new ReadableStream({ type: "bytes" });
  const existingReader = body.getReader();
  const modes: (string | undefined)[] = [];
  const locked = {
    get locked() {
      return body.locked;
    },
    getReader(options?: ReadableStreamGetReaderOptions) {
      modes.push(options?.mode);
      return body.getReader({ mode: "byob" });
    },
  };
  try {
    await expect(
      validateDesignR2Image(imageObject(locked, 131_073), "image/png", "image"),
    ).rejects.toBeInstanceOf(TypeError);
    expect(modes).toEqual(["byob"]);
    expect(body.locked).toBe(true);
  } finally {
    existingReader.releaseLock();
  }
});

it.each(["early EOF", "read failure", "cancel failure"] as const)(
  "does not reacquire a reader on %s and always releases the lock",
  async (failure) => {
    const png = largePng();
    const readError = new Error("controlled read failure");
    const cancelError = new Error("controlled cancel failure");
    const modes: (string | undefined)[] = [];
    const reads: number[] = [];
    let cleanedUp = false;
    let released = false;
    const body = {
      getReader(options?: ReadableStreamGetReaderOptions) {
        modes.push(options?.mode);
        return {
          async readAtLeast(minimum: number, buffer: Uint8Array) {
            const offset = reads.length * minimum;
            reads.push(minimum);
            if (failure === "read failure") throw readError;
            if (failure === "early EOF" && offset >= 131_072) {
              return { done: true };
            }
            const part = png.subarray(offset, offset + minimum);
            buffer.set(part);
            return { done: false, value: buffer.subarray(0, part.length) };
          },
          async cancel() {
            cleanedUp = true;
            if (failure !== "early EOF") throw cancelError;
          },
          releaseLock() {
            released = true;
          },
        };
      },
    };
    const validation = validateDesignR2Image(
      imageObject(body, png.length),
      "image/png",
      "image",
    );
    if (failure === "early EOF") {
      await expect(validation).rejects.toMatchObject({
        details: { reason: "design_image_invalid" },
      });
    } else {
      await expect(validation).rejects.toBe(
        failure === "read failure" ? readError : cancelError,
      );
    }
    expect(modes).toEqual(["byob"]);
    expect(reads).toEqual(
      failure === "read failure" ? [65_536] : [65_536, 65_536, 65_536],
    );
    expect(cleanedUp).toBe(true);
    expect(released).toBe(true);
  },
);

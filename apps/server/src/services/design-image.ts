import { crc32 } from "node:zlib";
import {
  DESIGN_IMAGE_MAX_PIXELS,
  DESIGN_IMAGE_MAX_SIDE,
  LIMITS,
} from "@oa/shared";
import { ApiError } from "../http/errors.js";

class InvalidImage extends Error {}

function requireImage(condition: unknown): asserts condition {
  if (!condition) throw new InvalidImage();
}

type ImageStreamReader = Pick<
  ReadableStreamDefaultReader<Uint8Array>,
  "read" | "cancel" | "releaseLock"
>;

/** Retain only the current input chunk and a small header across stream reads. */
class ImageReader {
  private chunk = new Uint8Array() as Uint8Array<ArrayBufferLike>;
  private offset = 0;

  constructor(
    private readonly reader: ImageStreamReader,
    public remaining: number,
  ) {}

  private async refill() {
    while (this.offset === this.chunk.length) {
      const item = await this.reader.read();
      requireImage(!item.done);
      this.chunk = item.value;
      this.offset = 0;
    }
  }

  async take(n: number) {
    requireImage(n <= this.remaining);
    const result = new Uint8Array(n);
    for (let written = 0; written < n; ) {
      await this.refill();
      const size = Math.min(n - written, this.chunk.length - this.offset);
      result.set(this.chunk.subarray(this.offset, this.offset + size), written);
      this.offset += size;
      this.remaining -= size;
      written += size;
    }
    return new DataView(result.buffer);
  }

  async skip(n: number, checksum?: number) {
    requireImage(n <= this.remaining);
    while (n) {
      await this.refill();
      const size = Math.min(n, this.chunk.length - this.offset);
      if (checksum !== undefined)
        checksum = crc32(
          this.chunk.subarray(this.offset, this.offset + size),
          checksum,
        );
      this.offset += size;
      this.remaining -= size;
      n -= size;
    }
    return checksum;
  }

  async marker(scan: boolean) {
    let prefix = false;
    while (this.remaining) {
      await this.refill();
      const end = Math.min(this.chunk.length, this.offset + this.remaining);
      const start = this.offset;
      for (; this.offset < end; ) {
        if (!prefix) {
          const at = scan ? this.chunk.indexOf(0xff, this.offset) : this.offset;
          if (at < 0 || at >= end) {
            this.offset = end;
            break;
          }
          requireImage(this.chunk[at] === 0xff);
          this.offset = at + 1;
          prefix = true;
        }
        if (this.offset === end) break;
        const marker = this.chunk[this.offset++];
        if (marker === 0xff) continue;
        if (scan && (!marker || (marker >= 0xd0 && marker <= 0xd7))) {
          prefix = false;
          continue;
        }
        this.remaining -= this.offset - start;
        return marker;
      }
      this.remaining -= this.offset - start;
    }
    throw new InvalidImage();
  }
}

const pngDepths: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

async function png(input: ImageReader) {
  const signature = await input.take(8);
  requireImage(
    signature.getUint32(0) === 0x89504e47 &&
      signature.getUint32(4) === 0x0d0a1a0a,
  );
  const first = await input.take(8);
  requireImage(first.getUint32(0) === 13 && first.getUint32(4) === 0x49484452);
  const header = await input.take(13);
  const dimensions = [header.getUint32(0), header.getUint32(4)] as const;
  requireImage(
    pngDepths[header.getUint8(9)]?.includes(header.getUint8(8)) &&
      header.getUint8(10) === 0 &&
      header.getUint8(11) === 0 &&
      header.getUint8(12) <= 1,
  );
  const headerCrc = crc32(header, crc32(new Uint8Array(first.buffer, 4)));
  requireImage((await input.take(4)).getUint32(0) === headerCrc);
  let data = false;
  for (let chunks = 1; chunks < 4096; chunks++) {
    const chunk = await input.take(8);
    const size = chunk.getUint32(0);
    const kind = chunk.getUint32(4);
    requireImage(kind !== 0x49484452 && kind !== 0x6163544c);
    const actualCrc = await input.skip(
      size,
      crc32(new Uint8Array(chunk.buffer, 4)),
    );
    requireImage((await input.take(4)).getUint32(0) === actualCrc);
    if (kind === 0x49444154 && size) data = true;
    if (kind === 0x49454e44) {
      requireImage(data && !size && !input.remaining);
      return dimensions;
    }
  }
  throw new InvalidImage();
}

// T.81 Table B.1 and Annexes F, G, H and J. The differential modes
// retain their existing single-frame header checks, without parsing a hierarchy.
type JpegMode =
  | "baseline"
  | "sequential"
  | "progressive"
  | "lossless"
  | "differential-lossless";

const jpegModes = new Map<number, JpegMode>([
  [0xc0, "baseline"],
  [0xc1, "sequential"],
  [0xc2, "progressive"],
  [0xc3, "lossless"],
  [0xc5, "sequential"],
  [0xc6, "progressive"],
  [0xc7, "differential-lossless"],
  [0xc9, "sequential"],
  [0xca, "progressive"],
  [0xcb, "lossless"],
  [0xcd, "sequential"],
  [0xce, "progressive"],
  [0xcf, "differential-lossless"],
] as const);

function validJpegPrecision(mode: JpegMode, precision: number) {
  if (mode === "baseline") return precision === 8;
  if (mode === "lossless" || mode === "differential-lossless")
    return precision >= 2 && precision <= 16;
  return precision === 8 || precision === 12;
}

function validJpegScan(
  mode: JpegMode,
  precision: number,
  components: number,
  params: DataView,
) {
  const start = params.getUint8(0);
  const end = params.getUint8(1);
  const high = params.getUint8(2) >> 4;
  const low = params.getUint8(2) & 15;
  if (mode === "progressive")
    return (
      (start === 0
        ? end === 0
        : components === 1 && start <= end && end <= 63) &&
      high <= 13 &&
      low <= 13 &&
      (high === 0 || high === low + 1)
    );
  if (mode === "lossless" || mode === "differential-lossless")
    return (
      (mode === "lossless" ? start >= 1 && start <= 7 : start === 0) &&
      end === 0 &&
      high === 0 &&
      low < precision
    );
  return start === 0 && end === 63 && high === 0 && low === 0;
}

// Scan for markers with native indexOf. Stuffed bytes and restart markers
// remain part of the scan, while actual segment headers count against the cap.
async function jpeg(input: ImageReader) {
  requireImage((await input.take(2)).getUint16(0) === 0xffd8);
  let scan = false;
  let hasScan = false;
  let dimensions: readonly [number, number] | undefined;
  const components = new Map<number, { index: number; units: number }>();
  let tableLimit = 0;
  let mode: JpegMode | undefined;
  let precision = 0;
  for (let segments = 0; segments < 4096; ) {
    const marker = await input.marker(scan);
    segments++;
    if (marker === 0xd9) {
      requireImage(hasScan && dimensions);
      return dimensions;
    }
    if (marker === 1) continue;
    requireImage(marker && marker !== 0xd8);
    const len = (await input.take(2)).getUint16(0) - 2;
    requireImage(len >= 0);
    const frameMode = jpegModes.get(marker);
    if (frameMode) {
      mode = frameMode;
      requireImage(len >= 6 && !dimensions);
      const frame = await input.take(6);
      precision = frame.getUint8(0);
      requireImage(validJpegPrecision(mode, precision));
      const count = frame.getUint8(5);
      requireImage(count > 0 && len === 6 + 3 * count);
      dimensions = [frame.getUint16(3), frame.getUint16(1)];
      // Preserve the existing 16-destination arithmetic compatibility.
      tableLimit = marker === 0xc0 ? 1 : marker >= 0xc9 ? 15 : 3;
      const entries = await input.take(3 * count);
      for (let i = 0; i < count; i++) {
        const id = entries.getUint8(3 * i);
        const sampling = entries.getUint8(3 * i + 1);
        const horizontal = sampling >> 4;
        const vertical = sampling & 15;
        requireImage(
          !components.has(id) &&
            horizontal >= 1 &&
            horizontal <= 4 &&
            vertical >= 1 &&
            vertical <= 4 &&
            entries.getUint8(3 * i + 2) <=
              (mode === "lossless" || mode === "differential-lossless" ? 0 : 3),
        );
        components.set(id, { index: i, units: horizontal * vertical });
      }
    } else if (marker === 0xda) {
      requireImage(dimensions && mode && len >= 6);
      const count = (await input.take(1)).getUint8(0);
      requireImage(count > 0 && count <= 4 && len === 4 + 2 * count);
      const selectors = await input.take(2 * count);
      let previous = -1;
      let units = 0;
      for (let i = 0; i < count; i++) {
        const component = components.get(selectors.getUint8(2 * i));
        const tables = selectors.getUint8(2 * i + 1);
        requireImage(
          component &&
            component.index > previous &&
            tables >> 4 <= tableLimit &&
            (tables & 15) <=
              (mode === "lossless" || mode === "differential-lossless"
                ? 0
                : tableLimit),
        );
        previous = component.index;
        units += component.units;
      }
      requireImage(count === 1 || units <= 10);
      requireImage(validJpegScan(mode, precision, count, await input.take(3)));
    } else await input.skip(len);
    scan = marker === 0xda;
    hasScan ||= scan;
  }
  throw new InvalidImage();
}

async function webp(input: ImageReader) {
  const header = await input.take(12);
  requireImage(
    header.getUint32(0) === 0x52494646 &&
      header.getUint32(4, true) === input.remaining + 4 &&
      header.getUint32(8) === 0x57454250,
  );
  let canvas: readonly [number, number] | undefined;
  let frame: readonly [number, number] | undefined;
  for (let chunks = 0; input.remaining && chunks < 4096; chunks++) {
    const chunk = await input.take(8);
    const kind = chunk.getUint32(0);
    const size = chunk.getUint32(4, true);
    let read = 0;
    requireImage(kind !== 0x414e494d && kind !== 0x414e4d46);
    if (kind === 0x56503858) {
      requireImage(!canvas && !frame && chunks === 0 && size === 10);
      const ext = await input.take(10);
      requireImage(!(ext.getUint8(0) & 2));
      canvas = [
        1 + (ext.getUint32(4, true) & 0xffffff),
        1 + (ext.getUint32(6, true) >>> 8),
      ];
      read = 10;
    } else if (kind === 0x56503820 || kind === 0x5650384c) {
      requireImage(!frame);
      read = kind === 0x56503820 ? 10 : 5;
      requireImage(size >= read);
      const data = await input.take(read);
      if (read === 10) {
        requireImage(
          !(data.getUint8(0) & 1) &&
            data.getUint8(3) === 0x9d &&
            data.getUint16(4) === 0x012a,
        );
        frame = [
          data.getUint16(6, true) & 0x3fff,
          data.getUint16(8, true) & 0x3fff,
        ];
      } else {
        requireImage(data.getUint8(0) === 0x2f);
        const bits = data.getUint32(1, true);
        requireImage(!(bits >>> 29));
        frame = [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
      }
    }
    await input.skip(size - read + (size & 1));
  }
  requireImage(
    !input.remaining &&
      frame &&
      (!canvas || (canvas[0] === frame[0] && canvas[1] === frame[1])),
  );
  return frame;
}

export function checkDesignImageSize(size: number, path: string) {
  if (size > LIMITS.fileBytes)
    throw new ApiError("too_large", "Design images can be up to 25 MiB.", {
      path,
      reason: "design_image_dimensions",
    });
}

export async function validateDesignImage(
  source: ReadableStream<Uint8Array> | Uint8Array,
  size: number,
  type: string,
  path: string,
) {
  checkDesignImageSize(size, path);
  const reader = (
    source instanceof Uint8Array
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(source);
            controller.close();
          },
        })
      : source
  ).getReader();
  await validateImageReader(reader, size, type, path);
}

export async function validateDesignR2Image(
  object: R2ObjectBody,
  type: string,
  path: string,
) {
  const { body, size } = object;
  const bufferSize = 64 * 1024;
  if (size <= bufferSize) return validateDesignImage(body, size, type, path);
  checkDesignImageSize(size, path);

  // R2 serves a byte stream. Read into a bounded reusable buffer so a large
  // object does not require a JS continuation for every small runtime chunk.
  let reader: ReadableStreamBYOBReader & {
    // Workers extension missing from the DOM reader type.
    readAtLeast?(
      minBytes: number,
      view: Uint8Array<ArrayBuffer>,
    ): Promise<ReadableStreamReadResult<Uint8Array<ArrayBuffer>>>;
  };
  try {
    reader = body.getReader({ mode: "byob" });
  } catch (error) {
    // A non-byte stream rejects BYOB before any bytes have been consumed.
    if (!(error instanceof TypeError) || body.locked) throw error;
    return validateDesignImage(body, size, type, path);
  }
  if (!reader.readAtLeast) {
    reader.releaseLock();
    return validateDesignImage(body, size, type, path);
  }
  const readAtLeast = reader.readAtLeast.bind(reader);
  let buffer = new Uint8Array(bufferSize);
  await validateImageReader(
    {
      async read() {
        const result = await readAtLeast(bufferSize, buffer);
        // readAtLeast transfers ownership. Only the returned buffer remains
        // usable, and ImageReader consumes its previous view before reading.
        if (result.done) return { done: true, value: undefined };
        buffer = new Uint8Array(result.value.buffer);
        return result;
      },
      cancel: () => reader.cancel(),
      releaseLock: () => reader.releaseLock(),
    },
    size,
    type,
    path,
  );
}

async function validateImageReader(
  reader: ImageStreamReader,
  size: number,
  type: string,
  path: string,
) {
  const input = new ImageReader(reader, size);
  let validationFailed = false;
  try {
    const parser =
      type === "image/png"
        ? png
        : type === "image/jpeg"
          ? jpeg
          : type === "image/webp"
            ? webp
            : undefined;
    requireImage(parser);
    const [width, height] = await parser(input);
    requireImage(width && height);
    if (
      width > DESIGN_IMAGE_MAX_SIDE ||
      height > DESIGN_IMAGE_MAX_SIDE ||
      width * height > DESIGN_IMAGE_MAX_PIXELS
    )
      throw new ApiError(
        "too_large",
        "The image exceeds 8,192 px per side or 32 megapixels.",
        {
          path,
          reason: "design_image_dimensions",
        },
      );
  } catch (error) {
    validationFailed = true;
    if (error instanceof InvalidImage)
      throw new ApiError(
        "bad_request",
        "The image structure is incomplete or invalid. Choose a complete still PNG, JPEG or WebP.",
        {
          path,
          reason: "design_image_invalid",
        },
      );
    throw error;
  } finally {
    try {
      await reader.cancel();
    } catch (error) {
      // Preserve the primary failure if the stream also fails during cleanup.
      // biome-ignore lint/correctness/noUnsafeFinally: report cleanup failure only after successful validation
      if (!validationFailed) throw error;
    } finally {
      reader.releaseLock();
    }
  }
}

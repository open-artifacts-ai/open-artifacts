import {
  DESIGN_IMAGE_MAX_PIXELS,
  DESIGN_IMAGE_MAX_SIDE,
  LIMITS,
} from "@oa/shared";
import type { Env } from "../env.js";
import { readCappedRequest } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { sniffPicture } from "./picture-image.js";

// The decode service may tolerate missing terminators or render only the first
// frame. Check the container's boundaries before asking it to decode pixels.
function pngContainer(bytes: Uint8Array, view: DataView) {
  let hasData = false;
  for (
    let offset = 8, chunks = 0;
    offset + 12 <= bytes.length && chunks < 4096;
    chunks++
  ) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const end = offset + length + 12;
    if (end > bytes.length) return false;
    if (offset === 8 && (type !== 0x49484452 || length !== 13)) return false; // IHDR
    if (type === 0x6163544c) return false; // acTL, animated PNG
    if (type === 0x49444154 && length) hasData = true; // IDAT
    if (type === 0x49454e44)
      return hasData && length === 0 && end === bytes.length; // IEND
    offset = end;
  }
  return false;
}

function jpegContainer(bytes: Uint8Array, view: DataView) {
  let scan = false;
  let hasScan = false;
  for (let offset = 2; offset < bytes.length; ) {
    if (scan) {
      offset = bytes.indexOf(0xff, offset);
      if (offset < 0) return false;
    }
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    if (marker === 0xd9) return hasScan; // EOI
    if (marker === 0x01) continue; // TEM
    if (!marker || marker === 0xd8 || offset + 2 > bytes.length) return false;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    scan = marker === 0xda; // SOS
    hasScan ||= scan;
    offset += length;
  }
  return false;
}

function webpContainer(bytes: Uint8Array, view: DataView) {
  if (bytes.length < 20 || view.getUint32(4, true) + 8 !== bytes.length)
    return false;
  let hasData = false;
  let offset = 12;
  for (let chunks = 0; offset + 8 <= bytes.length && chunks < 4096; chunks++) {
    const type = view.getUint32(offset);
    const length = view.getUint32(offset + 4, true);
    const end = offset + 8 + length + (length & 1);
    if (end > bytes.length) return false;
    // VP8X animation flag, ANIM, ANMF
    if (
      (type === 0x56503858 && (length !== 10 || bytes[offset + 8] & 2)) ||
      type === 0x414e494d ||
      type === 0x414e4d46
    )
      return false;
    if ((type === 0x56503820 || type === 0x5650384c) && length) hasData = true; // VP8 / VP8L
    offset = end;
  }
  return hasData && offset === bytes.length;
}

function stream(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Validate original bytes without replacing them with the decoder's output. */
export async function validateDesignImage(
  env: Env,
  bytes: Uint8Array,
  type: string,
  path: string,
) {
  const invalid = () =>
    new ApiError(
      "bad_request",
      "This image is incomplete or could not be decoded. Choose a complete, still PNG, JPEG or WebP.",
      { path, reason: "design_image_invalid" },
    );
  const unavailable = () =>
    new ApiError(
      "internal",
      "Design image validation is unavailable. Try again later.",
      { path, reason: "design_image_validation_unavailable" },
    );
  if (bytes.length > LIMITS.fileBytes)
    throw new ApiError("too_large", "Design images can be up to 25 MiB.", {
      path,
    });
  if (sniffPicture(bytes) !== type) throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const complete =
    type === "image/png"
      ? pngContainer(bytes, view)
      : type === "image/jpeg"
        ? jpegContainer(bytes, view)
        : type === "image/webp" && webpContainer(bytes, view);
  if (!complete) throw invalid();
  const images = env.IMAGES;
  if (!images) throw unavailable();
  try {
    const info = await images.info(stream(bytes));
    if (info.format !== type || !("width" in info) || !("height" in info))
      throw invalid();
    const { width, height } = info;
    if (
      width <= 0 ||
      height <= 0 ||
      width > DESIGN_IMAGE_MAX_SIDE ||
      height > DESIGN_IMAGE_MAX_SIDE ||
      width * height > DESIGN_IMAGE_MAX_PIXELS
    )
      throw new ApiError(
        "too_large",
        "The image exceeds 8,192 px per side or 32 megapixels.",
        { path, reason: "design_image_dimensions" },
      );
    const response = (
      await images
        .input(stream(bytes))
        .transform({ width: 32, height: 32, fit: "scale-down" })
        .output({ format: "image/png" })
    ).response();
    if (!response.ok || response.headers.get("content-type") !== "image/png") {
      await response.body?.cancel().catch(() => {});
      if (response.status >= 500 || response.status === 429)
        throw unavailable();
      throw invalid();
    }
    if (!(await readCappedRequest(response, 64 * 1024)).length) throw invalid();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const code = (error as { code?: number } | null)?.code;
    if (code !== undefined && ![9412, 9520, 9523].includes(code))
      throw unavailable();
    throw invalid();
  }
}

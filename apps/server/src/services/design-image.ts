import { Buffer } from "node:buffer";
import { crc32, inflateSync } from "node:zlib";
import jpegFactory from "@jsquash/jpeg/codec/dec/mozjpeg_dec.js";
import jpegWasm from "@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm";
import { initEmscriptenModule } from "@jsquash/jpeg/utils.js";
import { decodeOnce as decodePng } from "@jsquash/png/codec/pkg/squoosh_png.js";
import pngWasm from "@jsquash/png/codec/pkg/squoosh_png_bg.wasm";
import webpFactory from "@jsquash/webp/codec/dec/webp_dec.js";
import webpWasm from "@jsquash/webp/codec/dec/webp_dec.wasm";
import {
  DESIGN_IMAGE_DECODE_MAX_BYTES,
  DESIGN_IMAGE_DECODE_MAX_PIXELS,
  DESIGN_IMAGE_MAX_SIDE,
  hasCompleteDesignImage,
} from "@oa/shared";
import { ApiError } from "../http/errors.js";
import { readPicture } from "./picture-image.js";

export function checkDesignImageSize(size: number, path: string) {
  if (size > DESIGN_IMAGE_DECODE_MAX_BYTES)
    throw new ApiError(
      "too_large",
      "The local image decoder can validate up to 8 MiB per image. Choose a smaller image.",
      { path, reason: "design_image_dimensions" },
    );
}

// The PNG codec ignores CRC and Adler-32. Framing is already checked here,
// so collect zero-copy views of IDAT while verifying each original chunk CRC.
function pngData(bytes: Uint8Array<ArrayBuffer>) {
  const data: Uint8Array<ArrayBuffer>[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 8; offset < bytes.length; ) {
    const crcOffset = offset + 8 + view.getUint32(offset);
    if (
      crc32(bytes.subarray(offset + 4, crcOffset)) !== view.getUint32(crcOffset)
    )
      return null;
    if (view.getUint32(offset + 4) === 0x49444154)
      data.push(bytes.subarray(offset + 8, crcOffset));
    offset = crcOffset + 4;
  }
  return data;
}

function hasValidPngStream(
  data: Uint8Array<ArrayBuffer>[],
  width: number,
  height: number,
) {
  // One 16-bit RGBA pixel is at most eight bytes. Adam7 uses fewer than
  // 2 * height + 8 filter bytes (one per nonempty row in each pass).
  try {
    inflateSync(Buffer.concat(data), {
      maxOutputLength: (8 * width + 2) * height + 8,
    });
    return true;
  } catch (error) {
    const { code } = error as { code?: string };
    if (
      code === "Z_DATA_ERROR" ||
      code === "Z_BUF_ERROR" ||
      code === "ERR_BUFFER_TOO_LARGE" ||
      // Workerd's native zlib may report a plain Error with the zlib text.
      (error instanceof Error &&
        /^(incorrect (header|data) check|unknown compression method|invalid (window size|block type|stored block lengths|distance too far back|distance code|literal\/length code)|unexpected end of file|need dictionary)$/.test(
          error.message,
        ))
    )
      return false;
    throw error;
  }
}

const decoders = {
  "image/png": (bytes: Uint8Array) => decodePng(pngWasm, bytes),
  "image/jpeg": async (bytes: Uint8Array<ArrayBuffer>) => {
    let incomplete = false;
    const decoder = await initEmscriptenModule(jpegFactory, jpegWasm, {
      printErr: (message: string) => {
        // MozJPEG otherwise fills in missing entropy data and returns pixels.
        incomplete ||=
          message.startsWith("Corrupt JPEG data:") ||
          message === "Premature end of JPEG file";
      },
    });
    try {
      const decoded = decoder.decode(bytes, false);
      return incomplete ? null : decoded;
    } catch (error) {
      if (incomplete) return null;
      throw error;
    }
  },
  "image/webp": async (bytes: Uint8Array<ArrayBuffer>) => {
    const decoder = await initEmscriptenModule(webpFactory, webpWasm);
    return decoder.decode(bytes);
  },
};

/** Decode for validation only. Original bytes are preserved in the manifest. */
export async function validateDesignImage(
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
      "Design image validation could not finish. Try saving again with the same upload. If it still fails, choose another image.",
      { path, reason: "design_image_validation_unavailable" },
    );
  checkDesignImageSize(bytes.length, path);
  if (!hasCompleteDesignImage(bytes, type)) throw invalid();
  const picture = readPicture(bytes, { checkWebpFrame: true });
  if (typeof picture === "string" || picture.type !== type) throw invalid();
  const { w, h } = picture;
  if (
    w > DESIGN_IMAGE_MAX_SIDE ||
    h > DESIGN_IMAGE_MAX_SIDE ||
    w * h > DESIGN_IMAGE_DECODE_MAX_PIXELS
  )
    throw new ApiError(
      "too_large",
      "The image exceeds 8,192 px per side or 4 megapixels. Choose a smaller image.",
      { path, reason: "design_image_dimensions" },
    );
  if (picture.type === "image/gif") throw invalid();

  try {
    if (picture.type === "image/png") {
      const original =
        bytes.buffer instanceof ArrayBuffer
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : Uint8Array.from(bytes);
      const data = pngData(original);
      if (!data || !hasValidPngStream(data, w, h)) throw invalid();
    }
    const input = picture.bytes;
    const decoded = await decoders[picture.type](
      input.buffer instanceof ArrayBuffer
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : Uint8Array.from(input),
    );
    if (!decoded || decoded.width !== w || decoded.height !== h)
      throw invalid();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (
      type === "image/png" &&
      error instanceof Error &&
      error.message === "`unwrap_throw` failed"
    )
      throw invalid();
    throw unavailable();
  }
}

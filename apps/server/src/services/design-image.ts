import {
  DESIGN_IMAGE_MAX_PIXELS,
  DESIGN_IMAGE_MAX_SIDE,
  hasCompleteDesignImage,
  LIMITS,
} from "@oa/shared";
import type { Env } from "../env.js";
import { readCappedRequest } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { sniffPicture } from "./picture-image.js";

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
  if (!hasCompleteDesignImage(bytes, type)) throw invalid();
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

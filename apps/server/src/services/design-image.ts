import {
  DESIGN_IMAGE_MAX_PIXELS,
  DESIGN_IMAGE_MAX_SIDE,
  hasCompleteDesignImage,
  LIMITS,
} from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { sniffPicture } from "./picture-image.js";

// Match the existing five-second outbound service budget in release.ts.
// Metadata, transformation and draining its result share this deadline.
export const DESIGN_IMAGE_VALIDATION_TIMEOUT_MS = 5000;

function decoderRejected(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: number; message?: string };
  return (
    code === 9412 ||
    code === 9520 ||
    // Workerd wraps an offline Images/libvips decode error as generic 9523.
    // A bare 9523 also covers service failure, so require the decoder diagnostic.
    (code === 9523 &&
      typeof message === "string" &&
      message.startsWith(
        "Unexpected error response 500: Error: vipspng: libpng read error",
      ))
  );
}

function stream(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function hasOutput(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
) {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return size > 0;
      size += value.byteLength;
      if (size > 64 * 1024) {
        cancel();
        return false;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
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
      "Design image validation is unavailable. Try saving again with the same upload. If it still fails, choose another image.",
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
  const deadline = new AbortController();
  const signal = deadline.signal;
  const timeout = setTimeout(
    () => deadline.abort(unavailable()),
    DESIGN_IMAGE_VALIDATION_TIMEOUT_MS,
  );
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
  const decode = async () => {
    const info = await images.info(stream(bytes));
    signal.throwIfAborted();
    if (info.format !== type) throw invalid();
    if (!("width" in info) || !("height" in info)) throw unavailable();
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
    if (
      signal.aborted ||
      !response.ok ||
      response.headers.get("content-type") !== "image/png"
    ) {
      void response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      const code = response.headers.get("cf-images-binding");
      if (code === "err=9412" || code === "err=9520") throw invalid();
      throw unavailable();
    }
    if (!response.body || !(await hasOutput(response.body, signal)))
      throw unavailable();
  };
  try {
    // The binding cannot take an abort signal. Late results stay inside this
    // validation task and cannot resume the caller that publishes the version.
    await Promise.race([expired, decode()]);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw decoderRejected(error) ? invalid() : unavailable();
  } finally {
    clearTimeout(timeout);
  }
}

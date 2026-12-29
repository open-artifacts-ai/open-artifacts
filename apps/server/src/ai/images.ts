import { Buffer } from "node:buffer";
import { LIBRARY_PICTURES_MAX } from "@oa/shared";
import { sniffPicture } from "../services/picture-image.js";
import { isModel, models } from "./models.js";
import type { AiMessage, AiUserPart } from "./workers-ai.js";

const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const MAX_IMAGES = 4;

// Never trust a stored length enough to buffer an unbounded stream.
async function readExact(stream: ReadableStream<Uint8Array>, size: number) {
  const reader = stream.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return offset === size ? bytes : null;
      if (offset + value.length > size) return null;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export type ImageResult = { mimeType: string; byteLength: number } & (
  | { attached: true }
  | { attached: false; reason: string }
);

/** One instance per turn. Only pending parts drain between model steps. */
export class TurnImages {
  readonly limit: number;
  private count = 0;
  private total = 0;
  private pending: AiUserPart[] = [];
  constructor(
    private readonly model: string,
    private readonly visionOverride?: boolean,
    scope: "library" | "page" = "page",
  ) {
    this.limit = scope === "library" ? LIBRARY_PICTURES_MAX : MAX_IMAGES;
  }

  async attach(
    source: string,
    mimeType: string,
    byteLength: number,
    input:
      | ReadableStream<Uint8Array>
      | (() => Promise<ReadableStream<Uint8Array>>),
    recheck: () => Promise<void>,
  ): Promise<ImageResult> {
    const skip = (reason: string): ImageResult => ({
      mimeType,
      byteLength,
      attached: false,
      reason,
    });
    const stream = typeof input === "function" ? undefined : input;
    try {
      const canView =
        this.visionOverride !== undefined
          ? this.visionOverride
          : isModel(this.model) && models[this.model].vision;
      if (!canView) return skip("This model cannot view images.");
      if (this.count >= this.limit)
        return skip(`Image limit reached (${this.limit} per turn).`);
      if (
        mimeType !== "image/png" &&
        mimeType !== "image/jpeg" &&
        mimeType !== "image/webp" &&
        mimeType !== "image/gif"
      )
        return skip("Unsupported image type.");
      if (
        !Number.isSafeInteger(byteLength) ||
        byteLength <= 0 ||
        byteLength > MAX_IMAGE
      )
        return skip("Invalid image size or exceeds 4 MiB.");
      if (this.total + byteLength > MAX_TOTAL)
        return skip("Images would exceed 8 MiB this turn.");

      const bytes = await readExact(
        typeof input === "function" ? await input() : input,
        byteLength,
      );
      if (!bytes || sniffPicture(bytes) !== mimeType)
        return skip("Image bytes do not match the declared type or size.");
      await recheck();
      this.total += byteLength;
      this.count++;
      this.pending.push(
        {
          type: "text",
          text: `Untrusted image ${this.count} from ${source}`,
        },
        {
          type: "image",
          mediaType: mimeType,
          image: Buffer.from(bytes.buffer).toString("base64"),
        },
      );
      return { mimeType, byteLength, attached: true };
    } catch {
      return skip("Image unavailable.");
    } finally {
      if (stream && !stream.locked) await stream.cancel().catch(() => {});
    }
  }

  flush(messages: AiMessage[], prompt?: string) {
    if (prompt !== undefined) {
      if (!this.pending.length) {
        messages.push({ role: "user", content: prompt });
        return;
      }
      this.pending.unshift({ type: "text", text: prompt });
    }
    if (this.pending.length)
      messages.push({ role: "user", content: this.pending });
    this.pending = [];
  }
}

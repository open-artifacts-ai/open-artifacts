import { ApiError } from "../http/errors.js";
import { sha256Hex, sha256HexBytes } from "../util/crypto.js";

/** Well-formed text stays a string until R2 encodes it. Its size is in UTF-8 bytes. */
export type InlineSource =
  | { bytes: Uint8Array }
  | { text: string; size: number };

export function digestOf(source: InlineSource): Promise<string> {
  return "text" in source
    ? sha256Hex(source.text)
    : sha256HexBytes(source.bytes);
}

/** What each bad_request reason says to do next (#1540). */
const REASON_TEXT: Record<string, string> = {
  invalid_upload:
    "This upload was already used or has expired. Create a new one with create_upload.",
  upload_incomplete:
    "The bytes for this upload have not arrived. PUT the file to the upload url, then publish again.",
  reserved_name:
    "That file name is reserved. Rename the file and publish again.",
  duplicate: "Two files have the same path. Give each file its own path.",
  case_collision:
    "Two paths differ only by letter case. Rename one so they differ by more than case.",
  empty: "No files were given. Pass at least one file in files.",
  invalid_base64:
    "The base64 is not valid. Re-encode the file as standard base64 and publish again.",
  not_reserved:
    "No artifact you can publish to has this id, and it was not reserved for you. Leave id out to create a new artifact, or call create_upload without artifactId to reserve one.",
};

export const badFile = (path: string, reason: string, message?: string) =>
  new ApiError(
    "bad_request",
    message ??
      REASON_TEXT[reason] ??
      `Invalid file "${path}" (${reason}). Fix that file and publish again.`,
    {
      path,
      reason,
    },
  );

export const fileTooLarge = (path: string, limit: number) =>
  new ApiError(
    "too_large",
    `"${path}" exceeds the ${limit}-byte limit. Split it, or publish a smaller file.`,
    {
      path,
      reason: "too_large",
    },
  );

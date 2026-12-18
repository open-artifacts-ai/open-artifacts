import { ApiError } from "../http/errors.js";

/** All and Unread updates share an opaque createdAt:id cursor. IDs may contain colons. */
export const encodeInboxCursor = (createdAt: number, id: string): string =>
  btoa(`${createdAt}:${id}`)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export const decodeInboxCursor = (s: string): { at: number; id: string } => {
  try {
    const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const i = raw.indexOf(":");
    const at = Number(raw.slice(0, i));
    const id = raw.slice(i + 1);
    if (i > 0 && Number.isInteger(at) && id) return { at, id };
  } catch {
    // falls through
  }
  throw new ApiError("bad_request", "Invalid cursor");
};

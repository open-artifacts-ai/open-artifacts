import {
  type NormalizeOriginOptions,
  normalizeInstanceOrigin,
} from "./origins.ts";

export type WorkspaceLink =
  | { action: "reject"; reason: "invalid" | "mismatch" }
  | { action: "pending" }
  | { action: "open"; url: string };

const invalid = { action: "reject", reason: "invalid" } as const;
// biome-ignore lint/suspicious/noControlCharactersInRegex: URL parsing strips some controls before validation.
const controls = /[\u0000-\u001f\u007f]/;

function workspacePath(path: string): boolean {
  if (path === "/") return true;
  const parts = path.slice(1).split("/");
  if (parts.at(-1) === "") parts.pop();
  // Check before WHATWG URL parsing can erase dot segments. Encoded
  // delimiters and another round of percent decoding must not change routes.
  for (const raw of parts) {
    const part = decodeURIComponent(raw);
    if (
      !part ||
      part === "." ||
      part === ".." ||
      controls.test(part) ||
      /[\\/%?#]/.test(part)
    )
      return false;
  }
  const [route] = parts;
  switch (route) {
    case "inbox":
    case "settings":
    case "agents":
      return true;
    case "a":
    case "f":
    case "folders":
      return parts.length >= 2;
    default:
      return /^@[^@]+$/.test(route) && parts.length >= 2;
  }
}

/** Only an authenticated origin can produce an open decision. Recheck pending links after sign-in. */
export function resolveWorkspaceLink(
  link: string,
  signedInOrigin: string | null,
  options: NormalizeOriginOptions = {},
): WorkspaceLink {
  if (controls.test(link)) return invalid;
  const envelope = /^open-artifacts:\/\/open\/?\?url=([^&#]+)$/i.exec(link);
  if (!envelope) return invalid;
  try {
    const raw = decodeURIComponent(envelope[1].replaceAll("+", " "));
    if (controls.test(raw) || raw.trim() !== raw || raw.includes("\\"))
      return invalid;
    const match = /^https?:\/\/([^/?#]+)(\/[^?#]*)?/i.exec(raw);
    if (!match || /[@%\s]/.test(match[1]) || !workspacePath(match[2] ?? "/"))
      return invalid;
    const origin = normalizeInstanceOrigin(raw, options);
    if (signedInOrigin === null) return { action: "pending" };
    if (origin !== normalizeInstanceOrigin(signedInOrigin, options)) {
      return { action: "reject", reason: "mismatch" };
    }
    return { action: "open", url: new URL(raw).href };
  } catch {
    return invalid;
  }
}

import {
  type NormalizeOriginOptions,
  normalizeInstanceOrigin,
  validateCanonicalInstanceOrigin,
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
    case "mine":
    case "shared":
    case "team":
      return parts.length === 1;
    case "a":
    case "f":
    case "folders":
      return parts.length >= 2;
    default:
      return (
        /^(?:@|%40)/i.test(route) &&
        /^@[^@]+$/.test(decodeURIComponent(route)) &&
        parts.length >= 2
      );
  }
}

export const DESKTOP_FOCUS_DEEP_LINK = "open-artifacts://focus";

/**
 * Strictly matches the exact raw parameterless focus/return deep link
 * (`open-artifacts://focus`), rejecting any trailing/extra slashes, normalized
 * dot-segments, query parameters, fragments, credentials, ports, extra path
 * segments, whitespace, or control characters so it can never carry secrets
 * or act as an open redirect.
 */
export function isDesktopFocusLink(link: string): boolean {
  if (controls.test(link)) return false;
  return /^open-artifacts:\/\/focus$/i.test(link);
}

const RAW_FOCUS_ATTEMPT_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters on focus links
  /^open-artifacts:\/\/(?:[^/?#]*@)?focus(?:[:/?#\s\u0000-\u001f\u007f]|$)/i;
const COMPACT_FOCUS_ATTEMPT_RE =
  /^open-artifacts:\/\/(?:[^/?#]*@)?focus(?:[:/?#]|$)/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips whitespace and control chars for fail-closed rejection matching
const FOCUS_COMPACT_STRIP_RE = /[\s\u0000-\u001f\u007f]+/g;

/**
 * Returns true for any `open-artifacts://` URI targeting the `focus` host
 * (including malformed variants with leading/trailing whitespace, embedded
 * tabs/control chars, trailing slashes, paths, queries, fragments,
 * credentials, or ports) so callers can fail closed silently without focusing
 * the window or falling through to workspace routing.
 */
export function isDesktopFocusAttempt(link: string): boolean {
  // Check both raw (leading-whitespace-stripped) and compacted forms strictly
  // for fail-closed rejection matching so inputs like "open-artifacts://focus extra",
  // "open-artifacts://focus\textra", " open-artifacts://focus ", and
  // "open-artifacts://fo\tcus" all fail closed with zero focus calls.
  // Acceptance strictly uses raw exact `isDesktopFocusLink` above.
  if (RAW_FOCUS_ATTEMPT_RE.test(link.trimStart())) return true;
  return COMPACT_FOCUS_ATTEMPT_RE.test(
    link.replace(FOCUS_COMPACT_STRIP_RE, ""),
  );
}

const HANDOFF_CODE_RE = /^[A-Za-z0-9_-]{32,128}$/;

export interface DesktopHandoffLink {
  readonly origin: string;
  readonly code: string;
}

/**
 * Strictly validates a Web -> Desktop single-use handoff deep link (#5851):
 * `open-artifacts://handoff?origin=<https-origin>&code=<single-use-code>`.
 * Rejects control characters, unexpected parameters, invalid origins, and malformed codes.
 */
export function parseDesktopHandoffLink(
  link: string,
  options: NormalizeOriginOptions = {},
): DesktopHandoffLink | null {
  if (controls.test(link) || link.includes("#")) return null;
  const envelope = /^open-artifacts:\/\/handoff\/?\?([^#]+)$/i.exec(link);
  if (!envelope) return null;
  try {
    const params = new URLSearchParams(envelope[1]);
    let count = 0;
    for (const key of params.keys()) {
      if (key !== "origin" && key !== "code") return null;
      count++;
    }
    if (count !== 2) return null;
    const rawOrigin = params.get("origin");
    const code = params.get("code");
    if (
      !rawOrigin ||
      !code ||
      controls.test(rawOrigin) ||
      rawOrigin.trim() !== rawOrigin ||
      rawOrigin.includes("\\") ||
      !HANDOFF_CODE_RE.test(code)
    ) {
      return null;
    }
    const parsedOrigin = new URL(rawOrigin);
    if (
      parsedOrigin.username ||
      parsedOrigin.password ||
      parsedOrigin.search ||
      parsedOrigin.hash ||
      (parsedOrigin.pathname !== "/" && parsedOrigin.pathname !== "")
    ) {
      return null;
    }
    const origin = validateCanonicalInstanceOrigin(rawOrigin, {
      ...options,
      allowBareHost: false,
    });
    return { origin, code };
  } catch {
    return null;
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

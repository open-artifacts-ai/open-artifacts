export type WorkspaceAddressKind = "Hosted workspace" | "Custom domain";

export type WorkspaceAddressResolution =
  | {
      readonly status: "empty";
      readonly url: "";
      readonly host: "";
      readonly kind: "";
      readonly error: "";
    }
  | {
      readonly status: "valid";
      readonly url: string;
      readonly host: string;
      readonly kind: WorkspaceAddressKind;
      readonly error: "";
    }
  | {
      readonly status: "invalid";
      readonly url: "";
      readonly host: "";
      readonly kind: "";
      readonly error: string;
    };

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects whitespace and ASCII control characters in workspace addresses
const WHITESPACE_OR_CONTROL_RE = /\s|[\u0000-\u001f\u007f]/;
const MAX_DOMAIN_LENGTH = 253;

/**
 * Resolves a single Workspace Address input into a normalized HTTPS origin
 * matching Edge-State #1 Multi-Tenant Sign-In DoR v4 (`8JEC9LSv77PPVd8a`).
 *
 * Accepts either:
 * - A hosted workspace slug (`acme` -> `https://acme.open-artifacts.app`)
 * - A hosted workspace domain (`acme.open-artifacts.app` or `https://acme.open-artifacts.app`)
 * - A custom HTTPS domain (`artifacts.example.com` or `https://artifacts.example.com`)
 */
export function resolveWorkspaceAddress(
  raw: string,
): WorkspaceAddressResolution {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { status: "empty", url: "", host: "", kind: "", error: "" };
  }
  if (/^http:\/\//i.test(trimmed)) {
    return {
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error: "Workspace address must use HTTPS.",
    };
  }
  if (WHITESPACE_OR_CONTROL_RE.test(trimmed)) {
    return {
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error: "Enter a workspace slug (like acme) or a valid HTTPS domain.",
    };
  }

  const hasScheme = /^https:\/\//i.test(trimmed);
  const stripped = trimmed
    .replace(/^https:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();

  if (!stripped) {
    return {
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error: "Enter a workspace slug (like acme) or a valid HTTPS domain.",
    };
  }

  if (!hasScheme && !stripped.includes(".")) {
    if (SLUG_RE.test(stripped)) {
      const host = `${stripped}.open-artifacts.app`;
      return {
        status: "valid",
        url: `https://${host}`,
        host,
        kind: "Hosted workspace",
        error: "",
      };
    }
    return {
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error: "Slugs can use lowercase letters, numbers, and hyphens.",
    };
  }

  if (stripped === "open-artifacts.app") {
    return {
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error:
        "Include your workspace name before .open-artifacts.app (for example: acme).",
    };
  }

  if (stripped.length <= MAX_DOMAIN_LENGTH && DOMAIN_RE.test(stripped)) {
    const isHosted =
      stripped.endsWith(".open-artifacts.app") &&
      stripped.split(".").length === 3;
    return {
      status: "valid",
      url: `https://${stripped}`,
      host: stripped,
      kind: isHosted ? "Hosted workspace" : "Custom domain",
      error: "",
    };
  }

  return {
    status: "invalid",
    url: "",
    host: "",
    kind: "",
    error: "Enter a workspace slug (like acme) or a valid HTTPS domain.",
  };
}

/**
 * Formats a previously saved workspace origin for pre-filling the Workspace Address input.
 * - `https://acme.open-artifacts.app` -> `"acme"`
 * - `https://artifacts.example.com` -> `"artifacts.example.com"`
 * - Bare `https://open-artifacts.app` or non-HTTPS / localhost origins -> `""`
 */
export function formatSavedWorkspaceInput(
  origin: string | null | undefined,
): string {
  if (!origin || typeof origin !== "string") return "";
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return "";
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    return "";
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "open-artifacts.app") return "";
  if (host.endsWith(".open-artifacts.app")) {
    const parts = host.split(".");
    const slug = parts[0] ?? "";
    if (parts.length === 3 && SLUG_RE.test(slug)) {
      return slug;
    }
  }
  if (host.length <= MAX_DOMAIN_LENGTH && DOMAIN_RE.test(host)) {
    return host;
  }
  return "";
}

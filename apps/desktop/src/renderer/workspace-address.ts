import {
  type DesktopHostedDomain,
  PROD_HOSTED_DOMAIN,
  parseKnownHostedDomain,
} from "../signup-origin.ts";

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

function normalizeHostedBaseDomain(
  hostedBaseDomain?: string,
): DesktopHostedDomain {
  return parseKnownHostedDomain(hostedBaseDomain) ?? PROD_HOSTED_DOMAIN;
}

/**
 * Resolves a single Workspace Address input into a normalized HTTPS origin
 * matching Edge-State #1 Multi-Tenant Sign-In DoR v4 (`8JEC9LSv77PPVd8a`).
 *
 * Accepts either:
 * - A hosted workspace slug (`acme` -> `https://acme.<hostedBaseDomain>`)
 * - A hosted workspace domain (`acme.<hostedBaseDomain>` or `https://acme.<hostedBaseDomain>`)
 * - A custom HTTPS domain (`artifacts.example.com` or `https://artifacts.example.com`)
 */
export function resolveWorkspaceAddress(
  raw: string,
  hostedBaseDomain?: string,
): WorkspaceAddressResolution {
  const baseDomain = normalizeHostedBaseDomain(hostedBaseDomain);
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
      const host = `${stripped}.${baseDomain}`;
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

  if (stripped === baseDomain || stripped === PROD_HOSTED_DOMAIN) {
    return {
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error: `Include your workspace name before .${stripped} (for example: acme).`,
    };
  }

  if (stripped.length <= MAX_DOMAIN_LENGTH && DOMAIN_RE.test(stripped)) {
    const isHosted =
      stripped.endsWith(`.${baseDomain}`) && stripped.split(".").length === 3;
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
 * - `https://acme.<hostedBaseDomain>` -> `"acme"`
 * - `https://artifacts.example.com` -> `"artifacts.example.com"`
 * - Bare `https://<hostedBaseDomain>` / `https://open-artifacts.app` or non-HTTPS / localhost origins -> `""`
 */
export function formatSavedWorkspaceInput(
  origin: string | null | undefined,
  hostedBaseDomain?: string,
): string {
  const baseDomain = normalizeHostedBaseDomain(hostedBaseDomain);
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
  if (host === baseDomain || host === PROD_HOSTED_DOMAIN) return "";
  if (host.endsWith(`.${baseDomain}`)) {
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

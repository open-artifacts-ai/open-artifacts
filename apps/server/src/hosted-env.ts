import { normalizeEmail, parseDomains } from "@oa/auth-core";
import { isEd25519Pkcs8 } from "./auth/ed25519-pkcs8.js";
import { MIN_DIRECTORY_KEY_LENGTH } from "./auth/keys.js";
import { parseReviewerPasswordHash } from "./auth/reviewer-hash.js";
import type { Env } from "./env.js";
import {
  hostedOptoutOn,
  platformUnsubscribeUrl,
} from "./services/hosted-optout.js";

const nonEmpty = (v: string | undefined): v is string =>
  typeof v === "string" && v.trim() !== "";

function parseHttpsOrigin(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

function hasProvider(raw: string | undefined, target: string): boolean {
  if (raw === undefined) return target === "access";
  return raw
    .split(",")
    .map((p) => p.trim())
    .includes(target);
}

/**
 * Pure cross-field validation for hosted (HOSTED=1) environments.
 * Returns an empty array when valid, or a list of human-readable errors.
 * Reuses the server's own validators (isEd25519Pkcs8, hostedOptoutOn,
 * platformUnsubscribeUrl, MIN_DIRECTORY_KEY_LENGTH) so rules stay in sync.
 */
export function validateHostedEnv(env: Partial<Env>): string[] {
  if (env.HOSTED !== "1") return [];
  const e = env as Env;
  const errors: string[] = [];

  if (hostedOptoutOn(e)) {
    if (!nonEmpty(e.BROKER_SIGNING_KEY)) {
      errors.push("OPTOUT_PLATFORM=on requires BROKER_SIGNING_KEY");
    } else if (!isEd25519Pkcs8(e.BROKER_SIGNING_KEY.trim())) {
      errors.push(
        "OPTOUT_PLATFORM=on requires BROKER_SIGNING_KEY to be a valid PKCS#8 Ed25519 key",
      );
    }
    if (!nonEmpty(e.OPTOUT_HASH_KEY)) {
      errors.push("OPTOUT_PLATFORM=on requires OPTOUT_HASH_KEY");
    }
    if (!nonEmpty(e.OPTOUT_UNSUBSCRIBE_URL)) {
      errors.push("OPTOUT_PLATFORM=on requires OPTOUT_UNSUBSCRIBE_URL");
    } else if (platformUnsubscribeUrl(e, "probe") === null) {
      errors.push(
        "OPTOUT_PLATFORM=on requires OPTOUT_UNSUBSCRIBE_URL to be an https URL without query or fragment",
      );
    }
  }

  // The membership index (cloud #849 Slice 3) reports through the same signed
  // gate: a hash key with no signing key could never sync.
  if (nonEmpty(e.MEMBER_HASH_KEY)) {
    if (!nonEmpty(e.BROKER_SIGNING_KEY)) {
      errors.push("MEMBER_HASH_KEY requires BROKER_SIGNING_KEY");
    } else if (!isEd25519Pkcs8(e.BROKER_SIGNING_KEY.trim())) {
      errors.push(
        "MEMBER_HASH_KEY requires BROKER_SIGNING_KEY to be a valid PKCS#8 Ed25519 key",
      );
    }
  }

  const authBrokerOrigin = nonEmpty(e.AUTH_BROKER_URL)
    ? parseHttpsOrigin(e.AUTH_BROKER_URL)
    : null;

  if (hasProvider(e.AUTH_PROVIDERS, "google")) {
    if (!nonEmpty(e.GOOGLE_CLIENT_ID)) {
      errors.push("AUTH_PROVIDERS includes google: requires GOOGLE_CLIENT_ID");
    }
    if (!nonEmpty(e.AUTH_BROKER_URL)) {
      errors.push(
        "AUTH_PROVIDERS includes google: requires AUTH_BROKER_URL under HOSTED=1",
      );
    } else if (!authBrokerOrigin) {
      errors.push(
        "AUTH_PROVIDERS includes google: AUTH_BROKER_URL must be a valid https URL",
      );
    }
    if (!nonEmpty(e.INSTALL_ID)) {
      errors.push(
        "AUTH_PROVIDERS includes google: requires INSTALL_ID for broker transport",
      );
    }
    if (!nonEmpty(e.BROKER_SIGNING_KEY)) {
      errors.push(
        "AUTH_PROVIDERS includes google: requires BROKER_SIGNING_KEY",
      );
    } else if (!isEd25519Pkcs8(e.BROKER_SIGNING_KEY)) {
      errors.push(
        "AUTH_PROVIDERS includes google: BROKER_SIGNING_KEY must be a valid PKCS#8 Ed25519 key",
      );
    }
  }

  if (
    nonEmpty(e.MICROSOFT_CLIENT_SECRET) ||
    nonEmpty(e.GITHUB_CLIENT_SECRET) ||
    nonEmpty(e.APPLE_CLIENT_SECRET) ||
    nonEmpty(e.APPLE_PRIVATE_KEY)
  ) {
    errors.push(
      "HOSTED=1 forbids direct sign-in provider secrets (MICROSOFT_CLIENT_SECRET / GITHUB_CLIENT_SECRET / APPLE_CLIENT_SECRET / APPLE_PRIVATE_KEY); use AUTH_BROKER_URL",
    );
  }

  if (
    nonEmpty(e.GOOGLE_DIRECTORY_CLIENT_ID) ||
    nonEmpty(e.GOOGLE_DIRECTORY_CLIENT_SECRET)
  ) {
    errors.push(
      "HOSTED=1 forbids direct directory credentials (GOOGLE_DIRECTORY_CLIENT_ID / GOOGLE_DIRECTORY_CLIENT_SECRET); use DIRECTORY_BROKER_URL",
    );
  }

  if (
    nonEmpty(e.GITHUB_MCP_CLIENT_ID) ||
    nonEmpty(e.GITHUB_MCP_CLIENT_SECRET) ||
    nonEmpty(e.SLACK_MCP_CLIENT_ID) ||
    nonEmpty(e.SLACK_MCP_CLIENT_SECRET) ||
    nonEmpty(e.GOOGLE_MCP_CLIENT_ID) ||
    nonEmpty(e.GOOGLE_MCP_CLIENT_SECRET)
  ) {
    errors.push(
      "HOSTED=1 forbids direct connector OAuth credentials (GITHUB_MCP_CLIENT_ID / GITHUB_MCP_CLIENT_SECRET / SLACK_MCP_CLIENT_ID / SLACK_MCP_CLIENT_SECRET / GOOGLE_MCP_CLIENT_ID / GOOGLE_MCP_CLIENT_SECRET); use AUTH_BROKER_URL",
    );
  }

  if (nonEmpty(e.DIRECTORY_BROKER_URL)) {
    const dirBrokerOrigin = parseHttpsOrigin(e.DIRECTORY_BROKER_URL);
    if (!dirBrokerOrigin) {
      errors.push("DIRECTORY_BROKER_URL must be a valid https URL");
    }
    if (parseDomains(e.AUTH_DOMAINS ?? "").domains.length === 0) {
      errors.push(
        "DIRECTORY_BROKER_URL requires AUTH_DOMAINS with at least one valid domain",
      );
    }
    if (!nonEmpty(e.INSTALL_ID)) {
      errors.push("DIRECTORY_BROKER_URL requires INSTALL_ID");
    }
    if (!nonEmpty(e.BROKER_SIGNING_KEY)) {
      errors.push("DIRECTORY_BROKER_URL requires BROKER_SIGNING_KEY");
    } else if (!isEd25519Pkcs8(e.BROKER_SIGNING_KEY)) {
      errors.push(
        "DIRECTORY_BROKER_URL requires BROKER_SIGNING_KEY to be a valid PKCS#8 Ed25519 key",
      );
    }
    if (
      typeof e.DIRECTORY_TOKEN_KEY !== "string" ||
      e.DIRECTORY_TOKEN_KEY.length < MIN_DIRECTORY_KEY_LENGTH
    ) {
      errors.push(
        `DIRECTORY_BROKER_URL requires DIRECTORY_TOKEN_KEY (${MIN_DIRECTORY_KEY_LENGTH}+ characters)`,
      );
    }
  }

  if (
    nonEmpty(e.REVIEWER_LOGIN_EMAIL) ||
    nonEmpty(e.REVIEWER_LOGIN_PASSWORD_HASH)
  ) {
    if (!nonEmpty(e.REVIEWER_LOGIN_EMAIL)) {
      errors.push("REVIEWER_LOGIN_PASSWORD_HASH requires REVIEWER_LOGIN_EMAIL");
    } else {
      const reviewerEmail = normalizeEmail(e.REVIEWER_LOGIN_EMAIL.trim());
      const ownerEmail = nonEmpty(e.OWNER_EMAIL)
        ? normalizeEmail(e.OWNER_EMAIL.trim())
        : null;
      if (!reviewerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reviewerEmail)) {
        errors.push("REVIEWER_LOGIN_EMAIL must be a valid email address");
      } else if (ownerEmail && reviewerEmail === ownerEmail) {
        errors.push("REVIEWER_LOGIN_EMAIL must not equal OWNER_EMAIL");
      }
    }
    if (!nonEmpty(e.REVIEWER_LOGIN_PASSWORD_HASH)) {
      errors.push("REVIEWER_LOGIN_EMAIL requires REVIEWER_LOGIN_PASSWORD_HASH");
    } else if (!parseReviewerPasswordHash(e.REVIEWER_LOGIN_PASSWORD_HASH)) {
      errors.push(
        "REVIEWER_LOGIN_PASSWORD_HASH must be a valid pbkdf2_sha256$100000$<salt>$<key> hash",
      );
    }
  }

  return errors;
}

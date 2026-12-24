import { normalizeEmail } from "@oa/auth-core";
import { type EntityKind, isId, isValidSlug, slugify } from "@oa/shared";

/**
 * #5718 Knowledge Graph Slice 1: pure deterministic extraction helpers.
 * Zero LLM cost, zero DB access, bounded linear-time scanning.
 */

export const MAX_EXTRACTED_LINKS = 200;
export const MAX_EXTRACTED_EMAILS = 100;

/**
 * Consumer webmail, privacy-relay, and placeholder domains that must NEVER
 * become canonical company entities.
 */
export const CONSUMER_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "hotmail.co.uk",
  "hotmail.fr",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.fr",
  "ymail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "aol.com",
  "zoho.com",
  "mail.com",
  "gmx.com",
  "gmx.net",
  "fastmail.com",
  "hey.com",
  "qq.com",
  "163.com",
  "126.com",
  "yandex.com",
  "yandex.ru",
  "tutanota.com",
  "tuta.io",
  "duck.com",
  "privaterelay.appleid.com",
  "invalid",
  "example",
  "localhost",
]);

const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Returns a normalized non-consumer domain from an email address, or null if
 * invalid, consumer webmail, erased placeholder (`removed+<id>@invalid`), or local.
 */
export function extractEmailDomain(
  email: string | null | undefined,
): string | null {
  if (!email) return null;
  const normalized = normalizeEmail(email.trim());
  if (!normalized) return null;
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at === normalized.length - 1) return null;
  const domain = normalized.slice(at + 1).toLowerCase();
  if (domain.endsWith(".invalid") || domain.endsWith(".local")) return null;
  if (CONSUMER_EMAIL_DOMAINS.has(domain)) return null;
  if (!DOMAIN_RE.test(domain)) return null;
  return domain;
}

/**
 * True for erased/synthetic addresses that should not become person entities.
 */
export function isSyntheticEmail(email: string | null | undefined): boolean {
  if (!email) return true;
  const normalized = normalizeEmail(email.trim());
  if (!normalized) return true;
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at === normalized.length - 1) return true;
  const domain = normalized.slice(at + 1).toLowerCase();
  return (
    domain === "invalid" ||
    domain.endsWith(".invalid") ||
    domain.endsWith(".local")
  );
}

const EMAIL_RE =
  /\b([a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,24})\b/g;

/** Extracts bounded, deduplicated normalized email addresses from prose/markup. */
export function extractEmails(text: string): string[] {
  if (!text || !text.includes("@")) return [];
  const out = new Set<string>();
  EMAIL_RE.lastIndex = 0;
  for (let m = EMAIL_RE.exec(text); m !== null; m = EMAIL_RE.exec(text)) {
    const raw = m[1];
    if (!raw) continue;
    const norm = normalizeEmail(raw);
    if (!norm || isSyntheticEmail(norm)) continue;
    out.add(norm);
    if (out.size >= MAX_EXTRACTED_EMAILS) break;
  }
  return [...out];
}

export type ExtractedInternalLinks = {
  ids: string[];
  slugRefs: Array<{ handle: string; slug: string }>;
};

// Matches `/a/<id>` whether bare, inside markdown links, HTML hrefs, or full URLs.
// Trailing boundary prevents matching mid-token suffixes.
const ARTIFACT_ID_LINK_RE =
  /(?:^|[\s([{"'<>=])(?:https?:\/\/[^\s/?#"'>]+)?\/a\/([A-Za-z0-9_-]{8,32})(?=$|[\s)\]}"'<>?#/.,:;!])/g;

// Matches `/@<handle>/<slug>` whether bare, inside markdown links, HTML hrefs, or full URLs.
const SLUG_LINK_RE =
  /(?:^|[\s([{"'<>=])(?:https?:\/\/[^\s/?#"'>]+)?\/@([a-zA-Z0-9][a-zA-Z0-9_-]{0,39})\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?=$|[\s)\]}"'<>?#.,:;!])/g;

/**
 * Extracts internal Open Artifacts links (`/a/<id>` and `/@<handle>/<slug>`)
 * from markdown, HTML, or plain text. Deduplicated and bounded.
 */
export function extractInternalLinks(text: string): ExtractedInternalLinks {
  if (!text || !text.includes("/")) return { ids: [], slugRefs: [] };
  const ids = new Set<string>();
  const slugKeys = new Set<string>();
  const slugRefs: Array<{ handle: string; slug: string }> = [];

  ARTIFACT_ID_LINK_RE.lastIndex = 0;
  for (
    let m = ARTIFACT_ID_LINK_RE.exec(text);
    m !== null;
    m = ARTIFACT_ID_LINK_RE.exec(text)
  ) {
    const candidate = m[1];
    if (!candidate || !isId(candidate)) continue;
    ids.add(candidate);
    if (ids.size >= MAX_EXTRACTED_LINKS) break;
  }

  SLUG_LINK_RE.lastIndex = 0;
  for (
    let m = SLUG_LINK_RE.exec(text);
    m !== null;
    m = SLUG_LINK_RE.exec(text)
  ) {
    const handle = m[1]?.toLowerCase();
    const slug = m[2]?.toLowerCase();
    if (!handle || !slug || !isValidSlug(slug)) continue;
    const key = `${handle}/${slug}`;
    if (slugKeys.has(key)) continue;
    slugKeys.add(key);
    slugRefs.push({ handle, slug });
    if (slugRefs.length >= MAX_EXTRACTED_LINKS) break;
  }

  return { ids: [...ids], slugRefs };
}

/** Builds a deterministic canonical key for an entity. */
export function canonicalEntityKey(
  kind: EntityKind,
  input: { explicitKey?: string; displayName: string },
): string {
  const raw = input.explicitKey?.trim();
  if (raw) {
    const lower = raw.toLowerCase();
    if (lower.includes(":")) return lower;
    if (kind === "person" && lower.includes("@"))
      return `email:${normalizeEmail(lower)}`;
    if (kind === "company" && DOMAIN_RE.test(lower)) return `domain:${lower}`;
    if (kind === "project") return `project:${lower}`;
    return `name:${slugify(lower) || lower}`;
  }
  const display = input.displayName.trim();
  if (kind === "person" && display.includes("@"))
    return `email:${normalizeEmail(display)}`;
  if (kind === "company") {
    const lower = display.toLowerCase();
    if (DOMAIN_RE.test(lower)) return `domain:${lower}`;
  }
  const slug = slugify(display) || display.toLowerCase();
  return `${kind === "project" ? "project" : "name"}:${slug}`;
}

/** Derives a human-readable display name from a normalized email address. */
export function displayNameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? email;
  const parts = local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase());
  return parts.length > 0 ? parts.join(" ") : email;
}

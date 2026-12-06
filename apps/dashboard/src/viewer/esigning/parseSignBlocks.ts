/**
 * Pure, safe parser for `data-oa-sign` party hints embedded in artifact HTML.
 *
 * Uses `DOMParser` (never executes scripts, never uses `innerHTML` or
 * `dangerouslySetInnerHTML`). All extracted attribute values are treated as
 * untrusted hints for pre-filling the host-chrome Request Signatures dialog
 * and are strictly validated/sanitized.
 */

export interface ParsedSignParty {
  name: string;
  email: string;
  role: string;
  org: string | null;
}

const MAX_HTML_LENGTH = 512 * 1024;
const MAX_NODES = 100;
const MAX_PARTIES = 25;
const MAX_NAME = 200;
const MAX_EMAIL = 320;
const MAX_ROLE = 80;
const MAX_ORG = 200;

// C0/C1 controls, bidi overrides, and zero-width characters.
function isUnsafeChar(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2069) ||
    cp === 0xfeff
  );
}

function stripUnsafeChars(input: string): string {
  let out = "";
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && !isUnsafeChar(cp)) out += ch;
  }
  return out;
}

// Reject angle brackets or script-like URI schemes in any hint field.
const DANGEROUS_CONTENT_RE = /[<>]|(?:javascript|vbscript|data)\s*:/i;

// Practical email check (no whitespace, angle brackets, or quotes).
const EMAIL_RE = /^[^\s@<>"'`,;:\\]+@[^\s@<>"'`,;:\\]+\.[^\s@<>"'`,;:\\]{2,}$/;

function sanitizeText(raw: string | null, maxLen: number): string | null {
  if (raw == null) return null;
  const cleaned = stripUnsafeChars(raw.slice(0, maxLen * 4))
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (DANGEROUS_CONTENT_RE.test(cleaned)) return null;
  return cleaned.slice(0, maxLen);
}

function sanitizeEmail(raw: string | null): string | null {
  if (raw == null) return null;
  const cleaned = stripUnsafeChars(raw.slice(0, MAX_EMAIL * 4))
    .trim()
    .toLowerCase();
  if (!cleaned || cleaned.length > MAX_EMAIL) return null;
  if (DANGEROUS_CONTENT_RE.test(cleaned)) return null;
  if (!EMAIL_RE.test(cleaned)) return null;
  return cleaned;
}

/**
 * Extract validated, deduplicated signer hints from `[data-oa-sign]` blocks
 * in an artifact HTML string.
 */
export function parseSignBlocks(html: string): ParsedSignParty[] {
  if (!html || typeof html !== "string") return [];
  if (typeof DOMParser === "undefined") return [];

  const boundedHtml =
    html.length > MAX_HTML_LENGTH ? html.slice(0, MAX_HTML_LENGTH) : html;
  const doc = new DOMParser().parseFromString(boundedHtml, "text/html");
  const nodes = doc.querySelectorAll("[data-oa-sign]");
  if (nodes.length === 0) return [];

  const parties: ParsedSignParty[] = [];
  const seenEmails = new Set<string>();
  const limit = Math.min(nodes.length, MAX_NODES);

  for (let i = 0; i < limit; i++) {
    if (parties.length >= MAX_PARTIES) break;
    const el = nodes[i];
    if (!el) continue;

    const email = sanitizeEmail(el.getAttribute("data-sign-email"));
    if (!email || seenEmails.has(email)) continue;

    const name = sanitizeText(el.getAttribute("data-sign-name"), MAX_NAME);
    if (!name) continue;

    const role =
      sanitizeText(el.getAttribute("data-sign-role"), MAX_ROLE) ?? "signer";
    const org = sanitizeText(el.getAttribute("data-sign-org"), MAX_ORG);

    seenEmails.add(email);
    parties.push({ name, email, role, org });
  }

  return parties;
}

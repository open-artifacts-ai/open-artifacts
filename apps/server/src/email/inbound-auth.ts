import { normalizeEmail } from "@oa/auth-core";
import type { EmailCaptureSenderPolicy } from "@oa/shared";

// Strict inbound SPF + DKIM authentication and sender policy enforcement (#5725).
// Reads only the outermost (topmost) `Authentication-Results` header added by
// a trusted receiving MTA so a sender-injected header cannot spoof a pass.

export type AuthCheckVerdict = {
  spf: string;
  dkim: string;
  dkimDomains: string[];
  envelopeFrom: string;
  headerFrom: string;
};

export type AuthCheckResult =
  | { ok: true; verdict: AuthCheckVerdict }
  | {
      ok: false;
      reason:
        | "missing_auth_results"
        | "untrusted_authserv"
        | "spf_not_pass"
        | "dkim_not_pass"
        | "dkim_unaligned"
        | "invalid_sender"
        | "sender_mismatch";
      verdict?: Partial<AuthCheckVerdict>;
    };

/** Strip RFC 5322 parenthesized comments (supports nesting). */
export function stripComments(input: string): string {
  let out = "";
  let depth = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] as string;
    if (escaped) {
      if (depth === 0) out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inQuotes || depth > 0) {
        escaped = true;
        continue;
      }
    }
    if (ch === '"' && depth === 0) {
      inQuotes = !inQuotes;
      out += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") {
        depth++;
        out += " ";
        continue;
      }
      if (ch === ")" && depth > 0) {
        depth--;
        out += " ";
        continue;
      }
    }
    if (depth === 0) out += ch;
  }
  return out;
}

/**
 * Split a `Headers.get("authentication-results")`-joined string into individual
 * header blocks only at top-level commas outside comments and quoted strings.
 */
export function splitJoinedAuthResults(joined: string): string[] {
  const blocks: string[] = [];
  let cur = "";
  let depth = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i] as string;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inQuotes || depth > 0)) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (depth === 0 && ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (depth === 0 && ch === ",") {
        if (cur.trim()) blocks.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) blocks.push(cur.trim());
  return blocks;
}

function emailDomain(addr: string): string | null {
  const at = addr.lastIndexOf("@");
  if (at <= 0 || at === addr.length - 1) return null;
  const d = addr
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  if (!d?.includes(".") || d.includes("..")) return null;
  return d;
}

function isMultiLabelDomain(d: string): boolean {
  const clean = d.trim().toLowerCase().replace(/\.$/, "");
  if (!clean?.includes(".") || clean.includes("..")) return false;
  const labels = clean.split(".");
  return labels.length >= 2 && labels.every((l) => l.length > 0);
}

/** Relaxed domain alignment: rejects bare TLDs; requires exact match or subdomain. */
function isDomainAligned(senderDomain: string, alignedDomain: string): boolean {
  const s = senderDomain.toLowerCase().replace(/\.$/, "");
  const d = alignedDomain.toLowerCase().replace(/\.$/, "");
  if (!isMultiLabelDomain(s) || !isMultiLabelDomain(d)) return false;
  return s === d || s.endsWith(`.${d}`);
}

const DEFAULT_TRUSTED_AUTHSERV_SUFFIXES = [
  "cloudflare.net",
  "cloudflare.com",
] as const;

export function isTrustedAuthservId(
  authservId: string | null,
  opts?: {
    trustedAuthserv?: readonly string[];
    captureDomain?: string;
  },
): boolean {
  if (!authservId) return false;
  const id = authservId.trim().toLowerCase().replace(/\.$/, "");
  if (!isMultiLabelDomain(id)) return false;

  const allowed: string[] = [...DEFAULT_TRUSTED_AUTHSERV_SUFFIXES];
  if (opts?.captureDomain && isMultiLabelDomain(opts.captureDomain)) {
    allowed.push(opts.captureDomain.trim().toLowerCase().replace(/\.$/, ""));
  }
  if (opts?.trustedAuthserv) {
    for (const entry of opts.trustedAuthserv) {
      const clean = entry.trim().toLowerCase().replace(/\.$/, "");
      if (isMultiLabelDomain(clean)) allowed.push(clean);
    }
  }
  return allowed.some((suffix) => id === suffix || id.endsWith(`.${suffix}`));
}

function extractSigningDomain(part: string): string | null {
  // Prefer header.d (may be quoted per RFC 8601, e.g. header.d="example.com").
  const hd = /\bheader\.d\s*=\s*(?:"([^"]+)"|([^;\s)]+))/i.exec(part);
  if (hd) {
    const raw = (hd[1] ?? hd[2] ?? "").trim().replace(/^@+/, "").toLowerCase();
    if (isMultiLabelDomain(raw)) return raw;
  }
  // Fallback to header.i (e.g. header.i=@example.com or header.i="u@example.com").
  const hi = /\bheader\.i\s*=\s*(?:"([^"]+)"|([^;\s)]+))/i.exec(part);
  if (hi) {
    const raw = (hi[1] ?? hi[2] ?? "").trim().toLowerCase();
    const at = raw.lastIndexOf("@");
    const dom = at >= 0 ? raw.slice(at + 1) : raw;
    if (isMultiLabelDomain(dom)) return dom;
  }
  return null;
}

export function parseAuthenticationResults(headerValue: string): {
  authservId: string | null;
  spf: string | null;
  dkim: string[];
  dkimPassDomains: string[];
} {
  const clean = stripComments(headerValue);
  const parts = clean.split(";").map((p) => p.trim());
  const rawAuthserv = parts[0]?.trim().toLowerCase() ?? "";
  const authservId = rawAuthserv || null;
  let spf: string | null = null;
  const dkim: string[] = [];
  const dkimPassDomains: string[] = [];

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i] as string;
    if (!part) continue;
    const m = /^([a-z0-9-]+)\s*=\s*([a-z0-9_-]+)/i.exec(part);
    if (!m) continue;
    const method = (m[1] as string).toLowerCase();
    const status = (m[2] as string).toLowerCase();
    if (method === "spf") {
      if (spf === null) spf = status;
    } else if (method === "dkim") {
      dkim.push(status);
      if (status === "pass") {
        const domain = extractSigningDomain(part);
        if (domain) dkimPassDomains.push(domain);
      }
    }
  }
  return { authservId, spf, dkim, dkimPassDomains };
}

export function verifyInboundSender(input: {
  /** All `Authentication-Results` header values in top-to-bottom order. */
  authenticationResults: string[];
  /** SMTP envelope MAIL FROM (`message.from`). */
  envelopeFrom: string;
  /** Number of `From:` headers present in the message. */
  fromHeaderCount?: number;
  /** All parsed `From:` header email addresses (strictly 1 required). */
  fromAddresses?: string[];
  /** Convenience single `From:` header address (when callers don't pass `fromAddresses`). */
  headerFrom?: string | null;
  /** Member's configured sender allowlist policy. */
  senderPolicy: EmailCaptureSenderPolicy;
  /** Member's verified account email. */
  memberEmail: string;
  /** Trusted receiving-MTA authserv-ids (plus Cloudflare Email Routing defaults). */
  trustedAuthserv?: readonly string[];
  /** Instance capture domain (also accepted as a trusted authserv-id suffix). */
  captureDomain?: string;
}): AuthCheckResult {
  const envEmail = normalizeEmail(input.envelopeFrom);
  if (!envEmail) return { ok: false, reason: "invalid_sender" };
  const envDomain = emailDomain(envEmail);
  if (!envDomain) return { ok: false, reason: "invalid_sender" };

  // Require strictly ONE `From:` header containing strictly ONE valid email address
  // under both `own_email_only` and `any_verified`.
  const fromCount =
    input.fromHeaderCount !== undefined
      ? input.fromHeaderCount
      : input.fromAddresses !== undefined
        ? input.fromAddresses.length > 0
          ? 1
          : 0
        : input.headerFrom
          ? 1
          : 0;
  const fromList =
    input.fromAddresses !== undefined
      ? input.fromAddresses
      : input.headerFrom
        ? [input.headerFrom]
        : [];
  if (fromCount !== 1 || fromList.length !== 1) {
    return { ok: false, reason: "invalid_sender" };
  }
  const headerEmail = normalizeEmail(fromList[0] as string);
  if (!headerEmail) return { ok: false, reason: "invalid_sender" };
  const headerDomain = emailDomain(headerEmail);
  if (!headerDomain) return { ok: false, reason: "invalid_sender" };

  const topHeader = input.authenticationResults[0];
  if (!topHeader?.trim()) {
    return { ok: false, reason: "missing_auth_results" };
  }

  const parsed = parseAuthenticationResults(topHeader);
  if (
    !isTrustedAuthservId(parsed.authservId, {
      trustedAuthserv: input.trustedAuthserv,
      captureDomain: input.captureDomain,
    })
  ) {
    return { ok: false, reason: "untrusted_authserv" };
  }

  const spf = parsed.spf ?? "none";
  const dkimPass = parsed.dkim.includes("pass");
  const dkimStatus = dkimPass ? "pass" : (parsed.dkim[0] ?? "none");

  if (spf !== "pass") {
    return {
      ok: false,
      reason: "spf_not_pass",
      verdict: {
        spf,
        dkim: dkimStatus,
        envelopeFrom: envEmail,
        headerFrom: headerEmail,
      },
    };
  }
  if (!dkimPass) {
    return {
      ok: false,
      reason: "dkim_not_pass",
      verdict: {
        spf,
        dkim: dkimStatus,
        envelopeFrom: envEmail,
        headerFrom: headerEmail,
      },
    };
  }

  // Fail closed when no valid multi-label signing domain is present in any dkim=pass entry.
  if (parsed.dkimPassDomains.length === 0) {
    return {
      ok: false,
      reason: "dkim_unaligned",
      verdict: {
        spf,
        dkim: dkimStatus,
        dkimDomains: [],
        envelopeFrom: envEmail,
        headerFrom: headerEmail,
      },
    };
  }

  const alignedHeader = parsed.dkimPassDomains.some((d) =>
    isDomainAligned(headerDomain, d),
  );
  const alignedEnv = parsed.dkimPassDomains.some((d) =>
    isDomainAligned(envDomain, d),
  );

  if (input.senderPolicy === "own_email_only") {
    const memberEmail = normalizeEmail(input.memberEmail);
    if (
      !memberEmail ||
      envEmail !== memberEmail ||
      headerEmail !== memberEmail
    ) {
      return {
        ok: false,
        reason: "sender_mismatch",
        verdict: {
          spf,
          dkim: dkimStatus,
          dkimDomains: parsed.dkimPassDomains,
          envelopeFrom: envEmail,
          headerFrom: headerEmail,
        },
      };
    }
    if (!alignedEnv || !alignedHeader) {
      return {
        ok: false,
        reason: "dkim_unaligned",
        verdict: {
          spf,
          dkim: dkimStatus,
          dkimDomains: parsed.dkimPassDomains,
          envelopeFrom: envEmail,
          headerFrom: headerEmail,
        },
      };
    }
  } else {
    // any_verified: DKIM must strictly align with the visible From: header domain
    // so evil.com cannot spoof `From: "CEO" <ceo@company.com>`.
    if (!alignedHeader) {
      return {
        ok: false,
        reason: "dkim_unaligned",
        verdict: {
          spf,
          dkim: dkimStatus,
          dkimDomains: parsed.dkimPassDomains,
          envelopeFrom: envEmail,
          headerFrom: headerEmail,
        },
      };
    }
  }

  return {
    ok: true,
    verdict: {
      spf,
      dkim: dkimStatus,
      dkimDomains: parsed.dkimPassDomains,
      envelopeFrom: envEmail,
      headerFrom: headerEmail,
    },
  };
}

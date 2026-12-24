import { normalizeEmail } from "@oa/auth-core";
import type { EmailCaptureSenderPolicy } from "@oa/shared";

// Strict inbound SPF + DKIM authentication and sender policy enforcement (#5725).
// Reads only the outermost (topmost) `Authentication-Results` header added by
// the receiving MTA so a sender-injected lower header cannot spoof a pass.

export type AuthCheckVerdict = {
  spf: string;
  dkim: string;
  dkimDomains: string[];
  envelopeFrom: string;
};

export type AuthCheckResult =
  | { ok: true; verdict: AuthCheckVerdict }
  | {
      ok: false;
      reason:
        | "missing_auth_results"
        | "spf_not_pass"
        | "dkim_not_pass"
        | "dkim_unaligned"
        | "invalid_sender"
        | "sender_mismatch";
      verdict?: Partial<AuthCheckVerdict>;
    };

/** Strip RFC 5322 parenthesized comments (supports nesting). */
function stripComments(input: string): string {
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

function emailDomain(addr: string): string | null {
  const at = addr.lastIndexOf("@");
  if (at <= 0 || at === addr.length - 1) return null;
  return addr
    .slice(at + 1)
    .trim()
    .toLowerCase();
}

/** Relaxed domain alignment: exact match or subdomain of `alignedDomain`. */
function isDomainAligned(senderDomain: string, alignedDomain: string): boolean {
  const s = senderDomain.toLowerCase().replace(/\.$/, "");
  const d = alignedDomain.toLowerCase().replace(/\.$/, "");
  if (!s || !d) return false;
  return s === d || s.endsWith(`.${d}`);
}

export function parseAuthenticationResults(headerValue: string): {
  spf: string | null;
  dkim: string[];
  dkimPassDomains: string[];
} {
  const clean = stripComments(headerValue);
  const parts = clean.split(";").map((p) => p.trim());
  // parts[0] is authserv-id; skip it.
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
        const hd = /\bheader\.d\s*=\s*@?([a-z0-9.-]+)/i.exec(part);
        if (hd?.[1]) dkimPassDomains.push(hd[1].toLowerCase());
      }
    }
  }
  return { spf, dkim, dkimPassDomains };
}

export function verifyInboundSender(input: {
  /** All `Authentication-Results` header values in top-to-bottom order. */
  authenticationResults: string[];
  /** SMTP envelope MAIL FROM (`message.from`). */
  envelopeFrom: string;
  /** Parsed `From:` header email address, if present. */
  headerFrom: string | null;
  /** Member's configured sender allowlist policy. */
  senderPolicy: EmailCaptureSenderPolicy;
  /** Member's verified account email. */
  memberEmail: string;
}): AuthCheckResult {
  const envEmail = normalizeEmail(input.envelopeFrom);
  if (!envEmail) return { ok: false, reason: "invalid_sender" };

  const topHeader = input.authenticationResults[0];
  if (!topHeader?.trim()) {
    return { ok: false, reason: "missing_auth_results" };
  }

  const parsed = parseAuthenticationResults(topHeader);
  const spf = parsed.spf ?? "none";
  const dkimPass = parsed.dkim.includes("pass");
  const dkimStatus = dkimPass ? "pass" : (parsed.dkim[0] ?? "none");

  if (spf !== "pass") {
    return {
      ok: false,
      reason: "spf_not_pass",
      verdict: { spf, dkim: dkimStatus, envelopeFrom: envEmail },
    };
  }
  if (!dkimPass) {
    return {
      ok: false,
      reason: "dkim_not_pass",
      verdict: { spf, dkim: dkimStatus, envelopeFrom: envEmail },
    };
  }

  const envDomain = emailDomain(envEmail);
  if (!envDomain) return { ok: false, reason: "invalid_sender" };

  // When the receiving MTA reports DKIM signing domain(s) (header.d), require
  // at least one passing signature aligned with the sender domain so a passing
  // signature from an unrelated domain cannot authenticate this sender.
  if (parsed.dkimPassDomains.length > 0) {
    const headerFromEmail = input.headerFrom
      ? normalizeEmail(input.headerFrom)
      : null;
    const headerDomain = headerFromEmail ? emailDomain(headerFromEmail) : null;
    const alignedEnv = parsed.dkimPassDomains.some((d) =>
      isDomainAligned(envDomain, d),
    );
    const alignedHeader =
      headerDomain !== null &&
      parsed.dkimPassDomains.some((d) => isDomainAligned(headerDomain, d));
    if (
      input.senderPolicy === "own_email_only"
        ? !alignedEnv
        : !alignedEnv && !alignedHeader
    ) {
      return {
        ok: false,
        reason: "dkim_unaligned",
        verdict: {
          spf,
          dkim: dkimStatus,
          dkimDomains: parsed.dkimPassDomains,
          envelopeFrom: envEmail,
        },
      };
    }
  }

  if (input.senderPolicy === "own_email_only") {
    const memberEmail = normalizeEmail(input.memberEmail);
    if (!memberEmail || envEmail !== memberEmail) {
      return {
        ok: false,
        reason: "sender_mismatch",
        verdict: {
          spf,
          dkim: dkimStatus,
          dkimDomains: parsed.dkimPassDomains,
          envelopeFrom: envEmail,
        },
      };
    }
    if (input.headerFrom) {
      const headerEmail = normalizeEmail(input.headerFrom);
      if (!headerEmail || headerEmail !== memberEmail) {
        return {
          ok: false,
          reason: "sender_mismatch",
          verdict: {
            spf,
            dkim: dkimStatus,
            dkimDomains: parsed.dkimPassDomains,
            envelopeFrom: envEmail,
          },
        };
      }
    }
  }

  return {
    ok: true,
    verdict: {
      spf,
      dkim: dkimStatus,
      dkimDomains: parsed.dkimPassDomains,
      envelopeFrom: envEmail,
    },
  };
}

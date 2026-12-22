// Finds credentials inside prose (#5643). Unlike redactDiagnostic (a log
// scrubber that drops whole header lines), this touches only the credential,
// so a memory proposal stays readable. Defense in depth: the local scan masks
// first, the server masks or refuses again. Dependency-free.

export type SecretMatch = { type: string; start: number; end: number };

/** The marker that replaces a credential. The local scan writes the same form. */
export const redactedMarker = (type: string) => `[REDACTED:${type}]`;

// Every repeat is bounded or followed by a class it cannot also match, so no
// input makes these backtrack. `keep` is a leading group left in place.
const PATTERNS: readonly { type: string; re: RegExp; keep?: true }[] = [
  {
    // An unclosed block runs to the end of the text: a clipped key is a key.
    type: "private_key",
    re: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  {
    type: "url_credentials",
    re: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/?#@:"'<>]{0,256}:[^\s/?#@"'<>]{1,256}@/gi,
    keep: true,
  },
  {
    type: "slack_webhook",
    re: /\bhooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/_-]{16,}/g,
  },
  { type: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  {
    type: "api_key",
    re: /\bsk-(?=[A-Za-z_-]{0,200}\d)[A-Za-z0-9_-]{20,}/g,
  },
  {
    type: "github_token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  },
  { type: "gitlab_token", re: /\bglpat-[A-Za-z0-9_-]{16,}/g },
  { type: "slack_token", re: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { type: "aws_key", re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { type: "google_key", re: /\bAIza[A-Za-z0-9_-]{35}/g },
  {
    type: "stripe_key",
    re: /\b(?:(?:sk|rk)_(?:live|test)_|whsec_)[A-Za-z0-9]{16,}/g,
  },
  { type: "npm_token", re: /\bnpm_[A-Za-z0-9]{36}/g },
  {
    type: "oa_token",
    re: /\b(?:oa_(?:machine|pat|key|token|oauth|session|send|sk|oidc)|oagw|oat)_[A-Za-z0-9_-]{8,}/g,
  },
  {
    type: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  },
  {
    type: "bearer_token",
    re: /\b(bearer[ \t]{1,8})(?=[A-Za-z._~+/=-]{0,200}\d)[A-Za-z0-9._~+/=-]{20,}/gi,
    keep: true,
  },
  {
    // KEY=value and "key": "value". A digit is required, so prose such as
    // "token: whatever" stays. Our own marker starts with "[", never matched.
    type: "secret_value",
    re: /((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?)(?=[A-Za-z!#$%&*+,./:;=?@^_~-]{0,200}\d)[A-Za-z0-9!#$%&*+,./:;=?@^_~-]{12,}/gi,
    keep: true,
  },
];

/** Credentials in `text`, in order, never overlapping (the earlier start wins). */
export function findSecrets(text: string): SecretMatch[] {
  const all: SecretMatch[] = [];
  for (const { type, re, keep } of PATTERNS)
    for (const m of text.matchAll(re)) {
      const start = m.index + (keep ? (m[1] as string).length : 0);
      all.push({ type, start, end: m.index + m[0].length });
    }
  all.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: SecretMatch[] = [];
  for (const m of all) {
    const last = out[out.length - 1];
    if (last && m.start < last.end) {
      // Overlap: widen the first match so no tail of the second survives.
      last.end = Math.max(last.end, m.end);
      continue;
    }
    out.push({ ...m });
  }
  return out;
}

export const hasSecret = (text: string): boolean =>
  findSecrets(text).length > 0;

/** `text` with every credential replaced by its marker, and how many there were. */
export function maskSecrets(text: string): { text: string; count: number } {
  const found = findSecrets(text);
  let out = "";
  let at = 0;
  for (const m of found) {
    out += text.slice(at, m.start) + redactedMarker(m.type);
    at = m.end;
  }
  return { text: out + text.slice(at), count: found.length };
}

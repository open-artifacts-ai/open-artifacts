// The floor every snippet passes before it leaves the scanner. It errs toward
// removing: a lost commit hash costs nothing, a leaked key does.

export type Redaction = { text: string; count: number };
export type RedactOptions = {
  /** Also remove emails and phone numbers (default true). */
  pii?: boolean;
  /** The user's home folder, replaced with "~" wherever it appears. */
  home?: string;
};

type Rule = [type: string, pattern: RegExp];

const WHOLE: Rule[] = [
  [
    "private_key",
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  ],
  [
    "webhook",
    /https:\/\/(?:hooks\.slack\.com\/services|(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks)\/[^\s"'<>]+/g,
  ],
  ["auth_header", /\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+[A-Za-z0-9._~+/=-]{6,}/g],
  [
    "auth_header",
    /\b[Bb][Aa][Ss][Ii][Cc]\s+(?=[A-Za-z0-9+/]{0,512}(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/]{8,}={0,2}/g,
  ],
  ["jwt", /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{10,}/g],
  ["openai_key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g],
  ["google_key", /\b(?:AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,})/g],
  ["github_token", /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g],
  ["gitlab_token", /\bgl(?:pat|dt|rt)-[A-Za-z0-9_-]{16,}/g],
  ["slack_token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g],
  ["stripe_key", /\b(?:(?:sk|rk|pk)_(?:live|test)|whsec)_[A-Za-z0-9]{10,}/g],
  ["cloudflare_token", /\b(?:cfat|cfut|cfk)_[A-Za-z0-9_-]{16,}/g],
  ["aws_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["npm_token", /\bnpm_[A-Za-z0-9]{30,}/g],
  [
    "oa_token",
    /(?:(?:__Host-)?oa_(?:machine|pat|key|token|oauth|session|send|sk|oidc)_|\b(?:oagw|oat)_)[A-Za-z0-9._~+/=-]{4,}/g,
  ],
];

// The first group stays; the value after it goes.
// A value: quoted (with escapes), JSON inside a string, a quote never closed,
// or a bare word.
const QUOTED = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;
const VALUE = String.raw`(?:${QUOTED}|\\"[^\n]*?\\"|["'][^\n]*|[^\s"',;&}\]]+)`;
// A header's value runs to the end of its line or its closing quote.
const HEADER = String.raw`(?:${QUOTED}|[^\s"'}][^\r\n"'}]*)`;
const SECRET_NAMES = String.raw`(?:secret|token|passw(?:or)?d|passwd|pwd|api[_-]?key|[_-]key|access[_-]?key|private[_-]?key|account[_-]?key|session[_-]?(?:id|key|token)|credential|signature|\bsig|auth(?![a-z])|cookie|dsn|connection[_-]?string)`;
const after = (name: string, value: string) =>
  new RegExp(
    String.raw`(${name}(?:\\?["'])?[ \t]*[:=][ \t]*)(?!\[REDACTED|["']\[REDACTED)${value}`,
    "gi",
  );

// No pattern opens with an unbounded run: it would rescan it from every letter.
const VALUES: Rule[] = [
  [
    "url_credentials",
    // A port ("host:8080/…") is not the start of a password.
    /\b([a-z][a-z0-9+.-]{0,20}:\/\/)(?:[^\s/?#"'<>:@]{0,256}:(?!\d{1,5}(?:[/?#\s]|$))[^\s"'<>@]{0,512}|[^\s/?#"'<>[\]]{1,512})(?=@)/gi,
  ],
  ["cookie", after("cookie", HEADER)],
  ["auth_header", after("(?:authorization|bearer)", HEADER)],
  ["secret", after(`${SECRET_NAMES}[A-Za-z0-9_.-]{0,64}`, VALUE)],
  [
    "secret",
    /(--(?:token|password|secret|api-key|key)(?:=|\s+))(?!\[REDACTED)[^\s"']+/gi,
  ],
  [
    "secret",
    /\b((?:password|passphrase|passcode|secret|token|api key)\s+(?:is|was)\s+)(?!\[REDACTED)\S+/gi,
  ],
];

const PII: Rule[] = [
  [
    "email",
    /[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}/g,
  ],
  [
    "phone",
    /(?<![\w.])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?![\w])/g,
  ],
  ["phone", /(?<![\w.])\+\d{2,3}(?:[\s.-]?\d{2,4}){3,4}(?!\w)/g],
];

// A user's name after a home folder, and the separator that follows.
const NAME = String.raw`[^/\\\s"'\x60:,;()[\]]+([/\\]+)?`;
const HOMES = [
  new RegExp(
    String.raw`(?:\/home\/|\/Users\/|[A-Za-z]:[/\\]+[Uu][Ss][Ee][Rr][Ss][/\\]+)${NAME}`,
    "g",
  ),
  // Lowercase "/users/" is also a web path: only where a path can start, or
  // behind a drive letter as Git Bash and WSL write it.
  new RegExp(
    String.raw`(?<![\w.-])(?:(?:\/mnt)?\/[a-z])?\/users\/${NAME}`,
    "g",
  ),
];

/** The user's home as written; Windows and macOS ignore case. */
function homePattern(home: string): RegExp {
  const loose = /^(?:[A-Za-z]:|\/Users\/)/i.test(home);
  const parts = home
    .split(/[/\\]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(
    String.raw`${parts.join(loose ? String.raw`[/\\]+` : "/")}(?![\w-])`,
    loose ? "gi" : "g",
  );
}

const entropy = (text: string) => {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values())
    bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
};

/** A path or a code name: every piece reads as words or a short number. */
function wordy(token: string): boolean {
  return token.split(/[/_=+-]+/).every((part) => {
    if (/^(?:v?\d{1,8})?$/.test(part)) return true;
    const letters = /^([A-Za-z]+)\d{0,4}$/.exec(part)?.[1];
    if (!letters) return false;
    if (letters.length >= 28 && letters === letters.toLowerCase())
      return entropy(letters) < 3.9;
    // camelCase words are long; random mixed case changes every letter or two.
    const words = letters.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? [];
    return letters.length < 8 || letters.length / words.length >= 2.8;
  });
}

function randomToken(token: string): boolean {
  if (wordy(token)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(token)).length;
  const bits = entropy(token);
  return (classes >= 2 && bits >= 3) || bits >= 4;
}

export function redactText(
  input: string,
  options: RedactOptions = {},
): Redaction {
  let count = 0;
  const mark = (type: string) => {
    count++;
    return `[REDACTED:${type}]`;
  };
  let text = input;
  for (const [type, pattern] of WHOLE)
    text = text.replace(pattern, () => mark(type));
  for (const [type, pattern] of VALUES)
    text = text.replace(pattern, (_, kept) => `${kept}${mark(type)}`);
  if (options.pii !== false)
    for (const [type, pattern] of PII)
      text = text.replace(pattern, () => mark(type));
  // Home folders name the user: not secrets, so not counted.
  if (options.home && options.home.length > 1)
    text = text.replace(homePattern(options.home), "~");
  for (const pattern of HOMES)
    text = text.replace(pattern, (_, slash) => (slash ? "~/" : "~"));
  // Claude Code names a project's folder after its path.
  text = text.replace(/(?<![A-Za-z0-9])-(?:home|users)-[A-Za-z0-9_.]+/gi, "-~");
  text = text.replace(/[A-Za-z0-9+/_=-]{20,}/g, (token) =>
    randomToken(token) ? mark("high_entropy") : token,
  );
  return { text, count };
}

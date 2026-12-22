// Secrets on the user's machine: one source for setup, the generated skills
// (skill.md, upgrade.md, migrate.md) and the dashboard. The agent never asks
// for a secret in chat; the user saves it with secretSnippet's hidden-input
// line, and commands read the file. Dependency-free.

/** Setup's default install name (`--name`); the Worker name equals it. */
export const DEFAULT_INSTALL_NAME = "open-artifacts";

export type SecretKind =
  | "cloudflare"
  | "access"
  | "analytics"
  | "quonfig"
  | "pat";

/** The read prompt label per secret. */
export const SECRET_LABELS: Record<SecretKind, string> = {
  cloudflare: "Cloudflare deploy token",
  access: "Cloudflare Access token",
  analytics: "Cloudflare analytics token",
  quonfig: "Quonfig SDK key",
  pat: "Open Artifacts token",
};

/** The env var each tool reads the secret from (the PAT goes in a header). */
export const SECRET_ENV_VARS = {
  cloudflare: "CLOUDFLARE_API_TOKEN",
  access: "OA_ACCESS_TOKEN",
  analytics: "ANALYTICS_TOKEN",
  quonfig: "QUONFIG_SDK_KEY",
} as const satisfies Record<Exclude<SecretKind, "pat">, string>;

/**
 * `host` as a name segment: lowercased, every run of characters outside
 * [a-z0-9] turned into one "-", trimmed of "-" at both ends.
 * "Staging.Open-Artifacts.com:8812" → "staging-open-artifacts-com-8812".
 */
export const hostSlug = (host: string): string =>
  host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "instance";

/**
 * Where a secret is saved: `~/.open-artifacts/<installName>-<kind>-token`
 * (installName defaults to DEFAULT_INSTALL_NAME; setup reads these files by
 * default), or `~/.open-artifacts/<hostSlug>-pat-token` for the PAT.
 */
export function secretFile(
  kind: SecretKind,
  ids: { installName?: string; hostSlug?: string } = {},
): string {
  if (kind === "pat") {
    if (!ids.hostSlug) throw new Error("secretFile(pat) needs hostSlug");
    return `~/.open-artifacts/${ids.hostSlug}-pat-token`;
  }
  return `~/.open-artifacts/${ids.installName ?? DEFAULT_INSTALL_NAME}-${kind}-token`;
}

/** The file's basename without its trailing "-token" (Platform's NAME). */
const nameOf = (file: string) =>
  file.slice(file.lastIndexOf("/") + 1).replace(/-token$/, "");

/**
 * Platform's hidden-input one-liner (verbatim but for the file name and the
 * prompt): saves the secret to ~/.open-artifacts/<basename of file> with
 * umask 077 (file 0600, dir 0700). The prompt reads `<label> (hidden, then Enter): `.
 */
export function secretSnippet(
  file: string,
  label: string,
  shell: "bash" | "powershell" = "bash",
): string {
  if (shell === "powershell") {
    const name = nameOf(file);
    if (!/^[a-zA-Z0-9._-]+$/.test(name))
      throw new Error("Invalid token filename");
    return `& { $d = Join-Path $HOME '.open-artifacts'; [IO.Directory]::CreateDirectory($d) | Out-Null; $s = Read-Host '${label.replaceAll("'", "''")}' -AsSecureString; if (!$s.Length) { throw 'Nothing entered' }; $p = Join-Path $d '${name}-token'; [IO.File]::WriteAllText($p, [Net.NetworkCredential]::new('', $s).Password) }`;
  }
  const NAME = nameOf(file);
  return `bash -c 'set -e; umask 077; d="$HOME/.open-artifacts"; mkdir -p "$d"; chmod 700 "$d"; read -rsp "${label} (hidden, then Enter): " T; echo; [ -n "$T" ] || { echo "nothing entered; not saved"; exit 1; }; rm -f "$d/${NAME}-token"; printf "%s" "$T" > "$d/${NAME}-token"; chmod 600 "$d/${NAME}-token"; echo "saved to $d/${NAME}-token"'`;
}

/**
 * The one rule that names a client: the `!` prefix runs a line in the user's
 * shell from inside Claude Code (tested 2026-10-20). Exported so the server's
 * vendor-neutrality test can allow exactly this sentence.
 */
export const BANG_RULE =
  "In Claude Code the user types `! ` followed by the line (input stays hidden); otherwise they run it in a regular terminal.";

/**
 * The rules shipped next to secretSnippet, as Markdown list items. Pass
 * `envVar` (and optionally `command`, default `pnpm --reporter=silent oa:setup …`) for
 * `VAR="$(cat <file>)" <command>`, or `usage` for any other form that reads
 * the file inside the command (e.g. a curl header).
 */
export function secretRules(
  opts: { file: string } & (
    | { envVar: string; command?: string }
    | { usage: string }
  ),
): string {
  const usage =
    "usage" in opts
      ? opts.usage
      : `${opts.envVar}="$(cat ${opts.file})" ${opts.command ?? "pnpm --reporter=silent oa:setup …"}`;
  return `- Never ask for the token in chat. Offer this command. ${BANG_RULE}
- Never display or log the token. Read it only in the invoking command, e.g. \`${usage}\`.
- Keep the file at 0600 in a 0700 directory. Rerun to rotate. Delete when unused.`;
}

/**
 * Scrub credentials, tokens, signed URLs, and bus confirm fragments from
 * local diagnostic logs (Desktop logs and `oa-bus logs`) without mangling
 * normal log lines or numeric status/exit codes.
 */
export function redactDiagnostic(text: string): string {
  return (
    text
      // URL userinfo (user:pass@host)
      .replace(/((?:https?|wss?):\/\/)[^/\s]+@/gi, "$1[redacted]@")
      // Signed content / page URLs and relative paths: /c/<...>, /p/<...>, /xv1/<...>
      .replace(
        /((?:https?|wss?):\/\/[^\s/?#"'<>]+)\/(?:[cp]|xv1)\/[^\s"'<>)}\]]+/gi,
        "$1/[redacted]",
      )
      .replace(/(^|[\s"'=(])\/(?:[cp]|xv1)\/[^\s"'<>)}\]]+/g, "$1/[redacted]")
      // Bus confirm link secret fragments (/bus/{links,roles,reach}/confirm(?query)?#<secret>)
      .replace(
        /(\/bus(?:\/[a-z0-9_-]{1,32}){1,2}\/confirm(?:\?[^\s#"'<>)}\]]{0,256})?)#[^\s"'<>)}\]]+/gi,
        "$1#[redacted]",
      )
      // Drop entire credential headers and key-value fields (multiple cookies,
      // quoted values, non-Bearer auth schemes, agent link proofs, OIDC cookies, OAuth params).
      // Plain 1-4 digit status/exit codes (e.g. code=1006, {"code": 1006}, code='1006')
      // are preserved unless they appear as a URL query/fragment parameter (?code= / &code= / #code=).
      .replace(
        /(?:authorization|(?:set-)?cookie|x-oa-agent-link-proof|(?:__Host-)?oa_oidc_[a-z0-9_-]{0,64}|token|secret|password|api[_-]?key|code_verifier|oa_session|[?&#](?:state|code)|(?:\b|_|oauth)code(?=["']?[ \t]*[:=](?![ \t]*["']?[0-9]{1,4}["']?(?:[\s,});]|$))))["']?[ \t]*[:=][^\r\n]*/gi,
        "[redacted]",
      )
      // OA tokens, OIDC state cookies, gateway/provision tokens, and Bearer values.
      .replace(
        /(?:(?:__Host-)?oa_(?:machine|pat|key|token|oauth|session|send|sk|oidc)_|\b(?:oagw|oat)_|bearer[ \t]+)[^\s"'`<>)}\],;]*/gi,
        "[redacted]",
      )
      // Bare JWTs (three base64url segments starting with eyJ)
      .replace(
        /\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]*/g,
        "[redacted]",
      )
      // OAuth memory grant triplets (<16-char base58>:<id>:<secret>)
      .replace(/[1-9A-HJ-NP-Za-km-z]{16}:[\w-]+:[\w-]+/g, "[redacted]")
  );
}

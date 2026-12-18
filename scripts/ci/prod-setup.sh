#!/usr/bin/env bash
# Production setup via @oa/setup. Never prints the owner token, ANALYTICS_TOKEN
# or QUONFIG_SDK_KEY (read by the setup secrets step from env, when set).
# Usage: prod-setup.sh <install|preflight|upgrade|cleanup>
#        prod-setup.sh <demo-install|demo-upgrade|demo-cleanup>   (the public demo; reads DEMO_*)
# The demo modes run the same wrapper (oa_pat_, ANALYTICS_TOKEN and QUONFIG_SDK_KEY scan, status handling).
set -uo pipefail

case "${1:-}" in
  demo-*)
    # The demo must never target the production Worker or its hosts.
    if [[ "${DEMO_NAME:-}" == "open-artifacts-prod" || "${DEMO_NAME:-}" == "${PROD_NAME:-@}" ||
      "${DEMO_APP_HOST:-}" == "artifacts.leourbina.com" ]]; then
      echo "demo setup refuses the production name or host" >&2
      exit 2
    fi
    PROD_NAME="${DEMO_NAME:-}" PROD_APP_HOST="${DEMO_APP_HOST:-}"
    PROD_CONTENT_HOST="${DEMO_CONTENT_HOST:-}" PROD_OWNER_EMAIL="${DEMO_OWNER_EMAIL:-}"
    ;;
esac
: "${PROD_NAME:?}" "${PROD_APP_HOST:?}" "${PROD_CONTENT_HOST:?}" "${PROD_OWNER_EMAIL:?}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
mode="${1:-}"
# Prod is Workers Paid, but stateless CI reads the plan as unknown and --json
# never guesses team or the PLAN var: thumbnails (--browser), team, the sending
# domain and --plan paid are explicit. mail.leourbina.com is onboarded for
# Email Sending (MX, SPF, DKIM and DMARC in DNS); the first deploy after this
# lands adds the EMAIL binding and EMAIL_FROM.
EMAIL_SWITCH=(--team --yes-paid --email-domain mail.leourbina.com)
case "$mode" in
  install) mode_args=(--ci "${EMAIL_SWITCH[@]}" --browser --plan paid) ;;
  preflight) mode_args=(--check --strict --upgrade "${EMAIL_SWITCH[@]}" --browser --plan paid) ;; # read-only; skips if not installed, fails if drifted or partial
  upgrade) mode_args=(--ci --upgrade "${EMAIL_SWITCH[@]}" --browser --plan paid) ;;
  cleanup) mode_args=(--ci --revoke-ci-tokens) ;;
  demo-install) mode_args=(--ci --json --solo --no-email --yes-paid) ;;
  demo-upgrade) mode_args=(--ci --json --upgrade --solo --no-email --yes-paid) ;;
  demo-cleanup) mode_args=(--ci --revoke-ci-tokens) ;;
  *) echo "usage: $0 <install|preflight|upgrade|cleanup|demo-install|demo-upgrade|demo-cleanup>" >&2; exit 2 ;;
esac

# Demo only: PUBLIC_HOME is the gallery artifact shown to signed-out visitors. Same rule as
# isId in packages/shared/src/ids.ts (16 base58 chars). Setup keeps it across later upgrades.
case "$mode" in
  demo-install | demo-upgrade)
    if [[ -n "${DEMO_PUBLIC_HOME:-}" ]]; then
      if [[ ! "$DEMO_PUBLIC_HOME" =~ ^[1-9A-HJ-NP-Za-km-z]{16}$ ]]; then
        echo '{"step":"demo-vars","status":"error","message":"DEMO_PUBLIC_HOME is not an artifact id"}'
        exit 1
      fi
      mode_args+=(--var "PUBLIC_HOME=$DEMO_PUBLIC_HOME")
    fi
    ;;
esac

# Prod only: direct sign-in from the repository variables (PROD_AUTH_PROVIDERS,
# PROD_AUTH_DOMAINS, PROD_AUTH_DOMAIN_JOIN, PROD_GOOGLE_CLIENT_ID, in env). An
# unset or empty one passes no flag, so setup keeps the live Worker's value.
# Each value is one argv element (--flag=value); setup validates it.
case "$mode" in
  install | preflight | upgrade)
    for pair in auth-providers=PROD_AUTH_PROVIDERS auth-domains=PROD_AUTH_DOMAINS \
      auth-domain-join=PROD_AUTH_DOMAIN_JOIN google-client-id=PROD_GOOGLE_CLIENT_ID; do
      var="${pair#*=}"
      if [[ -n "${!var:-}" ]]; then mode_args+=("--${pair%%=*}=${!var}"); fi
    done
    ;;
esac


run_setup() {
  if pnpm --reporter=silent oa:setup "${mode_args[@]}" --name "$PROD_NAME" --app-host "$PROD_APP_HOST" \
    --content-host "$PROD_CONTENT_HOST" --owner-email "$PROD_OWNER_EMAIL" 2>&1; then
    echo '{"step":"setup-exit","status":"ok"}'
  else
    echo '{"step":"setup-exit","status":"error"}'
  fi
}

# ANALYTICS_TOKEN and QUONFIG_SDK_KEY as given and as setup uses them (trimmed):
# any one leaking aborts.
an_raw="${ANALYTICS_TOKEN:-}"
an_trim="${an_raw#"${an_raw%%[![:space:]]*}"}"
an_trim="${an_trim%"${an_trim##*[![:space:]]}"}"
qf_raw="${QUONFIG_SDK_KEY:-}"
qf_trim="${qf_raw#"${qf_raw%%[![:space:]]*}"}"
qf_trim="${qf_trim%"${qf_trim##*[![:space:]]}"}"
# Scan the full output buffer for oa_pat_, ANALYTICS_TOKEN and QUONFIG_SDK_KEY.
# Valid RFC-8259 JSON values (compact or pretty-printed, including all values of
# duplicate keys and decoded escapes) have every string and numeric value checked
# while skipping object property keys; non-JSON text spans are raw-scanned.
# Exits 0 when clean, 3 on leak, or another non-zero code on scanner error.
leaks() {
  OA_AN_RAW="${an_trim:+$an_raw}" OA_AN_TRIM="$an_trim" \
    OA_QF_RAW="${qf_trim:+$qf_raw}" OA_QF_TRIM="$qf_trim" \
    node -e '
      const fs = require("node:fs");
      const buf = fs.readFileSync(0, "utf8");
      const pat = /oa_pat_[1-9A-HJ-NP-Za-km-z]{32}/;
      if (pat.test(buf)) process.exit(3);
      const secrets = [
        ...new Set(
          [
            process.env.OA_AN_TRIM,
            process.env.OA_AN_RAW,
            process.env.OA_QF_TRIM,
            process.env.OA_QF_RAW,
          ].filter((x) => x && x.length > 0),
        ),
      ];
      const hasLeak = (t) => pat.test(t) || secrets.some((s) => t.includes(s));
      const n = buf.length;
      let pos = 0;
      let leaked = false;
      const isWs = (c) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
      const skipWs = () => {
        while (pos < n && isWs(buf.charCodeAt(pos))) pos++;
      };
      const hexRe = /^[0-9a-fA-F]{4}$/;
      const numRe = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
      const parseString = () => {
        if (buf.charCodeAt(pos) !== 0x22) return null;
        let i = pos + 1;
        while (i < n) {
          const c = buf.charCodeAt(i);
          if (c === 0x22) {
            const s = JSON.parse(buf.slice(pos, i + 1));
            pos = i + 1;
            return s;
          }
          if (c < 0x20) return null;
          if (c === 0x5c) {
            i++;
            if (i >= n) return null;
            const e = buf.charCodeAt(i);
            if (e === 0x75) {
              if (!hexRe.test(buf.slice(i + 1, i + 5))) return null;
              i += 4;
            } else if (
              e !== 0x22 && e !== 0x5c && e !== 0x2f &&
              e !== 0x62 && e !== 0x66 && e !== 0x6e && e !== 0x72 && e !== 0x74
            ) {
              return null;
            }
          }
          i++;
        }
        return null;
      };
      const parseObject = (vals) => {
        const saved = pos;
        const startLen = vals.length;
        pos++;
        skipWs();
        if (pos < n && buf.charCodeAt(pos) === 0x7d) {
          pos++;
          return true;
        }
        while (pos < n) {
          if (parseString() === null) { pos = saved; vals.length = startLen; return false; }
          skipWs();
          if (pos >= n || buf.charCodeAt(pos) !== 0x3a) { pos = saved; vals.length = startLen; return false; }
          pos++;
          skipWs();
          if (!parseValue(vals)) { pos = saved; vals.length = startLen; return false; }
          skipWs();
          if (pos >= n) { pos = saved; vals.length = startLen; return false; }
          const sep = buf.charCodeAt(pos);
          if (sep === 0x2c) { pos++; skipWs(); continue; }
          if (sep === 0x7d) { pos++; return true; }
          pos = saved;
          vals.length = startLen;
          return false;
        }
        pos = saved;
        vals.length = startLen;
        return false;
      };
      const parseArray = (vals) => {
        const saved = pos;
        const startLen = vals.length;
        pos++;
        skipWs();
        if (pos < n && buf.charCodeAt(pos) === 0x5d) {
          pos++;
          return true;
        }
        while (pos < n) {
          if (!parseValue(vals)) { pos = saved; vals.length = startLen; return false; }
          skipWs();
          if (pos >= n) { pos = saved; vals.length = startLen; return false; }
          const sep = buf.charCodeAt(pos);
          if (sep === 0x2c) { pos++; skipWs(); continue; }
          if (sep === 0x5d) { pos++; return true; }
          pos = saved;
          vals.length = startLen;
          return false;
        }
        pos = saved;
        vals.length = startLen;
        return false;
      };
      const parseValue = (vals) => {
        if (pos >= n) return false;
        const c = buf.charCodeAt(pos);
        if (c === 0x7b) return parseObject(vals);
        if (c === 0x5b) return parseArray(vals);
        if (c === 0x22) {
          const s = parseString();
          if (s === null) return false;
          vals.push(s);
          return true;
        }
        if (buf.startsWith("true", pos)) { pos += 4; vals.push("true"); return true; }
        if (buf.startsWith("false", pos)) { pos += 5; vals.push("false"); return true; }
        if (buf.startsWith("null", pos)) { pos += 4; vals.push("null"); return true; }
        numRe.lastIndex = pos;
        const num = numRe.exec(buf);
        if (num) { pos = numRe.lastIndex; vals.push(num[0]); return true; }
        return false;
      };
      const isHws = (c) => c === 0x20 || c === 0x09;
      let rawStart = 0;
      const flushRaw = (end) => {
        if (end > rawStart && hasLeak(buf.slice(rawStart, end))) leaked = true;
      };
      const nextLineStart = (from) => {
        const nl = buf.indexOf("\n", from);
        return nl === -1 ? n : nl + 1;
      };
      while (pos < n && !leaked) {
        const lineStart = pos;
        while (pos < n && isHws(buf.charCodeAt(pos))) pos++;
        const c = pos < n ? buf.charCodeAt(pos) : -1;
        if (c === 0x7b || c === 0x5b) {
          const vals = [];
          if (parseValue(vals)) {
            let end = pos;
            while (end < n && isHws(buf.charCodeAt(end))) end++;
            let after = -1;
            if (end === n) {
              after = n;
            } else if (buf.charCodeAt(end) === 0x0a) {
              after = end + 1;
            } else if (
              buf.charCodeAt(end) === 0x0d &&
              end + 1 < n &&
              buf.charCodeAt(end + 1) === 0x0a
            ) {
              after = end + 2;
            }
            if (after !== -1) {
              flushRaw(lineStart);
              if (!leaked && vals.some(hasLeak)) leaked = true;
              pos = after;
              rawStart = after;
              continue;
            }
          }
        }
        pos = nextLineStart(lineStart);
      }
      if (!leaked) flushRaw(n);
      process.exit(leaked ? 3 : 0);
    ' <"$1"
}
out_file=$(mktemp)
trap 'rm -f "$out_file"' EXIT
run_setup >"$out_file"

leak_rc=0
leaks "$out_file" || leak_rc=$?
if ((leak_rc == 3)); then
  echo "token pattern found in output; aborting" >&2
  exit 1
elif ((leak_rc != 0)); then
  echo "leak check failed; aborting" >&2
  exit 1
fi

bad=0
# preflight only: "not installed" (no D1, R2 and KV, and no Worker) is told apart
# from drift or a partial install by the check lines setup already emits
# (resources: "missing: D1 .., R2 .., KV .."; deploy: "Worker .. never deployed").
# The wrapper owns the call: setup reports per step and has no whole-instance verdict.
all_missing=0 no_worker=0 step_err=0
{
  echo "| step | status |"
  echo "|---|---|"
} >>"$summary"

while IFS= read -r line || [[ -n "$line" ]]; do
  echo "$line"
  step=$(jq -r '.step // "?"' <<<"$line" 2>/dev/null || echo "?")
  status=$(jq -r '.status // empty' <<<"$line" 2>/dev/null || true)
  [[ -z "$status" ]] && continue
  echo "| $step | $status |" >>"$summary"
  case "$status" in error | action_required)
    bad=1
    [[ "$step" == setup-exit ]] || step_err=1 # strict's exit 2 alone is not a step error
    ;;
  esac
  if [[ "$step" == resources && "$status" == todo ]]; then
    msg=$(jq -r '.message // ""' <<<"$line" 2>/dev/null || true)
    [[ "$msg" == *"missing: D1 "*", R2 "*", KV "* ]] && all_missing=1
  fi
  if [[ "$step" == deploy && "$status" == todo ]]; then
    msg=$(jq -r '.message // ""' <<<"$line" 2>/dev/null || true)
    [[ "$msg" == *"never deployed"* ]] && no_worker=1
  fi
done <"$out_file"

if [[ "$mode" == preflight ]]; then
  if ((all_missing && no_worker && !step_err)); then
    msg="not installed: run the Ops - prod install workflow first"
    echo "{\"step\":\"preflight\",\"status\":\"skipped\",\"message\":\"$msg\"}"
    echo "| preflight | skipped ($msg) |" >>"$summary"
    echo "::notice::prod $PROD_NAME $msg; skipping upgrade and cleanup"
    echo "installed=false" >>"${GITHUB_OUTPUT:-/dev/null}"
    exit 0
  fi
  echo "installed=true" >>"${GITHUB_OUTPUT:-/dev/null}"
fi
exit "$bad"

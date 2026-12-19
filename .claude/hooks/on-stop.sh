#!/usr/bin/env bash
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
set -euo pipefail
cd "$(dirname "$0")/../.."

# Keep hook input separate from the program. Hash contents as well as status:
# two edits to an already modified (or untracked) file need distinct budgets.
key=$(node --input-type=module 3<&0 <<'NODE'
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, createReadStream } from "node:fs";

let event;
try { event = JSON.parse(readFileSync(3, "utf8")); } catch { process.exit(0); }
if (event?.stop_hook_active === true || typeof event?.session_id !== "string" || !event.session_id) process.exit(0);
const git = (...args) => execFileSync("git", args, { maxBuffer: 64 << 20 });
const status = git("status", "--porcelain", "-z", "--no-renames", "-uall");
if (!status.length) process.exit(0);
const hash = createHash("sha256")
  .update(JSON.stringify([process.cwd(), event.session_id]))
  .update(status)
  .update(git("diff", "--cached", "--raw", "--no-abbrev", "-z"));
for (const entry of status.toString("latin1").split("\0")) {
  if (!entry) continue;
  const path = Buffer.from(entry.slice(3), "latin1");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) continue;
  hash.update(JSON.stringify([stat.mode, stat.size]));
  if (stat.isSymbolicLink()) hash.update(readlinkSync(path, "buffer"));
  if (stat.isFile()) {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  }
}
console.log(hash.digest("hex"));
NODE
)
[[ -n "$key" ]] || exit 0

umask 077
state="${XDG_STATE_HOME:-$HOME/.local/state}/oa-verify"
mkdir -p "$state"
chmod 700 "$state"
counter="$state/$key"
# Serialize overlapping stops for this exact tree and session only.
exec 9>>"$counter"
if command -v flock >/dev/null 2>&1; then flock 9; fi
tries=$(<"$counter")
tries=${tries:-0}
if (( tries < 3 )); then
  # Only relay known step names. Arbitrary diagnostics can contain credentials.
  if output=$(scripts/check.sh 2>&1 | tail -n 1); then
    : > "$counter"
    exit 0
  fi
  tries=$((tries + 1))
  echo "$tries" > "$counter"
  if (( tries < 3 )); then
    step=""
    if [[ "$output" =~ ^check\.sh\ failed:\ (install|lint|check-no-sleeps|typecheck|unit)$ ]]; then
      step=" (${BASH_REMATCH[1]})"
    fi
    echo "scripts/check.sh failed$step (attempt $tries/3). Run it locally for details and fix the failure." >&2
    echo "Verification failed."
    exit 2
  fi
fi
echo '{"systemMessage":"scripts/check.sh failed after 3 attempts. This change is unverified."}'

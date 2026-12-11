#!/usr/bin/env bash
# Safely fast-forwards a shared main checkout to origin/main without a person (#3783).
#
# Safety guarantees:
# - Only fast-forwards when the target checkout is on the target branch (default: main)
#   with a completely clean working tree (no staged, unstaged, or untracked files) and
#   no in-progress git operation.
# - NEVER mutates dirty work, NEVER runs reset or stash, NEVER switches branches.
# - On any refusal or offline/fetch failure, prints ONE clear one-line status message
#   explaining why and exits cleanly (0).
#
# Usage:
#   sync-main-checkout.sh [checkout-dir]
#
# Environment overrides:
#   SYNC_REMOTE         Remote name (default: origin)
#   SYNC_BRANCH         Branch name (default: main)
#   SYNC_FETCH_TIMEOUT  Fetch timeout in seconds (http.lowSpeedTime & timeout/gtimeout/watchdog; default: 15)

set -uo pipefail

usage() {
  echo "Usage: $(basename "$0") [checkout-dir]" >&2
  exit 2
}

if [ $# -gt 1 ]; then
  usage
fi

if [ $# -eq 1 ]; then
  case "$1" in
    -h|--help)
      echo "Usage: $(basename "$0") [checkout-dir]"
      exit 0
      ;;
    -*)
      usage
      ;;
  esac
fi

repo="${1:-.}"
remote="${SYNC_REMOTE:-origin}"
branch_target="${SYNC_BRANCH:-main}"
fetch_timeout="${SYNC_FETCH_TIMEOUT:-15}"
case "$fetch_timeout" in
  ''|*[!0-9]*) fetch_timeout=15 ;;
  *)
    fetch_timeout=$((10#$fetch_timeout))
    if [ "$fetch_timeout" -le 0 ]; then
      fetch_timeout=15
    fi
    ;;
esac

# Replace any CR/LF with spaces so every status/refusal output is strictly one line.
one_line() {
  printf '%s' "$1" | tr '\r\n' '  '
}

display_repo=$(one_line "$repo")
display_remote=$(one_line "$remote")
display_branch=$(one_line "$branch_target")

# Flatten arbitrary git stderr to a single concise reason line.
first_line() {
  printf '%s\n' "$1" | tr '\r' '\n' | sed -n '/[^[:space:]]/{s/^[[:space:]]*//;s/[[:space:]]*$//;p;q;}'
}

skip() {
  printf 'sync-main-checkout: skipped (%s) — %s\n' "$display_repo" "$(one_line "$1")"
  exit 0
}

if [ ! -d "$repo" ]; then
  skip "directory does not exist"
fi

if ! is_wt=$(git -C "$repo" rev-parse --is-inside-work-tree 2>/dev/null) || [ "$is_wt" != "true" ]; then
  skip "not a git checkout"
fi

check_no_op() {
  local marker marker_path
  for marker in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG rebase-merge rebase-apply sequencer; do
    if ! marker_path=$(git -C "$repo" rev-parse --git-path "$marker" 2>/dev/null) || [ -z "$marker_path" ]; then
      skip "could not inspect git state ($marker)"
    fi
    case "$marker_path" in
      /*) ;;
      *) marker_path="$repo/$marker_path" ;;
    esac
    if [ -e "$marker_path" ]; then
      skip "git operation in progress ($marker)"
    fi
  done
}

check_branch() {
  local current_branch
  current_branch=$(git -C "$repo" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [ -z "$current_branch" ]; then
    skip "HEAD is detached, expected $display_branch"
  fi

  if [ "$current_branch" != "$branch_target" ]; then
    skip "on branch '$(one_line "$current_branch")', expected '$display_branch'"
  fi

  if ! git -C "$repo" rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
    skip "branch '$display_branch' has no commits yet"
  fi
}

check_clean() {
  local status_out count noun
  if ! status_out=$(git -C "$repo" status --porcelain --untracked-files=normal 2>&1); then
    skip "git status failed ($(first_line "$status_out"))"
  fi
  if [ -n "$status_out" ]; then
    count=$(printf '%s\n' "$status_out" | wc -l | tr -d ' ')
    noun="paths"
    [ "$count" = "1" ] && noun="path"
    skip "working tree is dirty ($count changed/untracked $noun)"
  fi
}

check_ready() {
  check_no_op
  check_branch
  check_clean
}

case "$branch_target" in
  -*)
    skip "invalid branch name '$display_branch'"
    ;;
esac

check_ready

# Validate SYNC_REMOTE is a configured remote name (never an option or raw URL).
case "$remote" in
  -*)
    skip "invalid remote name '$display_remote'"
    ;;
esac
if ! git -C "$repo" remote get-url -- "$remote" >/dev/null 2>&1; then
  skip "remote '$display_remote' is not configured"
fi

# Run a command bounded by $1 seconds, discarding stdout and printing stderr to stdout.
# Uses timeout/gtimeout when available, otherwise a bash watchdog that maps timeout to exit 124.
run_bounded() {
  local seconds="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    { timeout "$seconds" "$@" >/dev/null; } 2>&1
    return $?
  elif command -v gtimeout >/dev/null 2>&1; then
    { gtimeout "$seconds" "$@" >/dev/null; } 2>&1
    return $?
  fi

  local tmp_base tmp_dir err_file timeout_flag cmd_pid watchdog_pid rc=0
  tmp_base="${TMPDIR:-/tmp}"
  tmp_base="${tmp_base%/}"
  if ! tmp_dir=$(mktemp -d "${tmp_base}/sync-main-checkout.XXXXXX" 2>/dev/null) || [ -z "$tmp_dir" ] || [ ! -d "$tmp_dir" ]; then
    printf '%s\n' "could not create temporary directory for fetch watchdog" >&2
    return 1
  fi
  err_file="$tmp_dir/err"
  timeout_flag="$tmp_dir/timed_out"

  "$@" >/dev/null 2>"$err_file" &
  cmd_pid=$!

  (
    sleep_pid=""
    trap '[ -n "$sleep_pid" ] && kill "$sleep_pid" 2>/dev/null || true; exit 0' TERM INT
    sleep "$seconds" &
    sleep_pid=$!
    wait "$sleep_pid" 2>/dev/null || exit 0
    if kill -0 "$cmd_pid" 2>/dev/null; then
      : > "$timeout_flag"
      kill -TERM "$cmd_pid" 2>/dev/null || true
      sleep_pid=""
      sleep 1 &
      sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null || true
      kill -KILL "$cmd_pid" 2>/dev/null || true
    fi
  ) </dev/null >/dev/null 2>&1 &
  watchdog_pid=$!

  wait "$cmd_pid" 2>/dev/null || rc=$?
  kill -TERM "$watchdog_pid" 2>/dev/null || true
  wait "$watchdog_pid" 2>/dev/null || true

  if [ -f "$timeout_flag" ]; then
    rc=124
  elif [ -f "$err_file" ]; then
    cat "$err_file"
  fi
  rm -rf "$tmp_dir"
  return "$rc"
}

# Fetch remote target branch without interactive prompts and bounded against offline hangs.
remote_ref="refs/remotes/$remote/$branch_target"
fetch_refspec="+refs/heads/$branch_target:$remote_ref"
fetch_cmd=(
  git -C "$repo"
  -c http.lowSpeedLimit=1
  -c "http.lowSpeedTime=$fetch_timeout"
  fetch --quiet -- "$remote" "$fetch_refspec"
)

configured_ssh_cmd=$(git -C "$repo" config --get core.sshCommand 2>/dev/null || true)
fetch_err=""
fetch_rc=0
if [ -z "${GIT_SSH_COMMAND:-}" ] && [ -z "${GIT_SSH:-}" ] && [ -z "$configured_ssh_cmd" ]; then
  fetch_err=$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=3" run_bounded "$fetch_timeout" "${fetch_cmd[@]}" 2>&1) || fetch_rc=$?
else
  fetch_err=$(GIT_TERMINAL_PROMPT=0 run_bounded "$fetch_timeout" "${fetch_cmd[@]}" 2>&1) || fetch_rc=$?
fi
if [ "$fetch_rc" -ne 0 ]; then
  if [ "$fetch_rc" -eq 124 ]; then
    skip "could not fetch $display_remote/$display_branch (timed out after ${fetch_timeout}s)"
  fi
  reason=$(first_line "$fetch_err")
  [ -z "$reason" ] && reason="exit $fetch_rc"
  skip "could not fetch $display_remote/$display_branch ($reason)"
fi

if ! git -C "$repo" rev-parse --verify --quiet "$remote_ref" >/dev/null 2>&1; then
  skip "remote ref $display_remote/$display_branch not found"
fi

# Re-check git operation state and branch after fetch before comparing HEAD.
check_no_op
check_branch

counts=$(git -C "$repo" rev-list --left-right --count "HEAD...$remote_ref" 2>/dev/null || true)
read -r ahead behind <<<"$counts"
if [ -z "${ahead:-}" ] || [ -z "${behind:-}" ]; then
  skip "could not compare HEAD with $display_remote/$display_branch"
fi

before_sha=$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo "unknown")

if [ "$ahead" -eq 0 ] && [ "$behind" -eq 0 ]; then
  printf 'sync-main-checkout: up to date (%s on %s at %s)\n' "$display_repo" "$display_branch" "$before_sha"
  exit 0
fi

if [ "$ahead" -gt 0 ] && [ "$behind" -eq 0 ]; then
  noun="commits"
  [ "$ahead" -eq 1 ] && noun="commit"
  skip "$display_branch is ahead of $display_remote/$display_branch by $ahead $noun"
fi

if [ "$ahead" -gt 0 ] && [ "$behind" -gt 0 ]; then
  skip "$display_branch diverged from $display_remote/$display_branch ($ahead ahead, $behind behind)"
fi

# Re-check in-progress git operation state, exact branch, and clean working tree right before merging.
check_ready

merge_err=""
merge_rc=0
merge_err=$(git -C "$repo" merge --ff-only --quiet "$remote_ref" 2>&1 >/dev/null) || merge_rc=$?
if [ "$merge_rc" -ne 0 ]; then
  reason=$(first_line "$merge_err")
  [ -z "$reason" ] && reason="exit $merge_rc"
  skip "git merge --ff-only failed ($reason)"
fi

after_sha=$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo "unknown")
noun="commits"
[ "$behind" -eq 1 ] && noun="commit"
printf 'sync-main-checkout: fast-forwarded (%s) %s %s..%s (+%s %s)\n' "$display_repo" "$display_branch" "$before_sha" "$after_sha" "$behind" "$noun"
exit 0

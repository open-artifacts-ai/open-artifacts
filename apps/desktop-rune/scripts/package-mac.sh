#!/usr/bin/env bash
set -euo pipefail

# Backward-compatible entrypoint forwarding to package-macos.sh.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "${SCRIPT_DIR}/package-macos.sh" "$@"

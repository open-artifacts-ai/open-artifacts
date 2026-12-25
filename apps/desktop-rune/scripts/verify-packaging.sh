#!/usr/bin/env bash
set -euo pipefail

# Cross-platform packaging verification smoke check for apps/desktop-rune/scripts/.
# Runs macOS .app dry-run packaging on any OS, validates Windows PowerShell packager,
# and runs shellcheck when available.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oa-rune-pack-verify.XXXXXX")"
trap 'rm -rf "${TMP_DIR}"' EXIT

if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "${SCRIPT_DIR}/package-mac.sh" "${SCRIPT_DIR}/verify-packaging.sh"
fi

# 1. Verify macOS reproducible .app bundle dry-run for both arm64 and x64.
for arch in arm64 x64; do
  out_dir="${TMP_DIR}/mac-${arch}"
  bash "${SCRIPT_DIR}/package-mac.sh" --arch "${arch}" --version 0.661.0 --out-dir "${out_dir}" --dry-run

  app_bundle="${out_dir}/Open Artifacts.app"
  plist="${app_bundle}/Contents/Info.plist"
  manifest="${app_bundle}/Contents/Resources/bundle-manifest.json"
  exe="${app_bundle}/Contents/MacOS/Open Artifacts"
  receipt="${out_dir}/Open-Artifacts-0.661.0-mac-${arch}.dryrun.sha256"

  [[ -x "${exe}" ]] || { echo "error: missing executable in ${app_bundle}" >&2; exit 1; }
  [[ -f "${plist}" ]] || { echo "error: missing Info.plist in ${app_bundle}" >&2; exit 1; }
  [[ -f "${manifest}" ]] || { echo "error: missing bundle-manifest.json in ${app_bundle}" >&2; exit 1; }
  [[ -f "${receipt}" ]] || { echo "error: missing dry-run sha256 receipt ${receipt}" >&2; exit 1; }

  grep -q "<string>app.open-artifacts.desktop</string>" "${plist}"
  grep -q "<string>open-artifacts</string>" "${plist}"
  grep -q "<string>Open Artifacts</string>" "${plist}"
  grep -q "<string>0.661.0</string>" "${plist}"
  grep -q "\"bundleId\": \"app.open-artifacts.desktop\"" "${manifest}"
  grep -q "\"arch\": \"${arch}\"" "${manifest}"
  grep -q "\"signed\": false" "${manifest}"
done

# 2. Verify Windows PowerShell packaging script invariants (and execute -DryRun when pwsh is present).
WIN_SCRIPT="${SCRIPT_DIR}/package-win.ps1"
[[ -f "${WIN_SCRIPT}" ]] || { echo "error: missing ${WIN_SCRIPT}" >&2; exit 1; }
grep -q 'app.open-artifacts.desktop' "${WIN_SCRIPT}"
grep -q 'open-artifacts' "${WIN_SCRIPT}"
grep -q '@=hex(2):' "${WIN_SCRIPT}"
grep -q 'Compress-Archive -LiteralPath' "${WIN_SCRIPT}"
grep -q 'Get-FileHash -Algorithm SHA256 -LiteralPath' "${WIN_SCRIPT}"

if command -v pwsh >/dev/null 2>&1; then
  win_out="${TMP_DIR}/win-x64"
  pwsh -NoProfile -NonInteractive -File "${WIN_SCRIPT}" -Arch x64 -Version 0.661.0 -OutDir "${win_out}" -DryRun
  [[ -f "${win_out}/Open-Artifacts-0.661.0-win-x64.zip" ]]
  [[ -f "${win_out}/Open-Artifacts-0.661.0-win-x64.zip.sha256" ]]
fi

echo "desktop-rune packaging verification passed"

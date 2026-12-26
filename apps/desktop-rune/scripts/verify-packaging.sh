#!/usr/bin/env bash
set -euo pipefail

# Cross-platform packaging & update-feed verification check for apps/desktop-rune/scripts/.
# Runs macOS .app and Linux AppDir/.tar.gz dry-run packaging on any OS, validates Windows
# PowerShell packagers, verifies deterministic output, generates and validates latest*.yml
# + SHA256SUMS.txt, and runs shellcheck when available.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oa-rune-pack-verify.XXXXXX")"
trap 'rm -rf "${TMP_DIR}"' EXIT

if command -v shellcheck >/dev/null 2>&1; then
  shellcheck \
    "${SCRIPT_DIR}/package-macos.sh" \
    "${SCRIPT_DIR}/package-mac.sh" \
    "${SCRIPT_DIR}/package-linux.sh" \
    "${SCRIPT_DIR}/verify-packaging.sh"
fi

VERSION="0.672.0"
TAG="v${VERSION}-rune"
RELEASE_DATE="2026-12-26T06:00:00.000Z"

# 1. Verify macOS reproducible .app bundle + .zip dry-run for both arm64 and x64.
for arch in arm64 x64; do
  out_dir="${TMP_DIR}/mac-${arch}"
  bash "${SCRIPT_DIR}/package-macos.sh" --arch "${arch}" --tag "${TAG}" --out-dir "${out_dir}" --dry-run

  app_bundle="${out_dir}/Open Artifacts.app"
  plist="${app_bundle}/Contents/Info.plist"
  manifest="${app_bundle}/Contents/Resources/bundle-manifest.json"
  exe="${app_bundle}/Contents/MacOS/open-artifacts-desktop"
  receipt="${out_dir}/Open-Artifacts-${VERSION}-mac-${arch}.dryrun.sha256"

  [[ -x "${exe}" ]] || { echo "error: missing executable in ${app_bundle}" >&2; exit 1; }
  [[ -f "${plist}" ]] || { echo "error: missing Info.plist in ${app_bundle}" >&2; exit 1; }
  [[ -f "${manifest}" ]] || { echo "error: missing bundle-manifest.json in ${app_bundle}" >&2; exit 1; }
  [[ -f "${receipt}" ]] || { echo "error: missing dry-run sha256 receipt ${receipt}" >&2; exit 1; }

  grep -q "<string>app.open-artifacts.desktop</string>" "${plist}"
  grep -q "<string>open-artifacts-desktop</string>" "${plist}"
  grep -q "<string>open-artifacts</string>" "${plist}"
  grep -q "<string>Open Artifacts</string>" "${plist}"
  grep -q "<string>${VERSION}</string>" "${plist}"
  grep -q "<key>LSMinimumSystemVersion</key>" "${plist}"
  grep -q "\"bundleId\": \"app.open-artifacts.desktop\"" "${manifest}"
  grep -q "\"executable\": \"open-artifacts-desktop\"" "${manifest}"
  grep -q "\"arch\": \"${arch}\"" "${manifest}"
  grep -q "\"signed\": false" "${manifest}"

  if command -v zip >/dev/null 2>&1 || command -v ditto >/dev/null 2>&1; then
    [[ -f "${out_dir}/Open-Artifacts-${VERSION}-mac-${arch}.zip" ]] || { echo "error: missing mac zip for ${arch}" >&2; exit 1; }
    [[ -f "${out_dir}/Open-Artifacts-${VERSION}-mac-${arch}.zip.sha256" ]] || { echo "error: missing mac zip sha256 for ${arch}" >&2; exit 1; }
  fi
done

# Verify backward-compatible package-mac.sh shim and reproducibility across runs.
compat_dir="${TMP_DIR}/mac-compat"
bash "${SCRIPT_DIR}/package-mac.sh" --arch arm64 --version "${VERSION}" --out-dir "${compat_dir}" --dry-run
diff -u \
  "${TMP_DIR}/mac-arm64/Open-Artifacts-${VERSION}-mac-arm64.dryrun.sha256" \
  "${compat_dir}/Open-Artifacts-${VERSION}-mac-arm64.dryrun.sha256"

# 2. Verify Linux reproducible AppDir + .desktop + .tar.gz dry-run for x86_64 and arm64.
for arch in x86_64 arm64; do
  out_dir="${TMP_DIR}/linux-${arch}"
  bash "${SCRIPT_DIR}/package-linux.sh" --arch "${arch}" --tag "${TAG}" --out-dir "${out_dir}" --dry-run

  appdir="${out_dir}/Open-Artifacts-${VERSION}-linux-${arch}.AppDir"
  desktop="${appdir}/open-artifacts.desktop"
  manifest="${appdir}/usr/share/open-artifacts/bundle-manifest.json"
  tar_gz="${out_dir}/Open-Artifacts-${VERSION}-linux-${arch}.tar.gz"

  [[ -x "${appdir}/AppRun" ]] || { echo "error: missing AppRun in ${appdir}" >&2; exit 1; }
  [[ -x "${appdir}/usr/bin/open-artifacts-desktop" ]] || { echo "error: missing binary in ${appdir}" >&2; exit 1; }
  [[ -f "${desktop}" ]] || { echo "error: missing .desktop file in ${appdir}" >&2; exit 1; }
  [[ -f "${manifest}" ]] || { echo "error: missing bundle-manifest.json in ${appdir}" >&2; exit 1; }
  [[ -f "${tar_gz}" ]] || { echo "error: missing ${tar_gz}" >&2; exit 1; }
  [[ -f "${tar_gz}.sha256" ]] || { echo "error: missing ${tar_gz}.sha256" >&2; exit 1; }

  grep -q "^MimeType=x-scheme-handler/open-artifacts;$" "${desktop}"
  grep -q "^Exec=open-artifacts-desktop %u$" "${desktop}"
  grep -q "^X-AppImage-Version=${VERSION}$" "${desktop}"
  grep -q "\"arch\": \"${arch}\"" "${manifest}"
done

# Verify Linux tar.gz reproducibility across two runs (when GNU tar is available).
if tar --version 2>/dev/null | grep -qi "GNU tar"; then
  linux_repro="${TMP_DIR}/linux-repro"
  bash "${SCRIPT_DIR}/package-linux.sh" --arch x86_64 --tag "${TAG}" --out-dir "${linux_repro}" --dry-run
  diff -u \
    "${TMP_DIR}/linux-x86_64/Open-Artifacts-${VERSION}-linux-x86_64.tar.gz.sha256" \
    "${linux_repro}/Open-Artifacts-${VERSION}-linux-x86_64.tar.gz.sha256"
fi

# 3. Verify Windows PowerShell packaging script invariants (and execute -DryRun when pwsh is present).
WIN_SCRIPT="${SCRIPT_DIR}/package-windows.ps1"
WIN_COMPAT="${SCRIPT_DIR}/package-win.ps1"
[[ -f "${WIN_SCRIPT}" ]] || { echo "error: missing ${WIN_SCRIPT}" >&2; exit 1; }
[[ -f "${WIN_COMPAT}" ]] || { echo "error: missing ${WIN_COMPAT}" >&2; exit 1; }
grep -q 'app.open-artifacts.desktop' "${WIN_SCRIPT}"
grep -q 'open-artifacts' "${WIN_SCRIPT}"
grep -q '@=hex(2):' "${WIN_SCRIPT}"
grep -q 'install-per-user.ps1' "${WIN_SCRIPT}"
grep -q 'Compress-Archive -LiteralPath' "${WIN_SCRIPT}"
grep -q 'Get-FileHash -Algorithm SHA256 -LiteralPath' "${WIN_SCRIPT}"
grep -q 'package-windows.ps1' "${WIN_COMPAT}"

if command -v pwsh >/dev/null 2>&1; then
  win_out="${TMP_DIR}/win-x64"
  pwsh -NoProfile -NonInteractive -File "${WIN_SCRIPT}" -Arch x64 -Tag "${TAG}" -OutDir "${win_out}" -DryRun
  [[ -f "${win_out}/Open-Artifacts-${VERSION}-win-x64.zip" ]]
  [[ -f "${win_out}/Open-Artifacts-${VERSION}-win-x64.zip.sha256" ]]
  [[ -f "${win_out}/Open-Artifacts-${VERSION}-win-x64-installer/install-per-user.ps1" ]]
fi

# 4. Verify update-feed generator (latest-mac.yml, latest.yml, latest-linux.yml & SHA256SUMS.txt).
if command -v node >/dev/null 2>&1; then
  feed_stage="${TMP_DIR}/feed-stage"
  mkdir -p "${feed_stage}"

  if [[ -f "${TMP_DIR}/mac-arm64/Open-Artifacts-${VERSION}-mac-arm64.zip" ]]; then
    cp "${TMP_DIR}/mac-arm64/Open-Artifacts-${VERSION}-mac-arm64.zip" "${feed_stage}/"
    cp "${TMP_DIR}/mac-arm64/Open-Artifacts-${VERSION}-mac-arm64.zip.sha256" "${feed_stage}/"
    cp "${TMP_DIR}/mac-x64/Open-Artifacts-${VERSION}-mac-x64.zip" "${feed_stage}/"
    cp "${TMP_DIR}/mac-x64/Open-Artifacts-${VERSION}-mac-x64.zip.sha256" "${feed_stage}/"
  else
    printf 'mock-mac-arm64' > "${feed_stage}/Open-Artifacts-${VERSION}-mac-arm64.zip"
    printf 'mock-mac-x64' > "${feed_stage}/Open-Artifacts-${VERSION}-mac-x64.zip"
  fi

  if [[ -f "${TMP_DIR}/win-x64/Open-Artifacts-${VERSION}-win-x64.zip" ]]; then
    cp "${TMP_DIR}/win-x64/Open-Artifacts-${VERSION}-win-x64.zip" "${feed_stage}/"
    cp "${TMP_DIR}/win-x64/Open-Artifacts-${VERSION}-win-x64.zip.sha256" "${feed_stage}/"
  else
    printf 'mock-win-x64' > "${feed_stage}/Open-Artifacts-${VERSION}-win-x64.zip"
  fi

  cp "${TMP_DIR}/linux-x86_64/Open-Artifacts-${VERSION}-linux-x86_64.tar.gz" "${feed_stage}/"
  cp "${TMP_DIR}/linux-x86_64/Open-Artifacts-${VERSION}-linux-x86_64.tar.gz.sha256" "${feed_stage}/"

  node "${SCRIPT_DIR}/generate-update-feed.mjs" \
    --tag "${TAG}" \
    --artifacts-dir "${feed_stage}" \
    --out-dir "${feed_stage}" \
    --release-date "${RELEASE_DATE}" \
    --require-platforms mac,win,linux

  for expected in latest-mac.yml latest.yml latest-linux.yml SHA256SUMS.txt; do
    [[ -f "${feed_stage}/${expected}" ]] || { echo "error: missing ${expected}" >&2; exit 1; }
  done

  if command -v sha256sum >/dev/null 2>&1; then
    (cd "${feed_stage}" && sha256sum -c SHA256SUMS.txt >/dev/null)
  elif command -v shasum >/dev/null 2>&1; then
    (cd "${feed_stage}" && shasum -a 256 -c SHA256SUMS.txt >/dev/null)
  fi

  # 5. Verify version stamping keeps Cargo.toml & Cargo.lock compatible with cargo --locked.
  stamp_dir="${TMP_DIR}/stamp-crate"
  mkdir -p "${stamp_dir}"
  cp "${SCRIPT_DIR}/../Cargo.toml" "${SCRIPT_DIR}/../Cargo.lock" "${stamp_dir}/"
  cp -R "${SCRIPT_DIR}/../src" "${stamp_dir}/src"
  node "${SCRIPT_DIR}/stamp-version.mjs" --tag "${TAG}" --crate-dir "${stamp_dir}"
  grep -q "^version = \"${VERSION}\"$" "${stamp_dir}/Cargo.toml"
  if command -v cargo >/dev/null 2>&1 && cargo --version >/dev/null 2>&1; then
    cargo metadata --manifest-path "${stamp_dir}/Cargo.toml" --locked --format-version 1 >/dev/null
  fi
fi

echo "desktop-rune packaging verification passed"

#!/usr/bin/env bash
set -euo pipefail

# Reproducible macOS .app bundle and .dmg packager for Open Artifacts Desktop (Rune).
# Supports unsigned dogfood builds (ad-hoc codesign, zero secrets required) and
# cross-platform --dry-run validation on Linux/macOS CI runners.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

APP_NAME="Open Artifacts"
BUNDLE_ID="app.open-artifacts.desktop"
URL_SCHEME="open-artifacts"
BINARY_NAME="open-artifacts-desktop"

ARCH=""
VERSION=""
BINARY_PATH=""
OUT_DIR=""
DRY_RUN=0
SKIP_DMG=0

usage() {
  cat <<'EOF'
Usage: package-mac.sh [options]
  --arch <arm64|x64>    Target macOS architecture (default: host arch)
  --version <X.Y.Z>     Package version (default: Cargo.toml version)
  --binary <path>       Path to compiled open-artifacts-desktop binary
  --out-dir <path>      Output directory (default: apps/desktop-rune/target/dist/mac-<arch>)
  --dry-run             Assemble and verify .app bundle layout without invoking cargo/hdiutil
  --skip-dmg            Build .app bundle only (skip .dmg image creation)
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch)
      [[ $# -ge 2 ]] || { echo "error: --arch requires a value" >&2; exit 2; }
      ARCH="$2"
      shift 2
      ;;
    --version)
      [[ $# -ge 2 ]] || { echo "error: --version requires a value" >&2; exit 2; }
      VERSION="$2"
      shift 2
      ;;
    --binary)
      [[ $# -ge 2 ]] || { echo "error: --binary requires a value" >&2; exit 2; }
      BINARY_PATH="$2"
      shift 2
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || { echo "error: --out-dir requires a value" >&2; exit 2; }
      OUT_DIR="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-dmg)
      SKIP_DMG=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${ARCH}" ]]; then
  case "$(uname -m)" in
    arm64|aarch64) ARCH="arm64" ;;
    x86_64|amd64) ARCH="x64" ;;
    *) ARCH="arm64" ;;
  esac
fi

case "${ARCH}" in
  arm64) RUST_TARGET="aarch64-apple-darwin" ;;
  x64) RUST_TARGET="x86_64-apple-darwin" ;;
  *)
    echo "error: unsupported macOS arch '${ARCH}' (expected arm64 or x64)" >&2
    exit 2
    ;;
esac

if [[ -z "${VERSION}" ]]; then
  VERSION="$(sed -n 's/^version = "\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)"/\1/p' "${CRATE_DIR}/Cargo.toml" | head -n 1)"
fi
if [[ ! "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "error: invalid version '${VERSION}' (expected X.Y.Z)" >&2
  exit 2
fi

if [[ -z "${OUT_DIR}" ]]; then
  OUT_DIR="${CRATE_DIR}/target/dist/mac-${ARCH}"
fi

sha256_file() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  else
    echo "error: neither shasum nor sha256sum found" >&2
    exit 1
  fi
}

if [[ "${DRY_RUN}" -eq 0 ]]; then
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "error: live macOS packaging requires Darwin (use --dry-run for layout validation)" >&2
    exit 1
  fi
  if [[ -z "${BINARY_PATH}" ]]; then
    cargo build \
      --manifest-path "${CRATE_DIR}/Cargo.toml" \
      --release \
      --features native-webview \
      --target "${RUST_TARGET}" \
      --bin "${BINARY_NAME}"
    BINARY_PATH="${CRATE_DIR}/target/${RUST_TARGET}/release/${BINARY_NAME}"
  fi
  if [[ ! -f "${BINARY_PATH}" ]]; then
    echo "error: binary not found at ${BINARY_PATH}" >&2
    exit 1
  fi
fi

APP_BUNDLE="${OUT_DIR}/${APP_NAME}.app"
CONTENTS_DIR="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  cat > "${MACOS_DIR}/${APP_NAME}" <<EOF
#!/usr/bin/env bash
# Dry-run placeholder for Open Artifacts Desktop (${VERSION}, mac-${ARCH})
exit 0
EOF
  chmod 0755 "${MACOS_DIR}/${APP_NAME}"
else
  cp "${BINARY_PATH}" "${MACOS_DIR}/${APP_NAME}"
  chmod 0755 "${MACOS_DIR}/${APP_NAME}"
fi

printf 'APPL????' > "${CONTENTS_DIR}/PkgInfo"

cat > "${CONTENTS_DIR}/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.productivity</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSUserNotificationAlertStyle</key>
  <string>alert</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>Open Artifacts only uses this to quit and reopen the app when you click Restart.</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key>
      <string>${APP_NAME}</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>${URL_SCHEME}</string>
      </array>
    </dict>
  </array>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key>
      <string>Open Artifacts document</string>
      <key>CFBundleTypeRole</key>
      <string>Viewer</string>
      <key>LSHandlerRank</key>
      <string>Alternate</string>
      <key>CFBundleTypeExtensions</key>
      <array>
        <string>md</string>
        <string>markdown</string>
        <string>html</string>
        <string>htm</string>
        <string>pdf</string>
        <string>csv</string>
        <string>txt</string>
        <string>png</string>
        <string>jpg</string>
        <string>jpeg</string>
        <string>gif</string>
        <string>webp</string>
        <string>svg</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
EOF

SIGN_IDENTITY="${APPLE_SIGNING_IDENTITY:-}"
IS_SIGNED="false"
if [[ "${DRY_RUN}" -eq 0 && -n "${SIGN_IDENTITY}" && "${SIGN_IDENTITY}" != "-" ]]; then
  IS_SIGNED="true"
fi

cat > "${RESOURCES_DIR}/bundle-manifest.json" <<EOF
{
  "appName": "${APP_NAME}",
  "bundleId": "${BUNDLE_ID}",
  "version": "${VERSION}",
  "platform": "macos",
  "arch": "${ARCH}",
  "urlScheme": "${URL_SCHEME}",
  "shell": "rune",
  "signed": ${IS_SIGNED},
  "dryRun": $([[ "${DRY_RUN}" -eq 1 ]] && echo "true" || echo "false")
}
EOF

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "${CONTENTS_DIR}/Info.plist" >/dev/null
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  MANIFEST_SHA="$(sha256_file "${RESOURCES_DIR}/bundle-manifest.json")"
  PLIST_SHA="$(sha256_file "${CONTENTS_DIR}/Info.plist")"
  RECEIPT="${OUT_DIR}/Open-Artifacts-${VERSION}-mac-${ARCH}.dryrun.sha256"
  {
    printf '%s  Contents/Info.plist\n' "${PLIST_SHA}"
    printf '%s  Contents/Resources/bundle-manifest.json\n' "${MANIFEST_SHA}"
  } > "${RECEIPT}"
  echo "macOS dry-run bundle verified: ${APP_BUNDLE}"
  exit 0
fi

# Unsigned dogfood builds use ad-hoc signing (zero secrets required).
if [[ "${IS_SIGNED}" == "true" ]]; then
  codesign --force --options runtime --timestamp --sign "${SIGN_IDENTITY}" "${APP_BUNDLE}"
else
  codesign --force --sign - "${APP_BUNDLE}"
fi
codesign --verify --deep --strict "${APP_BUNDLE}"

if [[ "${SKIP_DMG}" -eq 1 ]]; then
  echo "macOS .app bundle ready: ${APP_BUNDLE}"
  exit 0
fi

DMG_NAME="Open-Artifacts-${VERSION}-mac-${ARCH}.dmg"
DMG_PATH="${OUT_DIR}/${DMG_NAME}"
DMG_STAGE="${OUT_DIR}/.dmg-stage"
rm -rf "${DMG_STAGE}" "${DMG_PATH}"
mkdir -p "${DMG_STAGE}"
trap 'rm -rf "${DMG_STAGE}"' EXIT

ditto "${APP_BUNDLE}" "${DMG_STAGE}/${APP_NAME}.app"
ln -s /Applications "${DMG_STAGE}/Applications"

hdiutil create \
  -volname "${APP_NAME}" \
  -srcfolder "${DMG_STAGE}" \
  -ov \
  -format UDZO \
  "${DMG_PATH}"

DMG_SHA="$(sha256_file "${DMG_PATH}")"
printf '%s  %s\n' "${DMG_SHA}" "${DMG_NAME}" > "${DMG_PATH}.sha256"
echo "macOS DMG ready: ${DMG_PATH} (sha256: ${DMG_SHA})"

#!/usr/bin/env bash
set -euo pipefail

# Reproducible macOS .app bundle, .zip update archive, and .dmg packager for
# Open Artifacts Desktop (Rune).
# Supports optional Developer ID codesign & notarytool hooks when secrets are
# configured, clean unsigned ad-hoc fallback when absent, and cross-platform
# --dry-run validation on Linux/macOS CI runners.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${CRATE_DIR}/../.." && pwd)"

APP_NAME="Open Artifacts"
BUNDLE_ID="app.open-artifacts.desktop"
URL_SCHEME="open-artifacts"
BINARY_NAME="open-artifacts-desktop"
MIN_MACOS_VERSION="13.0"

ARCH=""
VERSION=""
TAG=""
BINARY_PATH=""
ICON_PATH=""
OUT_DIR=""
DRY_RUN=0
SKIP_DMG=0
SKIP_ZIP=0
FORCE_NOTARIZE=0

usage() {
  cat <<'EOF'
Usage: package-macos.sh [options]
  --arch <arm64|x64>    Target macOS architecture (default: host arch)
  --version <X.Y.Z>     Package version (default: derived from --tag or Cargo.toml)
  --tag <vX.Y.Z[-tag]>  Release tag (e.g. v0.672.0-rune) used to derive version
  --binary <path>       Path to compiled open-artifacts-desktop binary
  --icon <path>         Path to .icns or .png app icon
  --out-dir <path>      Output directory (default: apps/desktop-rune/target/dist/mac-<arch>)
  --dry-run             Assemble and verify .app bundle layout without invoking cargo/codesign/hdiutil
  --skip-dmg            Skip .dmg disk image creation
  --skip-zip            Skip .zip update archive creation
  --notarize            Require notarytool submission when signing is enabled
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
    --tag)
      [[ $# -ge 2 ]] || { echo "error: --tag requires a value" >&2; exit 2; }
      TAG="$2"
      shift 2
      ;;
    --binary)
      [[ $# -ge 2 ]] || { echo "error: --binary requires a value" >&2; exit 2; }
      BINARY_PATH="$2"
      shift 2
      ;;
    --icon)
      [[ $# -ge 2 ]] || { echo "error: --icon requires a value" >&2; exit 2; }
      ICON_PATH="$2"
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
    --skip-zip)
      SKIP_ZIP=1
      shift
      ;;
    --notarize)
      FORCE_NOTARIZE=1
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

parse_version_from_tag() {
  local raw="$1"
  if [[ "${raw}" =~ ^v((0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))(-rune|-desktop(\.[1-9][0-9]*)?)?$ ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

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

if [[ -n "${TAG}" ]]; then
  TAG_VERSION="$(parse_version_from_tag "${TAG}")" || {
    echo "error: invalid release tag '${TAG}' (expected vX.Y.Z, vX.Y.Z-rune, or vX.Y.Z-desktop[.N])" >&2
    exit 2
  }
  if [[ -n "${VERSION}" && "${VERSION}" != "${TAG_VERSION}" ]]; then
    echo "error: --version '${VERSION}' conflicts with --tag '${TAG}' (resolved '${TAG_VERSION}')" >&2
    exit 2
  fi
  VERSION="${TAG_VERSION}"
fi

if [[ -z "${VERSION}" ]]; then
  VERSION="$(sed -n 's/^version = "\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)"/\1/p' "${CRATE_DIR}/Cargo.toml" | head -n 1)"
fi
if [[ ! "${VERSION}" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "error: invalid stable semver version '${VERSION}' (expected X.Y.Z with no prerelease suffix)" >&2
  exit 2
fi

if [[ -z "${OUT_DIR}" ]]; then
  OUT_DIR="${CRATE_DIR}/target/dist/mac-${ARCH}"
fi
mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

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

write_sha256_sidecar() {
  local file="$1"
  local name
  name="$(basename "${file}")"
  local digest
  digest="$(sha256_file "${file}")"
  printf '%s  %s\n' "${digest}" "${name}" > "${file}.sha256"
  printf '%s\n' "${digest}"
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

# Resolve optional icon source (read-only lookup of existing repo icon when omitted).
if [[ -z "${ICON_PATH}" ]]; then
  for candidate in \
    "${CRATE_DIR}/packaging/icons/icon.icns" \
    "${CRATE_DIR}/packaging/icons/icon.png" \
    "${REPO_ROOT}/apps/desktop/packaging/icons/icon.png"; do
    if [[ -f "${candidate}" ]]; then
      ICON_PATH="${candidate}"
      break
    fi
  done
elif [[ ! -f "${ICON_PATH}" ]]; then
  echo "error: icon not found at ${ICON_PATH}" >&2
  exit 2
fi

APP_BUNDLE="${OUT_DIR}/${APP_NAME}.app"
CONTENTS_DIR="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/oa-rune-mac-pack.XXXXXX")"
trap 'rm -rf "${TMP_WORK}"' EXIT

rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  cat > "${MACOS_DIR}/${BINARY_NAME}" <<EOF
#!/usr/bin/env bash
# Dry-run placeholder for Open Artifacts Desktop (${VERSION}, mac-${ARCH})
exit 0
EOF
  chmod 0755 "${MACOS_DIR}/${BINARY_NAME}"
else
  cp "${BINARY_PATH}" "${MACOS_DIR}/${BINARY_NAME}"
  chmod 0755 "${MACOS_DIR}/${BINARY_NAME}"
fi

# Copy or generate app icon (.icns on macOS via sips+iconutil when source is PNG).
ICON_PLIST_ENTRY=""
if [[ -n "${ICON_PATH}" ]]; then
  case "${ICON_PATH}" in
    *.icns)
      cp "${ICON_PATH}" "${RESOURCES_DIR}/AppIcon.icns"
      ICON_PLIST_ENTRY=$'  <key>CFBundleIconFile</key>\n  <string>AppIcon</string>'
      ;;
    *.png)
      cp "${ICON_PATH}" "${RESOURCES_DIR}/AppIcon.png"
      if [[ "${DRY_RUN}" -eq 0 && "$(uname -s)" == "Darwin" ]] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
        ICONSET_DIR="${TMP_WORK}/AppIcon.iconset"
        mkdir -p "${ICONSET_DIR}"
        for sz in 16 32 128 256 512; do
          sips -z "${sz}" "${sz}" "${ICON_PATH}" --out "${ICONSET_DIR}/icon_${sz}x${sz}.png" >/dev/null
          sz2=$((sz * 2))
          sips -z "${sz2}" "${sz2}" "${ICON_PATH}" --out "${ICONSET_DIR}/icon_${sz}x${sz}@2x.png" >/dev/null
        done
        iconutil -c icns "${ICONSET_DIR}" -o "${RESOURCES_DIR}/AppIcon.icns"
      fi
      ICON_PLIST_ENTRY=$'  <key>CFBundleIconFile</key>\n  <string>AppIcon</string>'
      ;;
    *)
      echo "error: unsupported icon format '${ICON_PATH}' (expected .icns or .png)" >&2
      exit 2
      ;;
  esac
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
  <string>${BINARY_NAME}</string>
${ICON_PLIST_ENTRY:+${ICON_PLIST_ENTRY}
}  <key>CFBundleIdentifier</key>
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
  <string>${MIN_MACOS_VERSION}</string>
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
NOTARY_PROFILE="${APPLE_NOTARY_KEYCHAIN_PROFILE:-}"
NOTARY_KEYCHAIN="${APPLE_NOTARY_KEYCHAIN_PATH:-}"
IS_SIGNED="false"
IS_NOTARIZED="false"
if [[ "${DRY_RUN}" -eq 0 && -n "${SIGN_IDENTITY}" && "${SIGN_IDENTITY}" != "-" ]]; then
  IS_SIGNED="true"
  if [[ -n "${NOTARY_PROFILE}" ]]; then
    IS_NOTARIZED="true"
  elif [[ "${FORCE_NOTARIZE}" -eq 1 ]]; then
    echo "error: --notarize requested but APPLE_NOTARY_KEYCHAIN_PROFILE is unset" >&2
    exit 1
  fi
fi

cat > "${RESOURCES_DIR}/bundle-manifest.json" <<EOF
{
  "appName": "${APP_NAME}",
  "bundleId": "${BUNDLE_ID}",
  "executable": "${BINARY_NAME}",
  "version": "${VERSION}",
  "platform": "macos",
  "arch": "${ARCH}",
  "urlScheme": "${URL_SCHEME}",
  "minOsVersion": "${MIN_MACOS_VERSION}",
  "shell": "rune",
  "signed": ${IS_SIGNED},
  "notarized": ${IS_NOTARIZED},
  "dryRun": $([[ "${DRY_RUN}" -eq 1 ]] && echo "true" || echo "false")
}
EOF

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "${CONTENTS_DIR}/Info.plist" >/dev/null
fi

ZIP_NAME="Open-Artifacts-${VERSION}-mac-${ARCH}.zip"
ZIP_PATH="${OUT_DIR}/${ZIP_NAME}"
DMG_NAME="Open-Artifacts-${VERSION}-mac-${ARCH}.dmg"
DMG_PATH="${OUT_DIR}/${DMG_NAME}"

create_zip() {
  rm -f "${ZIP_PATH}" "${ZIP_PATH}.sha256"
  if [[ "${DRY_RUN}" -eq 0 && "$(uname -s)" == "Darwin" ]] && command -v ditto >/dev/null 2>&1; then
    ditto -c -k --keepParent "${APP_BUNDLE}" "${ZIP_PATH}"
  elif command -v zip >/dev/null 2>&1; then
    # Deterministic zip creation across repeated runs.
    find "${APP_BUNDLE}" -exec touch -t 202601010000 {} +
    (
      cd "${OUT_DIR}"
      TZ=UTC find "${APP_NAME}.app" -print | LC_ALL=C sort | TZ=UTC zip -X -q -@ "${ZIP_PATH}"
    )
  else
    echo "warning: neither ditto nor zip found; skipping ${ZIP_NAME}" >&2
    return 0
  fi
  write_sha256_sidecar "${ZIP_PATH}" >/dev/null
}

notarize_artifact() {
  local artifact="$1"
  local args=(notarytool submit "${artifact}" --keychain-profile "${NOTARY_PROFILE}" --wait)
  if [[ -n "${NOTARY_KEYCHAIN}" ]]; then
    args+=(--keychain "${NOTARY_KEYCHAIN}")
  fi
  xcrun "${args[@]}"
}

if [[ "${DRY_RUN}" -eq 1 ]]; then
  if [[ "${SKIP_ZIP}" -eq 0 ]]; then
    create_zip
  fi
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

# Codesign .app bundle (Developer ID when configured, ad-hoc fallback when absent).
if [[ "${IS_SIGNED}" == "true" ]]; then
  codesign --force --options runtime --timestamp --sign "${SIGN_IDENTITY}" "${APP_BUNDLE}"
else
  codesign --force --sign - "${APP_BUNDLE}"
fi
codesign --verify --deep --strict "${APP_BUNDLE}"

if [[ "${SKIP_ZIP}" -eq 0 ]]; then
  create_zip
  if [[ "${IS_NOTARIZED}" == "true" ]]; then
    notarize_artifact "${ZIP_PATH}"
    xcrun stapler staple "${APP_BUNDLE}"
    xcrun stapler validate "${APP_BUNDLE}"
    # Re-archive the stapled .app bundle so the update .zip carries the ticket.
    create_zip
  fi
  echo "macOS ZIP ready: ${ZIP_PATH} (sha256: $(awk '{print $1}' "${ZIP_PATH}.sha256"))"
fi

if [[ "${SKIP_DMG}" -eq 1 ]]; then
  echo "macOS .app bundle ready: ${APP_BUNDLE}"
  exit 0
fi

if ! command -v hdiutil >/dev/null 2>&1; then
  echo "warning: hdiutil unavailable; skipping DMG creation" >&2
  exit 0
fi

BRANDED_DMG_SCRIPT="${REPO_ROOT}/apps/desktop/scripts/macos-dmg.mjs"
rm -rf "${DMG_PATH}" "${DMG_PATH}.sha256"

if command -v node >/dev/null 2>&1 && [[ -f "${BRANDED_DMG_SCRIPT}" && -f "${RESOURCES_DIR}/AppIcon.icns" ]]; then
  node "${BRANDED_DMG_SCRIPT}" \
    --app "${APP_BUNDLE}" \
    --out "${DMG_PATH}" \
    --icon "${RESOURCES_DIR}/AppIcon.icns" \
    --work-dir "${TMP_WORK}" \
    --volname "${APP_NAME}"
else
  DMG_STAGE="${TMP_WORK}/dmg-stage"
  rm -rf "${DMG_STAGE}"
  mkdir -p "${DMG_STAGE}"

  ditto "${APP_BUNDLE}" "${DMG_STAGE}/${APP_NAME}.app"
  ln -s /Applications "${DMG_STAGE}/Applications"

  hdiutil create \
    -volname "${APP_NAME}" \
    -srcfolder "${DMG_STAGE}" \
    -ov \
    -format UDZO \
    "${DMG_PATH}"
fi

if [[ "${IS_SIGNED}" == "true" ]]; then
  codesign --force --timestamp --sign "${SIGN_IDENTITY}" "${DMG_PATH}"
  codesign --verify --strict "${DMG_PATH}"
  if [[ "${IS_NOTARIZED}" == "true" ]]; then
    notarize_artifact "${DMG_PATH}"
    xcrun stapler staple "${DMG_PATH}"
    xcrun stapler validate "${DMG_PATH}"
  fi
fi

DMG_SHA="$(write_sha256_sidecar "${DMG_PATH}")"
echo "macOS DMG ready: ${DMG_PATH} (sha256: ${DMG_SHA})"

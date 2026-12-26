#!/usr/bin/env bash
set -euo pipefail

# Reproducible Linux AppDir, .desktop protocol handler, .tar.gz / .tar.zst, and
# optional AppImage packager for Open Artifacts Desktop (Rune).
# Supports cross-platform --dry-run validation and falls back cleanly to .tar.gz
# when appimagetool is unavailable.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${CRATE_DIR}/../.." && pwd)"

APP_NAME="Open Artifacts"
APP_ID="app.open-artifacts.desktop"
URL_SCHEME="open-artifacts"
BINARY_NAME="open-artifacts-desktop"

ARCH=""
VERSION=""
TAG=""
BINARY_PATH=""
ICON_PATH=""
OUT_DIR=""
DRY_RUN=0
SKIP_APPIMAGE=0

usage() {
  cat <<'EOF'
Usage: package-linux.sh [options]
  --arch <x86_64|arm64> Target Linux architecture (also accepts x64/aarch64; default: host arch)
  --version <X.Y.Z>     Package version (default: derived from --tag or Cargo.toml)
  --tag <vX.Y.Z[-tag]>  Release tag (e.g. v0.672.0-rune) used to derive version
  --binary <path>       Path to compiled open-artifacts-desktop binary
  --icon <path>         Path to .png or .svg icon
  --out-dir <path>      Output directory (default: apps/desktop-rune/target/dist/linux-<arch>)
  --dry-run             Assemble and verify AppDir + .tar.gz without invoking cargo/appimagetool
  --skip-appimage       Skip AppImage creation even if appimagetool is installed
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
    --skip-appimage)
      SKIP_APPIMAGE=1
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
  ARCH="$(uname -m)"
fi

case "${ARCH}" in
  x86_64|x64|amd64)
    ARCH="x86_64"
    RUST_TARGET="x86_64-unknown-linux-gnu"
    APPIMAGE_ARCH="x86_64"
    ;;
  arm64|aarch64)
    ARCH="arm64"
    RUST_TARGET="aarch64-unknown-linux-gnu"
    APPIMAGE_ARCH="aarch64"
    ;;
  *)
    echo "error: unsupported Linux arch '${ARCH}' (expected x86_64 or arm64)" >&2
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
  OUT_DIR="${CRATE_DIR}/target/dist/linux-${ARCH}"
fi
mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  else
    echo "error: neither sha256sum nor shasum found" >&2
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
  if [[ "$(uname -s)" != "Linux" ]]; then
    echo "error: live Linux packaging requires Linux (use --dry-run for layout validation)" >&2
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

if [[ -z "${ICON_PATH}" ]]; then
  for candidate in \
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

BUNDLE_STEM="Open-Artifacts-${VERSION}-linux-${ARCH}"
APPDIR="${OUT_DIR}/${BUNDLE_STEM}.AppDir"
TAR_GZ_NAME="${BUNDLE_STEM}.tar.gz"
TAR_GZ_PATH="${OUT_DIR}/${TAR_GZ_NAME}"
TAR_ZST_NAME="${BUNDLE_STEM}.tar.zst"
TAR_ZST_PATH="${OUT_DIR}/${TAR_ZST_NAME}"
APPIMAGE_NAME="${BUNDLE_STEM}.AppImage"
APPIMAGE_PATH="${OUT_DIR}/${APPIMAGE_NAME}"

rm -rf "${APPDIR}" "${TAR_GZ_PATH}" "${TAR_GZ_PATH}.sha256" "${TAR_ZST_PATH}" "${TAR_ZST_PATH}.sha256" "${APPIMAGE_PATH}" "${APPIMAGE_PATH}.sha256"
mkdir -p \
  "${APPDIR}/usr/bin" \
  "${APPDIR}/usr/share/applications" \
  "${APPDIR}/usr/share/icons/hicolor/256x256/apps" \
  "${APPDIR}/usr/share/open-artifacts"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  cat > "${APPDIR}/usr/bin/${BINARY_NAME}" <<EOF
#!/usr/bin/env bash
# Dry-run placeholder for Open Artifacts Desktop (${VERSION}, linux-${ARCH})
exit 0
EOF
  chmod 0755 "${APPDIR}/usr/bin/${BINARY_NAME}"
else
  cp "${BINARY_PATH}" "${APPDIR}/usr/bin/${BINARY_NAME}"
  chmod 0755 "${APPDIR}/usr/bin/${BINARY_NAME}"
fi

cat > "${APPDIR}/AppRun" <<'EOF'
#!/usr/bin/env sh
set -eu
HERE="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
export APPDIR="${HERE}"
exec "${HERE}/usr/bin/open-artifacts-desktop" "$@"
EOF
chmod 0755 "${APPDIR}/AppRun"

DESKTOP_CONTENT="[Desktop Entry]
Type=Application
Name=${APP_NAME}
Comment=Open Artifacts Desktop
Exec=${BINARY_NAME} %u
Icon=${URL_SCHEME}
Terminal=false
Categories=Utility;Office;Development;
MimeType=x-scheme-handler/${URL_SCHEME};
StartupWMClass=${BINARY_NAME}
X-AppImage-Version=${VERSION}"

printf '%s\n' "${DESKTOP_CONTENT}" > "${APPDIR}/${URL_SCHEME}.desktop"
printf '%s\n' "${DESKTOP_CONTENT}" > "${APPDIR}/usr/share/applications/${URL_SCHEME}.desktop"

if [[ -n "${ICON_PATH}" ]]; then
  case "${ICON_PATH}" in
    *.png)
      cp "${ICON_PATH}" "${APPDIR}/${URL_SCHEME}.png"
      cp "${ICON_PATH}" "${APPDIR}/usr/share/icons/hicolor/256x256/apps/${URL_SCHEME}.png"
      ;;
    *.svg)
      cp "${ICON_PATH}" "${APPDIR}/${URL_SCHEME}.svg"
      ;;
    *)
      echo "error: unsupported icon format '${ICON_PATH}' (expected .png or .svg)" >&2
      exit 2
      ;;
  esac
fi

SVG_ICON="${REPO_ROOT}/apps/desktop/packaging/icons/icon.svg"
if [[ -f "${SVG_ICON}" && ! -f "${APPDIR}/${URL_SCHEME}.svg" ]]; then
  cp "${SVG_ICON}" "${APPDIR}/${URL_SCHEME}.svg"
fi

cat > "${APPDIR}/usr/share/open-artifacts/bundle-manifest.json" <<EOF
{
  "appName": "${APP_NAME}",
  "appId": "${APP_ID}",
  "executable": "${BINARY_NAME}",
  "version": "${VERSION}",
  "platform": "linux",
  "arch": "${ARCH}",
  "urlScheme": "${URL_SCHEME}",
  "desktopEntry": "${URL_SCHEME}.desktop",
  "shell": "rune",
  "signed": false,
  "dryRun": $([[ "${DRY_RUN}" -eq 1 ]] && echo "true" || echo "false")
}
EOF

# Build deterministic tar stream for .tar.gz (and .tar.zst when zstd is available).
create_tar_stream() {
  if tar --version 2>/dev/null | grep -qi "GNU tar"; then
    tar \
      --sort=name \
      --mtime='@1767225600' \
      --owner=0 \
      --group=0 \
      --numeric-owner \
      -C "${OUT_DIR}" \
      -cf - "${BUNDLE_STEM}.AppDir"
  else
    COPYFILE_DISABLE=1 tar -C "${OUT_DIR}" -cf - "${BUNDLE_STEM}.AppDir"
  fi
}

create_tar_stream | gzip -n -9 > "${TAR_GZ_PATH}"
TAR_GZ_SHA="$(write_sha256_sidecar "${TAR_GZ_PATH}")"

if command -v zstd >/dev/null 2>&1; then
  create_tar_stream | zstd -q -19 -T0 -o "${TAR_ZST_PATH}"
  TAR_ZST_SHA="$(write_sha256_sidecar "${TAR_ZST_PATH}")"
  echo "Linux tar.zst ready: ${TAR_ZST_PATH} (sha256: ${TAR_ZST_SHA})"
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "Linux dry-run package verified: ${TAR_GZ_PATH} (sha256: ${TAR_GZ_SHA})"
  exit 0
fi

APPIMAGETOOL_BIN="${APPIMAGETOOL:-}"
if [[ -z "${APPIMAGETOOL_BIN}" ]] && command -v appimagetool >/dev/null 2>&1; then
  APPIMAGETOOL_BIN="$(command -v appimagetool)"
fi

if [[ "${SKIP_APPIMAGE}" -eq 0 && -n "${APPIMAGETOOL_BIN}" ]]; then
  ARCH="${APPIMAGE_ARCH}" "${APPIMAGETOOL_BIN}" --no-appstream "${APPDIR}" "${APPIMAGE_PATH}"
  chmod 0755 "${APPIMAGE_PATH}"
  APPIMAGE_SHA="$(write_sha256_sidecar "${APPIMAGE_PATH}")"
  echo "Linux AppImage ready: ${APPIMAGE_PATH} (sha256: ${APPIMAGE_SHA})"
else
  echo "appimagetool not available or skipped; using tarball fallback: ${TAR_GZ_PATH}"
fi

echo "Linux tar.gz ready: ${TAR_GZ_PATH} (sha256: ${TAR_GZ_SHA})"

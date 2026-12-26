// Chrome MV3 manifest versions: 1-4 dot-separated integers, each 0..65535,
// no leading zeros, not all zero. A release tag's leading "v" is stripped.
export function parseExtensionVersion(input) {
  const version = input.replace(/^v/, "");
  const parts = version.split(".");
  const valid =
    parts.length <= 4 &&
    parts.every((p) => /^(0|[1-9]\d{0,4})$/.test(p) && Number(p) <= 65535) &&
    parts.some((p) => p !== "0");
  if (!valid) {
    throw new Error(
      `Invalid Chrome extension version "${input}": expected 1-4 dot-separated integers from 0 to 65535 (no prerelease suffix)`,
    );
  }
  return version;
}

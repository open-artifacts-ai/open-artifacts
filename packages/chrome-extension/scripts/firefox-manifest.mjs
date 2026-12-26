export const FIREFOX_GECKO_ID = "extension@open-artifacts.com";
export const FIREFOX_STRICT_MIN_VERSION = "121.0";

const FIREFOX_VERSION_RE = /^\d+(?:\.\d+){0,3}$/;
const GECKO_EMAIL_ID_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const GECKO_UUID_ID_RE =
  /^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;

/**
 * Transforms the base Chrome MV3 manifest into a Firefox MV3 manifest compliant
 * with Mozilla Add-ons (AMO) and `web-ext lint`:
 * - Replaces `background.service_worker` with `background.scripts: ["background.js"]`
 *   (keeping `type: "module"` and removing `service_worker`).
 * - Removes Chrome-only `minimum_chrome_version`.
 * - Adds `browser_specific_settings.gecko` with `id` and `strict_min_version`.
 */
export function createFirefoxManifest(chromeManifest, options = {}) {
  if (!chromeManifest || typeof chromeManifest !== "object") {
    throw new Error("Base manifest must be a JSON object.");
  }

  const next = structuredClone(chromeManifest);
  delete next.minimum_chrome_version;

  if (options.version !== undefined) {
    if (
      typeof options.version !== "string" ||
      !FIREFOX_VERSION_RE.test(options.version)
    ) {
      throw new Error(
        `Invalid Firefox manifest version "${String(options.version)}". Expected 1-4 dot-separated integers (e.g. "0.1.0").`,
      );
    }
    next.version = options.version;
  }

  const baseBg =
    next.background && typeof next.background === "object"
      ? next.background
      : {};
  const entryScript =
    typeof baseBg.service_worker === "string" && baseBg.service_worker.trim()
      ? baseBg.service_worker.trim()
      : "background.js";

  next.background = {
    scripts: [entryScript],
    type: "module",
  };

  next.browser_specific_settings = {
    gecko: {
      id: options.geckoId ?? FIREFOX_GECKO_ID,
      strict_min_version:
        options.strictMinVersion ?? FIREFOX_STRICT_MIN_VERSION,
    },
  };

  return next;
}

/**
 * Validates a Firefox MV3 manifest against AMO & `web-ext lint` rules.
 */
export function validateFirefoxManifest(manifest) {
  const errors = [];
  const warnings = [];

  if (!manifest || typeof manifest !== "object") {
    return { errors: ["Manifest must be a JSON object."], warnings };
  }

  if (manifest.manifest_version !== 3) {
    errors.push("manifest_version must be 3.");
  }
  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    errors.push("name must be a non-empty string.");
  }
  if (
    typeof manifest.version !== "string" ||
    !FIREFOX_VERSION_RE.test(manifest.version)
  ) {
    errors.push("version must be a valid Firefox numeric version string.");
  }
  if (
    typeof manifest.description !== "string" ||
    !manifest.description.trim()
  ) {
    errors.push("description must be a non-empty string.");
  }

  if ("minimum_chrome_version" in manifest) {
    warnings.push(
      "minimum_chrome_version is Chrome-only and must be omitted for Firefox.",
    );
  }

  const bg = manifest.background;
  if (!bg || typeof bg !== "object") {
    errors.push("background object is required.");
  } else {
    if ("service_worker" in bg) {
      warnings.push(
        "background.service_worker must be omitted in the Firefox MV3 manifest.",
      );
    }
    if (
      !Array.isArray(bg.scripts) ||
      bg.scripts.length === 0 ||
      !bg.scripts.every((s) => typeof s === "string" && s.length > 0)
    ) {
      errors.push("background.scripts must be a non-empty array of strings.");
    }
    if (bg.type !== "module") {
      errors.push('background.type must be "module".');
    }
  }

  const gecko = manifest.browser_specific_settings?.gecko;
  if (!gecko || typeof gecko !== "object") {
    errors.push("browser_specific_settings.gecko is required.");
  } else {
    if (
      typeof gecko.id !== "string" ||
      (!GECKO_EMAIL_ID_RE.test(gecko.id) && !GECKO_UUID_ID_RE.test(gecko.id))
    ) {
      errors.push(
        "browser_specific_settings.gecko.id must be a valid email-style or UUID add-on ID.",
      );
    }
    if (
      typeof gecko.strict_min_version !== "string" ||
      !/^\d+\.\d+(?:\.\d+)?$/.test(gecko.strict_min_version)
    ) {
      errors.push(
        "browser_specific_settings.gecko.strict_min_version must be a valid Firefox version (e.g. 121.0).",
      );
    }
  }

  if ("host_permissions" in manifest) {
    errors.push(
      "host_permissions must not be declared; use optional_host_permissions.",
    );
  }

  const raw = JSON.stringify(manifest);
  if (raw.includes("<all_urls>") || raw.includes("*://*/*")) {
    errors.push("Broad host wildcards (<all_urls>, *://*/*) are not allowed.");
  }

  return { errors, warnings };
}

export const FIREFOX_GECKO_ID = "extension@open-artifacts.com";
// Firefox 140 ESR introduced `data_collection_permissions` on desktop (and
// 128+ supports `optional_host_permissions`), while Firefox for Android
// introduced `data_collection_permissions` in 142. Setting both yields 0
// errors and 0 warnings in `web-ext lint` (superseding 121.0 in issue #5976).
export const FIREFOX_STRICT_MIN_VERSION = "140.0";
export const FIREFOX_ANDROID_STRICT_MIN_VERSION = "142.0";
// Required by Mozilla AMO for all new Firefox extensions: the extension sends
// OAuth/PAT credentials and user-initiated page content only to the user's
// configured Open Artifacts instance.
export const FIREFOX_DATA_COLLECTION_PERMISSIONS = {
  required: ["authenticationInfo", "websiteContent"],
};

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
 * - Adds `browser_specific_settings.gecko` with `id`, `strict_min_version`,
 *   and `data_collection_permissions`.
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
      data_collection_permissions: structuredClone(
        options.dataCollectionPermissions ??
          FIREFOX_DATA_COLLECTION_PERMISSIONS,
      ),
    },
    gecko_android: {
      strict_min_version:
        options.androidStrictMinVersion ?? FIREFOX_ANDROID_STRICT_MIN_VERSION,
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
        "browser_specific_settings.gecko.strict_min_version must be a valid Firefox version (e.g. 128.0).",
      );
    } else if (
      Array.isArray(manifest.optional_host_permissions) &&
      manifest.optional_host_permissions.length > 0 &&
      Number.parseInt(gecko.strict_min_version.split(".")[0], 10) < 128
    ) {
      warnings.push(
        "optional_host_permissions requires Firefox strict_min_version >= 128.0.",
      );
    }
    const dcp = gecko.data_collection_permissions;
    if (
      !dcp ||
      typeof dcp !== "object" ||
      !Array.isArray(dcp.required) ||
      dcp.required.length === 0
    ) {
      warnings.push(
        "browser_specific_settings.gecko.data_collection_permissions.required is required by AMO.",
      );
    } else if (
      typeof gecko.strict_min_version === "string" &&
      Number.parseInt(gecko.strict_min_version.split(".")[0], 10) < 140
    ) {
      warnings.push(
        "data_collection_permissions requires Firefox strict_min_version >= 140.0.",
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

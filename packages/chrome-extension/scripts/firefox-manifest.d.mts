export const FIREFOX_GECKO_ID: string;
export const FIREFOX_STRICT_MIN_VERSION: string;

export interface FirefoxManifestOptions {
  version?: string;
  geckoId?: string;
  strictMinVersion?: string;
}

export function createFirefoxManifest(
  chromeManifest: Record<string, unknown>,
  options?: FirefoxManifestOptions,
): Record<string, unknown>;

export function validateFirefoxManifest(manifest: Record<string, unknown>): {
  errors: string[];
  warnings: string[];
};

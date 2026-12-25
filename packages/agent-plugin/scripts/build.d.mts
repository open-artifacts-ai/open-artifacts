export const PACKAGE_ROOT: string;
export const DEFAULT_PLUGIN_DIR: string;
export const DEFAULT_CLAUDE_PLUGIN_DIR: string;
export const DEFAULT_DIST_DIR: string;
export const DEFAULT_ZIP_PATH: string;
export const PLUGIN_SCHEMA_URL: string;
export const MCP_SCHEMA_URL: string;
export const EXPECTED_MCP_URL: string;
export const EXPECTED_OAUTH_URLS: {
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly registrationUrl: string;
};
export interface ZipFileEntry {
  relPath: string;
  data: Buffer;
}
export function collectPackageFiles(
  dir: string,
  baseDir?: string,
): ZipFileEntry[];
export function createDeterministicZipBuffer(
  files: readonly ZipFileEntry[],
): Buffer;
export function readZipEntries(zipBuf: Buffer): Map<string, Buffer>;
export function contrastRatio(hexA: string, hexB: string): number;
export function validatePluginPackage(pluginDir?: string): {
  ok: boolean;
  errors: string[];
  files: ZipFileEntry[];
};
export function buildAgentPluginZip(options?: {
  pluginDir?: string;
  outPath?: string;
  demoRecordingUrl?: string;
  write?: boolean;
}): {
  outPath: string;
  bytes: number;
  sha256: string;
  entryNames: string[];
  zipBuf: Buffer;
};

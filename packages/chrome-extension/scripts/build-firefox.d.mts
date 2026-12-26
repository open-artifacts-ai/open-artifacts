export interface BuildFirefoxOptions {
  pkgRoot?: string;
  outDir?: string;
  zip?: boolean;
  source?: boolean;
  version?: string;
}

export interface BuildFirefoxResult {
  firefoxDir: string;
  manifest: Record<string, unknown>;
  zipPath?: string;
  zipShaPath?: string;
  zipSha256?: string;
  sourceZipPath?: string;
  sourceShaPath?: string;
  sourceSha256?: string;
  fileCount?: number;
}

export interface BuildFirefoxSourceResult {
  sourceZipPath: string;
  sourceShaPath: string;
  sourceSha256: string;
  fileCount: number;
}

export function buildZipFromEntries(
  entries: Array<{ relPath: string; data: Buffer | Uint8Array | string }>,
  outFile: string,
): void;

export function writeSha256File(filePath: string): {
  shaPath: string;
  sha256: string;
};

export function buildFirefoxSourceBundle(options?: {
  pkgRoot?: string;
  outDir?: string;
  version?: string;
}): BuildFirefoxSourceResult;

export function buildFirefoxExtension(
  options?: BuildFirefoxOptions,
): Promise<BuildFirefoxResult>;

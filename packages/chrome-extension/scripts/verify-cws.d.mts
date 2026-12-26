export interface VerifyCwsOptions {
  extDir?: string;
  zipPath?: string | null;
  listingPath?: string | null;
}

export interface VerifyCwsResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    fileCount: number;
    unpackedBytes: number;
    zipBytes: number;
  };
}

export function verifyCwsPackage(options?: VerifyCwsOptions): VerifyCwsResult;

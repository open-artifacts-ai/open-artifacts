export function crc32(buf: Buffer): number;
export function createBrandIconPng(
  size: number,
  theme?: "light" | "dark",
): Buffer;
export function readPngDimensions(
  buf: Buffer,
): { width: number; height: number } | null;
export const PLUGIN_ICON_SPECS: readonly {
  readonly file: string;
  readonly size: number;
  readonly theme: "light" | "dark";
}[];

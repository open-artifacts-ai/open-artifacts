import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** The standalone installer's receipt. Desktop must leave CLI-owned hooks alone. */
export const assetRecord = (busDir: string, file: string) =>
  join(busDir, "adapter-assets", digest(resolve(file)));

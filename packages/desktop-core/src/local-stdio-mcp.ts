import { posix, win32 } from "node:path";
import { z } from "zod";
import { normalizeInstanceOrigin } from "./origins.ts";

/**
 * #5309: Desktop-core contract & path guardrails for user-configured local
 * stdio MCP connectors. Pure/zero-workspace-dep layer consumed by Desktop main.
 */

export const LOCAL_STDIO_REGISTRY_FILENAME =
  "local-stdio-connectors.json" as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects NUL/control characters in paths
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export const DesktopLocalStdioWritePolicySchema = z.enum([
  "read_only",
  "ask_to_write",
  "allow_writes",
]);
export type DesktopLocalStdioWritePolicy = z.infer<
  typeof DesktopLocalStdioWritePolicySchema
>;

export const DesktopLocalStdioConnectorInputSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  slug: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/)
    .optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\r\n]+$/),
  command: z.string().trim().min(1).max(1024),
  args: z.array(z.string().max(4096)).max(64).default([]),
  cwd: z.string().trim().min(1).max(2048).optional(),
  env: z.record(z.string(), z.string().max(4096)).optional(),
  writePolicy: DesktopLocalStdioWritePolicySchema.optional(),
  enabled: z.boolean().optional(),
});
export type DesktopLocalStdioConnectorInput = z.infer<
  typeof DesktopLocalStdioConnectorInputSchema
>;

/**
 * Resolves the canonical path to `<busHome>/local-stdio-connectors.json`,
 * rejecting relative or control-char-tainted `busHome` values.
 */
export function resolveLocalStdioRegistryPath(
  busHome: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!busHome || CONTROL_CHAR_RE.test(busHome)) {
    throw new Error("Invalid busHome");
  }
  const pathApi = platform === "win32" ? win32 : posix;
  if (!pathApi.isAbsolute(busHome)) {
    throw new Error(`busHome must be an absolute path for ${platform}`);
  }
  return pathApi.join(busHome, LOCAL_STDIO_REGISTRY_FILENAME);
}

/**
 * Normalizes a Desktop workspace origin so local stdio connectors are strictly
 * scoped to a single canonical instance origin.
 */
export function normalizeLocalStdioWorkspaceOrigin(
  rawOrigin: string,
  opts: { allowDevHttp?: boolean } = {},
): string {
  return normalizeInstanceOrigin(rawOrigin, opts);
}

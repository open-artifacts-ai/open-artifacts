import { z } from "zod";
import { CONNECTOR_IDS } from "./connectors.ts";
import { normalizeInstanceOrigin } from "./origins.ts";

export const DESKTOP_IPC_CHANNELS = [
  "tabs:list",
  "tabs:open",
  "tabs:close",
  "tabs:activate",
  "auth:start-sign-in",
  "auth:sign-out",
  "auth:status",
  "connectors:detect",
  "connectors:connect",
  "connectors:update-all",
  "folders:pick-and-add",
  "folders:list",
  "folders:remove",
  "app:status",
  "app:check-updates",
  "app:restart-to-update",
] as const;

export type DesktopIpcChannel = (typeof DESKTOP_IPC_CHANNELS)[number];

const ALLOWED_CHANNELS = new Set<string>(DESKTOP_IPC_CHANNELS);
const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class IpcValidationError extends Error {
  constructor(
    readonly channel: string,
    message: string,
  ) {
    super(message);
    this.name = "IpcValidationError";
  }
}

export function isAllowedIpcChannel(
  channel: string,
): channel is DesktopIpcChannel {
  return ALLOWED_CHANNELS.has(channel);
}

const EmptyPayload = z.object({}).strict();
const TabIdPayload = z
  .object({ tabId: z.string().regex(OPAQUE_ID_RE) })
  .strict();
const FolderIdPayload = z
  .object({ folderId: z.string().regex(OPAQUE_ID_RE) })
  .strict();
const ConnectorConnectPayload = z
  .object({ connectorId: z.enum(CONNECTOR_IDS) })
  .strict();

function safeTabUrlSchema(allowDevHttp: boolean) {
  return z
    .object({
      url: z.string().min(1).max(4096),
    })
    .strict()
    .transform((data, ctx) => {
      try {
        normalizeInstanceOrigin(data.url, { allowDevHttp });
        const parsed = new URL(data.url);
        return { url: parsed.href };
      } catch (err) {
        ctx.addIssue({
          code: "custom",
          message: err instanceof Error ? err.message : "Invalid URL",
        });
        return z.NEVER;
      }
    });
}

function authStartPayloadSchema(allowDevHttp: boolean) {
  return z
    .object({
      instanceOrigin: z.string().min(1).max(2048),
    })
    .strict()
    .transform((data, ctx) => {
      try {
        return {
          instanceOrigin: normalizeInstanceOrigin(data.instanceOrigin, {
            allowDevHttp,
          }),
        };
      } catch (err) {
        ctx.addIssue({
          code: "custom",
          message:
            err instanceof Error ? err.message : "Invalid instanceOrigin",
        });
        return z.NEVER;
      }
    });
}

export interface ValidateIpcOptions {
  allowDevHttp?: boolean;
}

/**
 * Validates an incoming Chrome -> Main IPC request against the strict channel allowlist
 * and payload schema. Throws `IpcValidationError` on any unknown channel or unsafe payload.
 */
export function validateIpcRequest(
  channel: string,
  payload: unknown,
  opts: ValidateIpcOptions = {},
): unknown {
  if (!isAllowedIpcChannel(channel)) {
    throw new IpcValidationError(channel, `Disallowed IPC channel: ${channel}`);
  }
  const allowDevHttp = opts.allowDevHttp === true;
  const schema = schemaForChannel(channel, allowDevHttp);
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new IpcValidationError(
      channel,
      `Invalid IPC payload for ${channel}: ${parsed.error.issues[0]?.message ?? "validation failed"}`,
    );
  }
  return parsed.data;
}

function schemaForChannel(channel: DesktopIpcChannel, allowDevHttp: boolean) {
  switch (channel) {
    case "tabs:list":
    case "auth:sign-out":
    case "auth:status":
    case "connectors:detect":
    case "connectors:update-all":
    case "folders:pick-and-add":
    case "folders:list":
    case "app:status":
    case "app:check-updates":
    case "app:restart-to-update":
      return EmptyPayload;
    case "tabs:open":
      return safeTabUrlSchema(allowDevHttp);
    case "tabs:close":
    case "tabs:activate":
      return TabIdPayload;
    case "auth:start-sign-in":
      return authStartPayloadSchema(allowDevHttp);
    case "connectors:connect":
      return ConnectorConnectPayload;
    case "folders:remove":
      return FolderIdPayload;
  }
}

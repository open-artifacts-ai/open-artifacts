import { z } from "zod";
import { CONNECTOR_IDS } from "./connectors.ts";
import {
  APP_SCHEME,
  CHROME_ORIGIN_HOST,
  normalizeInstanceOrigin,
  validateCanonicalInstanceOrigin,
} from "./origins.ts";
import { QuickCapturePayloadSchema } from "./quick-capture.ts";

export type DesktopAuthIssue =
  | "expired"
  | "keychain_unavailable"
  | "unreachable";
export interface DesktopLoadError {
  readonly url: string;
  readonly code: string;
}
export interface DesktopAuthStatus {
  readonly loadError?: DesktopLoadError;
  readonly signedIn: boolean;
  readonly instanceOrigin: string | null;
  readonly issue?: DesktopAuthIssue;
  readonly signupOrigin?: string;
  readonly hostedBaseDomain?: string;
}
export interface DesktopTabLoadState {
  readonly loadFailed?: true;
  readonly loadError?: DesktopLoadError;
}

const WorkspaceAction = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("search"),
    query: z.string().trim().min(1).max(200),
  }),
  z.strictObject({
    action: z.literal("open"),
    id: z.string().regex(/^[\w-]{1,128}$/),
  }),
  z.strictObject({
    action: z.enum(["pick-files", "pick-folder", "choose"]),
    folder: z.string().regex(/^[\w-]{0,128}$/),
  }),
  z.strictObject({
    action: z.literal("retry"),
    index: z.number().int().min(0).max(500),
  }),
  z.strictObject({
    action: z.enum([
      "import",
      "cancel",
      "hide",
      "stop",
      "copy",
      "sync",
      "destination",
      "export",
    ]),
  }),
]);
export type WorkspaceAction = z.infer<typeof WorkspaceAction>;

export const MEMORY_SCAN_HARNESSES = [
  "claude-code",
  "codex",
  "antigravity",
  "opencode",
  "cursor",
  "gemini-cli",
  "pi",
  "kimi-code",
  "opentraces",
] as const;

export type MemoryScanHarnessId = (typeof MEMORY_SCAN_HARNESSES)[number];
export type MemoryScanDays = 7 | 30 | 90;

export interface MemoryScanDetectPayload {
  readonly sinceDays?: MemoryScanDays;
}

export interface MemoryScanRunPayload {
  readonly harnesses: readonly MemoryScanHarnessId[];
  readonly sinceDays: MemoryScanDays;
  readonly transcriptsOnly: boolean;
}

export interface MemoryScanSubmitPayload {
  readonly scanId: string;
  readonly keptSignalIndices: readonly number[];
  readonly receiptId?: string;
}

export const DESKTOP_IPC_CHANNELS = [
  "app:workspace-action",
  "app:drop",
  "tabs:go-back",
  "tabs:go-forward",
  "tabs:list",
  "tabs:open",
  "tabs:close",
  "tabs:activate",
  "tabs:retry",
  "tabs:open-externally",
  "auth:start-sign-in",
  "auth:reopen-browser",
  "auth:cancel-sign-in",
  "auth:sign-out",
  "auth:status",
  "auth:retry",
  "connectors:detect",
  "connectors:connect",
  "connectors:recover",
  "connectors:disconnect",
  "connectors:download",
  "connectors:copy",
  "connectors:update-all",
  "connectors:open-docs",
  "connectors:restart-app",
  "folders:pick-and-add",
  "folders:list",
  "folders:remove",
  "folders:reveal",
  "folders:pause",
  "folders:resume",
  "folders:thumbnail",
  "folders:newDoc",
  "folders:locate",
  "folders:retry",
  "app:cached-docs",
  "app:read-cached-doc",
  "app:status",
  "app:settings",
  "app:quit",
  "app:check-updates",
  "app:restart-to-update",
  "app:quit-decision",
  "app:set-view-visible",
  "capture:open-quick-capture",
  "capture:list-folders",
  "capture:quick-save",
  "instances:list",
  "instances:add",
  "instances:switch",
  "instances:open-window",
  "instances:sign-out",
  "instances:remove",
  "instances:get-connector-grants",
  "instances:set-connector-grants",
  "instances:list-folders",
  "instances:pick-and-add-folder",
  "instances:remove-folder",
  "instances:pause-folder",
  "instances:resume-folder",
  "instances:retry-folder",
  "memory-scan:detect",
  "memory-scan:run",
  "memory-scan:cancel",
  "memory-scan:submit",
  "memory-scan:check-receipt",
  "memory-scan:get-receipt",
  "memory-scan:clear-receipt",
  "window:minimize",
  "window:maximize",
  "window:close",
] as const;

export type DesktopIpcChannel = (typeof DESKTOP_IPC_CHANNELS)[number];

const ALLOWED_CHANNELS = new Set<string>(DESKTOP_IPC_CHANNELS);
const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DISTILL_RECEIPT_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

const MemoryScanDaysSchema = z.union([
  z.literal(7),
  z.literal(30),
  z.literal(90),
]);
const MemoryScanDetectPayloadSchema = z
  .object({
    sinceDays: MemoryScanDaysSchema.optional(),
  })
  .strict();
const MemoryScanRunPayloadSchema = z
  .object({
    harnesses: z
      .array(z.enum(MEMORY_SCAN_HARNESSES))
      .min(1)
      .max(20)
      .refine((arr) => new Set(arr).size === arr.length, "duplicate harness"),
    sinceDays: MemoryScanDaysSchema,
    transcriptsOnly: z.boolean(),
  })
  .strict();
const MemoryScanSubmitPayloadSchema = z
  .object({
    scanId: z.string().regex(OPAQUE_ID_RE),
    keptSignalIndices: z
      .array(z.number().int().min(0).max(199))
      .min(1)
      .max(200)
      .refine((arr) => new Set(arr).size === arr.length, "duplicate index"),
    receiptId: z.string().regex(DISTILL_RECEIPT_ID_RE).optional(),
    wizardBackgroundImport: z.boolean().optional(),
  })
  .strict();
const MemoryScanCheckReceiptPayloadSchema = z
  .object({
    receiptId: z.string().regex(DISTILL_RECEIPT_ID_RE),
  })
  .strict();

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
const InstanceIdPayload = z
  .object({ instanceId: z.string().regex(OPAQUE_ID_RE) })
  .strict();
const InstanceFolderPayload = z
  .object({
    instanceId: z.string().regex(OPAQUE_ID_RE),
    folderId: z.string().regex(OPAQUE_ID_RE),
  })
  .strict();
const ConnectorGrantsSetPayload = z
  .object({
    connectorId: z.enum(CONNECTOR_IDS).exclude(["chatgpt", "gemini"]),
    instanceIds: z.array(z.string().regex(OPAQUE_ID_RE)).max(128),
  })
  .strict();
const ConnectorConnectPayload = z
  .object({ connectorId: z.enum(CONNECTOR_IDS).exclude(["chatgpt", "gemini"]) })
  .strict();
const ConnectorDocsPayload = z
  .object({ connectorId: z.enum(CONNECTOR_IDS) })
  .strict();
const QuitDecisionPayload = z
  .object({ decision: z.enum(["cancel", "quit-anyway", "wait-and-save"]) })
  .strict();
const ViewVisiblePayload = z
  .object({ visible: z.boolean(), tabBackdrop: z.literal(true).optional() })
  .strict();

export interface IpcSenderFrame {
  url: string;
  isMainFrame: boolean;
}

export interface ValidateIpcOptions {
  allowDevHttp?: boolean;
  /** Required when validating `tabs:open`; enforces target URL stays on a configured instance origin. */
  allowedInstanceOrigins?: readonly string[];
  /** Required: verifies the sender is the privileged `app://desktop` main frame. */
  sender: IpcSenderFrame;
}

function assertChromeSender(
  channel: string,
  sender: IpcSenderFrame | undefined,
): void {
  if (!sender || typeof sender !== "object") {
    throw new IpcValidationError(channel, "IPC sender frame is required");
  }
  if (sender.isMainFrame !== true) {
    throw new IpcValidationError(
      channel,
      "IPC sender must be the chrome main frame",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(sender.url);
  } catch {
    throw new IpcValidationError(channel, "Invalid IPC sender URL");
  }
  if (
    parsed.protocol !== APP_SCHEME ||
    parsed.hostname.toLowerCase() !== CHROME_ORIGIN_HOST ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new IpcValidationError(
      channel,
      `IPC sender must be pinned to ${APP_SCHEME}//${CHROME_ORIGIN_HOST}`,
    );
  }
}

function safeTabUrlSchema(
  allowDevHttp: boolean,
  allowedInstanceOrigins: readonly string[] | undefined,
) {
  return z
    .object({
      url: z.string().min(1).max(4096),
    })
    .strict()
    .transform((data, ctx) => {
      if (!allowedInstanceOrigins || allowedInstanceOrigins.length === 0) {
        ctx.addIssue({
          code: "custom",
          message: "allowedInstanceOrigins is required for tabs:open",
        });
        return z.NEVER;
      }
      const allowed = new Set<string>();
      for (const origin of allowedInstanceOrigins) {
        try {
          allowed.add(normalizeInstanceOrigin(origin, { allowDevHttp }));
        } catch {
          // Ignore invalid origins fail-closed.
        }
      }
      try {
        const normalized = normalizeInstanceOrigin(data.url, { allowDevHttp });
        if (!allowed.has(normalized)) {
          ctx.addIssue({
            code: "custom",
            message: "Tab URL origin is not in allowedInstanceOrigins",
          });
          return z.NEVER;
        }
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

function instanceAddPayloadSchema(allowDevHttp: boolean) {
  return z
    .object({
      origin: z.string().min(1).max(2048),
      label: z.string().trim().min(1).max(64).optional(),
      setActive: z.boolean().optional(),
    })
    .strict()
    .transform((data, ctx) => {
      try {
        const origin = validateCanonicalInstanceOrigin(data.origin, {
          allowDevHttp,
          allowBareHost: true,
        });
        return {
          origin,
          ...(data.label !== undefined ? { label: data.label } : {}),
          ...(data.setActive !== undefined
            ? { setActive: data.setActive }
            : {}),
        };
      } catch (err) {
        ctx.addIssue({
          code: "custom",
          message:
            err instanceof Error ? err.message : "Invalid instance origin",
        });
        return z.NEVER;
      }
    });
}

/**
 * Validates an incoming Chrome -> Main IPC request against the strict channel allowlist,
 * pinned `app://desktop` main-frame sender check, and payload schema. Throws `IpcValidationError` on violation.
 */
export function validateIpcRequest(
  channel: string,
  payload: unknown,
  opts: ValidateIpcOptions,
): unknown {
  if (!isAllowedIpcChannel(channel)) {
    throw new IpcValidationError(channel, `Disallowed IPC channel: ${channel}`);
  }
  assertChromeSender(channel, opts?.sender);
  const allowDevHttp = opts.allowDevHttp === true;
  const schema = schemaForChannel(
    channel,
    allowDevHttp,
    opts.allowedInstanceOrigins,
  );
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new IpcValidationError(
      channel,
      `Invalid IPC payload for ${channel}: ${parsed.error.issues[0]?.message ?? "validation failed"}`,
    );
  }
  return parsed.data;
}

function schemaForChannel(
  channel: DesktopIpcChannel,
  allowDevHttp: boolean,
  allowedInstanceOrigins: readonly string[] | undefined,
) {
  switch (channel) {
    case "tabs:go-back":
    case "tabs:go-forward":
    case "tabs:list":
    case "auth:reopen-browser":
    case "auth:cancel-sign-in":
    case "auth:sign-out":
    case "auth:retry":
    case "auth:status":
    case "connectors:update-all":
    case "folders:pick-and-add":
    case "folders:list":
    case "app:quit":
    case "app:cached-docs":
    case "app:status":
    case "app:check-updates":
    case "app:restart-to-update":
    case "capture:open-quick-capture":
    case "capture:list-folders":
    case "instances:list":
    case "memory-scan:cancel":
    case "memory-scan:get-receipt":
    case "memory-scan:clear-receipt":
    case "window:minimize":
    case "window:maximize":
    case "window:close":
      return EmptyPayload;
    case "app:workspace-action":
      return WorkspaceAction;
    case "app:drop":
      return z.strictObject({
        paths: z.array(z.string().min(1).max(4096)).min(1).max(500),
      });
    case "app:settings":
      return z.strictObject({
        action: z.enum([
          "read",
          "login",
          "logs",
          "diagnostics",
          "install",
          "restart",
          "recheck",
          "tray",
          "profile",
          "members",
          "desktop",
          "dismiss",
          "return",
          "theme-system",
          "theme-light",
          "theme-dark",
        ]),
        section: z
          .enum(["apps", "folders", "workspaces", "app-updates"])
          .optional(),
      });
    case "folders:thumbnail":
      return FolderIdPayload.extend({
        artifactId: z.string().regex(OPAQUE_ID_RE),
      });
    case "app:read-cached-doc":
      return z.object({ artifactId: z.string().regex(OPAQUE_ID_RE) }).strict();
    case "tabs:open":
      return safeTabUrlSchema(allowDevHttp, allowedInstanceOrigins);
    case "tabs:close":
    case "tabs:open-externally":
    case "tabs:retry":
    case "tabs:activate":
      return TabIdPayload;
    case "auth:start-sign-in":
      return authStartPayloadSchema(allowDevHttp);
    case "connectors:detect":
      return z.object({ refresh: z.boolean().optional() }).strict();
    case "connectors:recover":
      return ConnectorConnectPayload.extend({
        action: z.enum([
          "review",
          "cancel",
          "repair",
          "show-backup",
          "check",
          "prove",
          "open-proof",
        ]),
      });
    case "connectors:connect":
    case "connectors:disconnect":
    case "connectors:download":
    case "connectors:restart-app":
      return ConnectorConnectPayload;
    case "connectors:copy":
      return ConnectorDocsPayload.partial();
    case "connectors:open-docs":
      return ConnectorDocsPayload;
    case "folders:remove":
    case "folders:reveal":
    case "folders:pause":
    case "folders:resume":
    case "folders:newDoc":
    case "folders:locate":
    case "folders:retry":
      return FolderIdPayload;
    case "app:quit-decision":
      return QuitDecisionPayload;
    case "app:set-view-visible":
      return ViewVisiblePayload;
    case "capture:quick-save":
      return QuickCapturePayloadSchema;
    case "instances:add":
      return instanceAddPayloadSchema(allowDevHttp);
    case "instances:switch":
    case "instances:open-window":
    case "instances:sign-out":
    case "instances:remove":
    case "instances:list-folders":
    case "instances:pick-and-add-folder":
      return InstanceIdPayload;
    case "instances:get-connector-grants":
      return ConnectorDocsPayload;
    case "instances:set-connector-grants":
      return ConnectorGrantsSetPayload;
    case "instances:remove-folder":
    case "instances:pause-folder":
    case "instances:resume-folder":
    case "instances:retry-folder":
      return InstanceFolderPayload;
    case "memory-scan:detect":
      return MemoryScanDetectPayloadSchema;
    case "memory-scan:run":
      return MemoryScanRunPayloadSchema;
    case "memory-scan:submit":
      return MemoryScanSubmitPayloadSchema;
    case "memory-scan:check-receipt":
      return MemoryScanCheckReceiptPayloadSchema;
  }
}

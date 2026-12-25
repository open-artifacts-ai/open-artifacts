import { z } from "zod";

export const ConnectorWritePolicySchema = z.enum([
  "read_only",
  "ask_to_write",
  "allow_writes",
]);
export type ConnectorWritePolicy = z.infer<typeof ConnectorWritePolicySchema>;
export const ConnectorAuthTypeSchema = z.enum([
  "oauth",
  "bearer",
  "header",
  "none",
]);
export type ConnectorAuthType = z.infer<typeof ConnectorAuthTypeSchema>;
export const ConnectorStatusSchema = z.enum([
  "connected",
  "needs_reconnect",
  "unreachable",
  "pending_oauth",
]);
export type ConnectorStatus = z.infer<typeof ConnectorStatusSchema>;
export const ConnectorScopeSchema = z.literal("personal");
export type ConnectorScope = z.infer<typeof ConnectorScopeSchema>;
export const ConnectorToolSummarySchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  access: z.enum(["read", "write"]),
  enabled: z.boolean(),
});
export type ConnectorToolSummary = z.infer<typeof ConnectorToolSummarySchema>;
export const ConnectorSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  presetId: z.string().nullable(),
  mark: z.string(),
  name: z.string(),
  scope: ConnectorScopeSchema,
  authType: ConnectorAuthTypeSchema,
  headerName: z.string().nullable().optional(),
  serverUrl: z.string(),
  accountLabel: z.string().nullable(),
  status: ConnectorStatusSchema,
  statusMessage: z.string().nullable(),
  writePolicy: ConnectorWritePolicySchema,
  attachedAssistants: z.array(z.string()),
  readToolCount: z.number().int().nonnegative(),
  writeToolCount: z.number().int().nonnegative(),
  tools: z.array(ConnectorToolSummarySchema),
  lastCheckedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ConnectorSummary = z.infer<typeof ConnectorSummarySchema>;
export const ConnectorCatalogItemSchema = z.object({
  presetId: z.string(),
  mark: z.string(),
  name: z.string(),
  description: z.string(),
  serverUrl: z.string(),
  authType: z.literal("oauth"),
  defaultWritePolicy: z.literal("ask_to_write"),
  featuredOnEmpty: z.boolean(),
  available: z.boolean().optional(),
  unavailableReason: z.string().optional(),
});
export type ConnectorCatalogItem = z.infer<typeof ConnectorCatalogItemSchema>;
export const ConnectorsListResponseSchema = z.object({
  connectors: z.array(ConnectorSummarySchema),
  catalog: z.array(ConnectorCatalogItemSchema),
});
export type ConnectorsListResponse = z.infer<
  typeof ConnectorsListResponseSchema
>;

const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\r\n]+$/);
const serverUrl = z.string().trim().min(1).max(2048);
const bearerToken = z
  .string()
  .trim()
  .min(1)
  .max(8192)
  .regex(/^[!-~]+$/);
export const ConnectorAssistantKeySchema = z.string().regex(/^[\w:.-]{1,128}$/);
const assistants = z.array(ConnectorAssistantKeySchema).max(64);
const customHeaders = z
  .record(
    z.string().regex(/^[a-zA-Z][\w-]{0,62}$/),
    z
      .string()
      .max(4096)
      .regex(/^[ -~]*$/),
  )
  .optional();
const connection = {
  serverUrl,
  authType: ConnectorAuthTypeSchema,
  bearerToken: bearerToken.optional(),
  customHeaders,
};
const hasHeaderValue = (headers?: Record<string, string>) =>
  !!headers && Object.values(headers).some((v) => v.trim().length > 0);
const validAuth = (x: {
  authType: ConnectorAuthType;
  bearerToken?: string;
  customHeaders?: Record<string, string>;
}) => {
  if (x.authType === "bearer") return !!x.bearerToken;
  if (x.bearerToken) return false;
  if (x.authType === "header") return hasHeaderValue(x.customHeaders);
  return true;
};
export const ConnectorTestInputSchema = z
  .strictObject(connection)
  .refine(validAuth);
export type ConnectorTestInput = z.infer<typeof ConnectorTestInputSchema>;
export const ConnectorCreateInputSchema = z
  .strictObject({
    ...connection,
    name,
    writePolicy: ConnectorWritePolicySchema.optional(),
    attachToAssistants: assistants.optional(),
  })
  .refine(validAuth);
export type ConnectorCreateInput = z.infer<typeof ConnectorCreateInputSchema>;
export const ConnectorOAuthStartSchema = z
  .strictObject({
    presetId: name.optional(),
    connectorId: name.optional(),
    serverUrl: serverUrl.optional(),
    name: name.optional(),
    returnTo: z.string().max(2048).optional(),
  })
  .refine(
    (x) =>
      [x.presetId, x.connectorId, x.serverUrl].filter(Boolean).length === 1,
  );
export type ConnectorOAuthStart = z.infer<typeof ConnectorOAuthStartSchema>;
export const ConnectorPatchSchema = z
  .strictObject({
    name: name.optional(),
    writePolicy: ConnectorWritePolicySchema.optional(),
    toolOverrides: z.record(z.string().min(1).max(128), z.boolean()).optional(),
    attachedAssistants: assistants.optional(),
    bearerToken: bearerToken.optional(),
    customHeaders,
  })
  .refine(
    (x) =>
      Object.keys(x).length > 0 &&
      (x.customHeaders === undefined || hasHeaderValue(x.customHeaders)),
  );
export type ConnectorPatch = z.infer<typeof ConnectorPatchSchema>;
export const ConnectorAttachmentSchema = z.strictObject({
  enabled: z.boolean(),
});
export const ConnectorTraceSchema = z.array(
  z.object({
    connectorName: z.string(),
    action: z.enum(["read", "write"]),
    summary: z.string(),
  }),
);
export const ConnectorPromptSchema = z.object({
  kind: z.enum(["unconnected", "expired"]),
  presetId: z.string().optional(),
  connectorId: z.string().optional(),
  connectorName: z.string(),
});
export type ConnectorTrace = z.infer<typeof ConnectorTraceSchema>;
export type ConnectorPrompt = z.infer<typeof ConnectorPromptSchema>;

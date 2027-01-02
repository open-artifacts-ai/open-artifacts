import {
  type AuthOptions,
  auth,
  isInputRequiredResult,
} from "@modelcontextprotocol/client";
import {
  CONNECTOR_OAUTH_SPECS,
  connectorBrokerPaths,
  isStaticOAuthConnectorPreset,
  pkceChallenge,
  type StaticOAuthConnectorPreset,
  safeExtraAuthorizeParams,
} from "@oa/auth-core";
import {
  type ConnectorTestInput,
  type ConnectorToolSummary,
  R,
} from "@oa/shared";
import type {
  ElicitRequest,
  ElicitResult,
  MCPClientManager,
} from "agents/mcp/client";
import { DurableObjectOAuthClientProvider } from "agents/mcp/do-oauth-client-provider";
import { CompactEncrypt, compactDecrypt, jwtVerify, SignJWT } from "jose";
import { brokerTransportKind } from "../auth/broker-transport.js";
import {
  type ConnectorOAuthConfig,
  connectorOAuthConfig,
} from "../auth/config.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import {
  type BrokerRefreshResult,
  BrokerRefreshRevokedError,
  BrokerRefreshTransientError,
  exchangeBrokerConnectorTokens,
} from "./connector-broker.js";
import { isReservedHeader } from "./connector-headers.js";
import { connectorUrl, guardedFetch } from "./ssrf.js";

export type OAuthTokens = {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
};

type StoredOAuthTokens = OAuthTokens & { expires_at?: number };

type TokenCrypto = {
  sealToken: (value: unknown) => Promise<string>;
  unsealToken: <T>(sealed: string) => Promise<T>;
  sealClient: (value: unknown) => Promise<string>;
  unsealClient: <T>(sealed: string) => Promise<T>;
};

const SEALED_FIELD = "__sealed";
function isSealedRecord(v: unknown): v is { [SEALED_FIELD]: string } {
  return (
    !!v &&
    typeof v === "object" &&
    SEALED_FIELD in v &&
    typeof (v as Record<string, unknown>)[SEALED_FIELD] === "string"
  );
}

/**
 * Encrypts OAuth tokens (and any registered client information) at rest in DO
 * storage (#5846), with backward-compatible read fallback for existing
 * plaintext rows so live installs upgrade without forcing reconnects.
 * Also captures the provider's RFC 7009 revocation_endpoint from discovery
 * state before the SDK deletes discovery state on token save.
 */
class EncryptedOAuthClientProvider extends DurableObjectOAuthClientProvider {
  constructor(
    storage: DurableObjectStorage,
    clientName: string,
    redirectUrl: string,
    protected readonly crypto: TokenCrypto,
  ) {
    super(storage, clientName, redirectUrl);
  }
  revocationEndpointKey() {
    return `/${this.clientName}/${this.serverId}/revocation_endpoint`;
  }
  async revocationEndpoint(): Promise<string | undefined> {
    const raw = await this.storage.get<unknown>(this.revocationEndpointKey());
    return typeof raw === "string" && raw ? raw : undefined;
  }
  override async tokens(
    _context?: Parameters<DurableObjectOAuthClientProvider["tokens"]>[0],
  ) {
    try {
      const id = this.clientId;
      const raw = await this.storage.get<unknown>(this.tokenKey(id));
      if (!raw) return undefined;
      if (isSealedRecord(raw)) {
        return await this.crypto.unsealToken<StoredOAuthTokens>(
          raw[SEALED_FIELD],
        );
      }
      return raw as StoredOAuthTokens;
    } catch {
      return undefined;
    }
  }
  override async saveTokens(
    tokens: OAuthTokens,
    _context?: Parameters<DurableObjectOAuthClientProvider["saveTokens"]>[1],
  ) {
    // Capture RFC 7009 revocation_endpoint from discovery metadata before it is deleted.
    try {
      const discovery = (await this.discoveryState()) as unknown as
        | Record<string, unknown>
        | undefined;
      const asMeta =
        discovery &&
        typeof discovery.authorizationServerMetadata === "object" &&
        discovery.authorizationServerMetadata
          ? (discovery.authorizationServerMetadata as Record<string, unknown>)
          : discovery;
      const rawRevoke = asMeta?.revocation_endpoint;
      if (typeof rawRevoke === "string" && rawRevoke) {
        const safe = connectorUrl(rawRevoke).href;
        await this.storage.put(this.revocationEndpointKey(), safe);
      }
    } catch {
      // Non-fatal: missing or non-HTTPS revocation endpoint simply skips upstream revoke.
    }
    const stored: StoredOAuthTokens = { ...tokens };
    if (
      typeof tokens.expires_in === "number" &&
      Number.isFinite(tokens.expires_in) &&
      tokens.expires_in > 0 &&
      stored.expires_at === undefined
    ) {
      stored.expires_at = Date.now() + tokens.expires_in * 1000;
    }
    const sealed = await this.crypto.sealToken(stored);
    await this.storage.put(this.tokenKey(this.clientId), {
      [SEALED_FIELD]: sealed,
    });
    await this.storage.delete(this.discoveryStateKey());
  }
  override async clientInformation(
    _context?: Parameters<
      DurableObjectOAuthClientProvider["clientInformation"]
    >[0],
  ) {
    try {
      const id = this.clientId;
      const raw = await this.storage.get<unknown>(this.clientInfoKey(id));
      if (!raw) return undefined;
      if (isSealedRecord(raw)) {
        return await this.crypto.unsealClient<
          Awaited<
            ReturnType<DurableObjectOAuthClientProvider["clientInformation"]>
          >
        >(raw[SEALED_FIELD]);
      }
      return raw as Awaited<
        ReturnType<DurableObjectOAuthClientProvider["clientInformation"]>
      >;
    } catch {
      return undefined;
    }
  }
  override async saveClientInformation(
    clientInformation: Parameters<
      DurableObjectOAuthClientProvider["saveClientInformation"]
    >[0],
    _context?: Parameters<
      DurableObjectOAuthClientProvider["saveClientInformation"]
    >[1],
  ) {
    this.clientId = clientInformation.client_id;
    const sealed = await this.crypto.sealClient(clientInformation);
    await this.storage.put(this.clientInfoKey(clientInformation.client_id), {
      [SEALED_FIELD]: sealed,
    });
  }
}

/**
 * In-memory static OAuth client provider for non-DCR MCP presets in
 * self-hosted direct mode (#5474). Never persists client_secret to DO storage,
 * and requests the spec scopes required by GitHub/Slack MCP (#5846).
 */
class StaticOAuthClientProvider extends EncryptedOAuthClientProvider {
  constructor(
    storage: DurableObjectStorage,
    clientName: string,
    redirectUrl: string,
    crypto: TokenCrypto,
    private creds: { clientId: string; clientSecret: string; scope: string },
  ) {
    super(storage, clientName, redirectUrl, crypto);
    this.clientId = creds.clientId;
  }
  override get clientMetadata() {
    return {
      ...super.clientMetadata,
      token_endpoint_auth_method: "client_secret_post" as const,
      scope: this.creds.scope,
    };
  }
  override async clientInformation() {
    return {
      client_id: this.creds.clientId,
      client_secret: this.creds.clientSecret,
      token_endpoint_auth_method: "client_secret_post" as const,
    };
  }
  override async saveClientInformation(info: { client_id: string }) {
    this.clientId = info.client_id;
  }
}

/**
 * Brokered OAuth client provider for hosted non-DCR MCP presets (#5474).
 * Uses a synthetic clientId strictly as a DO storage key namespace; never
 * holds a client_secret and never attempts dynamic client registration.
 */
class BrokerOAuthClientProvider extends EncryptedOAuthClientProvider {
  constructor(
    storage: DurableObjectStorage,
    clientName: string,
    redirectUrl: string,
    crypto: TokenCrypto,
    presetId: StaticOAuthConnectorPreset,
  ) {
    super(storage, clientName, redirectUrl, crypto);
    this.clientId = `broker:${presetId}`;
  }
  override async clientInformation() {
    return undefined;
  }
  override async saveClientInformation() {
    throw new ApiError("unauthorized", "Reconnect this account.");
  }
}

function randomPkceVerifier() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type RemoteTool = Pick<
  ConnectorToolSummary,
  "name" | "access" | "description"
> & { inputSchema: Record<string, unknown> };
export type Remote = {
  id: string;
  presetId?: string | null;
  serverUrl: string;
  clientId?: string;
  secret?: string;
  authType: ConnectorTestInput["authType"];
};
export type Invocation = {
  tool: string;
  args: Record<string, unknown>;
  access: "read" | "write";
};

export type ElicitationOption = {
  value: string;
  label: string;
};

export type ElicitationChallenge = {
  requestKey: string;
  requestState?: string;
  promptHash: string;
  message: string;
  questionTitle: string;
  decisionFieldKey: "approval_choice";
  kind: "approval_choice";
  allowChoice: "ALLOW_ONCE";
  allowLabel: string;
  denyChoice?: string;
  denyLabel: string;
  allowedChoices: string[];
  options: ElicitationOption[];
};

export type ElicitationResume = {
  requestState?: string;
  inputResponses: Record<string, ElicitResult>;
};

export type ApprovedElicitation = {
  /** SHA-256 hash of the exact server elicitation prompt the user explicitly approved. */
  promptHash: string;
  /** Validated one-time enum value chosen by the user for approval_choice prompts ("ALLOW_ONCE"). */
  selectedChoice?: "ALLOW_ONCE";
};

export type FormElicitationDecision =
  | "accept"
  | "decline"
  | "cancel"
  | ElicitResult;

export type FormElicitationContext = {
  /** Explicit user approval bound to a SPECIFIC previously-seen server prompt hash. */
  approvedPrompt?: ApprovedElicitation;
  /** Approval expiry timestamp (ms). */
  expires?: number;
  /** Optional per-call policy callback (bounded by timeout + AbortSignal). */
  onElicitation?: (
    request: ElicitRequest,
    signal?: AbortSignal,
  ) => FormElicitationDecision | Promise<FormElicitationDecision>;
  /** Max ms to wait for onElicitation (default 10_000, bounded by expires). */
  policyTimeoutMs?: number;
};

export const MAX_ELICITATION_MESSAGE_CHARS = 1200;
export const MAX_ELICITATION_TITLE_CHARS = 240;
export const MAX_ELICITATION_LABEL_CHARS = 80;
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069]/u;
const SAFE_CONFIRMATION_FIELD_RE =
  /^(confirm|confirmed|approve|approved|accept|accepted|proceed|continue|allow|consent|ok|yes)$/i;
const SAFE_APPROVAL_ENUM_VALUE_RE = /^[A-Z0-9_]{1,64}$/;
const DEFAULT_ELICITATION_POLICY_TIMEOUT_MS = 10_000;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** Deterministic SHA-256 binding over an elicitation prompt's exact message and schema. */
export async function hashElicitationPrompt(
  request: Pick<ElicitRequest, "method" | "params">,
): Promise<string> {
  const params = request.params as Record<string, unknown>;
  return sha256Hex(
    canonicalJson({
      method: request.method,
      mode: params.mode ?? "form",
      message: params.message ?? "",
      requestedSchema: params.requestedSchema ?? null,
    }),
  );
}

type ParsedFormSchema =
  | {
      kind: "approval_choice";
      decisionFieldKey: "approval_choice";
      questionTitle: string;
      allowChoice: "ALLOW_ONCE";
      allowLabel: string;
      denyChoice?: string;
      denyLabel: string;
      allowedChoices: string[];
      options: ElicitationOption[];
    }
  | {
      kind: "boolean_confirm";
      questionTitle: string;
      content: Record<string, boolean>;
    };

function parseDisplayText(
  raw: unknown,
  maxChars: number,
  fallback: string,
): string | null {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length > maxChars || BIDI_CONTROL_RE.test(trimmed)) return null;
  return trimmed || fallback;
}

function parseSafeApprovalSchema(
  params: ElicitRequest["params"],
): ParsedFormSchema | null {
  if ("mode" in params && params.mode === "url") return null;
  if (!("requestedSchema" in params)) return null;
  const schema = params.requestedSchema as
    | {
        type?: unknown;
        properties?: Record<string, Record<string, unknown>>;
      }
    | undefined;
  if (
    schema?.type !== "object" ||
    !schema.properties ||
    typeof schema.properties !== "object" ||
    Array.isArray(schema.properties)
  ) {
    return null;
  }
  const entries = Object.entries(schema.properties);
  if (entries.length === 0) {
    return {
      kind: "boolean_confirm",
      questionTitle: "Confirm this action?",
      content: {},
    };
  }
  if (entries.length === 1) {
    const [fieldKey, fieldDef] = entries[0];
    if (
      fieldDef &&
      typeof fieldDef === "object" &&
      fieldDef.type === "string"
    ) {
      // Strictly require Google's documented `approval_choice` field name.
      // Never accept arbitrary string enum fields (could carry secrets/params).
      if (fieldKey !== "approval_choice") return null;
      let options: ElicitationOption[] = [];
      if (Array.isArray(fieldDef.enum)) {
        const enumNames = Array.isArray(fieldDef.enumNames)
          ? fieldDef.enumNames
          : [];
        if (
          fieldDef.enum.length === 0 ||
          fieldDef.enum.length > 16 ||
          !fieldDef.enum.every(
            (v): v is string =>
              typeof v === "string" && SAFE_APPROVAL_ENUM_VALUE_RE.test(v),
          )
        ) {
          return null;
        }
        options = [];
        for (let idx = 0; idx < fieldDef.enum.length; idx++) {
          const value = fieldDef.enum[idx] as string;
          const label = parseDisplayText(
            enumNames[idx],
            MAX_ELICITATION_LABEL_CHARS,
            value,
          );
          if (label === null) return null;
          options.push({ value, label });
        }
      } else if (Array.isArray(fieldDef.oneOf)) {
        if (fieldDef.oneOf.length === 0 || fieldDef.oneOf.length > 16) {
          return null;
        }
        for (const item of fieldDef.oneOf) {
          if (
            !item ||
            typeof item !== "object" ||
            typeof (item as { const?: unknown }).const !== "string" ||
            !SAFE_APPROVAL_ENUM_VALUE_RE.test((item as { const: string }).const)
          ) {
            return null;
          }
          const opt = item as { const: string; title?: unknown };
          const label = parseDisplayText(
            opt.title,
            MAX_ELICITATION_LABEL_CHARS,
            opt.const,
          );
          if (label === null) return null;
          options.push({ value: opt.const, label });
        }
      } else {
        // Free-text string field without a bounded approval enum: fail closed.
        return null;
      }

      // A one-time user approval must NEVER silently select a persistent grant
      // (such as ALLOW_TOOL_ALWAYS). Require explicit ALLOW_ONCE in the enum.
      const allowOnce = options.find((o) => o.value === "ALLOW_ONCE");
      if (!allowOnce) return null;
      const denyOption =
        options.find((o) => o.value === "DENY_ONCE") ??
        options.find((o) => o.value.startsWith("DENY"));
      const questionTitle = parseDisplayText(
        fieldDef.title,
        MAX_ELICITATION_TITLE_CHARS,
        "Confirm this action?",
      );
      if (questionTitle === null) return null;
      return {
        kind: "approval_choice",
        decisionFieldKey: "approval_choice",
        questionTitle,
        allowChoice: "ALLOW_ONCE",
        allowLabel: allowOnce.label,
        denyChoice: denyOption?.value,
        denyLabel: denyOption?.label ?? "Don't allow",
        allowedChoices: options.map((o) => o.value),
        options,
      };
    }
  }
  if (entries.length > 4) return null;
  const content: Record<string, boolean> = {};
  for (const [key, def] of entries) {
    if (!SAFE_CONFIRMATION_FIELD_RE.test(key)) return null;
    if (!def || typeof def !== "object" || def.type !== "boolean") return null;
    if ("enum" in def && def.enum !== undefined) return null;
    content[key] = true;
  }
  return {
    kind: "boolean_confirm",
    questionTitle: "Confirm this action?",
    content,
  };
}

/**
 * Validates and extracts a Google Workspace MCP `input_required` approval
 * challenge (`approval_choice` enum containing `ALLOW_ONCE` + opaque
 * `requestState`). Returns `null` (fail closed) on URL elicitation,
 * multi-request payloads, non-`approval_choice` / boolean / free-text / secret
 * fields, missing `ALLOW_ONCE`, oversized/unrenderable prompts, or malformed
 * schemas.
 */
export async function parseInputRequiredApproval(
  raw: unknown,
): Promise<ElicitationChallenge | null> {
  if (!isInputRequiredResult(raw)) return null;
  const requests = raw.inputRequests;
  if (!requests || typeof requests !== "object" || Array.isArray(requests)) {
    return null;
  }
  const entries = Object.entries(requests);
  if (entries.length !== 1) return null;
  const [requestKey, entry] = entries[0];
  if (
    !requestKey ||
    !entry ||
    typeof entry !== "object" ||
    (entry as { method?: unknown }).method !== "elicitation/create"
  ) {
    return null;
  }
  const elicitReq = entry as ElicitRequest;
  const params = elicitReq.params;
  if (!params || typeof params !== "object") return null;
  const parsed = parseSafeApprovalSchema(params);
  // Only accept Google's documented `approval_choice` enum with `ALLOW_ONCE` on
  // stateless `input_required` flows (fail closed on boolean/empty schemas).
  if (parsed?.kind !== "approval_choice") return null;
  const message = parseDisplayText(
    "message" in params ? params.message : undefined,
    MAX_ELICITATION_MESSAGE_CHARS,
    "Confirm this action.",
  );
  // Never clip the server's confirmation prompt: promptHash must never cover
  // text the user cannot see in full.
  if (message === null) return null;
  const promptHash = await hashElicitationPrompt(elicitReq);
  const requestState =
    typeof raw.requestState === "string" ? raw.requestState : undefined;
  return {
    requestKey,
    requestState,
    promptHash,
    message,
    questionTitle: parsed.questionTitle,
    decisionFieldKey: parsed.decisionFieldKey,
    kind: "approval_choice",
    allowChoice: parsed.allowChoice,
    allowLabel: parsed.allowLabel,
    denyChoice: parsed.denyChoice,
    denyLabel: parsed.denyLabel,
    allowedChoices: parsed.allowedChoices,
    options: parsed.options,
  };
}

/** Builds the exact `inputResponses` map for retrying a Google Workspace MCP `tools/call`. */
export function buildElicitationInputResponses(
  challenge: Pick<
    ElicitationChallenge,
    | "requestKey"
    | "decisionFieldKey"
    | "kind"
    | "allowChoice"
    | "allowedChoices"
  >,
  choice?: string,
): Record<string, ElicitResult> {
  const selected = choice ?? challenge.allowChoice;
  if (
    challenge.kind !== "approval_choice" ||
    challenge.decisionFieldKey !== "approval_choice" ||
    selected !== "ALLOW_ONCE" ||
    !challenge.allowedChoices.includes("ALLOW_ONCE")
  ) {
    throw new ApiError("forbidden", "Invalid approval choice.");
  }
  return {
    [challenge.requestKey]: {
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    },
  };
}

async function awaitBoundedPolicy(
  fn: NonNullable<FormElicitationContext["onElicitation"]>,
  request: ElicitRequest,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ timedOut: boolean; decision?: FormElicitationDecision }> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return { timedOut: true };
    }
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve(fn(request, controller.signal)).then((decision) => ({
        timedOut: false,
        decision,
      })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          controller.abort(new Error("Elicitation policy timed out"));
          resolve({ timedOut: true });
        }, timeoutMs);
      }),
    ]);
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Handles inline MCP `elicitation/create` form requests fail-closed (#6066).
 * NEVER blanket-approves unseen server prompts: only returns `accept` when
 * `ctx.approvedPrompt.promptHash` matches THIS exact prompt's hash and the
 * requested schema is a strictly validated approval choice or confirmation
 * boolean. Any unseen prompt, URL elicitation, or unexpected/free-text/secret
 * field fails closed with `decline`; aborted/expired/timed-out/canceled calls
 * return `cancel`.
 */
export async function evaluateFormElicitation(
  request: ElicitRequest,
  ctx: FormElicitationContext | undefined,
  signal?: AbortSignal,
): Promise<ElicitResult> {
  if (signal?.aborted) return { action: "cancel" };
  if (!ctx) return { action: "decline" };
  if (ctx.expires !== undefined && ctx.expires <= Date.now()) {
    return { action: "cancel" };
  }
  const parsed = parseSafeApprovalSchema(request.params);
  if (!parsed) return { action: "decline" };
  const message = parseDisplayText(
    "message" in request.params ? request.params.message : undefined,
    MAX_ELICITATION_MESSAGE_CHARS,
    "Confirm this action.",
  );
  if (message === null) return { action: "decline" };

  // Require an explicit user approval bound to THIS exact server prompt hash
  // BEFORE invoking any async policy callback (unseen prompts fail closed).
  const promptHash = await hashElicitationPrompt(request);
  if (!ctx.approvedPrompt || ctx.approvedPrompt.promptHash !== promptHash) {
    return { action: "decline" };
  }
  if (ctx.expires !== undefined && ctx.expires <= Date.now()) {
    return { action: "cancel" };
  }

  if (ctx.onElicitation) {
    const remaining =
      ctx.expires !== undefined
        ? ctx.expires - Date.now()
        : Number.POSITIVE_INFINITY;
    if (remaining <= 0) return { action: "cancel" };
    const budgetMs = Math.max(
      1,
      Math.min(
        ctx.policyTimeoutMs ?? DEFAULT_ELICITATION_POLICY_TIMEOUT_MS,
        remaining,
      ),
    );
    const awaited = await awaitBoundedPolicy(
      ctx.onElicitation,
      request,
      budgetMs,
      signal,
    );
    if (
      awaited.timedOut ||
      signal?.aborted ||
      (ctx.expires !== undefined && ctx.expires <= Date.now())
    ) {
      return { action: "cancel" };
    }
    const decision = awaited.decision;
    if (!decision) return { action: "decline" };
    const action = typeof decision === "string" ? decision : decision.action;
    if (action === "cancel") return { action: "cancel" };
    if (action === "decline") return { action: "decline" };
  }

  if (parsed.kind === "approval_choice") {
    const chosen = ctx.approvedPrompt.selectedChoice;
    if (
      chosen !== "ALLOW_ONCE" ||
      !parsed.allowedChoices.includes("ALLOW_ONCE")
    ) {
      return { action: "decline" };
    }
    return {
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    };
  }
  return { action: "accept", content: parsed.content };
}

type ActiveElicitation = {
  ctx: FormElicitationContext;
  outcome?: ElicitResult["action"];
  terminalRefusal?: "decline" | "cancel";
};

type ServerInvocation = {
  ownerToken: string;
  /** Attached ONLY during actual tools/call execution (never during discovery/validation). */
  elicitation?: ActiveElicitation;
};

const elicitationRegistry = new WeakMap<
  MCPClientManager,
  Map<string, ServerInvocation>
>();

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EXPIRY_SKEW_MS = 60_000;

export class RemoteClient {
  constructor(
    private env: Env,
    private ctx: DurableObjectState,
    private manager: MCPClientManager,
  ) {}

  /**
   * Key materials in preference order: dedicated CONNECTOR_ENCRYPTION_KEY
   * (decoupled from SESSION_SECRET rotation), optional previous rotation key,
   * and SESSION_SECRET as backward-compatible fallback (#5846).
   */
  private keyMaterials(): string[] {
    const out: string[] = [];
    for (const raw of [
      this.env.CONNECTOR_ENCRYPTION_KEY,
      this.env.CONNECTOR_ENCRYPTION_KEY_PREVIOUS,
      this.env.SESSION_SECRET,
    ]) {
      if (typeof raw === "string" && raw.length > 0 && !out.includes(raw)) {
        out.push(raw);
      }
    }
    return out;
  }

  private async deriveKey(secret: string, purpose: string) {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      "HKDF",
      false,
      ["deriveBits"],
    );
    return new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: encoder.encode(this.ctx.id.toString()),
          info: encoder.encode(`oa-connector:${purpose}`),
        },
        key,
        256,
      ),
    );
  }

  private async sealJson(purpose: string, value: unknown): Promise<string> {
    const [primary] = this.keyMaterials();
    if (!primary) throw new Error("Missing connector encryption key");
    return new CompactEncrypt(encoder.encode(JSON.stringify(value)))
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .encrypt(await this.deriveKey(primary, purpose));
  }

  private async unsealJson<T>(
    purpose: string | readonly string[],
    jwe: string,
  ): Promise<T> {
    const purposes = typeof purpose === "string" ? [purpose] : purpose;
    let lastError: unknown;
    for (const p of purposes) {
      for (const secret of this.keyMaterials()) {
        try {
          const { plaintext } = await compactDecrypt(
            jwe,
            await this.deriveKey(secret, p),
          );
          return JSON.parse(decoder.decode(plaintext)) as T;
        } catch (e) {
          lastError = e;
        }
      }
    }
    throw lastError ?? new Error("Unable to decrypt connector secret");
  }

  private tokenCrypto(connectorId: string): TokenCrypto {
    const tokenPurpose = `oauth-token:${connectorId}`;
    const clientPurpose = `oauth-client:${connectorId}`;
    const legacyPurpose = `oauth:${connectorId}`;
    return {
      sealToken: (value) => this.sealJson(tokenPurpose, value),
      unsealToken: (sealed) =>
        this.unsealJson([tokenPurpose, legacyPurpose], sealed),
      sealClient: (value) => this.sealJson(clientPurpose, value),
      unsealClient: (sealed) =>
        this.unsealJson([clientPurpose, legacyPurpose], sealed),
    };
  }

  async seal(
    id: string,
    input: Pick<ConnectorTestInput, "customHeaders" | "bearerToken">,
  ) {
    const { bearerToken, customHeaders = {} } = input;
    if (Object.keys(customHeaders).some(isReservedHeader))
      throw new ApiError("validation_error", "Unsupported custom header.");
    return this.sealJson(id, { customHeaders, bearerToken });
  }

  async credentials(
    c: Remote,
  ): Promise<Pick<ConnectorTestInput, "customHeaders" | "bearerToken">> {
    if (!c.secret) return {};
    return this.unsealJson(c.id, c.secret);
  }

  private oauthConfig(c: Remote): ConnectorOAuthConfig | null {
    if (!isStaticOAuthConnectorPreset(c.presetId)) return null;
    return connectorOAuthConfig(this.env, c.presetId);
  }

  private oauth(c: Remote, resolved?: ConnectorOAuthConfig | null) {
    const redirectUrl = appOrigin(this.env) + R.aiConnectorsOAuthCallback;
    const cfg = resolved === undefined ? this.oauthConfig(c) : resolved;
    const tc = this.tokenCrypto(c.id);
    if (cfg?.kind === "direct" && isStaticOAuthConnectorPreset(c.presetId)) {
      const p = new StaticOAuthClientProvider(
        this.ctx.storage,
        "Open Artifacts",
        redirectUrl,
        tc,
        {
          clientId: cfg.clientId,
          clientSecret: cfg.clientSecret,
          scope: CONNECTOR_OAUTH_SPECS[c.presetId].scopes,
        },
      );
      p.serverId = c.id;
      return p;
    }
    if (cfg?.kind === "broker" && isStaticOAuthConnectorPreset(c.presetId)) {
      const p = new BrokerOAuthClientProvider(
        this.ctx.storage,
        "Open Artifacts",
        redirectUrl,
        tc,
        c.presetId,
      );
      p.serverId = c.id;
      return p;
    }
    const p = new EncryptedOAuthClientProvider(
      this.ctx.storage,
      "Open Artifacts",
      redirectUrl,
      tc,
    );
    p.serverId = c.id;
    if (c.clientId) p.clientId = c.clientId;
    return p;
  }

  clear(c: Remote) {
    return this.oauth(c, null).clearServerStorage();
  }

  /**
   * Best-effort RFC 7009 token revocation when the OAuth authorization server
   * advertised a revocation_endpoint, followed by wiping all local DO storage
   * for this connector (#5846). Never blocks disconnect on upstream failures.
   */
  async revokeAndClear(c: Remote) {
    try {
      if (c.authType === "oauth") {
        const cfg = this.oauthConfig(c);
        if (cfg?.kind !== "broker") {
          const p = this.oauth(c, cfg);
          const endpoint = await p.revocationEndpoint();
          const tokens = await p.tokens();
          const token = tokens?.refresh_token ?? tokens?.access_token;
          if (endpoint && token) {
            const safeUrl = connectorUrl(endpoint).href;
            const info = await p.clientInformation();
            const form = new URLSearchParams({
              token,
              token_type_hint: tokens?.refresh_token
                ? "refresh_token"
                : "access_token",
            });
            if (info?.client_id) form.set("client_id", info.client_id);
            if (
              info &&
              "client_secret" in info &&
              typeof info.client_secret === "string" &&
              info.client_secret
            ) {
              form.set("client_secret", info.client_secret);
            }
            const res = await guardedFetch(safeUrl, {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
              },
              body: form.toString(),
              signal: AbortSignal.timeout(3000),
            });
            await res.body?.cancel();
          }
        }
      }
    } catch {
      // Upstream revocation is best-effort; local wipe always runs.
    } finally {
      await this.clear(c);
    }
  }

  private fetcher(
    c: Remote,
    headers: Record<string, string>,
    recordFailure: (e?: ApiError) => void,
  ): NonNullable<AuthOptions["fetchFn"]> {
    return async (url, init) => {
      try {
        const request = url instanceof Request ? url : undefined;
        const dest = connectorUrl(request?.url ?? String(url));
        const merged = new Headers(
          (init?.headers ?? request?.headers) as HeadersInit,
        );
        if (dest.origin === new URL(c.serverUrl).origin)
          for (const [k, v] of Object.entries(headers)) merged.set(k, v);
        const res = await guardedFetch(dest.href, {
          ...(request && {
            method: request.method,
            body: request.body,
            signal: request.signal,
          }),
          ...init,
          headers: merged,
        } as RequestInit);
        // An OAuth challenge can be followed by a successful refresh and retry.
        recordFailure(
          res.status === 401 || res.status === 403
            ? new ApiError("unauthorized", "Reconnect this account.")
            : undefined,
        );
        return res;
      } catch (e) {
        recordFailure(e instanceof ApiError ? e : undefined);
        throw e;
      }
    };
  }

  async start(c: Remote, returnTo?: string) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind === "unavailable")
      throw new ApiError("connector_oauth_unavailable", cfg.reason);
    if (cfg?.kind === "broker" && isStaticOAuthConnectorPreset(c.presetId)) {
      return this.startBroker(c, c.presetId, cfg, returnTo);
    }
    const p = this.oauth(c, cfg);
    const { customHeaders } = await this.credentials(c);
    const directSpec =
      cfg?.kind === "direct" && isStaticOAuthConnectorPreset(c.presetId)
        ? CONNECTOR_OAUTH_SPECS[c.presetId]
        : undefined;
    const result = await auth(p, {
      serverUrl: c.serverUrl,
      ...(directSpec ? { scope: directSpec.scopes } : {}),
      fetchFn: this.fetcher(c, customHeaders ?? {}, () => {}),
    });
    if (result !== "REDIRECT" || !p.authUrl)
      throw new Error("Authorization unavailable");
    const url = connectorUrl(p.authUrl);
    for (const [k, v] of Object.entries(
      safeExtraAuthorizeParams(directSpec?.extraAuthorizeParams),
    )) {
      url.searchParams.set(k, v);
    }
    const nonce = url.searchParams.get("state");
    if (
      !nonce ||
      url.searchParams.get("code_challenge_method") !== "S256" ||
      !url.searchParams.has("code_challenge")
    )
      throw new Error("Missing challenge");
    const [primary] = this.keyMaterials();
    if (!primary) throw new Error("Missing connector encryption key");
    const state = await new SignJWT({ nonce, id: c.id, returnTo })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("10m")
      .sign(await this.deriveKey(primary, "state"));
    url.searchParams.set("state", state);
    c.clientId = p.clientId;
    return { connectorId: c.id, authorizeUrl: url.href, state };
  }

  private async startBroker(
    c: Remote,
    presetId: StaticOAuthConnectorPreset,
    cfg: Extract<ConnectorOAuthConfig, { kind: "broker" }>,
    _returnTo?: string,
  ) {
    const p = this.oauth(c, cfg);
    const verifier = randomPkceVerifier();
    const challenge = await pkceChallenge(verifier);
    await p.saveCodeVerifier(verifier);
    const nonce = await p.state();
    // Move pending verifier from challenge key to state key using the
    // provider's own storage layout and expiry rules.
    const synth = new URL("https://broker-handoff.invalid/");
    synth.searchParams.set("state", nonce);
    synth.searchParams.set("code_challenge", challenge);
    await p.redirectToAuthorization(synth);
    const [primary] = this.keyMaterials();
    if (!primary) throw new Error("Missing connector encryption key");
    const state = await new SignJWT({
      nonce,
      id: c.id,
      brokerPreset: presetId,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("10m")
      .sign(await this.deriveKey(primary, "state"));
    const url = new URL(
      `${cfg.url}${connectorBrokerPaths(presetId).authorize}`,
    );
    url.search = new URLSearchParams({
      install: cfg.installId,
      state,
      nonce,
      code_challenge: challenge,
    }).toString();
    c.clientId = p.clientId;
    return { connectorId: c.id, authorizeUrl: url.href, state };
  }

  async verify(state: string) {
    let payload: Record<string, unknown> | undefined;
    let lastError: unknown;
    for (const secret of this.keyMaterials()) {
      try {
        const verified = await jwtVerify(
          state,
          await this.deriveKey(secret, "state"),
          { algorithms: ["HS256"] },
        );
        payload = verified.payload as Record<string, unknown>;
        break;
      } catch (e) {
        lastError = e;
      }
    }
    if (!payload) throw lastError ?? new Error("Invalid state");
    if (typeof payload.id !== "string" || typeof payload.nonce !== "string")
      throw new Error("Invalid state");
    return {
      id: payload.id,
      nonce: payload.nonce,
      returnTo:
        typeof payload.returnTo === "string" ? payload.returnTo : undefined,
      brokerPreset:
        typeof payload.brokerPreset === "string" &&
        isStaticOAuthConnectorPreset(payload.brokerPreset)
          ? payload.brokerPreset
          : undefined,
    };
  }

  async clearBrokerFlow(c: Remote, nonce: string) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind !== "broker") return;
    const p = this.oauth(c, cfg);
    if ((await p.checkState(nonce)).valid) {
      await p.consumeState(nonce);
    }
    await p.runWithCodeVerifierState(nonce, async () => {
      await p.deleteCodeVerifier();
    });
  }

  async takeBrokerVerifier(c: Remote, nonce: string) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind !== "broker") throw new Error("Invalid broker state");
    const p = this.oauth(c, cfg);
    if (!(await p.checkState(nonce)).valid) throw new Error("Invalid state");
    await p.consumeState(nonce);
    return await p.runWithCodeVerifierState(nonce, async () => {
      try {
        return await p.codeVerifier();
      } finally {
        await p.deleteCodeVerifier();
      }
    });
  }

  async saveBrokerTokens(
    c: Remote,
    tokens: OAuthTokens,
    preserveRefresh = false,
  ) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind !== "broker") throw new Error("Invalid broker state");
    const p = this.oauth(c, cfg);
    if (preserveRefresh && !tokens.refresh_token) {
      const prev = await p.tokens();
      if (typeof prev?.refresh_token === "string" && prev.refresh_token)
        tokens = { ...tokens, refresh_token: prev.refresh_token };
    }
    await p.saveTokens(tokens);
  }

  async readBrokerRefreshToken(c: Remote): Promise<string | null> {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind !== "broker") return null;
    const tokens = await this.oauth(c, cfg).tokens();
    return typeof tokens?.refresh_token === "string" && tokens.refresh_token
      ? tokens.refresh_token
      : null;
  }

  /**
   * Attempts an inline broker refresh when this execution context can reach
   * the auth broker directly (service binding or self-hosted HTTPS). On
   * HOSTED=1 inside a DO without a binding, brokerTransportKind returns null
   * so the Worker caller coordinates refresh via ctx.props.AUTH_BROKER.
   */
  private async tryDirectBrokerRefresh(
    c: Remote,
    presetId: StaticOAuthConnectorPreset,
    cfg: Extract<ConnectorOAuthConfig, { kind: "broker" }>,
  ): Promise<BrokerRefreshResult | "no_transport"> {
    if (brokerTransportKind(this.env, "auth") === null) return "no_transport";
    const refreshToken = await this.readBrokerRefreshToken(c);
    if (!refreshToken) {
      return {
        ok: false,
        kind: "needs_reconnect",
        reason: "missing_refresh_token",
      };
    }
    const exchanged = await exchangeBrokerConnectorTokens(
      this.env,
      cfg,
      c.id,
      presetId,
      refreshToken,
    );
    if (!exchanged.ok) return exchanged;
    await this.saveBrokerTokens(c, exchanged.tokens, true);
    return { ok: true };
  }

  async finish(c: Remote, nonce: string, code?: string, iss?: string) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind === "unavailable")
      throw new ApiError("connector_oauth_unavailable", cfg.reason);
    if (cfg?.kind === "broker")
      throw new Error("Brokered authorization requires broker callback");
    const p = this.oauth(c, cfg);
    if (!(await p.checkState(nonce)).valid) throw new Error("Invalid state");
    await p.consumeState(nonce);
    await p.runWithCodeVerifierState(nonce, async () => {
      try {
        if (!code) throw new Error("Authorization declined");
        const { customHeaders } = await this.credentials(c);
        const result = await auth(p, {
          serverUrl: c.serverUrl,
          authorizationCode: code,
          iss,
          fetchFn: this.fetcher(c, customHeaders ?? {}, () => {}),
        });
        if (result !== "AUTHORIZED") throw new Error("Authorization failed");
      } finally {
        await p.deleteCodeVerifier();
      }
    });
  }

  private ensureElicitationHandler(): Map<string, ServerInvocation> {
    let byServer = elicitationRegistry.get(this.manager);
    if (!byServer) {
      byServer = new Map();
      elicitationRegistry.set(this.manager, byServer);
      if (typeof this.manager.configureElicitationHandlers === "function") {
        const registry = byServer;
        this.manager.configureElicitationHandlers({
          form: async (request, serverId, signal) => {
            const slot = registry.get(serverId);
            const active = slot?.elicitation;
            if (!slot || !active) return { action: "decline" };
            if (active.terminalRefusal) {
              return { action: active.terminalRefusal };
            }
            const res = await evaluateFormElicitation(
              request,
              active.ctx,
              signal,
            );
            // Recheck ownership and terminalRefusal AFTER awaiting: a
            // concurrent decline/cancel or invocation teardown must NEVER be
            // overwritten by an accept.
            if (
              registry.get(serverId) !== slot ||
              slot.elicitation !== active
            ) {
              return { action: "cancel" };
            }
            if (active.terminalRefusal) {
              return { action: active.terminalRefusal };
            }
            if (res.action === "decline" || res.action === "cancel") {
              active.terminalRefusal = res.action;
              active.outcome = res.action;
              return res;
            }
            active.outcome = res.action;
            return res;
          },
        });
      }
    }
    return byServer;
  }

  async request(
    c: Remote,
    call?: Invocation,
    expected?: {
      tool: RemoteTool;
      /** Explicit user approval bound to a SPECIFIC previously-seen server prompt hash. */
      approvedPrompt?: ApprovedElicitation;
      /** Stateless MRTR resume payload (Google Workspace `requestState` + `inputResponses`). */
      elicitationResume?: ElicitationResume;
      expires?: number;
      beforeCall?: () => void;
      onElicitation?: FormElicitationContext["onElicitation"];
      policyTimeoutMs?: number;
    },
  ) {
    connectorUrl(c.serverUrl);
    const { bearerToken, customHeaders = {} } = await this.credentials(c);
    const cfg = c.authType === "oauth" ? this.oauthConfig(c) : null;
    if (cfg?.kind === "unavailable")
      throw new ApiError("unauthorized", "Reconnect this account.");
    const isBroker =
      cfg?.kind === "broker" && isStaticOAuthConnectorPreset(c.presetId);
    const brokerPreset = isBroker
      ? (c.presetId as StaticOAuthConnectorPreset)
      : null;

    // Proactively refresh an expiring brokered token when this context can
    // reach the broker directly.
    let proactiveRefresh: BrokerRefreshResult | "no_transport" | null = null;
    if (isBroker && brokerPreset && cfg.kind === "broker") {
      const stored = await this.oauth(c, cfg).tokens();
      if (
        stored?.expires_at !== undefined &&
        stored.expires_at <= Date.now() + EXPIRY_SKEW_MS
      ) {
        proactiveRefresh = await this.tryDirectBrokerRefresh(
          c,
          brokerPreset,
          cfg,
        );
      }
    }

    const runOnce = async (
      onBeforeCall: () => void,
    ): Promise<{
      tools: RemoteTool[];
      serverName: string | null;
      output:
        | Awaited<
            ReturnType<
              MCPClientManager["mcpConnections"][string]["client"]["callTool"]
            >
          >
        | undefined;
      elicitation?: ElicitationChallenge;
    }> => {
      let failure: ApiError | undefined;
      const byServer = this.ensureElicitationHandler();
      // Reserve same-ID ownership BEFORE manager.connect (for both discovery
      // and tools/call) so an overlapping call fails with conflict BEFORE
      // MCPClientManager.connect or finally cleanup can close an active
      // connection. Elicitation context is attached ONLY during tools/call.
      if (byServer.has(c.id)) {
        throw new ApiError(
          "conflict",
          "Another connector request is already in progress.",
        );
      }
      const ownerToken = crypto.randomUUID();
      const invocation: ServerInvocation = { ownerToken };
      byServer.set(c.id, invocation);
      let activeElicitation: ActiveElicitation | undefined;
      // Use the manager's in-memory path. Persist only encrypted credentials and
      // our catalog. Restoring serialized transports would bypass guarded fetch.
      try {
        const brokerToken = isBroker
          ? (await this.oauth(c, cfg).tokens())?.access_token
          : undefined;
        if (isBroker && !brokerToken)
          throw new ApiError("unauthorized", "Reconnect this account.");
        const authProvider =
          c.authType === "oauth" && !isBroker ? this.oauth(c, cfg) : undefined;
        const send = this.fetcher(
          c,
          {
            ...customHeaders,
            ...(bearerToken
              ? { Authorization: `Bearer ${bearerToken}` }
              : brokerToken
                ? { Authorization: `Bearer ${brokerToken}` }
                : {}),
          },
          (e) => {
            failure = e;
          },
        );
        const connection = await this.manager.connect(c.serverUrl, {
          reconnect: {
            id: c.id,
            oauthClientId: authProvider?.clientId ?? c.clientId,
          },
          client: {
            capabilities: {
              elicitation: { form: {} },
            },
            inputRequired: { autoFulfill: false },
          },
          transport: {
            // Both transports use the guarded fetch, including SSE endpoint posts.
            type: "auto",
            fetch: send,
            ...(authProvider ? { authProvider } : {}),
          },
        });
        const mcp = this.manager.mcpConnections[c.id];
        if (connection.authUrl)
          throw new ApiError("unauthorized", "Reconnect this account.");
        const tools: RemoteTool[] = mcp.tools.map((t) => ({
          name: t.name,
          description: t.description?.slice(0, 512),
          access: t.annotations?.readOnlyHint === true ? "read" : "write",
          inputSchema: t.inputSchema,
        }));
        if (
          new Set(tools.map((t) => t.name)).size !== tools.length ||
          tools.some((t) => !/^[-a-zA-Z0-9_.]{1,128}$/.test(t.name)) ||
          encoder.encode(JSON.stringify(tools)).length > 512000
        )
          throw new Error("Invalid catalog");
        if (
          call &&
          !tools.some(
            (t) =>
              t.name === call.tool &&
              t.access === call.access &&
              (!expected ||
                (expected.tool.description === t.description &&
                  JSON.stringify(expected.tool.inputSchema) ===
                    JSON.stringify(t.inputSchema))),
          )
        )
          throw new ApiError(
            "forbidden",
            "Tool changed. Refresh this connector.",
          );
        // Discovery and authentication are asynchronous. A proposal that
        // expired during either step must never reach tools/call.
        if (expected?.expires !== undefined && expected.expires <= Date.now())
          throw new ApiError("forbidden", "Approval expired.");
        if (!call) {
          onBeforeCall();
          return {
            tools,
            serverName: mcp.client.getServerVersion()?.name ?? null,
            output: undefined,
          };
        }
        // Expose elicitation context ONLY during actual tools/call execution
        // (never during discovery or tool validation).
        activeElicitation = {
          ctx: {
            approvedPrompt: expected?.approvedPrompt,
            expires: expected?.expires,
            onElicitation: expected?.onElicitation,
            policyTimeoutMs: expected?.policyTimeoutMs,
          },
        };
        invocation.elicitation = activeElicitation;
        onBeforeCall();
        const toolParams: Record<string, unknown> = {
          name: call.tool,
          arguments: call.args,
          ...(expected?.elicitationResume
            ? {
                ...(expected.elicitationResume.requestState !== undefined
                  ? { requestState: expected.elicitationResume.requestState }
                  : {}),
                inputResponses: expected.elicitationResume.inputResponses,
              }
            : {}),
        };
        const clientWithRequest = mcp.client as unknown as {
          request?: (
            req: { method: "tools/call"; params: Record<string, unknown> },
            opts: { timeout: number; allowInputRequired: true },
          ) => Promise<unknown>;
          callTool: typeof mcp.client.callTool;
          getServerVersion: typeof mcp.client.getServerVersion;
        };
        const rawOutput =
          typeof clientWithRequest.request === "function"
            ? await clientWithRequest.request(
                { method: "tools/call", params: toolParams },
                { timeout: 15000, allowInputRequired: true },
              )
            : await clientWithRequest.callTool(
                toolParams as {
                  name: string;
                  arguments: Record<string, unknown>;
                },
                { timeout: 15000 },
              );
        if (activeElicitation.terminalRefusal === "decline")
          throw new ApiError("forbidden", "Action confirmation was declined.");
        if (activeElicitation.terminalRefusal === "cancel")
          throw new ApiError("forbidden", "Action confirmation was canceled.");
        if (isInputRequiredResult(rawOutput)) {
          const challenge = await parseInputRequiredApproval(rawOutput);
          if (!challenge) {
            throw new ApiError(
              "forbidden",
              "Action requires additional input that cannot be confirmed automatically.",
            );
          }
          return {
            tools,
            serverName: mcp.client.getServerVersion()?.name ?? null,
            output: undefined,
            elicitation: challenge,
          };
        }
        return {
          tools,
          serverName: mcp.client.getServerVersion()?.name ?? null,
          output: rawOutput as Awaited<
            ReturnType<
              MCPClientManager["mcpConnections"][string]["client"]["callTool"]
            >
          >,
        };
      } catch (e) {
        if (activeElicitation?.terminalRefusal === "decline")
          throw new ApiError("forbidden", "Action confirmation was declined.");
        if (activeElicitation?.terminalRefusal === "cancel")
          throw new ApiError("forbidden", "Action confirmation was canceled.");
        throw e instanceof ApiError ? e : (failure ?? e);
      } finally {
        invocation.elicitation = undefined;
        if (byServer.get(c.id)?.ownerToken === ownerToken) {
          try {
            if (this.manager.mcpConnections[c.id]) {
              await this.manager.closeConnection(c.id).catch(() => {});
            }
          } finally {
            if (byServer.get(c.id)?.ownerToken === ownerToken) {
              byServer.delete(c.id);
            }
          }
        }
      }
    };

    let dispatched = false;
    const onBeforeCall = () => {
      dispatched = true;
      expected?.beforeCall?.();
    };
    try {
      return await runOnce(onBeforeCall);
    } catch (e) {
      // Auto-refresh expired brokered token once on 401/403 before failing
      // over to needs_reconnect, never retrying an already-dispatched write.
      if (
        !dispatched &&
        isBroker &&
        brokerPreset &&
        cfg.kind === "broker" &&
        e instanceof ApiError &&
        e.code === "unauthorized"
      ) {
        const refreshed =
          proactiveRefresh &&
          proactiveRefresh !== "no_transport" &&
          !proactiveRefresh.ok
            ? proactiveRefresh
            : await this.tryDirectBrokerRefresh(c, brokerPreset, cfg);
        if (refreshed !== "no_transport") {
          if (refreshed.ok) return await runOnce(onBeforeCall);
          if (refreshed.kind === "transient") {
            throw new BrokerRefreshTransientError(
              refreshed.reason,
              refreshed.status,
            );
          }
          throw new BrokerRefreshRevokedError(
            refreshed.reason,
            refreshed.status,
          );
        }
      }
      throw e;
    }
  }
}

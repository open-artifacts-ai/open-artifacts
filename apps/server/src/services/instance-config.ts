import {
  ADMIN_CONFIG_SCOPE,
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  AI_CONNECTORS_FLAG,
  CONFIG_SECTION,
  CONNECTOR_HANDOFF_TTL_MS,
  type ConnectorHandoffComplete,
  ConnectorHandoffTokenSchema,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_FLAG,
  type InspectInstanceConfigInput,
  type InstanceConfigDiff,
  type ManageConnectorsInput,
  MCP_INSTANCE_CONFIG_FLAG,
  type Member,
  newId,
  type ProposeInstanceChangeInput,
  SECRET_FIELD_NAMES_LOWER,
} from "@oa/shared";
import { assistant } from "../ai/assistant-stub.js";
import {
  catalogWithAvailability,
  unavailablePresets,
} from "../ai/connector-availability.js";
import { isReservedHeader } from "../ai/connector-headers.js";
import { getAiCreditsView } from "../ai/credits.js";
import { connectorUrl } from "../ai/ssrf.js";
import {
  callerOf,
  capOfCaller,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { isGuestRole, orgCan } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import { insertSystemAsks, systemRows } from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { sha256Hex } from "../util/crypto.js";
import { wrapUntrustedContent } from "../util/untrusted.js";
import { listAudit } from "./audit.js";
import {
  applyInstanceConfigOperation,
  assertCanPerformConfigOperation,
  classifyOperation,
  getAssistantPrefs,
  validateAndComputeDiff,
} from "./instance-config-apply.js";
import {
  type ConnectorOp,
  configQuestion,
  connectorDiff,
  ownConnector,
} from "./instance-config-diff.js";
import { loginSettings, soloPlan } from "./login.js";
import { platformLoginDomains } from "./login-change.js";
import { listMembers, settingsView } from "./members.js";
import { getPrefs } from "./notification-prefs.js";
import { listSpaces, spacesOn } from "./spaces.js";
import { configChangeBinding } from "./system-ask-bindings.js";
import { getProfile } from "./users.js";

export type InstanceConfigCallOpts = {
  /** Only a newly persisted approval counts as an effect for the turn. */
  onStaged?: () => void;
  exec?: Pick<ExecutionContext, "waitUntil">;
  /** True when untrusted external/remote content has been read in this turn. */
  afterRead?: boolean;
  /** True for built-in @Assistant calls (inherits invoking user's session ceiling). */
  isBuiltinAssistant?: boolean;
  /** Optional OAuth scopes granted to an external /mcp client. */
  oauthScopes?: readonly string[];
  now?: number;
};

type HandoffRow = {
  token_hash: string;
  user_id: string;
  name: string;
  server_url: string;
  auth_type: "bearer" | "none";
  header_name: string | null;
  write_policy: "read_only" | "ask_to_write" | "allow_writes";
  attach_to_assistants_json: string;
  state: "pending" | "completed" | "expired" | "cancelled";
  expires_at: number;
  created_at: number;
  completed_at: number | null;
};

const WRITE_RANK = { read_only: 0, ask_to_write: 1, allow_writes: 2 } as const;

const DISABLED_MESSAGE =
  "Instance configuration tools are not enabled on this instance.";

/** Strict fail-closed flag check (never accepts stale snapshots). */
export async function isInstanceConfigEnabled(
  env: Env,
  exec: Pick<ExecutionContext, "waitUntil"> | undefined,
  user: Member,
): Promise<boolean> {
  return (
    (await runtimeFlags(env, user, exec, { allowStale: false }))[
      MCP_INSTANCE_CONFIG_FLAG
    ] === true
  );
}

async function requireEnabled(
  env: Env,
  exec: Pick<ExecutionContext, "waitUntil"> | undefined,
  user: Member,
): Promise<void> {
  if (!(await isInstanceConfigEnabled(env, exec, user))) {
    throw new ApiError("not_found", DISABLED_MESSAGE);
  }
}

function refuseGuest(user: Member): void {
  if (isGuestRole(user.role)) {
    throw new ApiError(
      "forbidden",
      "Guests cannot access instance configuration.",
    );
  }
}

function requireMcpConnect(user: Member): void {
  const caller = callerOf(user);
  if (
    !orgCan(user, "mcp.connect", {
      cap: capOfCaller(caller),
      suspended: suspendedMember(user),
    })
  ) {
    throw new ApiError(
      "forbidden",
      "You do not have permission to manage connectors.",
    );
  }
}

/** Defensive recursive runtime check rejecting any secret-bearing keys (objects & arrays, case-insensitive). */
export function assertNoSecretFields(raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  if (Array.isArray(raw)) {
    for (const item of raw) assertNoSecretFields(item);
    return;
  }
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (SECRET_FIELD_NAMES_LOWER.has(key.toLowerCase())) {
      throw new ApiError(
        "bad_request",
        "Secrets cannot be sent through MCP. Use stage_custom to enter credentials in your browser.",
      );
    }
    if (val && typeof val === "object") {
      assertNoSecretFields(val);
    }
  }
}

function randomHandoffToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function wrapStr(source: string, value: string | null | undefined): string {
  return value ? wrapUntrustedContent(source, value) : "";
}

function sanitizeConnector(c: Record<string, unknown>) {
  return {
    id: c.id,
    slug: c.slug,
    presetId: c.presetId ?? null,
    name: wrapStr("connector_name", String(c.name ?? "")),
    authType: c.authType,
    serverUrl: c.serverUrl,
    status: c.status,
    writePolicy: c.writePolicy,
    attachedAssistants: Array.isArray(c.attachedAssistants)
      ? c.attachedAssistants
      : [],
    readToolCount: c.readToolCount ?? 0,
    writeToolCount: c.writeToolCount ?? 0,
  };
}

/**
 * 1. inspect_instance_config (Tier 0, read-only).
 * Scoped strictly to the invoking user's real orgCan permissions.
 */
export async function inspectInstanceConfig(
  env: Env,
  user: Member,
  input: InspectInstanceConfigInput,
  opts: InstanceConfigCallOpts = {},
): Promise<Record<string, unknown>> {
  await requireEnabled(env, opts.exec, user);
  refuseGuest(user);
  const caller = callerOf(user);
  const cap = capOfCaller(caller);
  const filter = input.filter?.trim().toLowerCase() ?? "";

  switch (input.section) {
    case "profile": {
      const [profile, prefs] = await Promise.all([
        getProfile(env, user.id),
        getPrefs(env, user.id),
      ]);
      return {
        section: "profile",
        data: {
          id: user.id,
          email: user.email,
          role: user.role,
          displayName: profile.displayName
            ? wrapStr("profile_display_name", profile.displayName)
            : null,
          handle: profile.handle ?? null,
          commentEmail: profile.commentEmail,
          notifications: {
            interrupt: prefs.interrupt ?? "mentions",
            pushNeedsYou: prefs.needsYou.browser,
          },
        },
        patchableKeys: [
          "displayName",
          "handle",
          "commentEmail",
          "emailEnabled",
          "pushNeedsYou",
        ],
      };
    }
    case "assistant": {
      const flags = await runtimeFlags(env, user, opts.exec, {
        allowStale: false,
      });
      const personalizationEnabled =
        flags[HOSTED_AI_FLAG] === true &&
        flags[AI_ASSISTANT_PERSONALIZATION_FLAG] === true;
      const prefs = await getAssistantPrefs(env, user.id, {
        personalizationEnabled,
      });
      return {
        section: "assistant",
        data: {
          handle: prefs.handle,
          model: prefs.model,
          customInstructions: prefs.customInstructions
            ? wrapStr("assistant_instructions", prefs.customInstructions)
            : "",
          updatedAt: prefs.updatedAt,
          configToolsEnabled: true,
        },
        patchableKeys: ["model", "customInstructions"],
      };
    }
    case "connectors": {
      requireMcpConnect(user);
      const flags = await runtimeFlags(env, user, opts.exec, {
        allowStale: false,
      });
      if (!env.ASSISTANT_AGENT || !flags[AI_CONNECTORS_FLAG]) {
        return {
          section: "connectors",
          available: false,
          connectors: [],
          catalog: [],
          note: "Connectors are not enabled on this instance.",
        };
      }
      const [res, liveCatalog] = await Promise.all([
        assistant(env, user.id).manage({ op: "list" }),
        catalogWithAvailability(env),
      ]);
      if (res.error) throw new ApiError(res.error.code, res.error.message);
      const data = (res.data ?? {}) as {
        connectors?: Record<string, unknown>[];
      };
      const connectors = (data.connectors ?? [])
        .filter(
          (c) =>
            !filter ||
            String(c.name ?? "")
              .toLowerCase()
              .includes(filter) ||
            String(c.slug ?? "")
              .toLowerCase()
              .includes(filter),
        )
        .map(sanitizeConnector);
      const catalog = liveCatalog.map((item) => ({
        presetId: item.presetId,
        name: item.name,
        description: wrapStr("catalog_desc", String(item.description ?? "")),
        serverUrl: item.serverUrl,
        authType: item.authType,
        available: item.available ?? true,
        ...(item.unavailableReason
          ? { unavailableReason: item.unavailableReason }
          : {}),
      }));
      return {
        section: "connectors",
        available: true,
        connectors,
        catalog,
      };
    }
    case CONFIG_SECTION.SPACES: {
      if (!spacesOn(env)) {
        return { section: CONFIG_SECTION.SPACES, available: false, items: [] };
      }
      const page = await listSpaces(env, caller, { limit: 50 });
      const items = page.items
        .filter((s) => !filter || (s.name ?? "").toLowerCase().includes(filter))
        .map((s) => ({
          id: s.id,
          name: wrapStr("space_name", s.name),
          kind: s.kind,
          publicLinks: s.publicLinks,
          myRole: s.myRole,
        }));
      return {
        section: CONFIG_SECTION.SPACES,
        available: true,
        items,
        patchableKeys: orgCan(user, "space.rename", { cap })
          ? ["name", "publicLinks", "userId", "spaceRole"]
          : [],
      };
    }
    case "members": {
      if (!orgCan(user, "members.manage", { cap, read: true })) {
        throw new ApiError(
          "forbidden",
          "Admin access is required to inspect workspace members.",
        );
      }
      const list = await listMembers(env);
      const filtered = list
        .filter(
          (m) =>
            !filter ||
            m.email.toLowerCase().includes(filter) ||
            (m.name ?? "").toLowerCase().includes(filter),
        )
        .slice(0, 100)
        .map((m) => ({
          id: m.id,
          email: m.email,
          name: wrapStr("member_name", m.name),
          role: m.role,
          status: m.status,
        }));
      return {
        section: "members",
        members: filtered,
        patchableKeys: ["email", "role"],
      };
    }
    case "sharing": {
      if (!orgCan(user, "settings.read", { cap, read: true })) {
        throw new ApiError(
          "forbidden",
          "You do not have permission to inspect sharing settings.",
        );
      }
      const view = await settingsView(env, spacesOn(env));
      const canManage = orgCan(user, "settings.manage", { cap, read: false });
      const plan = planOfMember(user);
      const login =
        platformLoginDomains(env) &&
        !soloPlan(plan) &&
        orgCan(user, "login.manage", { cap })
          ? await loginSettings(env, user.id, null, plan)
          : null;
      return {
        section: "sharing",
        data: {
          name: wrapStr("instance_name", view.name),
          defaultVisibility: view.defaultVisibility,
          ...(canManage
            ? { outsideSharing: view.outsideSharing ?? false }
            : {}),
          ...(login
            ? { allowedDomains: login.domains, autoJoin: login.autoJoin }
            : {}),
        },
        patchableKeys: [
          ...(canManage ? ["defaultVisibility"] : []),
          ...(canManage && orgCan(user, "outside.manage", { cap })
            ? ["outsideSharing"]
            : []),
          ...(login ? ["allowedDomains", "autoJoin"] : []),
        ],
      };
    }
    case "billing": {
      if (!orgCan(user, "billing.manage", { cap, read: true })) {
        throw new ApiError(
          "forbidden",
          "Admin access is required to inspect AI billing settings.",
        );
      }
      const credits = await getAiCreditsView(env, { ledgerLimit: 10 });
      return {
        section: "billing",
        data: {
          hosted: credits.hosted,
          unmetered: credits.unmetered,
          planTier: credits.planTier,
          periodKey: credits.periodKey,
          includedCredits: credits.includedCredits,
          includedRemainingCredits: credits.includedRemainingCredits,
          prepaidCredits: credits.prepaidCredits,
          totalRemainingCredits: credits.totalRemainingCredits,
          autoReload: credits.autoReload,
          packs: credits.packs,
        },
        patchableKeys: [
          "autoReloadEnabled",
          "packUsd",
          "thresholdMicroUsd",
          "monthlyCapMicroUsd",
        ],
      };
    }
    case "audit": {
      if (!orgCan(user, "audit.read", { cap, read: true })) {
        throw new ApiError(
          "forbidden",
          "Admin access is required to inspect the audit log.",
        );
      }
      const page = await listAudit(env, undefined, 25);
      const events = page.items
        .filter((ev) => !filter || ev.action.toLowerCase().includes(filter))
        .map((ev) => ({
          id: ev.id,
          at: ev.at,
          action: ev.action,
          actor: wrapStr("audit_actor", ev.actor.email ?? ev.actor.id ?? ""),
          target: wrapStr("audit_target", ev.target?.id ?? ""),
        }));
      return {
        section: "audit",
        events,
        hasMore: page.nextCursor !== null,
      };
    }
  }
}

async function stageConfigAsk(
  env: Env,
  user: Member,
  { onStaged }: InstanceConfigCallOpts,
  args: {
    requestId: string;
    section: string;
    operation: string;
    targetId: string | null;
    patch: ProposeInstanceChangeInput["patch"];
    diff: InstanceConfigDiff;
    connectorOp?: ConnectorOp;
    now: number;
  },
): Promise<Record<string, unknown>> {
  // Scope the SystemAsk id by actorId so one user's requestId can never
  // collide with or DoS another user's ask_ref.
  const scopedRequestId = (
    await sha256Hex(`${user.id}:${args.requestId}`)
  ).slice(0, 32);
  const row = configChangeBinding(
    user.id,
    {
      ...args,
      question: configQuestion(args.diff),
      requestId: scopedRequestId,
    },
    args.now,
  );
  const inserted = await insertSystemAsks(env, [row]).run();
  if (inserted.meta.changes) onStaged?.();
  const stored = (await systemRows(env, user.id, [row.id])).get(row.id);
  if (!inserted.meta.changes) {
    if (
      stored?.status !== "pending" ||
      stored.expiresAt <= args.now ||
      stored.payloadJson !== row.payloadJson
    ) {
      throw new ApiError(
        "conflict",
        "This requestId is already used by a different or closed confirmation.",
      );
    }
  }
  if (!stored) {
    throw new ApiError("conflict", "Could not stage confirmation card.");
  }
  return {
    status: "confirmation_required",
    systemAskId: stored.id,
    confirm: "passkey",
    expiresAt: new Date(stored.expiresAt).toISOString(),
    diff: args.diff,
    note: "This change was not applied. Confirm it in Open Artifacts with your passkey.",
  };
}

async function stageConnectorAsk(
  env: Env,
  user: Member,
  opts: InstanceConfigCallOpts,
  now: number,
  op: ConnectorOp,
): Promise<Record<string, unknown>> {
  const diff = await connectorDiff(
    env,
    user,
    op,
    opts.afterRead
      ? "Requested after reading untrusted content."
      : "Requested in your conversation.",
  );
  return stageConfigAsk(env, user, opts, {
    requestId: newId(),
    section: diff.section,
    operation: diff.operation,
    targetId: diff.targetId,
    patch: {},
    diff,
    connectorOp: op,
    now,
  });
}

/**
 * 2. manage_connectors (Tier 1/2, strictly zero secrets in schema or handoff table).
 */
export async function manageConnectors(
  env: Env,
  user: Member,
  input: ManageConnectorsInput,
  opts: InstanceConfigCallOpts = {},
): Promise<Record<string, unknown>> {
  await requireEnabled(env, opts.exec, user);
  refuseGuest(user);
  requireMcpConnect(user);
  assertNoSecretFields(input);
  const now = opts.now ?? Date.now();
  const flags = await runtimeFlags(env, user, opts.exec, { allowStale: false });
  if (!flags[AI_CONNECTORS_FLAG]) {
    throw new ApiError(
      "not_found",
      "Connectors are not enabled on this instance.",
    );
  }

  switch (input.action) {
    case "list": {
      if (!env.ASSISTANT_AGENT) {
        return { available: false, connectors: [], catalog: [] };
      }
      const [res, liveCatalog] = await Promise.all([
        assistant(env, user.id).manage({ op: "list" }),
        catalogWithAvailability(env),
      ]);
      if (res.error) throw new ApiError(res.error.code, res.error.message);
      const data = (res.data ?? {}) as {
        connectors?: Record<string, unknown>[];
      };
      return {
        available: true,
        connectors: (data.connectors ?? []).map(sanitizeConnector),
        catalog: liveCatalog.map((item) => ({
          presetId: item.presetId,
          name: item.name,
          description: wrapStr("catalog_desc", String(item.description ?? "")),
          serverUrl: item.serverUrl,
          authType: item.authType,
          available: item.available ?? true,
          ...(item.unavailableReason
            ? { unavailableReason: item.unavailableReason }
            : {}),
        })),
      };
    }
    case "start_oauth": {
      if (input.serverUrl) {
        connectorUrl(input.serverUrl, false);
      }
      if (!input.presetId && !input.connectorId && !input.serverUrl) {
        throw new ApiError(
          "bad_request",
          "Provide presetId, connectorId, or serverUrl to start OAuth.",
        );
      }
      const unavailable = await unavailablePresets(env);
      const reason = input.presetId ? unavailable[input.presetId] : undefined;
      if (reason) throw new ApiError("connector_oauth_unavailable", reason);
      if (opts.afterRead) {
        return stageConnectorAsk(env, user, opts, now, {
          action: "start_oauth",
          ...(input.presetId ? { presetId: input.presetId } : {}),
          ...(input.connectorId ? { connectorId: input.connectorId } : {}),
          ...(input.serverUrl ? { serverUrl: input.serverUrl } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.returnTo ? { returnTo: input.returnTo } : {}),
        });
      }
      if (!env.ASSISTANT_AGENT) {
        throw new ApiError(
          "ai_unavailable",
          "Connectors are currently unavailable.",
        );
      }
      const res = await assistant(env, user.id).manage({
        op: "start",
        input: {
          ...(input.presetId ? { presetId: input.presetId } : {}),
          ...(input.connectorId ? { connectorId: input.connectorId } : {}),
          ...(input.serverUrl ? { serverUrl: input.serverUrl } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.returnTo ? { returnTo: input.returnTo } : {}),
        },
        unavailable,
      });
      if (res.error) throw new ApiError(res.error.code, res.error.message);
      const flow = (res.data ?? {}) as { authorizeUrl?: string };
      return {
        status: "awaiting_browser_oauth",
        authorizeUrl: flow.authorizeUrl ?? null,
        note: "Open the authorization link in your browser to finish connecting this account.",
      };
    }
    case "stage_custom": {
      if (!input.name || !input.serverUrl || !input.authType) {
        throw new ApiError(
          "bad_request",
          "Provide name, serverUrl, and authType ('bearer', 'header' or 'none') to stage a custom connector.",
        );
      }
      if ((input.authType === "header") !== (input.headerName !== undefined)) {
        throw new ApiError(
          "bad_request",
          "Provide headerName with authType 'header' only. Never send the key itself.",
        );
      }
      if (input.headerName && isReservedHeader(input.headerName)) {
        throw new ApiError(
          "bad_request",
          "A connector cannot set that header. Use authType 'bearer' for an Authorization token, or the API key header the server documents.",
        );
      }
      // Strict SSRF validation before staging any handoff.
      const safeUrl = connectorUrl(input.serverUrl, false).href;
      const writePolicy =
        input.authType === "none"
          ? "read_only"
          : (input.writePolicy ?? "ask_to_write");
      const attachToAssistants = [
        ...new Set(input.attachToAssistants ?? [HOSTED_AI_AGENT_KEY]),
      ];
      const rawToken = randomHandoffToken();
      const tokenHash = await sha256Hex(rawToken);
      const expiresAt = now + CONNECTOR_HANDOFF_TTL_MS;

      await stmt(
        env.DB,
        `insert into connector_handoffs
           (token_hash, user_id, name, server_url, auth_type, header_name, write_policy, attach_to_assistants_json, state, expires_at, created_at)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9, ?10)`,
      )
        .bind(
          tokenHash,
          user.id,
          input.name,
          safeUrl,
          // An API key travels in its header, so the connector has no token.
          input.authType === "bearer" ? "bearer" : "none",
          input.headerName ?? null,
          writePolicy,
          JSON.stringify(attachToAssistants),
          expiresAt,
          now,
        )
        .run();

      const handoffUrl = `${appOrigin(env)}/settings/connectors?handoff=${encodeURIComponent(rawToken)}`;
      return {
        status: "browser_handoff_required",
        handoffUrl,
        expiresAt: new Date(expiresAt).toISOString(),
        name: wrapStr("connector_name", input.name),
        serverUrl: safeUrl,
        authType: input.authType,
        ...(input.headerName ? { headerName: input.headerName } : {}),
        writePolicy,
        attachToAssistants,
        note: "Open the handoff link in your browser to enter any credentials and confirm.",
      };
    }
    case "toggle": {
      if (!input.connectorId) {
        throw new ApiError("bad_request", "Provide connectorId to toggle.");
      }
      if (input.assistantKey === undefined && input.writePolicy === undefined) {
        throw new ApiError(
          "bad_request",
          "Provide assistantKey and enabled, or writePolicy.",
        );
      }
      if (input.assistantKey !== undefined && input.writePolicy !== undefined) {
        throw new ApiError(
          "bad_request",
          "Update assistant attachment and writePolicy in separate calls.",
        );
      }
      if (input.assistantKey !== undefined && input.enabled === undefined) {
        throw new ApiError(
          "bad_request",
          "Provide enabled when toggling an assistant attachment.",
        );
      }
      // Letting a connector write more is Tier 2. Narrowing it is reversible.
      if (
        opts.afterRead ||
        (input.writePolicy !== undefined &&
          WRITE_RANK[input.writePolicy] >
            WRITE_RANK[
              (await ownConnector(env, user, input.connectorId)).writePolicy
            ])
      ) {
        return stageConnectorAsk(env, user, opts, now, {
          action: "toggle",
          connectorId: input.connectorId,
          ...(input.assistantKey !== undefined
            ? { assistantKey: input.assistantKey, enabled: input.enabled }
            : {}),
          ...(input.writePolicy !== undefined
            ? { writePolicy: input.writePolicy }
            : {}),
        });
      }
      if (!env.ASSISTANT_AGENT) {
        throw new ApiError(
          "ai_unavailable",
          "Connectors are currently unavailable.",
        );
      }
      const stub = assistant(env, user.id);
      const res =
        input.assistantKey !== undefined && input.enabled !== undefined
          ? await stub.manage({
              op: "attach",
              id: input.connectorId,
              key: input.assistantKey,
              enabled: input.enabled,
            })
          : await stub.manage({
              op: "patch",
              id: input.connectorId,
              input: { writePolicy: input.writePolicy },
            });
      if (res.error) throw new ApiError(res.error.code, res.error.message);
      const connector = (res.data as { connector?: Record<string, unknown> })
        ?.connector;
      return {
        status: "applied",
        connector: connector ? sanitizeConnector(connector) : null,
      };
    }
    case "disconnect": {
      if (!input.connectorId) {
        throw new ApiError("bad_request", "Provide connectorId to disconnect.");
      }
      // Tier 2: it discards the stored sign-in, so it cannot be undone here.
      return stageConnectorAsk(env, user, opts, now, {
        action: "disconnect",
        connectorId: input.connectorId,
      });
    }
  }
}

/**
 * 3. propose_instance_change (Tier 1/2 governance).
 * - Tier 3 always forbidden.
 * - Tier 1 executes directly when untainted; escalates to passkey SystemAsk when afterRead === true.
 * - Tier 2 ALWAYS stages a passkey SystemAsk with exact before/after diff.
 */
export async function proposeInstanceChange(
  env: Env,
  user: Member,
  input: ProposeInstanceChangeInput,
  opts: InstanceConfigCallOpts = {},
): Promise<Record<string, unknown>> {
  await requireEnabled(env, opts.exec, user);
  refuseGuest(user);
  assertNoSecretFields(input);
  const now = opts.now ?? Date.now();
  const caller = callerOf(user);
  const cap = capOfCaller(caller);

  // Tier 3 hard exclusion checked first.
  const tier = classifyOperation(input.operation);
  assertCanPerformConfigOperation(user, input.operation, input.patch, cap);

  // Optional admin:config OAuth scope check for external /mcp OAuth clients on Tier 2.
  if (
    tier === 2 &&
    !opts.isBuiltinAssistant &&
    opts.oauthScopes !== undefined &&
    !opts.oauthScopes.includes(ADMIN_CONFIG_SCOPE)
  ) {
    throw new ApiError(
      "insufficient_scope",
      `External clients need the ${ADMIN_CONFIG_SCOPE} scope to propose workspace admin changes.`,
    );
  }

  const diff = await validateAndComputeDiff(
    env,
    user,
    {
      section: input.section,
      operation: input.operation,
      targetId: input.targetId ?? null,
      patch: input.patch,
      reason: input.reason,
    },
    opts.exec,
  );

  // Tier 2 ALWAYS requires SystemAsk + confirm: "passkey".
  // Tier 1 requires SystemAsk when tainted by untrusted content reads.
  if (tier === 2 || opts.afterRead === true) {
    return stageConfigAsk(env, user, opts, {
      requestId: input.requestId,
      section: input.section,
      operation: input.operation,
      targetId: input.targetId ?? null,
      patch: input.patch,
      diff,
      now,
    });
  }

  const applied = await applyInstanceConfigOperation(
    env,
    user,
    input.operation,
    input.targetId ?? null,
    input.patch,
    opts.exec,
  );
  return {
    status: "applied",
    operation: input.operation,
    diff,
    result: applied,
  };
}

/** Browser-only read of a staged zero-secret custom connector handoff. */
export async function getConnectorHandoff(
  env: Env,
  user: Member,
  rawToken: string,
  exec?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
) {
  await requireEnabled(env, exec, user);
  const parsedToken = ConnectorHandoffTokenSchema.safeParse(rawToken);
  if (!parsedToken.success) {
    throw new ApiError("not_found", "Handoff not found.");
  }
  const tokenHash = await sha256Hex(parsedToken.data);
  const row = await stmt(
    env.DB,
    "select * from connector_handoffs where token_hash = ?1 and user_id = ?2",
  )
    .bind(tokenHash, user.id)
    .first<HandoffRow>();
  if (!row) throw new ApiError("not_found", "Handoff not found.");
  if (row.state === "pending" && row.expires_at <= now) {
    await stmt(
      env.DB,
      "update connector_handoffs set state = 'expired' where token_hash = ?1 and state = 'pending'",
    )
      .bind(tokenHash)
      .run();
    throw new ApiError("preview_stale", "This handoff link has expired.");
  }
  if (row.state !== "pending") {
    throw new ApiError("conflict", "This handoff link is no longer pending.");
  }
  return {
    name: row.name,
    serverUrl: row.server_url,
    authType: row.header_name ? ("header" as const) : row.auth_type,
    ...(row.header_name ? { headerName: row.header_name } : {}),
    writePolicy: row.write_policy,
    attachToAssistants: JSON.parse(row.attach_to_assistants_json) as string[],
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/**
 * Browser-only completion of a staged custom connector handoff.
 * Checks runtime availability, re-checks SSRF, atomically consumes the one-time
 * token (CAS), and forwards human-entered secrets directly to the connector store.
 */
export async function completeConnectorHandoff(
  env: Env,
  user: Member,
  rawToken: string,
  input: ConnectorHandoffComplete,
  exec?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
) {
  await requireEnabled(env, exec, user);
  requireMcpConnect(user);
  const flags = await runtimeFlags(env, user, exec, { allowStale: false });
  if (!flags[AI_CONNECTORS_FLAG]) {
    throw new ApiError(
      "not_found",
      "Connectors are not enabled on this instance.",
    );
  }
  if (!env.ASSISTANT_AGENT) {
    throw new ApiError(
      "ai_unavailable",
      "Connectors are currently unavailable.",
    );
  }
  const parsedToken = ConnectorHandoffTokenSchema.safeParse(rawToken);
  if (!parsedToken.success) {
    throw new ApiError("not_found", "Handoff not found.");
  }
  const tokenHash = await sha256Hex(parsedToken.data);
  const row = await stmt(
    env.DB,
    "select * from connector_handoffs where token_hash = ?1 and user_id = ?2",
  )
    .bind(tokenHash, user.id)
    .first<HandoffRow>();
  if (!row) throw new ApiError("not_found", "Handoff not found.");
  if (row.expires_at <= now && row.state === "pending") {
    await stmt(
      env.DB,
      "update connector_handoffs set state = 'expired' where token_hash = ?1 and state = 'pending'",
    )
      .bind(tokenHash)
      .run();
    throw new ApiError("preview_stale", "This handoff link has expired.");
  }
  if (row.state !== "pending") {
    throw new ApiError("conflict", "This handoff link has already been used.");
  }
  // Re-validate SSRF and auth contract before consuming the token.
  const safeUrl = connectorUrl(row.server_url, false).href;
  if (row.auth_type === "bearer" && !input.bearerToken) {
    throw new ApiError(
      "validation_error",
      "Enter a bearer token to complete this connector setup.",
    );
  }
  if (row.auth_type === "none" && input.bearerToken) {
    throw new ApiError(
      "validation_error",
      "This connector does not use a bearer token.",
    );
  }
  // The card named one header. Accept that one and nothing else.
  const headers = Object.entries(input.customHeaders ?? {});
  if (
    row.header_name
      ? headers.length !== 1 ||
        headers[0]?.[0] !== row.header_name ||
        !headers[0][1].trim()
      : headers.length > 0
  ) {
    throw new ApiError(
      "validation_error",
      row.header_name
        ? "Enter the API key to complete this connector setup."
        : "This connector does not use custom headers.",
    );
  }
  // The connector store refuses these too, but only after the link is spent.
  if (headers.some(([name]) => isReservedHeader(name))) {
    throw new ApiError("validation_error", "Unsupported custom header.");
  }
  const claimed = await stmt(
    env.DB,
    `update connector_handoffs
     set state = 'completed', completed_at = ?1
     where token_hash = ?2 and user_id = ?3 and state = 'pending' and expires_at > ?1`,
  )
    .bind(now, tokenHash, user.id)
    .run();
  if (!claimed.meta.changes) {
    throw new ApiError("conflict", "This handoff link has already been used.");
  }
  const effectiveAuthType = row.header_name
    ? ("header" as const)
    : row.auth_type;
  const writePolicy =
    effectiveAuthType === "none"
      ? "read_only"
      : (input.writePolicy ?? row.write_policy);
  const attachToAssistants =
    input.attachToAssistants ??
    (JSON.parse(row.attach_to_assistants_json) as string[]);
  const res = await assistant(env, user.id).manage({
    op: "create",
    input: {
      name: row.name,
      serverUrl: safeUrl,
      authType: effectiveAuthType,
      ...(effectiveAuthType === "bearer"
        ? { bearerToken: input.bearerToken }
        : {}),
      ...(input.customHeaders ? { customHeaders: input.customHeaders } : {}),
      writePolicy,
      attachToAssistants,
    },
  });
  if (res.error) throw new ApiError(res.error.code, res.error.message);
  return res.data;
}

/** Browser-only cancellation of a pending staged custom connector handoff. */
export async function cancelConnectorHandoff(
  env: Env,
  user: Member,
  rawToken: string,
  exec?: Pick<ExecutionContext, "waitUntil">,
) {
  await requireEnabled(env, exec, user);
  const parsedToken = ConnectorHandoffTokenSchema.safeParse(rawToken);
  if (!parsedToken.success) {
    throw new ApiError("not_found", "Handoff not found.");
  }
  const tokenHash = await sha256Hex(parsedToken.data);
  const res = await stmt(
    env.DB,
    `update connector_handoffs
     set state = 'cancelled'
     where token_hash = ?1 and user_id = ?2 and state = 'pending'`,
  )
    .bind(tokenHash, user.id)
    .run();
  if (!res.meta.changes) {
    throw new ApiError("not_found", "Pending handoff not found.");
  }
  return { cancelled: true };
}

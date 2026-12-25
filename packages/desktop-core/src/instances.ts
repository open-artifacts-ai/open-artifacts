import { randomBytes } from "node:crypto";
import { z } from "zod";
import { CONNECTOR_IDS, type ConnectorId } from "./connectors.ts";
import {
  type NormalizeOriginOptions,
  normalizeInstanceOrigin,
  partitionForInstanceOrigin,
  validateCanonicalInstanceOrigin,
} from "./origins.ts";

export type InstanceConnectionStatus = "connected" | "paused" | "needs_signin";

export interface InstanceTabState {
  readonly urls: readonly string[];
  readonly activeIndex: number;
}

export interface InstanceRecord {
  readonly instanceId: string;
  readonly origin: string;
  readonly label: string;
  readonly status: InstanceConnectionStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly savedTabs?: InstanceTabState;
}

export type ConnectorInstanceGrants = Readonly<
  Partial<Record<ConnectorId, readonly string[]>>
>;

export interface InstanceRegistryState {
  readonly version: 2;
  readonly activeInstanceId: string | null;
  readonly instances: readonly InstanceRecord[];
  readonly connectorGrants: ConnectorInstanceGrants;
}

export interface LegacySingleInstanceSnapshot {
  readonly instanceOrigin: string | null;
  readonly connectedConnectorIds?: readonly string[];
  readonly label?: string;
  readonly status?: InstanceConnectionStatus;
  readonly now?: number;
}

export interface AddInstanceInput {
  readonly origin: string;
  readonly label?: string;
  readonly status?: InstanceConnectionStatus;
  readonly setActive?: boolean;
  readonly allowBareHost?: boolean;
  readonly now?: number;
  readonly instanceId?: string;
}

const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_LABEL_LEN = 64;
const MAX_SAVED_TABS = 64;
const CONNECTOR_ID_SET = new Set<string>(CONNECTOR_IDS);
const NON_RESTORABLE_TAB_PATH_RE =
  /^\/(?:auth(?:\/|$)|sign-in(?:\/|$)|login(?:\/|$)|logout(?:\/|$))/i;
const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "session_token",
  "code",
  "code_verifier",
  "state",
  "session",
]);

function filterSavedTabsForOrigin(
  savedTabs: InstanceTabState,
  origin: string,
  opts: NormalizeOriginOptions = {},
): InstanceTabState {
  const filteredUrls: string[] = [];
  let nextActiveIndex = 0;
  for (let i = 0; i < savedTabs.urls.length; i++) {
    const rawUrl = savedTabs.urls[i];
    if (!rawUrl) continue;
    let parsed: URL;
    try {
      if (normalizeInstanceOrigin(rawUrl, opts) !== origin) continue;
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (NON_RESTORABLE_TAB_PATH_RE.test(parsed.pathname)) continue;
    let hasSensitiveParam = false;
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        hasSensitiveParam = true;
        break;
      }
    }
    if (hasSensitiveParam) continue;
    if (i === savedTabs.activeIndex) {
      nextActiveIndex = filteredUrls.length;
    }
    filteredUrls.push(parsed.href);
    if (filteredUrls.length >= MAX_SAVED_TABS) break;
  }
  const activeIndex =
    filteredUrls.length === 0
      ? 0
      : Math.min(nextActiveIndex, filteredUrls.length - 1);
  return Object.freeze({
    urls: Object.freeze(filteredUrls),
    activeIndex,
  });
}

export class DuplicateInstanceOriginError extends Error {
  readonly code = "DUPLICATE_ORIGIN" as const;
  constructor(
    readonly origin: string,
    readonly existingInstanceId: string,
  ) {
    super(`Already added: ${origin}`);
    this.name = "DuplicateInstanceOriginError";
  }
}

export class InstanceNotFoundError extends Error {
  readonly code = "INSTANCE_NOT_FOUND" as const;
  constructor(readonly instanceId: string) {
    super(`Unknown instance: ${instanceId}`);
    this.name = "InstanceNotFoundError";
  }
}

export class PendingChangesError extends Error {
  readonly code = "PENDING_LOCAL_CHANGES" as const;
  constructor(
    readonly instanceId: string,
    readonly origin: string,
    readonly pendingCount: number,
    readonly action: "sign-out" | "remove",
  ) {
    const noun = pendingCount === 1 ? "pending change" : "pending changes";
    super(
      `Cannot ${action === "sign-out" ? "sign out of" : "remove"} ${origin} with ${pendingCount} ${noun}. Sync pending edits first.`,
    );
    this.name = "PendingChangesError";
  }
}

export class OAuthOriginMismatchError extends Error {
  readonly code = "OAUTH_ORIGIN_MISMATCH" as const;
  constructor(
    readonly expectedOrigin: string,
    readonly actualOrigin: string,
  ) {
    super(
      `Sign-in callback origin (${actualOrigin}) does not match target instance (${expectedOrigin})`,
    );
    this.name = "OAuthOriginMismatchError";
  }
}

export function createInstanceId(): string {
  return `inst_${randomBytes(8).toString("hex")}`;
}

export function defaultInstanceLabel(origin: string): string {
  const url = new URL(origin);
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    return url.host;
  }
  const first = url.hostname.split(".")[0] ?? url.hostname;
  return (first || url.hostname).slice(0, MAX_LABEL_LEN);
}

function normalizeLabel(raw: string | undefined, origin: string): string {
  const trimmed = raw?.trim().slice(0, MAX_LABEL_LEN) ?? "";
  return trimmed || defaultInstanceLabel(origin);
}

export function createEmptyRegistryState(): InstanceRegistryState {
  return Object.freeze({
    version: 2 as const,
    activeInstanceId: null,
    instances: Object.freeze([]),
    connectorGrants: Object.freeze({}),
  });
}

function normalizeGrants(
  raw: ConnectorInstanceGrants,
  validIds: ReadonlySet<string>,
): ConnectorInstanceGrants {
  const out: Partial<Record<ConnectorId, readonly string[]>> = {};
  for (const id of CONNECTOR_IDS) {
    const list = raw[id];
    if (!list || list.length === 0) continue;
    const deduped = [...new Set(list.filter((item) => validIds.has(item)))];
    if (deduped.length > 0) {
      out[id] = Object.freeze(deduped);
    }
  }
  return Object.freeze(out);
}

/**
 * Migrates a legacy single-instance config into the multi-instance registry (#4283).
 * Preserves existing AI app connector grants strictly for the migrated instance.
 */
export function migrateLegacySingleInstanceState(
  legacy: LegacySingleInstanceSnapshot,
  opts: NormalizeOriginOptions = {},
): InstanceRegistryState {
  if (!legacy.instanceOrigin) {
    return createEmptyRegistryState();
  }
  let origin: string;
  try {
    origin = normalizeInstanceOrigin(legacy.instanceOrigin, opts);
  } catch {
    return createEmptyRegistryState();
  }
  const now = legacy.now ?? Date.now();
  const instanceId = createInstanceId();
  const instance: InstanceRecord = Object.freeze({
    instanceId,
    origin,
    label: normalizeLabel(legacy.label, origin),
    status: legacy.status ?? "connected",
    createdAt: now,
    updatedAt: now,
  });

  const grants: Partial<Record<ConnectorId, readonly string[]>> = {};
  for (const rawId of legacy.connectedConnectorIds ?? []) {
    if (!CONNECTOR_ID_SET.has(rawId)) continue;
    grants[rawId as ConnectorId] = Object.freeze([instanceId]);
  }

  return Object.freeze({
    version: 2 as const,
    activeInstanceId: instanceId,
    instances: Object.freeze([instance]),
    connectorGrants: Object.freeze(grants),
  });
}

const InstanceTabStateSchema = z
  .object({
    urls: z.array(z.string().min(1).max(4096)).max(MAX_SAVED_TABS),
    activeIndex: z.number().int().min(0),
  })
  .strict();

const InstanceRecordSchema = z
  .object({
    instanceId: z.string().regex(OPAQUE_ID_RE),
    origin: z.string().min(1).max(2048),
    label: z.string().trim().min(1).max(MAX_LABEL_LEN),
    status: z.enum(["connected", "paused", "needs_signin"]),
    createdAt: z.number().finite().nonnegative(),
    updatedAt: z.number().finite().nonnegative(),
    savedTabs: InstanceTabStateSchema.optional(),
  })
  .strict();

const InstanceRegistryStateSchema = z
  .object({
    version: z.literal(2),
    activeInstanceId: z.string().regex(OPAQUE_ID_RE).nullable(),
    instances: z.array(InstanceRecordSchema),
    connectorGrants: z.record(
      z.string(),
      z.array(z.string().regex(OPAQUE_ID_RE)),
    ),
  })
  .strict();

/**
 * Validates and normalizes a persisted `InstanceRegistryState`, rejecting duplicate
 * canonical origins, invalid IDs, or dangling connector grants.
 */
export function validateInstanceRegistryState(
  raw: unknown,
  opts: NormalizeOriginOptions = {},
): InstanceRegistryState {
  const parsed = InstanceRegistryStateSchema.parse(raw);
  const seenIds = new Set<string>();
  const seenOrigins = new Set<string>();
  const instances: InstanceRecord[] = [];

  for (const item of parsed.instances) {
    const origin = normalizeInstanceOrigin(item.origin, opts);
    if (seenIds.has(item.instanceId)) {
      throw new Error(`Duplicate instanceId: ${item.instanceId}`);
    }
    if (seenOrigins.has(origin)) {
      throw new DuplicateInstanceOriginError(origin, item.instanceId);
    }
    seenIds.add(item.instanceId);
    seenOrigins.add(origin);

    let savedTabs: InstanceTabState | undefined;
    if (item.savedTabs) {
      savedTabs = filterSavedTabsForOrigin(item.savedTabs, origin, opts);
    }

    instances.push(
      Object.freeze({
        instanceId: item.instanceId,
        origin,
        label: normalizeLabel(item.label, origin),
        status: item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        ...(savedTabs ? { savedTabs } : {}),
      }),
    );
  }

  const activeInstanceId =
    parsed.activeInstanceId && seenIds.has(parsed.activeInstanceId)
      ? parsed.activeInstanceId
      : (instances[0]?.instanceId ?? null);

  return Object.freeze({
    version: 2 as const,
    activeInstanceId,
    instances: Object.freeze(instances),
    connectorGrants: normalizeGrants(
      parsed.connectorGrants as ConnectorInstanceGrants,
      seenIds,
    ),
  });
}

export function getInstanceById(
  state: InstanceRegistryState,
  instanceId: string,
): InstanceRecord | undefined {
  return state.instances.find((item) => item.instanceId === instanceId);
}

export function getInstanceByOrigin(
  state: InstanceRegistryState,
  origin: string,
  opts: NormalizeOriginOptions = {},
): InstanceRecord | undefined {
  let normalized: string;
  try {
    normalized = normalizeInstanceOrigin(origin, opts);
  } catch {
    return undefined;
  }
  return state.instances.find((item) => item.origin === normalized);
}

export function requireInstance(
  state: InstanceRegistryState,
  instanceId: string,
): InstanceRecord {
  const found = getInstanceById(state, instanceId);
  if (!found) throw new InstanceNotFoundError(instanceId);
  return found;
}

/**
 * Adds a new instance after strict canonical origin and duplicate validation.
 * Newly added instances NEVER inherit existing AI app connector grants (#4283).
 */
export function addInstanceToRegistry(
  state: InstanceRegistryState,
  input: AddInstanceInput,
  opts: NormalizeOriginOptions = {},
): { state: InstanceRegistryState; instance: InstanceRecord } {
  const origin = validateCanonicalInstanceOrigin(input.origin, {
    allowDevHttp: opts.allowDevHttp,
    allowBareHost: input.allowBareHost,
  });
  const duplicate = state.instances.find((item) => item.origin === origin);
  if (duplicate) {
    throw new DuplicateInstanceOriginError(origin, duplicate.instanceId);
  }

  const instanceId = input.instanceId ?? createInstanceId();
  if (!OPAQUE_ID_RE.test(instanceId)) {
    throw new Error("Invalid instanceId");
  }
  if (state.instances.some((item) => item.instanceId === instanceId)) {
    throw new Error(`Duplicate instanceId: ${instanceId}`);
  }

  const now = input.now ?? Date.now();
  const instance: InstanceRecord = Object.freeze({
    instanceId,
    origin,
    label: normalizeLabel(input.label, origin),
    status: input.status ?? "needs_signin",
    createdAt: now,
    updatedAt: now,
  });

  const nextActive =
    input.setActive === true || state.activeInstanceId === null
      ? instanceId
      : state.activeInstanceId;

  return {
    instance,
    state: Object.freeze({
      version: 2 as const,
      activeInstanceId: nextActive,
      instances: Object.freeze([...state.instances, instance]),
      connectorGrants: state.connectorGrants,
    }),
  };
}

/**
 * Switches ONLY `activeInstanceId`. Never alters AI app connector grants,
 * background sync state, or any other instance's connection status.
 */
export function switchActiveInstance(
  state: InstanceRegistryState,
  instanceId: string,
): InstanceRegistryState {
  requireInstance(state, instanceId);
  if (state.activeInstanceId === instanceId) return state;
  return Object.freeze({
    version: 2 as const,
    activeInstanceId: instanceId,
    instances: state.instances,
    connectorGrants: state.connectorGrants,
  });
}

export function updateInstanceStatus(
  state: InstanceRegistryState,
  instanceId: string,
  status: InstanceConnectionStatus,
  now: number = Date.now(),
): InstanceRegistryState {
  requireInstance(state, instanceId);
  return Object.freeze({
    version: 2 as const,
    activeInstanceId: state.activeInstanceId,
    instances: Object.freeze(
      state.instances.map((item) =>
        item.instanceId === instanceId
          ? Object.freeze({ ...item, status, updatedAt: now })
          : item,
      ),
    ),
    connectorGrants: state.connectorGrants,
  });
}

export function updateInstanceSavedTabs(
  state: InstanceRegistryState,
  instanceId: string,
  savedTabs: InstanceTabState,
  opts: NormalizeOriginOptions & { now?: number } = {},
): InstanceRegistryState {
  const target = requireInstance(state, instanceId);
  const cleanTabs = filterSavedTabsForOrigin(savedTabs, target.origin, opts);
  const now = opts.now ?? Date.now();
  return Object.freeze({
    version: 2 as const,
    activeInstanceId: state.activeInstanceId,
    instances: Object.freeze(
      state.instances.map((item) =>
        item.instanceId === instanceId
          ? Object.freeze({ ...item, savedTabs: cleanTabs, updatedAt: now })
          : item,
      ),
    ),
    connectorGrants: state.connectorGrants,
  });
}

/**
 * Signs out a single instance, pausing only its connection.
 * Refuses with `PendingChangesError` when `pendingChangesCount > 0`.
 */
export function signOutInstanceInRegistry(
  state: InstanceRegistryState,
  instanceId: string,
  pendingChangesCount: number,
  now: number = Date.now(),
): InstanceRegistryState {
  const target = requireInstance(state, instanceId);
  if (pendingChangesCount > 0) {
    throw new PendingChangesError(
      target.instanceId,
      target.origin,
      pendingChangesCount,
      "sign-out",
    );
  }
  return updateInstanceStatus(state, instanceId, "paused", now);
}

/**
 * Removes a single instance from the registry and strips its ID from all connector grants.
 * Refuses with `PendingChangesError` when `pendingChangesCount > 0`.
 * When the last instance is removed, `activeInstanceId` becomes `null`.
 */
export function removeInstanceFromRegistry(
  state: InstanceRegistryState,
  instanceId: string,
  pendingChangesCount: number,
): InstanceRegistryState {
  const target = requireInstance(state, instanceId);
  if (pendingChangesCount > 0) {
    throw new PendingChangesError(
      target.instanceId,
      target.origin,
      pendingChangesCount,
      "remove",
    );
  }
  const remaining = state.instances.filter(
    (item) => item.instanceId !== instanceId,
  );
  const validIds = new Set(remaining.map((item) => item.instanceId));
  let nextActive = state.activeInstanceId;
  if (nextActive === instanceId) {
    nextActive =
      remaining.find((item) => item.status === "connected")?.instanceId ??
      remaining[0]?.instanceId ??
      null;
  }
  return Object.freeze({
    version: 2 as const,
    activeInstanceId: nextActive,
    instances: Object.freeze(remaining),
    connectorGrants: normalizeGrants(state.connectorGrants, validIds),
  });
}

export function setConnectorInstanceGrants(
  state: InstanceRegistryState,
  connectorId: ConnectorId,
  instanceIds: readonly string[],
): InstanceRegistryState {
  if (!CONNECTOR_ID_SET.has(connectorId)) {
    throw new Error(`Unknown connectorId: ${String(connectorId)}`);
  }
  const validIds = new Set(state.instances.map((item) => item.instanceId));
  for (const id of instanceIds) {
    if (!validIds.has(id)) {
      throw new InstanceNotFoundError(id);
    }
  }
  const deduped = [...new Set(instanceIds)];
  const nextGrants: Partial<Record<ConnectorId, readonly string[]>> = {
    ...state.connectorGrants,
  };
  if (deduped.length === 0) {
    delete nextGrants[connectorId];
  } else {
    nextGrants[connectorId] = Object.freeze(deduped);
  }
  return Object.freeze({
    version: 2 as const,
    activeInstanceId: state.activeInstanceId,
    instances: state.instances,
    connectorGrants: Object.freeze(nextGrants),
  });
}

export function getConnectorInstanceGrants(
  state: InstanceRegistryState,
  connectorId: ConnectorId,
): readonly string[] {
  return state.connectorGrants[connectorId] ?? [];
}

/**
 * Checks whether an AI app connector is allowed to access a given instance.
 * Requires both an explicit grant AND an existing instance (and connected status by default).
 */
export function hasConnectorGrant(
  state: InstanceRegistryState,
  connectorId: ConnectorId,
  instanceId: string,
  opts: { requireConnected?: boolean } = {},
): boolean {
  const instance = getInstanceById(state, instanceId);
  if (!instance) return false;
  if (opts.requireConnected !== false && instance.status !== "connected") {
    return false;
  }
  const grants = state.connectorGrants[connectorId];
  return grants ? grants.includes(instanceId) : false;
}

/**
 * Returns normalized labels that appear more than once so UI can always disambiguate
 * with the full hostname (`#4283` DoR).
 */
export function listDuplicateLabels(state: InstanceRegistryState): string[] {
  const counts = new Map<string, number>();
  for (const item of state.instances) {
    const key = item.label.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([label]) => label);
}

/** Helper combining canonical origin and isolated Electron session partition name. */
export function describeInstanceIsolation(
  instance: InstanceRecord,
  opts: NormalizeOriginOptions = {},
): {
  instanceId: string;
  origin: string;
  host: string;
  partition: `persist:oa-${string}`;
} {
  return {
    instanceId: instance.instanceId,
    origin: instance.origin,
    host: new URL(instance.origin).host,
    partition: partitionForInstanceOrigin(instance.origin, opts),
  };
}

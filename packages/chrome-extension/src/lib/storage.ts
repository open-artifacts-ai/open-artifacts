import { ROOT_FOLDER_SENTINEL, STORAGE_KEYS } from "./constants.ts";
import { urlArtifactKey, validateInstanceUrl } from "./url.ts";

/**
 * Normalizes a stored default-folder sentinel (`__root__`) back to `null` for
 * direct publish API calls where `null` means Library root.
 */
export function normalizeStoredFolderId(
  raw: string | null | undefined,
): string | null {
  if (!raw || raw === ROOT_FOLDER_SENTINEL) return null;
  return raw;
}

/**
 * Maps a stored default-folder value to `saveCapture`'s `folderId` parameter:
 * - `"__root__"` -> `null` (explicit Library root, do not auto-create Captures)
 * - `null`/`undefined`/`""` -> `undefined` (unset default -> auto-resolve Captures)
 * - otherwise -> explicit folder ID
 */
export function resolveDefaultCaptureFolderId(
  raw: string | null | undefined,
): string | null | undefined {
  if (raw === ROOT_FOLDER_SENTINEL) return null;
  if (!raw) return undefined;
  return raw;
}

export interface StorageLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export type AuthKind = "oauth" | "pat";

export interface InstanceAuth {
  kind: AuthKind;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
}

export interface InstanceConfig {
  id: string;
  label: string;
  url: string;
  auth?: InstanceAuth;
}

export interface UrlArtifactRecord {
  artifactId: string;
  lastVersion: number;
  title: string;
  url: string;
  updatedAt: string;
}

export interface OAuthClientRegistration {
  clientId: string;
  redirectUri: string;
  registeredAt: string;
}

function defaultStorage(): StorageLike {
  return chrome.storage.local;
}

export function createInstanceId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function listInstances(
  storage: StorageLike = defaultStorage(),
): Promise<InstanceConfig[]> {
  const data = await storage.get(STORAGE_KEYS.instances);
  const raw = data[STORAGE_KEYS.instances];
  return Array.isArray(raw) ? (raw as InstanceConfig[]) : [];
}

export async function saveInstances(
  instances: InstanceConfig[],
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  await storage.set({ [STORAGE_KEYS.instances]: instances });
}

export async function getActiveInstanceId(
  storage: StorageLike = defaultStorage(),
): Promise<string | null> {
  const data = await storage.get(STORAGE_KEYS.activeInstanceId);
  const id = data[STORAGE_KEYS.activeInstanceId];
  return typeof id === "string" && id.length > 0 ? id : null;
}

export async function setActiveInstanceId(
  id: string | null,
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  if (id === null) {
    await storage.remove(STORAGE_KEYS.activeInstanceId);
  } else {
    await storage.set({ [STORAGE_KEYS.activeInstanceId]: id });
  }
}

export async function getActiveInstance(
  storage: StorageLike = defaultStorage(),
): Promise<InstanceConfig | null> {
  const [instances, activeId] = await Promise.all([
    listInstances(storage),
    getActiveInstanceId(storage),
  ]);
  if (instances.length === 0) return null;
  if (activeId) {
    const found = instances.find((i) => i.id === activeId);
    if (found) return found;
  }
  return instances[0] ?? null;
}

export async function upsertInstance(
  input: { id?: string; label: string; url: string; auth?: InstanceAuth },
  storage: StorageLike = defaultStorage(),
): Promise<InstanceConfig> {
  const normalizedUrl = validateInstanceUrl(input.url);
  const label = input.label.trim() || new URL(normalizedUrl).host;
  const instances = await listInstances(storage);
  const existingIdx = input.id
    ? instances.findIndex((i) => i.id === input.id)
    : instances.findIndex((i) => i.url === normalizedUrl);

  let saved: InstanceConfig;
  if (existingIdx >= 0) {
    const prev = instances[existingIdx];
    saved = {
      ...prev,
      label,
      url: normalizedUrl,
      auth: input.auth !== undefined ? input.auth : prev.auth,
    };
    instances[existingIdx] = saved;
  } else {
    saved = {
      id: input.id ?? createInstanceId(),
      label,
      url: normalizedUrl,
      auth: input.auth,
    };
    instances.push(saved);
  }

  await saveInstances(instances, storage);
  const activeId = await getActiveInstanceId(storage);
  if (!activeId) {
    await setActiveInstanceId(saved.id, storage);
  }
  return saved;
}

export async function removeInstance(
  id: string,
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  const instances = (await listInstances(storage)).filter((i) => i.id !== id);
  await saveInstances(instances, storage);
  const activeId = await getActiveInstanceId(storage);
  if (activeId === id) {
    await setActiveInstanceId(instances[0]?.id ?? null, storage);
  }
}

export async function updateInstanceAuth(
  instanceId: string,
  auth: InstanceAuth | undefined,
  storage: StorageLike = defaultStorage(),
): Promise<InstanceConfig | null> {
  const instances = await listInstances(storage);
  const idx = instances.findIndex((i) => i.id === instanceId);
  if (idx < 0) return null;
  const updated: InstanceConfig = { ...instances[idx], auth };
  instances[idx] = updated;
  await saveInstances(instances, storage);
  if (auth?.accessToken) {
    await clearLastCaptureError(storage);
  }
  return updated;
}

export async function getUrlArtifactMapping(
  instanceOrigin: string,
  pageUrl: string,
  storage: StorageLike = defaultStorage(),
): Promise<UrlArtifactRecord | null> {
  const key = urlArtifactKey(instanceOrigin, pageUrl);
  const data = await storage.get(STORAGE_KEYS.urlArtifacts);
  const map = (data[STORAGE_KEYS.urlArtifacts] ?? {}) as Record<
    string,
    UrlArtifactRecord
  >;
  return map[key] ?? null;
}

export async function setUrlArtifactMapping(
  instanceOrigin: string,
  pageUrl: string,
  record: UrlArtifactRecord,
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  const key = urlArtifactKey(instanceOrigin, pageUrl);
  const data = await storage.get(STORAGE_KEYS.urlArtifacts);
  const map = {
    ...((data[STORAGE_KEYS.urlArtifacts] ?? {}) as Record<
      string,
      UrlArtifactRecord
    >),
    [key]: record,
  };
  await storage.set({ [STORAGE_KEYS.urlArtifacts]: map });
}

export async function clearUrlArtifactMappings(
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  await storage.remove(STORAGE_KEYS.urlArtifacts);
}

export async function getLastFolderId(
  instanceOrigin: string,
  storage: StorageLike = defaultStorage(),
): Promise<string | null> {
  const origin = validateInstanceUrl(instanceOrigin);
  const data = await storage.get(STORAGE_KEYS.lastFolderByInstance);
  const map = (data[STORAGE_KEYS.lastFolderByInstance] ?? {}) as Record<
    string,
    string
  >;
  return map[origin] ?? null;
}

export async function setLastFolderId(
  instanceOrigin: string,
  folderId: string | null,
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  const origin = validateInstanceUrl(instanceOrigin);
  const data = await storage.get(STORAGE_KEYS.lastFolderByInstance);
  const map = {
    ...((data[STORAGE_KEYS.lastFolderByInstance] ?? {}) as Record<
      string,
      string
    >),
  };
  if (folderId === null || folderId === "") {
    delete map[origin];
  } else {
    map[origin] = folderId;
  }
  await storage.set({ [STORAGE_KEYS.lastFolderByInstance]: map });
}

export async function getOAuthClientRegistration(
  instanceOrigin: string,
  storage: StorageLike = defaultStorage(),
): Promise<OAuthClientRegistration | null> {
  const origin = validateInstanceUrl(instanceOrigin);
  const data = await storage.get(STORAGE_KEYS.oauthClients);
  const map = (data[STORAGE_KEYS.oauthClients] ?? {}) as Record<
    string,
    OAuthClientRegistration
  >;
  return map[origin] ?? null;
}

export async function setOAuthClientRegistration(
  instanceOrigin: string,
  reg: OAuthClientRegistration,
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  const origin = validateInstanceUrl(instanceOrigin);
  const data = await storage.get(STORAGE_KEYS.oauthClients);
  const map = {
    ...((data[STORAGE_KEYS.oauthClients] ?? {}) as Record<
      string,
      OAuthClientRegistration
    >),
    [origin]: reg,
  };
  await storage.set({ [STORAGE_KEYS.oauthClients]: map });
}

export async function getLastCaptureError(
  storage: StorageLike = defaultStorage(),
): Promise<string | null> {
  const data = await storage.get(STORAGE_KEYS.lastCaptureError);
  const raw = data[STORAGE_KEYS.lastCaptureError];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export async function setLastCaptureError(
  message: string,
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  const trimmed = message.trim();
  if (!trimmed) {
    await storage.remove(STORAGE_KEYS.lastCaptureError);
    return;
  }
  await storage.set({ [STORAGE_KEYS.lastCaptureError]: trimmed });
}

export async function clearLastCaptureError(
  storage: StorageLike = defaultStorage(),
): Promise<void> {
  await storage.remove(STORAGE_KEYS.lastCaptureError);
}

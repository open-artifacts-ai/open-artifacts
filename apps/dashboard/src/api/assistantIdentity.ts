import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  type ArtifactAgent,
  ASSISTANT_AVATAR_MAX_BYTES,
  ASSISTANT_AVATAR_TYPES,
  type AssistantAvatar,
  type AssistantAvatarMimeType,
  type AssistantHandleCheck,
  AssistantHandleCheckSchema,
  type AssistantIdentity,
  type AssistantIdentityPatch,
  AssistantIdentitySchema,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_FLAG,
  type LibraryAvailability,
  type Me,
  normalizeAssistantHandleInput,
  R,
  validateAssistantHandleFormat,
} from "@oa/shared";
import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { isEmbed } from "../embed";
import { ApiClientError, api } from "./client";
import {
  libraryAssistantQk,
  useLibraryAvailabilityQuery,
} from "./libraryAssistant";
import { qk } from "./queries";
import { useFlag, useMePassiveQuery } from "./useFlag";

export const assistantIdentityQk = {
  all: ["ai", "assistant-identity"] as const,
  identity: (userId?: string) =>
    ["ai", "assistant-identity", userId ?? ""] as const,
  handleCheck: (userId: string | undefined, handleLower: string) =>
    ["ai", "assistant-identity", "handle", userId ?? "", handleLower] as const,
};

export const DEFAULT_ASSISTANT_IDENTITY: AssistantIdentity = {
  handle: null,
  displayHandle: HOSTED_AI_AGENT_HANDLE,
  fallbackHandle: HOSTED_AI_AGENT_HANDLE,
  avatar: { kind: "default" },
  updatedAt: null,
};

const ALLOWED_AVATAR_MIME_SET = new Set<string>(ASSISTANT_AVATAR_TYPES);

export function isAllowedAvatarFileType(
  type: string,
): type is AssistantAvatarMimeType {
  return ALLOWED_AVATAR_MIME_SET.has(type);
}

/** Client-side file type & size check matching server limits (PNG/JPEG/WebP, <= 2 MB). */
export function validateAvatarFile(file: File): string | null {
  if (!isAllowedAvatarFileType(file.type)) {
    return "Choose a PNG, JPEG, or WebP image that is 2 MB or smaller.";
  }
  if (file.size === 0) {
    return "Avatar image is empty.";
  }
  if (file.size > ASSISTANT_AVATAR_MAX_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return `File is ${mb} MB. Choose a PNG, JPEG, or WebP image that is 2 MB or smaller.`;
  }
  return null;
}

/**
 * Center-crops an image file to a square tile at the given zoom factor (1..1.6).
 * Uses `createImageBitmap` + offscreen/DOM canvas when available in real browsers,
 * and falls back cleanly to the original file bytes if unavailable or if the
 * encoded result would exceed the 2 MB upload limit.
 */
export async function cropAvatarImage(
  file: File,
  zoom: number,
): Promise<{ blob: Blob; contentType: AssistantAvatarMimeType }> {
  const contentType: AssistantAvatarMimeType = isAllowedAvatarFileType(
    file.type,
  )
    ? file.type
    : "image/png";
  const clampedZoom = Math.min(
    1.6,
    Math.max(1, Number.isFinite(zoom) ? zoom : 1),
  );
  if (
    typeof document === "undefined" ||
    typeof createImageBitmap !== "function"
  ) {
    return { blob: file, contentType };
  }
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const w = bitmap.width;
      const h = bitmap.height;
      if (!w || !h) return { blob: file, contentType };
      if (clampedZoom <= 1.001 && w === h) {
        return { blob: file, contentType };
      }
      const side = Math.min(w, h) / clampedZoom;
      const sx = (w - side) / 2;
      const sy = (h - side) / 2;
      const outSide = Math.min(512, Math.max(128, Math.round(side)));
      const canvas = document.createElement("canvas");
      canvas.width = outSide;
      canvas.height = outSide;
      const ctx = canvas.getContext("2d");
      if (!ctx) return { blob: file, contentType };
      ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, outSide, outSide);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, contentType, 0.92),
      );
      if (blob && blob.size > 0 && blob.size <= ASSISTANT_AVATAR_MAX_BYTES) {
        const outType = isAllowedAvatarFileType(blob.type)
          ? blob.type
          : contentType;
        return { blob, contentType: outType };
      }
      return { blob: file, contentType };
    } finally {
      bitmap.close?.();
    }
  } catch {
    return { blob: file, contentType };
  }
}

/** True when both `agents.hosted_ai` and `ai.assistant_personalization` flags are ON. */
export function useAssistantPersonalizationOn(): boolean {
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const persOn = useFlag(AI_ASSISTANT_PERSONALIZATION_FLAG);
  return hostedAiOn && persOn;
}

let identitySessionGeneration = 0;

/** Invalidates any in-flight assistant-identity GETs on session loss (401). */
export function bumpAssistantIdentitySessionGeneration(): void {
  identitySessionGeneration += 1;
}

function isMe401(qc: QueryClient): boolean {
  const err = qc.getQueryState(qk.me)?.error;
  return err instanceof ApiClientError && err.status === 401;
}

async function fetchAssistantIdentity(
  qc: QueryClient,
  expectedUserId: string,
  signal?: AbortSignal,
): Promise<AssistantIdentity> {
  const gen = identitySessionGeneration;
  const meBefore = qc.getQueryData<Me>(qk.me);
  if (
    signal?.aborted ||
    isMe401(qc) ||
    !expectedUserId ||
    meBefore?.user.id !== expectedUserId
  ) {
    throw new DOMException("Stale assistant identity discarded", "AbortError");
  }
  const data = await api.get(
    R.assistantIdentity,
    AssistantIdentitySchema,
    signal,
  );
  const currentMe = qc.getQueryData<Me>(qk.me);
  const stillCurrent =
    !signal?.aborted &&
    !isMe401(qc) &&
    gen === identitySessionGeneration &&
    currentMe?.user.id === expectedUserId;
  if (!stillCurrent) {
    throw new DOMException("Stale assistant identity discarded", "AbortError");
  }
  return data;
}

/** Reads the caller's saved Assistant identity (zero network requests when flag is OFF or ineligible). */
export function useAssistantIdentity(active = true) {
  const qc = useQueryClient();
  const flagOn = useAssistantPersonalizationOn();
  const meQuery = useMePassiveQuery();
  const me401 =
    meQuery.error instanceof ApiClientError && meQuery.error.status === 401;
  const me = me401 ? undefined : meQuery.data;
  const userId = me?.user.id ?? "";
  const eligible =
    active &&
    flagOn &&
    !isEmbed() &&
    me?.canConnect === true &&
    me.user.role !== "guest";
  const query = useQuery({
    queryKey: assistantIdentityQk.identity(me?.user.id),
    enabled: eligible,
    retry: false,
    staleTime: 60_000,
    queryFn: ({ signal }) => fetchAssistantIdentity(qc, userId, signal),
  });
  return { eligible, query };
}

/**
 * Returns the active personalized Assistant identity for UI surfaces when
 * `ai.assistant_personalization` is ON, or `null` when the flag is OFF or the
 * viewer is ineligible (guest/embed), guaranteeing zero extra calls and exact
 * fallback to existing UI paths.
 */
export function useEffectiveAssistantIdentity(
  active = true,
): AssistantIdentity | null {
  const flagOn = useAssistantPersonalizationOn();
  const { eligible, query } = useAssistantIdentity(active);
  const libAvail = useLibraryAvailabilityQuery(active && flagOn && !query.data);
  if (!flagOn || !eligible) return null;
  if (query.data) return query.data;
  if (libAvail.query.data?.assistant) return libAvail.query.data.assistant;
  return DEFAULT_ASSISTANT_IDENTITY;
}

export type HandleCheckState =
  | { status: "idle"; message: string }
  | { status: "unchanged"; message: string }
  | { status: "checking"; message: string }
  | { status: "available"; message: string }
  | { status: "invalid"; reason: string; message: string }
  | { status: "error"; message: string };

/**
 * Debounced live availability check for a candidate Assistant handle.
 * Runs synchronous format validation first (zero network call on invalid input).
 */
export function useCheckAssistantHandle(
  rawHandle: string,
  enabled: boolean,
  savedHandle: string | null,
  debounceMs = 250,
): HandleCheckState {
  const me = useMePassiveQuery().data;
  const clean = normalizeAssistantHandleInput(rawHandle);
  const [debounced, setDebounced] = useState(clean);

  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(clean), debounceMs);
    return () => window.clearTimeout(id);
  }, [clean, debounceMs]);

  const fmt = clean ? validateAssistantHandleFormat(clean) : null;
  const isUnchangedExact =
    clean !== "" && savedHandle !== null && clean === savedHandle;
  const needsRemote =
    enabled &&
    clean !== "" &&
    !isUnchangedExact &&
    fmt?.ok === true &&
    debounced === clean;

  const q = useQuery<AssistantHandleCheck>({
    queryKey: assistantIdentityQk.handleCheck(
      me?.user.id,
      fmt?.ok ? fmt.handleLower : "",
    ),
    enabled: needsRemote,
    retry: false,
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      api.get(
        `${R.assistantIdentityHandle}?handle=${encodeURIComponent(clean)}`,
        AssistantHandleCheckSchema,
        signal,
      ),
  });

  if (!enabled) {
    return { status: "idle", message: "" };
  }
  if (!clean) {
    return {
      status: "idle",
      message: savedHandle
        ? "Leave blank to revert to @Assistant."
        : "Using default @Assistant. Enter 2 to 24 characters to customize.",
    };
  }
  if (fmt && !fmt.ok) {
    return { status: "invalid", reason: fmt.reason, message: fmt.message };
  }
  if (isUnchangedExact) {
    return {
      status: "unchanged",
      message: `@${clean} is your current handle. @Assistant continues to work as your fallback alias.`,
    };
  }
  if (debounced !== clean || q.isPending || q.isFetching) {
    return { status: "checking", message: "Checking availability…" };
  }
  if (q.isError) {
    const msg =
      q.error instanceof ApiClientError && q.error.message
        ? q.error.message
        : "Couldn't check handle availability right now. Try again in a moment.";
    return { status: "error", message: msg };
  }
  if (q.data) {
    if (q.data.available) {
      return { status: "available", message: q.data.message };
    }
    return {
      status: "invalid",
      reason: q.data.reason,
      message: q.data.message,
    };
  }
  return { status: "checking", message: "Checking availability…" };
}

function patchHostedRosterAgent(
  agent: ArtifactAgent,
  next: AssistantIdentity,
): ArtifactAgent {
  if (agent.key !== HOSTED_AI_AGENT_KEY && agent.hosted !== true) return agent;
  const { avatar: _a, animal: _an, fallbackHandle: _fb, ...rest } = agent;
  return {
    ...rest,
    name: next.handle ?? HOSTED_AI_AGENT_NAME,
    ...(next.avatar.kind !== "default" ? { avatar: next.avatar } : {}),
    ...(next.avatar.kind === "animal"
      ? { animal: { id: next.avatar.animal, color: next.avatar.color } }
      : {}),
    ...(next.handle ? { fallbackHandle: HOSTED_AI_AGENT_HANDLE } : {}),
  };
}

function syncIdentityCaches(
  qc: QueryClient,
  userId: string | undefined,
  next: AssistantIdentity,
) {
  qc.setQueryData<AssistantIdentity>(
    assistantIdentityQk.identity(userId),
    next,
  );
  qc.setQueryData<LibraryAvailability | undefined>(
    [...libraryAssistantQk, "availability", userId],
    (cur) => (cur ? { ...cur, assistant: next } : cur),
  );
  qc.setQueriesData<unknown>(
    { queryKey: ["comment-agents"] },
    (cur: unknown) =>
      Array.isArray(cur)
        ? (cur as ArtifactAgent[]).map((a) => patchHostedRosterAgent(a, next))
        : cur,
  );
}

export const ASSISTANT_IDENTITY_SYNC_CHANNEL = "oa:assistant-identity";
export const ASSISTANT_IDENTITY_SYNC_STORAGE_KEY = "oa:assistant-identity:sync";

type AssistantIdentitySyncSignal = {
  type: "assistant_identity_updated";
  userId: string;
  senderId: string;
  nonce: string;
  at: number;
};

const TAB_SENDER_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function makeSyncNonce(): string {
  return typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseSyncSignal(raw: unknown): AssistantIdentitySyncSignal | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.type !== "assistant_identity_updated" ||
    typeof obj.userId !== "string" ||
    !obj.userId ||
    typeof obj.senderId !== "string" ||
    !obj.senderId ||
    typeof obj.nonce !== "string" ||
    !obj.nonce ||
    typeof obj.at !== "number"
  ) {
    return null;
  }
  return {
    type: "assistant_identity_updated",
    userId: obj.userId,
    senderId: obj.senderId,
    nonce: obj.nonce,
    at: obj.at,
  };
}

/**
 * Broadcasts a user-scoped invalidation signal to sibling tabs ONLY after a
 * confirmed server write succeeds (never on optimistic mutation or error).
 * Carries no identity payload or PII; receiving tabs refetch authoritatively.
 */
export function broadcastAssistantIdentityUpdated(
  userId: string | undefined,
): void {
  if (!userId || isEmbed() || typeof window === "undefined") return;
  const signal: AssistantIdentitySyncSignal = {
    type: "assistant_identity_updated",
    userId,
    senderId: TAB_SENDER_ID,
    nonce: makeSyncNonce(),
    at: Date.now(),
  };
  if (typeof BroadcastChannel !== "undefined") {
    try {
      const ch = new BroadcastChannel(ASSISTANT_IDENTITY_SYNC_CHANNEL);
      ch.postMessage(signal);
      ch.close();
    } catch {
      // Fall through to storage event below.
    }
  }
  try {
    window.localStorage.setItem(
      ASSISTANT_IDENTITY_SYNC_STORAGE_KEY,
      JSON.stringify(signal),
    );
  } catch {
    // Storage unavailable (private mode / quota).
  }
}

/**
 * Subscribes a QueryClient to cross-tab assistant-identity refresh signals.
 * Strictly user-scoped: ignores signals for other users, unauthenticated/401
 * sessions, embeds, guests, or tabs where personalization flags are off.
 */
export function installAssistantIdentitySync(client: QueryClient): () => void {
  if (isEmbed() || typeof window === "undefined") return () => {};
  const seenNonces: string[] = [];
  const seenSet = new Set<string>();

  const handleRaw = (raw: unknown) => {
    const signal = parseSyncSignal(raw);
    if (!signal || signal.senderId === TAB_SENDER_ID) return;
    if (seenSet.has(signal.nonce)) return;
    seenSet.add(signal.nonce);
    seenNonces.push(signal.nonce);
    if (seenNonces.length > 32) {
      const oldest = seenNonces.shift();
      if (oldest) seenSet.delete(oldest);
    }
    if (isEmbed() || isMe401(client)) return;
    const me = client.getQueryData<Me>(qk.me);
    if (
      !me ||
      me.user.id !== signal.userId ||
      me.canConnect !== true ||
      me.user.role === "guest" ||
      me.flags?.[HOSTED_AI_FLAG] !== true ||
      me.flags?.[AI_ASSISTANT_PERSONALIZATION_FLAG] !== true
    ) {
      return;
    }
    void client.invalidateQueries({
      queryKey: assistantIdentityQk.identity(signal.userId),
    });
    void client.invalidateQueries({
      queryKey: [...libraryAssistantQk, "availability", signal.userId],
    });
    invalidateRelatedSurfaces(client);
  };

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(ASSISTANT_IDENTITY_SYNC_CHANNEL);
      channel.addEventListener("message", (event: MessageEvent) => {
        handleRaw(event.data);
      });
    } catch {
      channel = null;
    }
  }

  const onStorage = (event: StorageEvent) => {
    if (event.key !== ASSISTANT_IDENTITY_SYNC_STORAGE_KEY || !event.newValue) {
      return;
    }
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    try {
      handleRaw(JSON.parse(event.newValue));
    } catch {
      // Ignore malformed storage values.
    }
  };
  window.addEventListener("storage", onStorage);

  return () => {
    window.removeEventListener("storage", onStorage);
    try {
      channel?.close();
    } catch {
      // Ignore close errors.
    }
  };
}

function invalidateRelatedSurfaces(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: ["comment-agents"] });
  void qc.invalidateQueries({ queryKey: ["artifact"] });
  void qc.invalidateQueries({
    queryKey: ["ai", "assistant-identity", "handle"],
  });
}

function applyOptimisticPatch(
  prev: AssistantIdentity,
  patch: AssistantIdentityPatch,
): AssistantIdentity {
  if (patch.reset === true) {
    return { ...DEFAULT_ASSISTANT_IDENTITY };
  }
  const nextHandle =
    patch.handle !== undefined
      ? patch.handle === null
        ? null
        : normalizeAssistantHandleInput(patch.handle) || null
      : prev.handle;
  const nextAvatar: AssistantAvatar =
    patch.avatar !== undefined ? patch.avatar : prev.avatar;
  return {
    handle: nextHandle,
    displayHandle: nextHandle ? `@${nextHandle}` : HOSTED_AI_AGENT_HANDLE,
    fallbackHandle: HOSTED_AI_AGENT_HANDLE,
    avatar: nextAvatar,
    updatedAt: prev.updatedAt,
  };
}

function avatarsEqual(
  a: AssistantAvatar | undefined,
  b: AssistantAvatar,
): boolean {
  const left: AssistantAvatar = a ?? { kind: "default" };
  if (left.kind !== b.kind) return false;
  if (left.kind === "default") return true;
  if (left.kind === "animal" && b.kind === "animal") {
    return left.animal === b.animal && left.color === b.color;
  }
  if (left.kind === "upload" && b.kind === "upload") {
    return left.url === b.url && left.version === b.version;
  }
  return false;
}

function patchHostedRosterAvatarOnly(
  agent: ArtifactAgent,
  avatar: AssistantAvatar,
): ArtifactAgent {
  if (agent.key !== HOSTED_AI_AGENT_KEY && agent.hosted !== true) return agent;
  const { avatar: _a, animal: _an, ...rest } = agent;
  return {
    ...rest,
    ...(avatar.kind !== "default" ? { avatar } : {}),
    ...(avatar.kind === "animal"
      ? { animal: { id: avatar.animal, color: avatar.color } }
      : {}),
  };
}

function rollbackHostedRosterCaches(
  qc: QueryClient,
  rollbackEntry: (agent: ArtifactAgent) => ArtifactAgent,
) {
  qc.setQueriesData<unknown>(
    { queryKey: ["comment-agents"] },
    (cur: unknown) =>
      Array.isArray(cur)
        ? (cur as ArtifactAgent[]).map((a) =>
            a.key === HOSTED_AI_AGENT_KEY || a.hosted === true
              ? rollbackEntry(a)
              : a,
          )
        : cur,
  );
  void qc.invalidateQueries({ queryKey: ["comment-agents"] });
}

/** Optimistically updates handle, animal/default avatar, or resets to default; reconciles or rolls back cleanly. */
export function useUpdateAssistantIdentity(userId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: AssistantIdentityPatch) =>
      api.send("PATCH", R.assistantIdentity, patch, AssistantIdentitySchema),
    onMutate: async (patch) => {
      await qc.cancelQueries({
        queryKey: assistantIdentityQk.identity(userId),
      });
      const prev = qc.getQueryData<AssistantIdentity>(
        assistantIdentityQk.identity(userId),
      );
      const prevLib = qc.getQueryData<LibraryAvailability>([
        ...libraryAssistantQk,
        "availability",
        userId,
      ]);
      const base = prev ?? prevLib?.assistant ?? DEFAULT_ASSISTANT_IDENTITY;
      const optimistic = applyOptimisticPatch(base, patch);
      syncIdentityCaches(qc, userId, optimistic);
      return { prev, prevLib, base, optimistic };
    },
    onError: (_err, _patch, ctx) => {
      if (ctx?.prev !== undefined) {
        qc.setQueryData(assistantIdentityQk.identity(userId), ctx.prev);
      } else {
        qc.removeQueries({
          queryKey: assistantIdentityQk.identity(userId),
          exact: true,
        });
      }
      if (ctx?.prevLib !== undefined) {
        qc.setQueryData(
          [...libraryAssistantQk, "availability", userId],
          ctx.prevLib,
        );
      }
      const base = ctx?.base ?? DEFAULT_ASSISTANT_IDENTITY;
      const optimistic = ctx?.optimistic;
      const optimisticName = optimistic?.handle ?? HOSTED_AI_AGENT_NAME;
      rollbackHostedRosterCaches(qc, (a) =>
        optimistic &&
        a.name === optimisticName &&
        avatarsEqual(a.avatar, optimistic.avatar)
          ? patchHostedRosterAgent(a, base)
          : a,
      );
    },
    onSuccess: (next) => {
      syncIdentityCaches(qc, userId, next);
      invalidateRelatedSurfaces(qc);
      broadcastAssistantIdentityUpdated(userId);
    },
  });
}

/** Optimistically uploads a custom raster avatar (PNG/JPEG/WebP <= 2 MB) with rollback on error. */
export function useUploadAssistantAvatar(userId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { file: File; zoom?: number }) => {
      const validationErr = validateAvatarFile(input.file);
      if (validationErr) {
        throw new ApiClientError("bad_request", validationErr, 400);
      }
      const { blob, contentType } = await cropAvatarImage(
        input.file,
        input.zoom ?? 1,
      );
      const body =
        typeof blob.arrayBuffer === "function"
          ? await blob.arrayBuffer()
          : blob;
      return api.putBody(
        R.assistantIdentityAvatar,
        body,
        contentType,
        undefined,
        AssistantIdentitySchema,
      );
    },
    onMutate: async (input) => {
      await qc.cancelQueries({
        queryKey: assistantIdentityQk.identity(userId),
      });
      const prev = qc.getQueryData<AssistantIdentity>(
        assistantIdentityQk.identity(userId),
      );
      const prevLib = qc.getQueryData<LibraryAvailability>([
        ...libraryAssistantQk,
        "availability",
        userId,
      ]);
      const base = prev ?? prevLib?.assistant ?? DEFAULT_ASSISTANT_IDENTITY;
      let previewUrl = "";
      if (
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
      ) {
        try {
          previewUrl = URL.createObjectURL(input.file);
        } catch {
          previewUrl = "";
        }
      }
      if (previewUrl) {
        const nextVersion =
          base.avatar.kind === "upload" ? base.avatar.version + 1 : 1;
        syncIdentityCaches(qc, userId, {
          ...base,
          avatar: { kind: "upload", url: previewUrl, version: nextVersion },
        });
      }
      return { prev, prevLib, base, previewUrl };
    },
    onError: (_err, _input, ctx) => {
      if (ctx?.previewUrl) URL.revokeObjectURL(ctx.previewUrl);
      const idKey = assistantIdentityQk.identity(userId);
      const libKey = [...libraryAssistantQk, "availability", userId];
      const hasOptimisticBlob = (id: AssistantIdentity | undefined) =>
        Boolean(
          ctx?.previewUrl &&
            id?.avatar.kind === "upload" &&
            id.avatar.url === ctx.previewUrl,
        );

      const cur = qc.getQueryData<AssistantIdentity>(idKey);
      if (ctx?.prev === undefined) {
        // Never leave a revoked blob: URL in an originally empty cache, but
        // preserve any real server identity that arrived while PUT was in flight.
        if (!cur || hasOptimisticBlob(cur)) {
          qc.removeQueries({ queryKey: idKey, exact: true });
        }
      } else {
        if (hasOptimisticBlob(cur) && cur) {
          qc.setQueryData<AssistantIdentity>(idKey, {
            ...cur,
            avatar: ctx.base.avatar,
          });
        } else if (!cur) {
          qc.setQueryData(idKey, ctx.prev);
        }
        void qc.invalidateQueries({ queryKey: idKey });
      }

      const curLib = qc.getQueryData<LibraryAvailability>(libKey);
      if (curLib?.assistant && hasOptimisticBlob(curLib.assistant)) {
        qc.setQueryData<LibraryAvailability>(libKey, {
          ...curLib,
          assistant: {
            ...curLib.assistant,
            avatar: ctx?.base.avatar ?? DEFAULT_ASSISTANT_IDENTITY.avatar,
          },
        });
      }
      if (ctx?.prevLib !== undefined) {
        void qc.invalidateQueries({ queryKey: libKey });
      }

      const fallbackAvatar =
        ctx?.base.avatar ?? DEFAULT_ASSISTANT_IDENTITY.avatar;
      rollbackHostedRosterCaches(qc, (a) =>
        ctx?.previewUrl &&
        a.avatar?.kind === "upload" &&
        a.avatar.url === ctx.previewUrl
          ? patchHostedRosterAvatarOnly(a, fallbackAvatar)
          : a,
      );
    },
    onSuccess: (next, _input, ctx) => {
      if (ctx?.previewUrl) URL.revokeObjectURL(ctx.previewUrl);
      syncIdentityCaches(qc, userId, next);
      invalidateRelatedSurfaces(qc);
      broadcastAssistantIdentityUpdated(userId);
    },
  });
}

/** Optimistically removes an uploaded avatar (reverts to default mark), rolling back on error. */
export function useDeleteAssistantAvatar(userId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.send(
        "DELETE",
        R.assistantIdentityAvatar,
        undefined,
        AssistantIdentitySchema,
      ),
    onMutate: async () => {
      await qc.cancelQueries({
        queryKey: assistantIdentityQk.identity(userId),
      });
      const prev = qc.getQueryData<AssistantIdentity>(
        assistantIdentityQk.identity(userId),
      );
      const prevLib = qc.getQueryData<LibraryAvailability>([
        ...libraryAssistantQk,
        "availability",
        userId,
      ]);
      const base = prev ?? prevLib?.assistant ?? DEFAULT_ASSISTANT_IDENTITY;
      syncIdentityCaches(qc, userId, {
        ...base,
        avatar: { kind: "default" },
      });
      return { prev, prevLib, base };
    },
    onError: (_err, _v, ctx) => {
      const idKey = assistantIdentityQk.identity(userId);
      const libKey = [...libraryAssistantQk, "availability", userId];
      // Match by value (not reference) because TanStack Query structural
      // sharing clones objects written via setQueryData.
      const hasOptimisticDefault = (id: AssistantIdentity | undefined) =>
        Boolean(
          id &&
            id.avatar.kind === "default" &&
            id.updatedAt === ctx?.base.updatedAt,
        );

      const cur = qc.getQueryData<AssistantIdentity>(idKey);
      if (ctx?.prev === undefined) {
        if (!cur || hasOptimisticDefault(cur)) {
          qc.removeQueries({ queryKey: idKey, exact: true });
        }
      } else {
        if (hasOptimisticDefault(cur) && cur) {
          qc.setQueryData<AssistantIdentity>(idKey, {
            ...cur,
            avatar: ctx.base.avatar,
          });
        } else if (!cur) {
          qc.setQueryData(idKey, ctx.prev);
        }
        void qc.invalidateQueries({ queryKey: idKey });
      }

      const curLib = qc.getQueryData<LibraryAvailability>(libKey);
      if (curLib?.assistant && hasOptimisticDefault(curLib.assistant)) {
        qc.setQueryData<LibraryAvailability>(libKey, {
          ...curLib,
          assistant: {
            ...curLib.assistant,
            avatar: ctx?.base.avatar ?? DEFAULT_ASSISTANT_IDENTITY.avatar,
          },
        });
      }
      if (ctx?.prevLib !== undefined) {
        void qc.invalidateQueries({ queryKey: libKey });
      }

      const base = ctx?.base ?? DEFAULT_ASSISTANT_IDENTITY;
      const optimisticName = base.handle ?? HOSTED_AI_AGENT_NAME;
      rollbackHostedRosterCaches(qc, (a) =>
        a.name === optimisticName && (!a.avatar || a.avatar.kind === "default")
          ? patchHostedRosterAvatarOnly(a, base.avatar)
          : a,
      );
    },
    onSuccess: (next) => {
      syncIdentityCaches(qc, userId, next);
      invalidateRelatedSurfaces(qc);
      broadcastAssistantIdentityUpdated(userId);
    },
  });
}

/** Clean user-facing error message for assistant personalization mutations (zero vendor names/em dashes). */
export function assistantIdentityErrorCopy(
  err: unknown,
  fallback = "Couldn't save assistant identity. Try again.",
): string {
  if (err instanceof ApiClientError) {
    if (err.message) return err.message;
    if (err.status === 409) {
      return "That handle is already taken in this workspace.";
    }
    if (err.status === 413) {
      return "Choose a PNG, JPEG, or WebP image that is 2 MB or smaller.";
    }
    if (err.status === 503) {
      return "Couldn't verify workspace bus roles right now. Try again in a moment.";
    }
  }
  return fallback;
}

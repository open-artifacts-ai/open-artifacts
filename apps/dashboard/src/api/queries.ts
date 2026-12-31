import {
  type ArtifactAgent,
  type ArtifactPatch,
  type ArtifactSummary,
  ArtifactSummarySchema,
  AUDIT_WINDOW_HEADER,
  type AuditCategory,
  type AuditPage,
  AuditPageSchema,
  type AuditVia,
  type AwayRoleAction,
  BUS_MACHINES_PAUSED_HEADER,
  BUS_MACHINES_VERSIONS_HEADER,
  type BusAgents,
  BusAgentsSchema,
  type BusLinkPut,
  BusLinkSchema,
  BusLinksSchema,
  type BusMachines,
  BusMachinesSchema,
  type BusRole,
  type BusRolePut,
  BusRoleSchema,
  type BusRoles,
  type BusRolesClearedAcknowledge,
  BusRolesClearedSchema,
  BusRolesSchema,
  type CopyArtifactInput,
  commentsSettingOf,
  DocVersionResultSchema,
  type GithubAppManifestInput,
  GithubAppViewSchema,
  GithubManifestStartViewSchema,
  type GithubRepoPatch,
  type GithubRepoPut,
  type GithubRepoView,
  GithubRepoViewSchema,
  HandleAvailabilitySchema,
  isMemoryResource,
  type ListQueryInput,
  ListQuerySchema,
  type Me,
  type Member,
  type MemberInvite,
  MemberInviteResultSchema,
  type MemberPatch,
  MemberSchema,
  type MePatch,
  type NoticeId,
  type OAuthClient,
  OAuthClientSchema,
  type Onboarding,
  type OnboardingPatch,
  OnboardingSchema,
  type Page,
  PageSchema,
  type PublishInput,
  PublishResultSchema,
  R,
  type RelinkAgentBody,
  resolveDataWriters,
  SETTINGS_DIRECTORY_FLAG,
  SearchHitSchema,
  type Settings,
  type SettingsPatch,
  SettingsSchema,
  type Share,
  type ShareInput,
  ShareResultSchema,
  ShareSchema,
  StreamListSchema,
  type Token,
  TokenSchema,
  UsageSchema,
  VersionInfoSchema,
} from "@oa/shared";
import {
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { z } from "zod";
import {
  filterBusRoles,
  usePendingRoleProposals,
} from "../foryou/pendingRoleProposals";
import { toast } from "../layout/toast";
import { CHROME_EXTENSION_STATUS_KEY } from "./chromeExtension";
import { ApiClientError, api } from "./client";
import {
  DashboardMeSchema,
  DirectoryGroupSchema,
  GroupMappingSchema,
  RestrictedGroupSchema,
  type SpaceRole,
  SpaceSchema,
  type SpacesQuerySchema,
  SyncStatusSchema,
  type TransferInput,
  TransferResultSchema,
  TransferSummarySchema,
  TrashFolderSchema,
  type TrashItem,
  TrashItemSchema,
} from "./contract";
import {
  billingContext,
  DIRECTORY_SETTINGS,
  type ErrorContext,
  errorCopy,
  errorLink,
} from "./errorCopy";
import { keepLocal } from "./myOnboarding";
import { mapMatching, mapPages, useOptimisticMutation } from "./optimistic";

const failToast = (e: unknown, fallback: string) =>
  toast({
    title: e instanceof ApiClientError ? e.message : fallback,
    tone: "danger",
  });

export type SearchQuery = { q: string; cursor?: string; limit?: number };

export const qk = {
  me: ["me"] as const,
  artifacts: (q: ListQueryInput) =>
    ["artifacts", ListQuerySchema.parse(q)] as const,
  artifact: (id: string) => ["artifact", id] as const,
  versions: (id: string) => ["artifact", id, "versions"] as const,
  shares: (id: string) => ["artifact", id, "shares"] as const,
  search: (q: SearchQuery) => ["search", q] as const,
  /** Every Trash list (any space filter) starts with ["trash"]. */
  trash: (spaceId?: string) => ["trash", spaceId ?? ""] as const,
  /** Every member query: the lists below and per-member data. */
  members: ["members"] as const,
  memberList: (status?: string) => ["members", status ?? "active"] as const,
  memberTransfer: (id: string) => ["members", id, "transfer"] as const,
  tokens: ["tokens"] as const,
  /** #3998: the caller's live telemetry streams with their health. */
  streams: ["streams"] as const,
  oauthClients: ["oauth-clients"] as const,
  /** #1293: every bus query starts with ["bus"]. */
  busMachines: ["bus", "machines"] as const,
  busAgents: ["bus", "agents"] as const,
  busRoles: ["bus", "roles"] as const,
  busRolesCleared: ["bus", "roles", "cleared"] as const,
  busLinks: ["bus", "links"] as const,
  settings: ["settings"] as const,
  /** #4308: Settings > Experimental (R.settingsEarlyAccess). */
  earlyAccess: ["early-access"] as const,
  onboarding: ["onboarding"] as const,
  usage: ["usage"] as const,
  spaces: (q?: SpacesQueryInput) => ["spaces", q ?? {}] as const,
  /** Every list of a space's people (any q/group) starts with this prefix. */
  spaceMembers: (id: string) => ["spaces", id, "members"] as const,
  spaceMappings: (id: string) => ["spaces", id, "mappings"] as const,
  directory: ["directory"] as const,
  restrictedGroups: ["directory", "restricted"] as const,
  directoryGroups: (q: string) => ["directory", "groups", q] as const,
  auditAll: ["audit"] as const,
  audit: (q: AuditQueryParams) => ["audit", q] as const,
  githubApp: ["github", "app"] as const,
  githubRepos: ["github", "repos"] as const,
};

export type AuditQueryParams = {
  actor?: string;
  category?: AuditCategory;
  via?: AuditVia;
  from?: string;
  to?: string;
  target?: string;
};

export type AuditPageWithWindow = AuditPage & {
  windowDays: number | null;
};

type SpacesQueryInput = z.input<typeof SpacesQuerySchema>;

const withQuery = (path: string, q: object) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q))
    if (v !== undefined) p.set(k, String(v));
  const s = p.toString();
  return s ? `${path}?${s}` : path;
};

const ArtifactPage = PageSchema(ArtifactSummarySchema);
const SearchPage = PageSchema(SearchHitSchema);
const TrashPage = PageSchema(TrashItemSchema).extend({
  folders: z.array(TrashFolderSchema).optional(),
  nextFolderCursor: z.string().nullable().optional(),
});

export const useArtifacts = (q: ListQueryInput) =>
  useQuery({
    queryKey: qk.artifacts(q),
    queryFn: ({ signal }) =>
      api.get(withQuery(R.artifacts, q), ArtifactPage, signal),
  });
export const artifactQuery = (id: string) =>
  queryOptions({
    queryKey: qk.artifact(id),
    queryFn: ({ signal }) =>
      api.get(R.artifact(id), ArtifactSummarySchema, signal),
  });
export const useArtifact = (id: string) => useQuery(artifactQuery(id));
export const useVersions = (id: string, opts?: { enabled?: boolean }) =>
  useQuery({
    enabled: opts?.enabled ?? true,
    queryKey: qk.versions(id),
    queryFn: ({ signal }) =>
      api.get(R.versions(id), z.array(VersionInfoSchema), signal),
  });
/**
 * Timeline pages, newest first; each next page is `before` the last version seen.
 * Pages may be short (contract C2), so only an empty page ends the timeline.
 */
export const useVersionPages = (id: string) =>
  useInfiniteQuery({
    queryKey: [...qk.versions(id), "pages"] as const,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.get(R.versions(id, pageParam), z.array(VersionInfoSchema), signal),
    getNextPageParam: (last) => last[last.length - 1]?.version,
  });
/** Info for one version, however old: the first item of the page just below `v + 1`. */
export const useVersionInfo = (id: string, v: number, enabled = true) =>
  useQuery({
    enabled,
    queryKey: [...qk.versions(id), v] as const,
    queryFn: async ({ signal }) =>
      (
        await api.get(R.versions(id, v + 1), z.array(VersionInfoSchema), signal)
      ).find((x) => x.version === v) ?? null,
  });
/** `enabled` false for anyone who can't share: the server answers them 404. */
export const useShares = (id: string, enabled = true) =>
  useQuery({
    queryKey: qk.shares(id),
    queryFn: ({ signal }) =>
      // PROVISIONAL (#2590): the wide role, until packages/shared has it.
      api.get(R.shares(id), z.array(ShareSchema), signal),
    enabled,
  });
export const useSearch = (q: SearchQuery) =>
  useQuery({
    queryKey: qk.search(q),
    queryFn: ({ signal }) =>
      api.get(withQuery(R.search, q), SearchPage, signal),
    enabled: q.q.length > 0,
  });
/** Active members by default; `status` is a comma list (every install, parity 1). */
export const useMembers = (status?: string, enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.memberList(status),
    queryFn: ({ signal }) =>
      api.get(withQuery(R.members, { status }), z.array(MemberSchema), signal),
  });
export const useTokens = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.tokens,
    queryFn: ({ signal }) => api.get(R.tokens, z.array(TokenSchema), signal),
  });
/** The caller's streams (live keys) with producer health; off unless `enabled` (the streams flag). */
export const useStreams = (enabled: boolean) =>
  useQuery({
    enabled,
    queryKey: qk.streams,
    queryFn: ({ signal }) => api.get(R.streams, StreamListSchema, signal),
    refetchInterval: 15_000,
  });
// Reads and saves populate the same Library checklist cache. Neither should
// credit a private Memory note as the user's first published page.
const libraryOnboarding = withQuery(R.onboarding, { excludeMemory: true });

/** The first-run checklist's server state (GET R.onboarding), the caller's own (#2632: every member; a guest gets 403). */
export const useOnboarding = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.onboarding,
    queryFn: ({ signal }) =>
      api.get(libraryOnboarding, OnboardingSchema, signal),
  });
/**
 * PUT R.onboarding: turn on `dismissed` or `completed` (`dismissed: false` shows a hidden checklist again); the cache shows the answer.
 * #2632: `member` saves a member's own; today's server refuses that with 403,
 * which is "not saved": no error, the change stays for this session.
 */
export const useSetOnboarding = (member?: { userId: string }) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: OnboardingPatch) =>
      api.send("PUT", libraryOnboarding, patch, OnboardingSchema),
    onMutate: (patch) => {
      if (member) keepLocal(member.userId, patch);
      const before = qc.getQueryData<Onboarding>(qk.onboarding);
      if (before)
        qc.setQueryData<Onboarding>(qk.onboarding, { ...before, ...patch });
      return { before };
    },
    onError: (e, _p, ctx) => {
      if (member && e instanceof ApiClientError && e.status === 403) return;
      if (ctx?.before) qc.setQueryData(qk.onboarding, ctx.before);
      failToast(e, "Couldn't save that.");
    },
    onSuccess: (r) => qc.setQueryData(qk.onboarding, r),
  });
};
export const useOAuthClients = (
  enabled = true,
  { watchForMemory = false } = {},
) =>
  useQuery({
    enabled,
    queryKey: qk.oauthClients,
    queryFn: ({ signal }) =>
      api.get(R.oauthClients, z.array(OAuthClientSchema), signal),
    // The agent may finish OAuth in another window while setup is still open.
    refetchInterval: (q) =>
      watchForMemory &&
      q.state.status === "success" &&
      !q.state.data?.some((grant) => isMemoryResource(grant.resource))
        ? BUS_POLL_MS
        : false,
  });
export const useRevokeToken = () =>
  useInvalidating(
    (id: string) => api.send("DELETE", R.token(id), undefined),
    () => [qk.tokens, qk.streams],
    "Couldn't revoke the token.",
  );
/** PATCH a PAT's per-token GitHub repo reads opt-in (#2619). */
export const useToggleTokenGithubReads = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; githubReads: boolean }) =>
      api.send(
        "PATCH",
        R.token(v.id),
        { githubReads: v.githubReads },
        TokenSchema,
      ),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: qk.tokens });
      const prev = qc.getQueryData<Token[]>(qk.tokens);
      if (prev) {
        qc.setQueryData<Token[]>(
          qk.tokens,
          prev.map((t) =>
            t.id === v.id ? { ...t, githubReads: v.githubReads } : t,
          ),
        );
      }
      return { prev };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.tokens, ctx.prev);
      failToast(e, "Couldn't update GitHub repo reads. Try again.");
    },
    onSuccess: (t) =>
      qc.setQueryData<Token[]>(qk.tokens, (list) =>
        list?.map((x) => (x.id === t.id ? t : x)),
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.tokens }),
  });
};
/** PATCH a grant's label (null clears it); the list shows the answer. */
export const useLabelOAuthClient = () =>
  useOptimisticMutation({
    scope: "oauth-clients",
    mutationFn: (v: { grantId: string; label: string | null }) =>
      api.send(
        "PATCH",
        R.oauthClient(v.grantId),
        { label: v.label },
        OAuthClientSchema,
      ),
    edit: (edit, v) =>
      edit<OAuthClient[]>(qk.oauthClients, (list, result) =>
        list.map((c) =>
          c.grantId === v.grantId
            ? (result ?? { ...c, label: v.label ?? undefined })
            : c,
        ),
      ),
  });
/** PATCH an OAuth app grant's per-agent GitHub repo reads opt-in (#2619). */
export const useToggleOAuthClientGithubReads = () =>
  useOptimisticMutation({
    scope: "oauth-clients",
    mutationFn: (v: { grantId: string; githubReads: boolean }) =>
      api.send(
        "PATCH",
        R.oauthClient(v.grantId),
        { githubReads: v.githubReads },
        OAuthClientSchema,
      ),
    edit: (edit, v) =>
      edit<OAuthClient[]>(qk.oauthClients, (list, result) =>
        list.map((c) =>
          c.grantId === v.grantId
            ? (result ?? { ...c, githubReads: v.githubReads })
            : c,
        ),
      ),
    onError: (e) =>
      failToast(e, "Couldn't update GitHub repo reads. Try again."),
  });

export type ToggleOAuthClientEnabledInput = {
  /** Canonical app key for named groups; sent server-side so 1,001+ grant groups toggle in one constant-size request. */
  canonicalApp?: string;
  grants: readonly { grantId: string; source?: OAuthClient["source"] }[];
  enabled: boolean;
};

const grantRefKey = (ref: {
  grantId: string;
  source?: OAuthClient["source"];
}) => `${ref.source ?? "oauth"}:${ref.grantId}`;

/**
 * Atomically toggles every grant belonging to one AI app ON or OFF via
 * `PATCH /api/v1/oauth-clients`, with per-app serialization so rapid clicks or
 * Undo while OFF is in-flight never race out of order (#6135).
 */
export const useToggleOAuthClientEnabled = () => {
  const qc = useQueryClient();
  const queuesRef = useRef(
    new Map<
      string,
      {
        inFlight: boolean;
        desired: {
          canonicalApp?: string;
          grants: readonly {
            grantId: string;
            source?: OAuthClient["source"];
          }[];
          enabled: boolean;
          onError?: (e: unknown) => void;
        } | null;
        serverSnapshot: OAuthClient[] | undefined;
      }
    >(),
  );
  const [pendingCount, setPendingCount] = useState(0);

  const applyOptimistic = (
    grants: readonly { grantId: string; source?: OAuthClient["source"] }[],
    enabled: boolean,
  ) => {
    const keys = new Set(grants.map(grantRefKey));
    const optimisticDisabledAt = enabled ? undefined : new Date().toISOString();
    qc.setQueryData<OAuthClient[]>(qk.oauthClients, (prev) => {
      if (!prev) return prev;
      return prev.map((c) => {
        if (!keys.has(grantRefKey(c))) return c;
        if (enabled) {
          const { disabledAt: _dropped, ...rest } = c;
          return rest;
        }
        return { ...c, disabledAt: optimisticDisabledAt };
      });
    });
  };

  const reconcileFromServer = (updated: readonly OAuthClient[]) => {
    const byKey = new Map(updated.map((u) => [grantRefKey(u), u]));
    qc.setQueryData<OAuthClient[]>(qk.oauthClients, (list) => {
      if (!list) return list;
      return list.map((c) => byKey.get(grantRefKey(c)) ?? c);
    });
  };

  const rollbackApp = (
    grants: readonly { grantId: string; source?: OAuthClient["source"] }[],
    snapshot: readonly OAuthClient[] | undefined,
  ) => {
    if (!snapshot) return;
    const keys = new Set(grants.map(grantRefKey));
    const byKey = new Map(snapshot.map((s) => [grantRefKey(s), s]));
    qc.setQueryData<OAuthClient[]>(qk.oauthClients, (list) => {
      if (!list) return list;
      return list.map((c) => {
        const k = grantRefKey(c);
        if (!keys.has(k)) return c;
        return byKey.get(k) ?? c;
      });
    });
  };

  const drain = async (
    appKey: string,
    initial: {
      canonicalApp?: string;
      grants: readonly { grantId: string; source?: OAuthClient["source"] }[];
      enabled: boolean;
      onError?: (e: unknown) => void;
    },
  ) => {
    const q = queuesRef.current.get(appKey);
    if (!q) return;
    let current = initial;
    try {
      while (true) {
        try {
          const body = current.canonicalApp
            ? { enabled: current.enabled, appKey: current.canonicalApp }
            : {
                enabled: current.enabled,
                grants: current.grants.map((g) => ({
                  grantId: g.grantId,
                  ...(g.source ? { source: g.source } : {}),
                })),
              };
          const updated = await api.send(
            "PATCH",
            R.oauthClients,
            body,
            z.array(OAuthClientSchema),
          );
          // Advance the server-confirmed snapshot for this app.
          if (q.serverSnapshot) {
            const byKey = new Map(updated.map((u) => [grantRefKey(u), u]));
            q.serverSnapshot = q.serverSnapshot.map(
              (c) => byKey.get(grantRefKey(c)) ?? c,
            );
          }
          if (q.desired && q.desired.enabled !== current.enabled) {
            const next = q.desired;
            q.desired = null;
            current = next;
            continue;
          }
          q.desired = null;
          reconcileFromServer(updated);
          break;
        } catch (err) {
          if (q.desired) {
            const next = q.desired;
            q.desired = null;
            current = next;
            continue;
          }
          rollbackApp(current.grants, q.serverSnapshot);
          current.onError?.(err);
          break;
        }
      }
    } finally {
      q.inFlight = false;
      queuesRef.current.delete(appKey);
      setPendingCount((n) => Math.max(0, n - 1));
      if (queuesRef.current.size === 0) {
        void qc.invalidateQueries({ queryKey: qk.oauthClients });
      }
    }
  };

  const mutate = (
    v: ToggleOAuthClientEnabledInput & { appKey?: string },
    opts?: { onError?: (e: unknown) => void },
  ) => {
    const appKey =
      v.appKey ??
      v.grants
        .map((g) => g.grantId)
        .sort()
        .join("|");
    const existing = queuesRef.current.get(appKey);
    if (existing?.inFlight) {
      applyOptimistic(v.grants, v.enabled);
      existing.desired = {
        canonicalApp: v.canonicalApp,
        grants: v.grants,
        enabled: v.enabled,
        onError: opts?.onError,
      };
      return;
    }
    const snapshot = qc.getQueryData<OAuthClient[]>(qk.oauthClients);
    void qc.cancelQueries({ queryKey: qk.oauthClients });
    applyOptimistic(v.grants, v.enabled);
    queuesRef.current.set(appKey, {
      inFlight: true,
      desired: null,
      serverSnapshot: snapshot,
    });
    setPendingCount((n) => n + 1);
    void drain(appKey, {
      canonicalApp: v.canonicalApp,
      grants: v.grants,
      enabled: v.enabled,
      onError: opts?.onError,
    });
  };

  return {
    mutate,
    isPending: pendingCount > 0,
  };
};

export type RevokeOAuthClientInput =
  | string
  | { grantId: string; source?: OAuthClient["source"] };

export const REVOKE_OAUTH_CLIENT_MUTATION_KEY = [
  "oauth-clients",
  "revoke",
] as const;

export const useIsRevokingOAuthClient = () =>
  useIsMutating({ mutationKey: REVOKE_OAUTH_CLIENT_MUTATION_KEY }) > 0;

export const useRevokeOAuthClient = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: REVOKE_OAUTH_CLIENT_MUTATION_KEY,
    mutationFn: (input: RevokeOAuthClientInput) => {
      const grantId = typeof input === "string" ? input : input.grantId;
      const source = typeof input === "string" ? undefined : input.source;
      const path =
        source === "gateway"
          ? `${R.oauthClient(grantId)}?source=gateway`
          : R.oauthClient(grantId);
      return api.send("DELETE", path, undefined);
    },
    onMutate: async (input) => {
      const grantId = typeof input === "string" ? input : input.grantId;
      const source = typeof input === "string" ? undefined : input.source;
      await qc.cancelQueries({ queryKey: qk.oauthClients });
      const prev = qc.getQueryData<OAuthClient[]>(qk.oauthClients);
      if (prev) {
        qc.setQueryData<OAuthClient[]>(
          qk.oauthClients,
          prev.filter(
            (c) =>
              !(
                c.grantId === grantId &&
                (source === undefined ||
                  (c.source ?? "oauth") === (source ?? "oauth"))
              ),
          ),
        );
      }
      return { prev };
    },
    onError: (e, _input, ctx) => {
      if (ctx?.prev !== undefined) {
        qc.setQueryData(qk.oauthClients, ctx.prev);
      }
      failureToast(qc, "Couldn't revoke the app.", e);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.oauthClients });
      void qc.invalidateQueries({ queryKey: CHROME_EXTENSION_STATUS_KEY });
    },
  });
};

// --- GitHub integration (#2619, self-hosted owner/admin) ---

const splitRepo = (repo: string): [string, string] => {
  const i = repo.indexOf("/");
  return [repo.slice(0, i), repo.slice(i + 1)];
};

export const useGithubApp = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.githubApp,
    queryFn: ({ signal }) => api.get(R.githubApp, GithubAppViewSchema, signal),
  });

export const useGithubRepos = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.githubRepos,
    queryFn: ({ signal }) =>
      api.get(R.githubRepos, z.array(GithubRepoViewSchema), signal),
  });

export const useStartGithubManifest = () =>
  useMutation({
    mutationFn: (input: GithubAppManifestInput) =>
      api.send(
        "POST",
        R.githubAppManifest,
        input,
        GithubManifestStartViewSchema,
      ),
  });

export const useVerifyGithubApp = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.send("POST", R.githubAppVerify, undefined, GithubAppViewSchema),
    onSuccess: (app) => {
      qc.setQueryData(qk.githubApp, app);
      void qc.invalidateQueries({ queryKey: qk.githubRepos });
    },
  });
};

export const useDisconnectGithubApp = () =>
  useInvalidating(
    () => api.send("DELETE", R.githubApp, undefined),
    () => [qk.githubApp, qk.githubRepos],
    "Couldn't disconnect the GitHub App.",
  );

export const useSaveGithubRepo = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: GithubRepoPut) =>
      api.send("PUT", R.githubRepos, input, GithubRepoViewSchema),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.githubRepos });
      void qc.invalidateQueries({ queryKey: qk.githubApp });
    },
  });
};

export const usePatchGithubRepo = () =>
  useOptimisticMutation({
    scope: "github-repos",
    mutationFn: (v: { repo: string; patch: GithubRepoPatch }) => {
      const [owner, name] = splitRepo(v.repo);
      return api.send(
        "PATCH",
        R.githubRepo(owner, name),
        v.patch,
        GithubRepoViewSchema,
      );
    },
    edit: (edit, v) =>
      edit<GithubRepoView[]>(qk.githubRepos, (list, result) =>
        list.map((repo) =>
          repo.repo === v.repo ? (result ?? { ...repo, ...v.patch }) : repo,
        ),
      ),
    onError: (e) => failToast(e, "Couldn't save the repository. Try again."),
  });

export const useSetGithubRepoAccess = () =>
  useOptimisticMutation({
    scope: "github-repos",
    mutationFn: (v: { repo: string; userIds: string[] }) => {
      const [owner, name] = splitRepo(v.repo);
      return api.send(
        "PUT",
        R.githubRepoAccess(owner, name),
        { userIds: v.userIds },
        GithubRepoViewSchema,
      );
    },
    edit: (edit, v) =>
      edit<GithubRepoView[]>(qk.githubRepos, (list, result) =>
        list.map((repo) =>
          repo.repo === v.repo
            ? (result ?? { ...repo, allowedUserIds: v.userIds })
            : repo,
        ),
      ),
    onError: (e) => failToast(e, "Couldn't save the repository. Try again."),
  });

export const useDeleteGithubRepo = () =>
  useInvalidating(
    (repo: string) => {
      const [owner, name] = splitRepo(repo);
      return api.send("DELETE", R.githubRepo(owner, name), undefined);
    },
    () => [qk.githubRepos, qk.githubApp],
    "Couldn't remove the repository.",
  );
/** #1293: how often the bus lists refresh while the page is visible (Backend: poll, no socket in v1). */
export const BUS_POLL_MS = 10_000;
/** The caller's bus machines (GET R.busMachines); polled while visible. */
export const useBusMachines = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.busMachines,
    // #2552: ask for the owner's pause state; a build without this header gets
    // the plain `{ machines }` answer it can parse.
    queryFn: ({ signal }) =>
      api.get(R.busMachines, BusMachinesSchema, signal, {
        headers: {
          [BUS_MACHINES_PAUSED_HEADER]: "1",
          [BUS_MACHINES_VERSIONS_HEADER]: "1",
        },
      }),
    refetchInterval: BUS_POLL_MS,
  });
/**
 * #2552: the owner's pause switch (PUT R.busUpdatesPaused, 204). Optimistic:
 * the cached machines read shows the new value at once; a failure restores it
 * and toasts, and the read reloads either way.
 */
export const useSetBusUpdatesPaused = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (paused: boolean) =>
      api.send("PUT", R.busUpdatesPaused, { paused }),
    onMutate: async (paused: boolean) => {
      await qc.cancelQueries({ queryKey: qk.busMachines });
      const prev = qc.getQueryData<BusMachines>(qk.busMachines);
      if (prev)
        qc.setQueryData(qk.busMachines, { ...prev, updatesPaused: paused });
      return { prev };
    },
    onError: (e, _paused, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.busMachines, ctx.prev);
      failToast(e, "Couldn't change updates. Try again.");
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.busMachines }),
  });
};
/**
 * Revoke a machine: 204, idempotent; its agents leave, so both lists reload,
 * failed or not (a 500 can mean revoked but its connection didn't close).
 * The page shows the outcome.
 */
export const useRevokeBusMachine = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.send("DELETE", R.busMachine(id), undefined),
    onSettled: () =>
      Promise.all(
        [qk.busMachines, qk.busAgents].map((queryKey) =>
          qc.invalidateQueries({ queryKey }),
        ),
      ),
  });
};
/** The caller's open agents (GET R.busAgents, canConnect only); polled while visible. */
export const useBusAgents = (enabled = true, consolidated = false) =>
  useQuery({
    enabled,
    queryKey: consolidated ? [...qk.busAgents, "consolidated"] : qk.busAgents,
    queryFn: ({ signal }) =>
      api.get(
        consolidated ? `${R.busAgents}?consolidated=1` : R.busAgents,
        BusAgentsSchema,
        signal,
      ),
    refetchInterval: BUS_POLL_MS,
  });
/** The caller's role addresses and the newest proposals (GET R.busRoles); polled while visible. */
export const useBusRoles = (enabled = true) => {
  const pending = usePendingRoleProposals();
  const select = useCallback(
    (data: BusRoles) => filterBusRoles(data, pending),
    [pending],
  );
  return useQuery({
    enabled,
    queryKey: qk.busRoles,
    queryFn: ({ signal }) => api.get(R.busRoles, BusRolesSchema, signal),
    select,
    refetchInterval: BUS_POLL_MS,
  });
};
/** The roles the #3933 migration cleared from session names (GET R.busRolesCleared); polled while visible. */
export const useBusRolesCleared = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.busRolesCleared,
    queryFn: ({ signal }) =>
      api.get(R.busRolesCleared, BusRolesClearedSchema, signal),
    refetchInterval: BUS_POLL_MS,
  });
/** Restore one cleared role (POST R.busRoleCleared(id)). */
export const useRestoreClearedRole = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.send(
        "POST",
        R.busRoleCleared(id),
        undefined,
        z.object({ role: BusRoleSchema }),
      ),
    onSettled: () =>
      Promise.all(
        [qk.busRolesCleared, qk.busRoles, qk.busAgents].map((queryKey) =>
          qc.invalidateQueries({ queryKey }),
        ),
      ),
  });
};
/** Dismiss one cleared role (DELETE R.busRoleCleared(id)). */
export const useDismissClearedRole = () =>
  useInvalidating(
    (id: string) => api.send("DELETE", R.busRoleCleared(id), undefined),
    () => [qk.busRolesCleared],
    "Couldn't dismiss the cleared role.",
  );
/** Dismiss or restore the one-time cleared-roles notice (POST R.busRolesClearedAcknowledge). */
export const useAcknowledgeClearedRoles = () =>
  useInvalidating(
    (acknowledged: BusRolesClearedAcknowledge["acknowledged"]) =>
      api.send("POST", R.busRolesClearedAcknowledge, { acknowledged }),
    () => [qk.busRolesCleared],
    "Couldn't update the cleared roles.",
  );
/** Strip holder and away metadata when vacating a role so cached state matches server roleDto. */
function vacateBusRole(r: BusRole, freedAt: string, setAt?: string): BusRole {
  const {
    awayHolder: _ah,
    awaySince: _as,
    awayKind: _ak,
    awayMachine: _am,
    machineLabel: _ml,
    product: _p,
    kind: _k,
    holderLinked: _hl,
    privateSessionName: _ps,
    sessionName: _sn,
    ...rest
  } = r;
  return {
    ...rest,
    agentId: null,
    holderName: null,
    vacant: true,
    lastHolderName: r.holderName ?? r.lastHolderName,
    freedAt,
    ...(setAt ? { setAt } : {}),
  };
}

/** Set, re-point or vacate a role (PUT R.busRoles). Optimistic with rollback; refusals (409) are the dialog's to show. */
export const usePutBusRole = () => {
  const qc = useQueryClient();
  const sameRole = (r: BusRole, ns: string, name: string) =>
    r.namespace === ns && r.name.toLowerCase() === name.trim().toLowerCase();
  return useMutation({
    scope: { id: "bus-roles" },
    mutationFn: (v: BusRolePut) =>
      api.send("PUT", R.busRoles, v, z.object({ role: BusRoleSchema })),
    onMutate: async (v: BusRolePut) => {
      await qc.cancelQueries({ queryKey: qk.busRoles });
      const prev = qc.getQueryData<BusRoles>(qk.busRoles);
      let optimisticId: string | undefined;
      if (prev) {
        const agentsData =
          qc.getQueryData<BusAgents>([...qk.busAgents, "consolidated"]) ??
          qc.getQueryData<BusAgents>(qk.busAgents);
        const target =
          v.agentId !== null
            ? agentsData?.agents.find((a) => a.id === v.agentId)
            : undefined;
        const now = new Date().toISOString();
        let matched = false;
        const nextRoles = prev.roles.map((r) => {
          if (sameRole(r, v.namespace, v.name)) {
            matched = true;
            if (v.agentId === null) return vacateBusRole(r, now, now);
            if (target !== undefined) {
              const {
                awayHolder: _ah,
                awaySince: _as,
                awayKind: _ak,
                awayMachine: _am,
                machineLabel: _ml,
                product: _p,
                kind: _k,
                holderLinked: _hl,
                privateSessionName: _ps,
                sessionName: _sn,
                ...rest
              } = r;
              return {
                ...rest,
                agentId: v.agentId,
                holderName: target.name,
                ...(target.sessionName
                  ? { sessionName: target.sessionName }
                  : {}),
                ...(target.machineLabel
                  ? { machineLabel: target.machineLabel }
                  : {}),
                ...(target.product ? { product: target.product } : {}),
                ...(target.kind ? { kind: target.kind } : {}),
                ...(target.linked !== undefined
                  ? { holderLinked: target.linked }
                  : {}),
                ...(target.privateSessionName
                  ? { privateSessionName: true as const }
                  : {}),
                vacant: false,
                freedAt: null,
                setAt: now,
              };
            }
            const {
              awayHolder: _ah,
              awaySince: _as,
              awayKind: _ak,
              awayMachine: _am,
              ...rest
            } = r;
            return {
              ...rest,
              agentId: v.agentId,
              vacant: false,
              freedAt: null,
              setAt: now,
            };
          }
          if (
            v.replace &&
            v.agentId !== null &&
            r.agentId === v.agentId &&
            !r.autoName
          ) {
            return vacateBusRole(r, now);
          }
          return r;
        });
        if (!matched) {
          optimisticId = `optimistic:${v.namespace}:${v.name.trim().toLowerCase()}`;
          nextRoles.push({
            id: optimisticId,
            namespace: v.namespace,
            name: v.name.trim(),
            agentId: v.agentId,
            holderName: target?.name ?? null,
            ...(target?.sessionName ? { sessionName: target.sessionName } : {}),
            ...(target?.machineLabel
              ? { machineLabel: target.machineLabel }
              : {}),
            ...(target?.product ? { product: target.product } : {}),
            ...(target?.kind ? { kind: target.kind } : {}),
            ...(target?.linked !== undefined
              ? { holderLinked: target.linked }
              : {}),
            ...(target?.privateSessionName
              ? { privateSessionName: true as const }
              : {}),
            vacant: v.agentId === null,
            lastHolderName: null,
            freedAt: null,
            setAt: now,
          });
        }
        qc.setQueryData<BusRoles>(qk.busRoles, { ...prev, roles: nextRoles });
      }
      return { prev, optimisticId };
    },
    onSuccess: (res, v, ctx) => {
      const updated = res.role;
      qc.setQueryData<BusRoles>(qk.busRoles, (cur) => {
        if (!cur) return cur;
        let replaced = false;
        const nextRoles = cur.roles
          .filter(
            (r) =>
              !(ctx?.optimisticId && r.id === ctx.optimisticId) &&
              !(
                r.id.startsWith("optimistic:") &&
                sameRole(r, updated.namespace, updated.name)
              ),
          )
          .map((r) => {
            if (
              r.id === updated.id ||
              sameRole(r, updated.namespace, updated.name)
            ) {
              replaced = true;
              return updated;
            }
            if (
              v.replace &&
              v.agentId !== null &&
              r.agentId === v.agentId &&
              !r.autoName
            ) {
              return vacateBusRole(r, new Date().toISOString());
            }
            return r;
          });
        if (!replaced) nextRoles.push(updated);
        return { ...cur, roles: nextRoles };
      });
    },
    onError: (_e, _v, ctx) => {
      if (!ctx?.prev) return;
      const prevRoles = ctx.prev.roles;
      const prev = ctx.prev;
      qc.setQueryData<BusRoles>(qk.busRoles, (cur) =>
        cur ? { ...cur, roles: prevRoles } : prev,
      );
    },
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: qk.busRoles }),
        qc.invalidateQueries({ queryKey: qk.busAgents }),
      ]),
  });
};
export const useAwayRoleAction = () =>
  useInvalidating(
    (action: AwayRoleAction) => api.send("POST", R.busRoles, action),
    () => [qk.busRoles, qk.busAgents],
    "Couldn’t update the held name.",
  );

/** Remove a role (DELETE R.busRole(id), idempotent). */
export const useDeleteBusRole = () =>
  useInvalidating(
    (id: string) => api.send("DELETE", R.busRole(id), undefined),
    () => [qk.busRoles, qk.busAgents],
    "Couldn't remove the role.",
  );
/** #1567: the member's namespace links (GET R.busLinks); polled while visible. */
export const useBusLinks = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.busLinks,
    queryFn: ({ signal }) => api.get(R.busLinks, BusLinksSchema, signal),
    refetchInterval: BUS_POLL_MS,
  });
/** Link two namespaces (PUT R.busLinks, idempotent). Refusals (409) are the dialog's to show. */
export const usePutBusLink = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: BusLinkPut) =>
      api.send("PUT", R.busLinks, v, z.object({ link: BusLinkSchema })),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.busLinks }),
  });
};
/** Remove a link (DELETE R.busLink(id), idempotent). */
export const useDeleteBusLink = () =>
  useInvalidating(
    (id: string) => api.send("DELETE", R.busLink(id), undefined),
    () => [qk.busLinks],
    "Couldn't remove the link.",
  );
export const useSettings = () =>
  useQuery({
    queryKey: qk.settings,
    queryFn: ({ signal }) => api.get(R.settings, SettingsSchema, signal),
  });
/** Keeps only the metrics this build knows, so one new server metric never blanks the page. */
const LenientUsageSchema = z.preprocess((raw) => {
  if (typeof raw !== "object" || raw === null) return raw;
  const { metrics } = raw as { metrics?: unknown };
  if (!Array.isArray(metrics)) return raw;
  const known = UsageSchema.shape.metrics.element;
  return {
    ...raw,
    metrics: metrics.filter((m) => known.safeParse(m).success),
  };
}, UsageSchema);
export const useUsage = (
  opts: { enabled?: boolean; staleTime?: number } = {},
) =>
  useQuery({
    queryKey: qk.usage,
    queryFn: ({ signal }) => api.get(R.usage, LenientUsageSchema, signal),
    ...opts,
  });

/** Where the error shows and who hit it, for `errorCopy` and `errorLink`. */
const errorContext = (qc: QueryClient): ErrorContext => {
  const me = qc.getQueryData<Me>(qk.me);
  return {
    capped: me?.auth?.cap != null,
    cap: me?.auth?.cap ?? null,
    ...billingContext(me),
    onDirectoryPage: location.pathname.startsWith(DIRECTORY_SETTINGS),
    directoryHidden: me?.flags[SETTINGS_DIRECTORY_FLAG] !== true,
  };
};

/** A failure toast: `title`, Design's copy for `e`, and its link if any. */
const failureToast = (
  qc: QueryClient,
  title: string,
  e: unknown,
  fallback = "",
) => {
  const ctx = errorContext(qc);
  const description = errorCopy(e, fallback, ctx);
  const link = errorLink(e, ctx);
  toast({
    title,
    ...(description ? { description } : {}),
    tone: "danger",
    // Hooks sit outside the router, so the link is a page load.
    ...(link
      ? {
          action: {
            label: link.label,
            onClick: () => location.assign(link.to),
          },
        }
      : {}),
  });
};

/**
 * Run `fn` then invalidate every key `keys()` returns. `inline` picks the
 * failures the page shows itself (no toast for those).
 */
const useInvalidating = <V, T>(
  fn: (v: V) => Promise<T>,
  keys: () => (readonly unknown[])[],
  failure?: string,
  inline?: (e: ApiClientError) => boolean,
  /** A success toast, shown at once: the component may be gone by the refetch. */
  success?: string,
) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    // Here, not at the call site: the row (and its component) may be gone by now.
    onError: (e: unknown) => {
      // A 409 conflict means what we read is stale: reload it.
      if (e instanceof ApiClientError && e.code === "conflict")
        void Promise.all(
          keys().map((queryKey) => qc.invalidateQueries({ queryKey })),
        );
      if (!failure) return;
      if (e instanceof ApiClientError && inline?.(e)) return;
      failureToast(qc, failure, e);
    },
    onSuccess: () => {
      if (success) toast({ title: success, tone: "success" });
      return Promise.all(
        keys().map((queryKey) => qc.invalidateQueries({ queryKey })),
      );
    },
  });
};

const artifactKeys = (id: string) => () => [qk.artifact(id), ["artifacts"]];

export const usePublishVersion = (id: string) =>
  useInvalidating(
    (input: PublishInput) =>
      api.send("POST", R.versions(id), input, PublishResultSchema),
    () => [...artifactKeys(id)(), qk.versions(id)],
  );
export const useRestoreVersion = (id: string) =>
  useInvalidating(
    (v: number) =>
      api.send("POST", R.restoreVersion(id, v), undefined, PublishResultSchema),
    () => [...artifactKeys(id)(), qk.versions(id)],
  );
/**
 * #1100 (#2496): a doc's "Save version" (a named version of what
 * its room holds now). The room also broadcasts a saved frame.
 */
export const useDocSaveVersion = (id: string) =>
  useInvalidating(
    (name: string | undefined) =>
      api.send(
        "POST",
        R.docSaveVersion(id),
        name ? { name } : {},
        DocVersionResultSchema,
      ),
    () => [...artifactKeys(id)(), qk.versions(id)],
  );
/**
 * #1100 (#2140): restore a doc version through its room,
 * which saves unsaved edits first and applies the restore live for everyone.
 */
export const useDocRestore = (id: string) =>
  useInvalidating(
    (v: number) =>
      api.send("POST", R.docRestore(id, v), undefined, DocVersionResultSchema),
    () => [...artifactKeys(id)(), qk.versions(id)],
  );
function patchSummary(
  old: ArtifactSummary,
  patch: ArtifactPatch,
): ArtifactSummary {
  const { comments, capabilities, ...fields } = patch;
  const writers =
    resolveDataWriters(patch, patch.visibility ?? old.visibility) ??
    old.dataWriters;
  return {
    ...old,
    ...fields,
    ...commentsSettingOf(comments),
    capabilities: capabilities
      ? { ...old.capabilities, ...capabilities }
      : old.capabilities,
    dataWriters: writers,
    allowAnonymousWrites: writers === "viewers",
  };
}

export const usePatchArtifact = (id: string) => {
  const qc = useQueryClient();
  return useOptimisticMutation({
    scope: `artifact:${id}`,
    mutationFn: (patch: ArtifactPatch) =>
      api.send("PATCH", R.artifact(id), patch, ArtifactSummarySchema),
    edit: (edit, patch) => {
      // PATCH omits GET-only fields such as the publishing agent.
      const apply = (row: ArtifactSummary, result?: ArtifactSummary) =>
        result
          ? {
              ...row,
              ...result,
              ...(patch.attachmentOnly === false && {
                attachmentOnly: result.attachmentOnly ?? false,
              }),
            }
          : patchSummary(row, patch);
      edit<ArtifactSummary>(qk.artifact(id), apply);
      type List = Page<ArtifactSummary>;
      for (const key of [["artifacts"], ["folders", "children"]]) {
        edit<List | { pages: List[] }>(
          key,
          (data, result) =>
            mapPages<List>(data, (page) => {
              const items = mapMatching(
                page.items,
                (row) => row.id === id,
                (row) => apply(row, result),
              );
              return items === page.items ? page : { ...page, items };
            }),
          true,
        );
      }
    },
    onError: (e) => {
      if (
        e instanceof ApiClientError &&
        e.code === "conflict" &&
        qc.isMutating({ mutationKey: [`artifact:${id}`] }) === 1
      )
        void qc.invalidateQueries({ queryKey: qk.artifact(id), exact: true });
    },
    onSuccess: (_, patch) => {
      // Promotion can add the page to a previously empty list.
      if (patch.attachmentOnly === false || patch.archived !== undefined) {
        void qc.invalidateQueries({ queryKey: ["artifacts"] });
        void qc.invalidateQueries({ queryKey: ["folders", "children"] });
      }
    },
  });
};
/** The caller navigates away, then drops `qk.artifact(id)` once its observers unmount. */
export const useDeleteArtifact = (id: string) =>
  useInvalidating(
    () => api.send("DELETE", R.artifact(id), undefined),
    () => [["artifacts"], ["folders", "children"]],
  );
/** #3461: make a copy of a page as v1 in the chosen space. */
export const useCopyArtifact = (id: string) =>
  useInvalidating(
    (input: CopyArtifactInput) =>
      api.send("POST", R.copyArtifact(id), input, ArtifactSummarySchema),
    () => [["artifacts"]],
  );
export const usePutShare = (id: string) =>
  useOptimisticMutation({
    scope: `shares:${id}`,
    mutationFn: (input: ShareInput) =>
      api.send("PUT", R.shares(id), input, ShareResultSchema),
    edit: (edit, input) =>
      edit<Share[]>(qk.shares(id), (rows, result) => {
        const matches = (share: Share) =>
          share.email.toLowerCase() === input.email.toLowerCase();
        // Never synthesize a recipient or delivery status for a new invitation.
        if (!rows.some(matches)) return result ? [...rows, result] : rows;
        return rows.map((share) =>
          matches(share)
            ? { ...share, ...(result ?? { role: input.role ?? "editor" }) }
            : share,
        );
      }),
  });
export const useDeleteShare = (id: string) =>
  useOptimisticMutation({
    scope: `shares:${id}`,
    mutationFn: (email: string) =>
      api.send("DELETE", R.share(id, email), undefined),
    edit: (edit, email) =>
      edit<Share[]>(qk.shares(id), (rows) =>
        rows.filter((s) => s.email !== email),
      ),
  });

export const useInviteMember = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MemberInvite) =>
      api.send("POST", R.members, input, MemberInviteResultSchema),
    // An invite can start the Team trial: Me carries the billing the
    // checklist's trial line and the invite dialog's trial notice read.
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: qk.members }),
        qc.invalidateQueries({ queryKey: qk.me }),
      ]),
    // No toast: the invite dialog says why beside each refused address.
  });
};

/** Optimistic: `mutate` shows the new value at once; a failure restores the cached list. */
const useOptimisticMembers = <V>(
  fn: (v: V) => Promise<unknown>,
  apply: (list: Member[], v: V) => Member[],
  failure: string,
  /** A 403 owner_only: the caller says so on the row (no toast). */
  onOwnerOnly?: (v: V) => void,
  /** A free instance's plan_limit / plan_required: the caller says so on the row, with this copy. */
  onPlan?: (v: V, copy: string) => void,
) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onMutate: async (v: V) => {
      await qc.cancelQueries({ queryKey: qk.members });
      // Every cached list (one per status filter), not per-member data.
      const prev = qc.getQueriesData<Member[]>({
        queryKey: qk.members,
        predicate: (q) => Array.isArray(q.state.data),
      });
      for (const [key, list] of prev)
        if (list) qc.setQueryData(key, apply(list, v));
      return { prev };
    },
    // Here, not at the call site: the row (and its component) may be gone by now.
    onError: (e, v, ctx) => {
      for (const [key, list] of ctx?.prev ?? []) qc.setQueryData(key, list);
      if (e instanceof ApiClientError && e.code === "owner_only") {
        // Your role changed under the page: refetch it, and say so on the row.
        void qc.invalidateQueries({ queryKey: qk.me });
        if (onOwnerOnly) return onOwnerOnly(v);
      }
      if (
        onPlan &&
        e instanceof ApiClientError &&
        (e.code === "plan_limit" || e.code === "plan_required")
      )
        return onPlan(v, errorCopy(e, failure, errorContext(qc)));
      failToast(e, failure);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.members }),
  });
};
export const usePatchMember = (
  onOwnerOnly?: (id: string) => void,
  onPlan?: (id: string, copy: string) => void,
) =>
  useOptimisticMembers(
    (v: { id: string } & MemberPatch) =>
      api.send("PATCH", R.member(v.id), { role: v.role }, MemberSchema),
    (list, v) => list.map((m) => (m.id === v.id ? { ...m, role: v.role } : m)),
    "Couldn't change the role.",
    onOwnerOnly && ((v) => onOwnerOnly(v.id)),
    onPlan && ((v, copy) => onPlan(v.id, copy)),
  );
export const useRemoveMember = (onOwnerOnly?: (id: string) => void) =>
  useOptimisticMembers(
    (id: string) => api.send("DELETE", R.member(id), undefined),
    (list, id) => list.filter((m) => m.id !== id),
    "Couldn't remove the member.",
    onOwnerOnly,
  );

/**
 * POST R.noticeDismiss (parity 2): the owner's one-time notice goes for good.
 * Hidden at once; /me refetches to confirm. A failure toasts and it returns.
 */
/** Which Me.notices field each dismissable notice is. */
const NOTICE_FIELD = {
  guest_shares: "guestShares",
  guest_summary: "guestSummary",
} as const satisfies Record<NoticeId, keyof NonNullable<Me["notices"]>>;

export const useDismissNotice = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (notice: NoticeId) =>
      api.send("POST", R.noticeDismiss(notice), undefined),
    onMutate: (notice) => {
      const before = qc.getQueryData<Me>(qk.me);
      const key = NOTICE_FIELD[notice];
      if (before?.notices)
        qc.setQueryData<Me>(qk.me, {
          ...before,
          notices: { ...before.notices, [key]: undefined },
        });
      return { before };
    },
    onError: (e, _n, ctx) => {
      if (ctx?.before) qc.setQueryData(qk.me, ctx.before);
      failToast(e, "Couldn't dismiss the notice.");
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.me }),
  });
};

/** Profile errors are inline. Only the server can clear the first-login prompt. */
export const useUpdateMe = () => {
  const qc = useQueryClient();
  return useOptimisticMutation({
    scope: "account",
    mutationFn: (patch: MePatch) =>
      api.send("PATCH", R.me, patch, DashboardMeSchema),
    edit: (edit, patch) =>
      edit<Me>(
        qk.me,
        (me, result) =>
          result ?? {
            ...me,
            ...patch,
            user: {
              ...me.user,
              ...(patch.displayName && { name: patch.displayName }),
              ...(patch.handle && { handle: patch.handle }),
            },
          },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.members });
    },
    onError: (error, patch) => {
      if (
        patch.handle &&
        error instanceof ApiClientError &&
        error.status === 409
      ) {
        const check = HandleAvailabilitySchema.safeParse(error.details);
        const queryKey = ["handle-availability", patch.handle];
        // A slower, pre-save availability check cannot override the 409.
        void qc.cancelQueries({ queryKey, exact: true });
        qc.setQueryData(queryKey, {
          available: false,
          suggestion: check.success ? check.data.suggestion : null,
        });
      }
    },
  });
};

export const useUpdateSettings = () =>
  useOptimisticMutation({
    scope: "account",
    mutationFn: (patch: SettingsPatch) =>
      api.send("PATCH", R.settings, patch, SettingsSchema),
    edit: (edit, patch) => {
      edit<Settings>(
        qk.settings,
        (old, result) => result ?? { ...old, ...patch },
      );
      edit<Me>(qk.me, (me, result) => {
        const { spaceManagerMappings: _mappings, ...instance } =
          result ?? patch;
        return { ...me, instance: { ...me.instance, ...instance } };
      });
    },
    onError: (e) => failToast(e, "Couldn't save settings"),
  });

// Hosted M1 (packages/shared/HOSTED_CONTRACT.md). Only hosted pages call these.

const SpacePage = PageSchema(SpaceSchema);
const DirectoryGroupPage = PageSchema(DirectoryGroupSchema);

export const useSpaces = (q?: SpacesQueryInput, enabled = true) =>
  useInfiniteQuery({
    enabled,
    queryKey: qk.spaces(q),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        withQuery(R.spaces, { ...q, cursor: pageParam }),
        SpacePage,
        signal,
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

type TrashPageParam = {
  cursor?: string;
  folderCursor?: string;
};

/** Trash: the caller's deleted artifacts and those in spaces they manage, newest first. */
export const useTrash = (spaceId?: string) =>
  useInfiniteQuery({
    queryKey: qk.trash(spaceId),
    initialPageParam: {} as TrashPageParam,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        withQuery(R.trash, {
          spaceId,
          cursor: pageParam.cursor,
          folderCursor: pageParam.folderCursor,
        }),
        TrashPage,
        signal,
      ),
    getNextPageParam: (last): TrashPageParam | undefined =>
      last.nextCursor || last.nextFolderCursor
        ? {
            cursor: last.nextCursor ?? undefined,
            folderCursor: last.nextFolderCursor ?? undefined,
          }
        : undefined,
  });
/** Undelete from Trash: the row leaves at once, then Trash and the lists refetch. */
export const useRestoreDeleted = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (item: TrashItem) =>
      api.send(
        "POST",
        R.restoreDeleted(item.id),
        undefined,
        ArtifactSummarySchema,
      ),
    onSuccess: (_a, item) => {
      qc.setQueriesData<{ pages: { items: TrashItem[] }[] }>(
        { queryKey: ["trash"] },
        (d) =>
          d && {
            ...d,
            pages: d.pages.map((p) => ({
              ...p,
              items: p.items.filter((x) => x.id !== item.id),
            })),
          },
      );
      // Not awaited: the toast shouldn't wait for the refetches.
      void qc.invalidateQueries({ queryKey: ["trash"] });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: qk.artifact(item.id) });
      void qc.invalidateQueries({ queryKey: ["folders", "children"] });
    },
  });
};

/** Mapping refusals stay inline. Only unexpected failures trigger a toast. */
const mappingInline = (e: ApiClientError) =>
  e.code === "directory_sync_off" ||
  e.code === "directory_mapping_off" ||
  e.code === "space_forbidden";
const mappingKeys = (id: string) => () => [
  qk.spaceMappings(id),
  qk.spaceMembers(id),
];
export const usePutMapping = (id: string) =>
  useInvalidating(
    (v: { groupId: string; role: SpaceRole }) =>
      api.send(
        "PUT",
        R.spaceMapping(id, v.groupId),
        { role: v.role },
        GroupMappingSchema,
      ),
    mappingKeys(id),
    "Couldn't change access.",
    mappingInline,
  );

/** The Directory page shows these itself: sync is off (409), or the directory wants a fresh Google sign-in. */
const directoryInline = (e: ApiClientError) =>
  e.code === "directory_sync_off" || e.code === "reauth_required";
export const useRestrictedGroups = () =>
  useQuery({
    queryKey: qk.restrictedGroups,
    queryFn: ({ signal }) =>
      api.get(R.restrictedGroups, z.array(RestrictedGroupSchema), signal),
  });
const restrictedKeys = () => [qk.restrictedGroups, qk.members];
export const usePutRestrictedGroup = () =>
  useInvalidating(
    (groupId: string) =>
      api.send(
        "PUT",
        R.restrictedGroup(groupId),
        undefined,
        RestrictedGroupSchema,
      ),
    restrictedKeys,
    "Couldn't change the restriction.",
    directoryInline,
  );
export const useDeleteRestrictedGroup = () =>
  useInvalidating(
    (groupId: string) =>
      api.send("DELETE", R.restrictedGroup(groupId), undefined),
    restrictedKeys,
    "Couldn't change the restriction.",
  );
/** The MANUAL restricted flag only; a group restriction is lifted on Directory. */
export const useSetRestricted = () =>
  useInvalidating(
    (v: { memberId: string; restricted: boolean }) =>
      api.send(
        v.restricted ? "PUT" : "DELETE",
        R.memberRestricted(v.memberId),
        undefined,
        MemberSchema,
      ),
    () => [qk.members],
    "Couldn't change the restriction.",
  );
export const useDirectory = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: qk.directory,
    queryFn: ({ signal }) => api.get(R.directory, SyncStatusSchema, signal),
  });
/** The group picker: searches from 2 characters. */
export const useDirectoryGroups = (q: string) =>
  useInfiniteQuery({
    enabled: q.trim().length >= 2,
    queryKey: qk.directoryGroups(q),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        withQuery(R.directoryGroups, { q: q.trim(), cursor: pageParam }),
        DirectoryGroupPage,
        signal,
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
export const useDirectorySync = () =>
  useInvalidating(
    () => api.send("POST", R.directorySync, undefined, SyncStatusSchema),
    () => [qk.directory],
    "Couldn't start a sync.",
    directoryInline,
  );
/**
 * The connect confirm step (#564): Confirm runs the binding and answers the
 * new status; Cancel drops the pending connection. 404 (nothing pending) and
 * 409 (expired) are the caller's to show: both refetch the status.
 */
const usePendingDirectory = <T>(
  fn: () => Promise<T>,
  failure: string,
  /** Hook-level, so they run even if the confirm screen is gone by then. */
  on: { done?: () => void; expired?: () => void } = {},
) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (s) => {
      if (s) qc.setQueryData(qk.directory, s);
      on.done?.();
    },
    onError: (e) => {
      if (e instanceof ApiClientError && e.status === 409)
        return on.expired?.();
      if (e instanceof ApiClientError && e.status === 404) return;
      failureToast(qc, failure, e);
    },
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: qk.directory }),
        qc.invalidateQueries({ queryKey: qk.me }),
      ]),
  });
};
export const useConfirmDirectory = (on?: { expired?: () => void }) =>
  usePendingDirectory(
    () => api.send("POST", R.directoryConfirm, undefined, SyncStatusSchema),
    "Couldn't add the people.",
    on,
  );
export const useCancelDirectory = (on?: {
  done?: () => void;
  expired?: () => void;
}) =>
  usePendingDirectory(
    () => api.send("POST", R.directoryCancel, undefined).then(() => null),
    "Couldn't cancel the connection.",
    on,
  );
export const useConfirmHeld = () =>
  useInvalidating(
    (groupId: string) =>
      api.send(
        "POST",
        R.directoryHeldConfirm(groupId),
        undefined,
        SyncStatusSchema,
      ),
    () => [qk.directory, qk.members],
    "Couldn't apply the change.",
    directoryInline,
  );
/** Someone else got there first. */
export const ALREADY_HANDLED =
  "Someone already handled this. The list is up to date.";
/**
 * Snooze / unsnooze a held sweep (#412). A 404 means the caller lost the owner
 * role: refetch /me (the page then shows the owner-only line) and skip the toast.
 */
const useHeldSnooze = <V>(fn: (v: V) => Promise<unknown>, failure: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onError: (e: unknown) => {
      if (e instanceof ApiClientError && e.status === 404) {
        void qc.invalidateQueries({ queryKey: qk.me });
        void qc.invalidateQueries({ queryKey: qk.directory });
        return;
      }
      // 409: the hold or the sync moved on; reload so the page shows it.
      if (e instanceof ApiClientError && e.status === 409) {
        void qc.invalidateQueries({ queryKey: qk.me });
        void qc.invalidateQueries({ queryKey: qk.directory });
        if (e.code === "conflict")
          return toast({
            title: ALREADY_HANDLED,
            tone: "info",
          });
      }
      failureToast(qc, failure, e);
    },
    onSuccess: () =>
      Promise.all(
        [qk.directory, qk.me].map((queryKey) =>
          qc.invalidateQueries({ queryKey }),
        ),
      ),
  });
};
export const useSnoozeHeld = () =>
  useHeldSnooze(
    (v: { groupId: string; reason?: string }) =>
      api.send(
        "POST",
        R.directoryHeldSnooze(v.groupId),
        v.reason ? { reason: v.reason } : undefined,
        SyncStatusSchema,
      ),
    "Couldn't snooze the change.",
  );
export const useUnsnoozeHeld = () =>
  useHeldSnooze(
    (groupId: string) =>
      api.send(
        "DELETE",
        R.directoryHeldSnooze(groupId),
        undefined,
        SyncStatusSchema,
      ),
    "Couldn't cancel the snooze.",
  );
export const useDisconnectDirectory = (
  success = "Directory disconnected. Members are now managed here.",
) =>
  useInvalidating(
    () => api.send("DELETE", R.directory, undefined),
    () => [qk.directory, qk.me],
    "Couldn't disconnect.",
    directoryInline,
    success,
  );
/** Refreshes on failure too: a refused move may mean the page is stale. */
/** `quiet`: the caller shows failures itself (the Move dialog does, inline). */
export const useMoveArtifact = (id: string, quiet = false) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (spaceId: string) =>
      api.send("POST", R.moveArtifact(id), { spaceId }, ArtifactSummarySchema),
    onError: (e) => {
      if (!quiet)
        failureToast(qc, "Couldn't move the artifact.", e, "Try again.");
    },
    onSettled: () =>
      Promise.all(
        [qk.artifact(id), ["artifacts"], ["spaces"], ["search"]].map(
          (queryKey) => qc.invalidateQueries({ queryKey }),
        ),
      ),
  });
};
/** Counts only: never titles or artifact requests. */
export const useTransferSummary = (memberId: string) =>
  useQuery({
    queryKey: qk.memberTransfer(memberId),
    queryFn: ({ signal }) =>
      api.get(R.memberTransfer(memberId), TransferSummarySchema, signal),
  });
/** One page (≤ TRANSFER_PAGE) per call; the caller repeats with `nextCursor` until it is null. */
export const useRunTransfer = (memberId: string) =>
  useInvalidating(
    (input: TransferInput) =>
      api.send("POST", R.memberTransfer(memberId), input, TransferResultSchema),
    () => [qk.memberTransfer(memberId), qk.members],
    "Couldn't transfer the artifacts.",
    // The transfer dialog reports every failure inline, with Retry.
    () => true,
  );
/**
 * POST R.memberRestore: a removed member comes back active, as a member, a
 * guest as a guest (parity 1). Errors are the caller's to show inline (403
 * owner_only, 409 directory_managed, guest_lapsed, member_active).
 */
export const useRestoreMember = () =>
  useInvalidating(
    (memberId: string) =>
      api.send("POST", R.memberRestore(memberId), undefined, MemberSchema),
    // A restore can start the trial too: Me's billing changes.
    () => [qk.members, qk.me],
    "Couldn't restore them.",
    () => true,
  );

/** POST R.memberErase (#1204): 204; every refusal is shown in the dialog. */
export const useEraseMember = () =>
  useInvalidating(
    (memberId: string) => api.send("POST", R.memberErase(memberId), undefined),
    () => [qk.members],
    "Couldn't erase them.",
    () => true,
  );

export const useResetIdentity = () => {
  const qc = useQueryClient();
  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: qk.members }),
      // A 403 means your role changed under the page: Reset leaves admins' rows.
      qc.invalidateQueries({ queryKey: qk.me }),
    ]);
  return useMutation({
    mutationFn: (memberId: string) =>
      api.send("DELETE", R.memberIdentity(memberId, "google"), undefined),
    onError: (e: unknown) => {
      if (e instanceof ApiClientError && e.status === 403) void refresh();
      // The Members row says these itself, naming the person.
      if (e instanceof ApiClientError && (e.status === 404 || e.status === 403))
        return;
      failureToast(qc, "Couldn't reset the login.", e);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.members }),
  });
};

/** Infinite audit log pages (#2458), capturing X-OA-Audit-Window-Days from each response. */
export const useAuditLog = (params: AuditQueryParams, enabled = true) =>
  useInfiniteQuery({
    enabled,
    queryKey: qk.audit(params),
    initialPageParam: undefined as string | undefined,
    retry: (count, err) =>
      !(err instanceof ApiClientError && err.status < 500) && count < 2,
    queryFn: async ({ pageParam, signal }): Promise<AuditPageWithWindow> => {
      let windowDays: number | null = null;
      const page = await api.get(
        withQuery(R.audit, {
          ...params,
          limit: 50,
          cursor: pageParam,
        }),
        AuditPageSchema,
        signal,
        {
          onResponse: (res) => {
            const raw = res.headers.get(AUDIT_WINDOW_HEADER);
            if (raw && /^\d+$/.test(raw.trim())) {
              const n = Number(raw.trim());
              if (n > 0) windowDays = n;
            }
          },
        },
      );
      return { ...page, windowDays };
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

export const useRelinkAgent = (artifactId: string) => {
  const qc = useQueryClient();
  return useOptimisticMutation({
    scope: `artifact:${artifactId}`,
    mutationFn: (body: RelinkAgentBody) =>
      api.send("PUT", R.artifactLinkedAgent(artifactId), body),
    edit: (edit, { agentKey }) => {
      const agent = qc
        .getQueryData<ArtifactAgent[]>(["comment-agents", artifactId])
        ?.find((a) => a.key === agentKey && a.owner === null);
      if (agentKey !== null && !agent) return;
      edit<ArtifactSummary>(qk.artifact(artifactId), (page) => {
        const next: ArtifactSummary["linkedAgent"] = agent
          ? {
              key: agent.key,
              name: agent.name,
              me: true,
              for: qc.getQueryData<Me>(qk.me)?.user.name ?? "Member",
              ...(agent.hosted ? { hosted: true } : {}),
              linked: agent.hosted ? true : agent.linked,
              product: agent.product,
              appKind: agent.appKind,
              animal: agent.animal,
            }
          : null;
        return {
          ...page,
          linkedAgent: next,
          pageAgent: next ?? undefined,
        };
      });
    },
    // The PUT returns 204. Fetch the server's resolved roster entry.
    onSuccess: () => {
      if (qc.isMutating({ mutationKey: [`artifact:${artifactId}`] }) === 1)
        void qc.invalidateQueries({
          queryKey: qk.artifact(artifactId),
          exact: true,
        });
    },
    onError: (e) => failToast(e, "Couldn't update the linked agent."),
  });
};

import {
  AgentViaSchema,
  AI_BYOK_FLAG,
  AudienceFilterSchema,
  CONTEXT_BOOTSTRAP_FLAG,
  FormatSchema,
  HOSTED_AI_FLAG,
  InboxSearchGroupSchema,
  InboxSearchScopeSchema,
  InboxSearchSortSchema,
  KNOWLEDGE_GRAPH_FLAG,
  OwnerIdsSchema,
  type Role,
  SETTINGS_DIRECTORY_FLAG,
  SETTINGS_REDESIGN_FLAG,
  SearchQuerySchema,
  SignInViaSchema,
} from "@oa/shared";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Navigate,
  type RouterHistory,
  redirect,
  useParams,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import { HostedAssistantSettingsCard } from "./ai/HostedAssistantSettingsCard";
import { hasFeature } from "./api/contract";
import { useTopFolders } from "./api/folders";
import { useFlagState, useKnownViewerState } from "./api/useFlag";
import { useMe } from "./auth/useMe";
import { AgentsPage } from "./bus/AgentsPage";
import { type AgentsTab, AgentsTabs } from "./bus/AgentsTabs";
import { useCanUseBus, useMachinesAccess } from "./bus/access";
import { Machines } from "./bus/Machines";
import { Connectors } from "./connectors/Connectors";
import { FolderView } from "./folders/FolderView";
import { MemoryOnboarding } from "./folders/MemoryOnboarding";
import { InboxPage, type InboxTab } from "./inbox/InboxPage";
import { trackInboxVisits } from "./inbox/inboxHistory";
import {
  type InboxUrlSearch,
  legacyDecisionsSearch,
  normalizePageParam,
} from "./inbox/searchModel";
import { AppLayout } from "./layout/AppLayout";
import { shownDirectoryMode } from "./layout/SyncBanner";
import { useDocumentTitle } from "./layout/useDocumentTitle";
import { AppLink } from "./library/AppLink";
import { Archived } from "./library/Archived";
import { Library } from "./library/Library";
import { SearchPage } from "./library/Search";
import type { Scope } from "./library/useLibraryQuery";
import { parseLibraryView } from "./library/viewPreference";
import { MemoryImportFlow } from "./memory-import/MemoryImportFlow";
import { MemoryProposalReview } from "./memory-import/MemoryProposalReview";
import { EntityTimelinePage } from "./pages/EntityTimelinePage";
import { NoAccess } from "./pages/NoAccess";
import { NotFound } from "./pages/NotFound";
import { RenderError } from "./pages/RenderError";
import { SignIn } from "./pages/SignIn";
import { useNoAgentsPage } from "./settings/AgentSetupCard";
import { Connections } from "./settings/Agents";
import { AssistantPage } from "./settings/AssistantPage";
import { AuditLog, AuditLogNoAccess } from "./settings/AuditLog";
import { AgentsSettings } from "./settings/agents/AgentsSettings";
import { Directory } from "./settings/Directory";
import { ExperimentalSettings } from "./settings/ExperimentalSettings";
import { Instance } from "./settings/Instance";
import { Integrations, type IntegrationsSearch } from "./settings/Integrations";
import { Login } from "./settings/Login";
import { Members } from "./settings/Members";
import { Notifications } from "./settings/Notifications";
import { Plan } from "./settings/Plan";
import { PreferencesPage } from "./settings/PreferencesPage";
import { Profile } from "./settings/Profile";
import { Gate, SettingsLayout } from "./settings/SettingsLayout";
import { Usage } from "./settings/Usage";
import { WorkspaceAiPage } from "./settings/WorkspaceAiPage";
import { Trash } from "./trash/Trash";
import { Diff } from "./viewer/Diff";
import { PresenterConsole } from "./viewer/PresenterConsole";
import { AgentProfilePage } from "./viewer/presence/AgentProfilePage";
import { Shell } from "./viewer/Shell";
import { SlugRoute } from "./viewer/SlugRoute";

// Placeholders; later tasks replace each with the real page.
function Placeholder({ title }: { title: string }) {
  useDocumentTitle(title);
  return <h1>{title}</h1>;
}
const page = (title: string) => () => <Placeholder title={title} />;

// Query values stay strings: `?q=007` must not become the number 7.
const parseSearch = (qs: string) =>
  Object.fromEntries(new URLSearchParams(qs.replace(/^\?/, "")));
const stringifySearch = (o: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o))
    if (v != null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};

const root = createRootRoute({
  component: AppLayout,
  notFoundComponent: NotFound,
});
const route = (path: string, component: () => React.ReactNode) =>
  createRoute({ getParentRoute: () => root, path, component });

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const library = (path: string, scope: Scope) =>
  createRoute({
    getParentRoute: () => root,
    path,
    validateSearch: (s: Record<string, unknown>) => {
      const format = FormatSchema.safeParse(s.format);
      const view = parseLibraryView(s.view);
      const sort =
        s.sort === "updated" || s.sort === "created" || s.sort === "title"
          ? s.sort
          : undefined;
      const via = AgentViaSchema.safeParse(s.agentVia);
      const audience = AudienceFilterSchema.safeParse(s.audience);
      return {
        ...(format.success && { format: format.data }),
        ...(str(s.agent) && { agent: str(s.agent) }),
        ...(via.success && { agentVia: via.data }),
        ...(str(s.space) && { space: str(s.space) }),
        ...(audience.success && { audience: audience.data }),
        // #4339: ?asks=for_me; the older ?filter=needs_answer reads as it.
        ...((s.asks === "for_me" || s.filter === "needs_answer") && {
          asks: "for_me" as const,
        }),
        ...(sort && { sort }),
        ...(view && { view }),
      };
    },
    component: () => <Library scope={scope} />,
  });

function ViewerRoute() {
  const { id, v } = useParams({ strict: false }) as { id: string; v?: string };
  const n = v === undefined ? undefined : Number(v);
  if (n !== undefined && !(Number.isInteger(n) && n >= 1)) return <NotFound />;
  return <Shell id={id} v={n} />;
}

/** Only the native iPhone viewer can request a fixed, chromeless version.
 * The ordinary fullscreen link still follows the newest version. */
function FullRoute() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { embed, v } = useSearch({ strict: false }) as {
    embed?: unknown;
    v?: unknown;
  };
  return embed === "ios" &&
    typeof v === "string" &&
    /^[1-9]\d*$/.test(v) &&
    Number.isSafeInteger(Number(v)) ? (
    <ReaderVersion id={id} version={Number(v)} />
  ) : (
    <Shell id={id} chromeless />
  );
}

function ReaderVersion({ id, version }: { id: string; version: number }) {
  const comments = useFlagState("mobile.native_comments");
  // Don't briefly display the latest page under an earlier version's label.
  if (comments === null) return null;
  return <Shell id={id} chromeless v={comments ? version : undefined} />;
}

function PresenterRoute() {
  const on = useKnownViewerState();
  const { id, v } = useParams({ strict: false }) as { id: string; v: string };
  // A fragment keeps the random session token out of server logs and Referer.
  const session = new URLSearchParams(location.hash.replace(/^#/, "")).get(
    "session",
  );
  const version = Number(v);
  if (
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !session ||
    !/^[A-Za-z0-9_-]{22,128}$/.test(session)
  )
    return <NotFound />;
  if (on === null) return null;
  if (!on) return <NotFound />;
  return <PresenterConsole id={id} version={version} session={session} />;
}

/** `/sign-in`: the SPA owns the chooser and the code forms. */
function SignInRoute() {
  const { error, next, method, via, link, relay, dead, invite } = useSearch({
    strict: false,
  }) as {
    error?: string;
    next?: string;
    method?: string;
    via?: string;
    link?: string;
    relay?: string;
    dead?: string;
    invite?: string;
  };
  return (
    <SignIn
      invite={invite}
      dead={dead === "1"}
      error={error}
      next={next}
      method={method}
      via={via}
      link={link === "1"}
      relay={relay === "1"}
    />
  );
}

function DiffRoute() {
  const { id, from, to } = useParams({ strict: false }) as {
    id: string;
    from: string;
    to: string;
  };
  const a = Number(from);
  const b = Number(to);
  const ok = (n: number) => Number.isInteger(n) && n >= 1;
  if (!ok(a) || !ok(b)) return <NotFound />;
  return <Diff key={`${id}:${a}:${b}`} id={id} from={a} to={b} />;
}

/** #1499: folder view. */
function FolderRoute() {
  const { folderId } = useParams({ strict: false }) as { folderId: string };
  return <FolderView key={folderId} folderId={folderId} />;
}

/** #4384: /memory route (fail closed for signed-out / embed viewers). */
function MemoryRoute() {
  const on = useKnownViewerState();
  const topQ = useTopFolders(undefined, { enabled: on === true });
  if (on === null) return null;
  if (!on) return <NotFound />;
  const sealed = topQ.data?.pages
    .flatMap((p) => p.items)
    .find((f) => f.kind === "sealed");
  if (topQ.isPending)
    return (
      <div className="mx-auto max-w-[960px] p-6" aria-busy="true">
        <div
          className="oa-ft-shimmer-line"
          style={{ width: 160, height: 22 }}
        />
        <div
          className="oa-ft-shimmer-line mt-4"
          style={{ width: "60%", height: 14 }}
        />
      </div>
    );
  if (sealed) return <FolderView key={sealed.id} folderId={sealed.id} />;
  return <MemoryOnboarding />;
}
const memory = route("/memory", MemoryRoute);

/** #5643 Slice 3B: /memory/import, strictly gated behind onboarding.context_bootstrap. */
function MemoryImportRoute() {
  const bootstrapOn = useFlagState(CONTEXT_BOOTSTRAP_FLAG);
  if (bootstrapOn === null) return null;
  if (!bootstrapOn) return <NotFound />;
  return <MemoryImportFlow />;
}
const memoryImport = route("/memory/import", MemoryImportRoute);

/** #5643 Slice 3B: /memory/review, strictly gated behind onboarding.context_bootstrap. */
function MemoryReviewRoute() {
  const bootstrapOn = useFlagState(CONTEXT_BOOTSTRAP_FLAG);
  if (bootstrapOn === null) return null;
  if (!bootstrapOn) return <NotFound />;
  return <MemoryProposalReview />;
}
const memoryReview = route("/memory/review", MemoryReviewRoute);

/** #5718 Slice 2: /entities/:entityId timeline, strictly gated behind knowledge.graph. */
function EntityTimelineRoute() {
  const on = useFlagState(KNOWLEDGE_GRAPH_FLAG);
  const { entityId } = useParams({ strict: false }) as { entityId: string };
  if (on === null) return null;
  if (!on) return <NotFound />;
  return <EntityTimelinePage key={entityId} entityId={entityId} />;
}
const entityTimeline = route("/entities/$entityId", EntityTimelineRoute);

const folder = (path: string) =>
  createRoute({
    getParentRoute: () => root,
    path,
    validateSearch: (s: Record<string, unknown>) => {
      const format = FormatSchema.safeParse(s.format);
      const view = parseLibraryView(s.view);
      const sort =
        s.sort === "updated" || s.sort === "created" || s.sort === "title"
          ? s.sort
          : undefined;
      const audience = AudienceFilterSchema.safeParse(s.audience);
      return {
        ...(format.success && { format: format.data }),
        ...(str(s.agent) && { agent: str(s.agent) }),
        ...(audience.success && { audience: audience.data }),
        ...(sort && { sort }),
        ...(view && { view }),
        // #4339 / #4382: "Needs my answer" and full Library filters at every folder depth.
        ...(s.asks === "for_me" && { asks: "for_me" as const }),
      };
    },
    component: FolderRoute,
  });

const INBOX_TABS = new Set<InboxTab>(["needs-you", "updates"]);
const inbox = createRoute({
  getParentRoute: () => root,
  path: "/inbox",
  beforeLoad: ({ location }) => {
    const raw = location.search as Record<string, unknown>;
    if (raw.tab === "decisions" || raw.scope === "decisions") {
      throw redirect({
        to: "/inbox",
        search: legacyDecisionsSearch(raw),
        replace: true,
      });
    }
  },
  validateSearch: (s: Record<string, unknown>): InboxUrlSearch => {
    const scope = InboxSearchScopeSchema.safeParse(s.scope);
    const sort = InboxSearchSortSchema.safeParse(s.sort);
    const group = InboxSearchGroupSchema.safeParse(s.group);
    const page = normalizePageParam(s.page);
    return {
      ...(typeof s.tab === "string" &&
        INBOX_TABS.has(s.tab as InboxTab) && { tab: s.tab as InboxTab }),
      ...(typeof s.q === "string" && s.q.length > 0 && { q: s.q }),
      ...(scope.success && { scope: scope.data }),
      ...(sort.success && { sort: sort.data }),
      ...(group.success && { group: group.data }),
      ...(page !== undefined && { page }),
    };
  },
  component: function InboxRoute() {
    const search = useSearch({ strict: false }) as InboxUrlSearch;
    return <InboxPage tab={search.tab} urlSearch={search} />;
  },
});

const decisions = createRoute({
  getParentRoute: () => root,
  path: "/decisions",
  beforeLoad: ({ search }) => {
    throw redirect({
      to: "/inbox",
      search: legacyDecisionsSearch(search as Record<string, unknown>),
      replace: true,
    } as never);
  },
});

const search = createRoute({
  getParentRoute: () => root,
  path: "/search",
  validateSearch: (s: Record<string, unknown>) => ({
    q: s.q == null ? "" : String(s.q),
    owner: str(s.owner),
    owners: OwnerIdsSchema.safeParse(s.owners).data,
    formats: str(s.formats),
    format: FormatSchema.safeParse(s.format).data,
    scope: SearchQuerySchema.shape.scope.safeParse(s.scope).data,
    agent: str(s.agent),
    agentVia: AgentViaSchema.safeParse(s.agentVia).data,
    madeByAgent: String(s.madeByAgent) === "true" || undefined,
    updatedSince: str(s.updatedSince),
    updatedBefore: str(s.updatedBefore),
    sort: SearchQuerySchema.shape.sort.safeParse(s.sort).data,
    // #4339: "Needs my answer".
    asks: s.asks === "for_me" ? ("for_me" as const) : undefined,
    ...(str(s.space) && { space: str(s.space) }),
    ...(str(s.folderId) && { folderId: str(s.folderId) }),
  }),
  component: SearchPage,
});

/** Every install; guests delete nothing. */
function TrashRoute() {
  const state = useMe();
  if (state.status !== "authed") return null;
  if (state.me.user.role === "guest") return <NotFound />;
  return <Trash />;
}
const archived = createRoute({
  getParentRoute: () => root,
  path: "/archived",
  component: Archived,
});
const trash = createRoute({
  getParentRoute: () => root,
  path: "/trash",
  validateSearch: (s: Record<string, unknown>) => ({
    ...(str(s.spaceId) && { spaceId: str(s.spaceId) }),
  }),
  component: TrashRoute,
});

/** #1293: the bus pages exist only for the server's canConnect with the bus on; anyone else gets Not found. */
function BusRoute({ children }: { children: React.ReactNode }) {
  const ok = useCanUseBus();
  if (ok === null) return null;
  return ok ? children : <NotFound />;
}

/**
 * #3533 slice 1: the Agents page's Namespaces and Roles and access tabs moved
 * to Settings › Agents. #3933 PR 2 moves them back into the consolidated
 * Agents view when `agents.consolidated_view` is on: `/agents/roles` and
 * `/agents/projects` become real sub-tabs, and the old `/agents/namespaces`
 * link lands on Projects. With the flag off (the default), every one of them
 * keeps its old destination in Settings › Agents, keeping `?ns=` and
 * `?proposal=` exactly as they were. Anyone the bus pages are closed to still
 * gets Not found, and no bus call.
 */
const agentsSubTab = (
  path: string,
  tab: AgentsTab,
  /** The Settings › Agents section the old link landed on (flag off). */
  hash: "projects" | "roles",
) =>
  createRoute({
    getParentRoute: () => root,
    path,
    validateSearch: (s: Record<string, unknown>) => ({
      ...(str(s.ns) && { ns: str(s.ns) }),
      ...(str(s.proposal) && { proposal: str(s.proposal) }),
    }),
    component: function AgentsSubTabRoute() {
      const ok = useCanUseBus();
      const on = useFlagState("agents.consolidated_view");
      const q = useSearch({ strict: false }) as {
        ns?: string;
        proposal?: string;
      };
      if (ok === null || on === null) return null;
      if (!ok) return <NotFound />;
      if (!on)
        return (
          <Navigate
            to="/settings/agents"
            search={{
              ...(q.ns && { ns: q.ns }),
              ...(q.proposal && { proposal: q.proposal }),
            }}
            hash={hash}
            replace
          />
        );
      return (
        <AgentsTabs
          tab={tab}
          ns={q.ns}
          proposal={tab === "roles" ? q.proposal : undefined}
        />
      );
    },
  });

/**
 * #3533 slice 2: the Agents page, one list with its details panel. #3933 PR 2
 * turns it into the consolidated view's Sessions tab when the flag is on.
 * `?in=` still scopes the list to a project.
 */
const agents = createRoute({
  getParentRoute: () => root,
  path: "/agents",
  validateSearch: (s: Record<string, unknown>) => ({
    ...(str(s.in) && { in: str(s.in) }),
  }),
  component: function AgentsRoute() {
    const on = useFlagState("agents.consolidated_view");
    const q = useSearch({ strict: false }) as { in?: string };
    if (on === null) return null;
    return (
      <BusRoute>
        {on ? (
          <AgentsTabs tab="sessions" scope={q.in} />
        ) : (
          <AgentsPage scope={q.in} />
        )}
      </BusRoute>
    );
  },
});

/** `/agents/sessions`: the consolidated view's default tab (flag on), else the existing page. */
const sessions = createRoute({
  getParentRoute: () => root,
  path: "/agents/sessions",
  validateSearch: (s: Record<string, unknown>) => ({
    ...(str(s.in) && { in: str(s.in) }),
  }),
  component: function AgentsSessionsRoute() {
    const on = useFlagState("agents.consolidated_view");
    const q = useSearch({ strict: false }) as { in?: string };
    if (on === null) return null;
    return (
      <BusRoute>
        {on ? (
          <AgentsTabs tab="sessions" scope={q.in} />
        ) : (
          <AgentsPage scope={q.in} />
        )}
      </BusRoute>
    );
  },
});

/**
 * Settings › Agents (#3533): empty for anyone the bus pages are closed to.
 * #3933 PR 2: with the consolidated view on, this page is gone and redirects
 * to Agents › Roles, keeping `?ns=` and `?proposal=` (so a handover link
 * still lands on its card).
 */
function HostedAssistantSettingsPage() {
  useDocumentTitle("Agents");
  const canUseBus = useCanUseBus();
  const on = useFlagState("agents.consolidated_view");
  return (
    <div className="grid min-w-0 gap-[var(--oa-space-5)]">
      <HostedAssistantSettingsCard />
      {canUseBus && on && (
        <p className="m-0 text-[12.5px] text-[var(--oa-text-muted)]">
          Manage roles, projects, and sessions in{" "}
          <AppLink
            href="/agents/roles"
            className="text-[var(--oa-accent-fg)] hover:underline"
          >
            Agents →
          </AppLink>
        </p>
      )}
    </div>
  );
}

function AgentsSettingsRoute() {
  const q = useSearch({ strict: false }) as { ns?: string; proposal?: string };
  const { pathname, hash } = useRouterState({
    select: (s) => ({
      pathname: s.location.pathname.toLowerCase().replace(/\/+$/, ""),
      hash: s.location.hash.replace(/^#/, ""),
    }),
  });
  const on = useFlagState("agents.consolidated_view");
  const hostedAiOn = useFlagState(HOSTED_AI_FLAG);
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  const canUseBus = useCanUseBus();
  if (pathname !== "/settings/agents") return null;
  if (
    on === null ||
    hostedAiOn === null ||
    redesign === null ||
    canUseBus === null
  )
    return null;
  if (redesign) {
    const legacyBusSection =
      hash === "roles" || hash === "projects" || hash === "apps";
    if (q.ns || q.proposal || legacyBusSection) {
      return (
        <BusRoute>
          {on ? (
            hash === "apps" ? (
              <Navigate to="/settings/connections" replace />
            ) : hash === "projects" ? (
              <Navigate
                to="/agents/projects"
                search={{ ...(q.ns && { ns: q.ns }) }}
                replace
              />
            ) : (
              <Navigate
                to="/agents/roles"
                search={{
                  ...(q.ns && { ns: q.ns }),
                  ...(q.proposal && { proposal: q.proposal }),
                }}
                replace
              />
            )
          ) : (
            <AgentsSettings ns={q.ns} />
          )}
        </BusRoute>
      );
    }
    return (
      <Gate
        allow={["owner", "admin", "member"]}
        redirects={{ guest: "/shared" }}
      >
        <Navigate to="/settings/assistant" replace />
      </Gate>
    );
  }
  if (hostedAiOn && !q.ns && !q.proposal && (on || !canUseBus)) {
    return (
      <Gate
        allow={["owner", "admin", "member"]}
        redirects={{ guest: "/shared" }}
      >
        <HostedAssistantSettingsPage />
      </Gate>
    );
  }
  return (
    <BusRoute>
      {on ? (
        <Navigate
          to="/agents/roles"
          search={{
            ...(q.ns && { ns: q.ns }),
            ...(q.proposal && { proposal: q.proposal }),
          }}
          replace
        />
      ) : (
        <AgentsSettings ns={q.ns} />
      )}
    </BusRoute>
  );
}

/** Settings › Machines: full, revoke-only for a capped member with a machine left (#1447), else Not found. */
function MachinesRoute() {
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  const access = useMachinesAccess();
  if (redesign === null || access === null) return null;
  if (redesign) {
    const hasMachines = access === "full" || access === "revoke";
    return (
      <Gate allow={[...ADMINS, "member"]} redirects={{ guest: "/shared" }}>
        <Navigate
          to="/settings/connections"
          hash={hasMachines ? "machines" : undefined}
          replace
        />
      </Gate>
    );
  }
  return access === "none" ? (
    <NotFound />
  ) : (
    <Machines revokeOnly={access === "revoke"} />
  );
}

/** #6175: Settings index (`/settings`): mobile drill-down index when redesigned, desktop redirects to Profile. */
function SettingsIndexRoute() {
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  if (redesign === null) return null;
  const isMobile =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 767px)").matches;
  if (redesign && isMobile) {
    return (
      <Gate allow={[...ADMINS, "member"]} redirects={{ guest: "/shared" }}>
        {null}
      </Gate>
    );
  }
  return (
    <Gate allow={[...ADMINS, "member"]} redirects={{ guest: "/shared" }}>
      <Navigate to="/settings/profile" replace />
    </Gate>
  );
}

/** #6175: Account > My Assistant (`/settings/assistant`), fail closed when `settings.redesign` is off. */
function AssistantRoute() {
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  if (redesign === null) return null;
  if (!redesign) return <NotFound />;
  return (
    <Gate allow={[...ADMINS, "member"]} redirects={{ guest: "/shared" }}>
      <AssistantPage />
    </Gate>
  );
}

/** #6175: Workspace > General (`/settings/general`), fail closed when `settings.redesign` is off. */
function GeneralRoute() {
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  if (redesign === null) return null;
  if (!redesign) return <NotFound />;
  return (
    <Gate
      allow={ADMINS}
      redirects={{ guest: "/shared", member: "/settings/profile" }}
    >
      <Instance />
    </Gate>
  );
}

/** #6175: Legacy `/settings/instance` -> `/settings/general` when `settings.redesign` is on. */
function InstanceRoute() {
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  if (redesign === null) return null;
  if (redesign) {
    return (
      <Gate
        allow={ADMINS}
        redirects={{ guest: "/shared", member: "/settings/profile" }}
      >
        <Navigate to="/settings/general" replace />
      </Gate>
    );
  }
  return (
    <Gate
      allow={ADMINS}
      redirects={{ guest: "/shared", member: "/settings/connections" }}
    >
      <Instance />
    </Gate>
  );
}

/** #6175: Legacy `/settings/connectors` -> `/settings/assistant#connectors` (preserving OAuth params) when `settings.redesign` is on. */
function ConnectorsRoute() {
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  if (redesign === null) return null;
  if (redesign) {
    return (
      <Gate allow={[...ADMINS, "member"]} redirects={{ guest: "/shared" }}>
        <Navigate
          to="/settings/assistant"
          search={search as never}
          hash="connectors"
          replace
        />
      </Gate>
    );
  }
  return (
    <Gate allow={[...ADMINS, "member"]} redirects={{ guest: "/shared" }}>
      <Connectors />
    </Gate>
  );
}

/** #6175: Workspace > Workspace AI (`/settings/workspace-ai`), Owner & Admin only, fail closed when off. */
const workspaceAi = createRoute({
  getParentRoute: () => settings,
  path: "/settings/workspace-ai",
  validateSearch: (s: Record<string, unknown>): IntegrationsSearch => ({
    ...(str(s.github) && { github: str(s.github) }),
    ...(str(s.app_id) && { app_id: str(s.app_id) }),
    ...(str(s.slug) && { slug: str(s.slug) }),
    ...(str(s.github_error) && { github_error: str(s.github_error) }),
  }),
  component: function WorkspaceAiRoute() {
    const state = useMe();
    const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
    const byokOn = useFlagState(AI_BYOK_FLAG);
    const hostedAiOn = useFlagState(HOSTED_AI_FLAG);
    const q = useSearch({ strict: false }) as IntegrationsSearch;
    if (
      redesign === null ||
      byokOn === null ||
      hostedAiOn === null ||
      state.status === "loading"
    )
      return null;
    if (!redesign) return <NotFound />;
    const hosted = state.status === "authed" && state.me.instance.hosted;
    const hasContent = !hosted || byokOn || hostedAiOn;
    return (
      <Gate
        allow={ADMINS}
        redirects={{ guest: "/shared", member: "/settings/profile" }}
      >
        {hasContent ? (
          <WorkspaceAiPage search={q} />
        ) : (
          <Navigate to="/settings/general" replace />
        )}
      </Gate>
    );
  },
});

const ADMINS: Role[] = ["owner", "admin"];
/** Guests go to /shared; a member is sent to the page they may see. */
const gated = (
  path: string,
  allow: Role[],
  memberTo: string,
  C: () => React.ReactNode,
) =>
  createRoute({
    getParentRoute: () => settings,
    path,
    component: () => (
      <Gate allow={allow} redirects={{ guest: "/shared", member: memberTo }}>
        <C />
      </Gate>
    ),
  });

/** Admin-only workspace settings route: flag-off sends members to /settings/connections; flag-on sends members to /settings/profile. */
const gatedAdmin = (path: string, C: () => React.ReactNode) =>
  createRoute({
    getParentRoute: () => settings,
    path,
    component: function AdminSettingsRoute() {
      const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
      if (redesign === null) return null;
      return (
        <Gate
          allow={ADMINS}
          redirects={{
            guest: "/shared",
            member: redesign ? "/settings/profile" : "/settings/connections",
          }}
        >
          <C />
        </Gate>
      );
    },
  });
/** Revoke-only with nothing to revoke: no Connections page, so Profile, the first tab. */
function ConnectionsRoute() {
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  const none = useNoAgentsPage();
  const machines = useMachinesAccess();
  if (redesign === null) return null;
  const blocked =
    none && (!redesign || (machines !== "full" && machines !== "revoke"));
  const to = "/settings/profile";
  return (
    <Gate
      allow={blocked ? [] : [...ADMINS, "member"]}
      redirects={{ guest: "/shared", member: to, owner: to, admin: to }}
    >
      <Connections />
    </Gate>
  );
}
/**
 * #4308: Settings > Experimental. Owners and admins only, as Instance.
 */
function ExperimentalRoute() {
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  if (redesign === null) return null;
  return (
    <Gate
      allow={ADMINS}
      redirects={{
        guest: "/shared",
        member: redesign ? "/settings/profile" : "/settings/connections",
      }}
    >
      <ExperimentalSettings />
    </Gate>
  );
}
/**
 * Settings > Directory: hidden behind `settings.directory` (Refs #4838).
 * While off, redirect cleanly to `/settings/profile` (guests go to `/shared`)
 * without mounting Directory or calling `/api/v1/directory`.
 * Under `settings.redesign`, redirects to `/settings/login#directory`.
 */
function DirectoryRoute() {
  const state = useMe();
  const on = useFlagState(SETTINGS_DIRECTORY_FLAG);
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  if (on === null || redesign === null || state.status === "loading")
    return null;
  if (redesign) {
    const directoryAvailable = Boolean(
      on &&
        state.status === "authed" &&
        state.me.instance.directory &&
        shownDirectoryMode(state.me) !== "off",
    );
    return (
      <Gate
        allow={ADMINS}
        redirects={{ guest: "/shared", member: "/settings/profile" }}
      >
        <Navigate
          to="/settings/login"
          search={directoryAvailable ? (search as never) : undefined}
          hash={directoryAvailable ? "directory" : undefined}
          replace
        />
      </Gate>
    );
  }
  if (!on) {
    return (
      <Gate
        allow={[]}
        redirects={{
          guest: "/shared",
          member: "/settings/profile",
          owner: "/settings/profile",
          admin: "/settings/profile",
        }}
      >
        {null}
      </Gate>
    );
  }
  return (
    <Gate
      allow={ADMINS}
      redirects={{ guest: "/shared", member: "/settings/connections" }}
    >
      <Directory />
    </Gate>
  );
}
const settings = createRoute({
  getParentRoute: () => root,
  id: "settings",
  component: SettingsLayout,
});
/** Hosted with `usage_off`: the Usage page is 404 server side, so it goes to Profile. */
function UsageRoute() {
  const state = useMe();
  const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
  if (redesign === null || state.status === "loading") return null;
  if (redesign) {
    const usageOff =
      state.status === "authed" && hasFeature(state.me, "usage_off");
    const hasBilling =
      state.status === "authed" && Boolean(state.me.instance.billing);
    return (
      <Gate
        allow={ADMINS}
        redirects={{ guest: "/shared", member: "/settings/profile" }}
      >
        {!usageOff ? (
          <Navigate to="/settings/plan" hash="usage" replace />
        ) : hasBilling ? (
          <Navigate to="/settings/plan" replace />
        ) : (
          <Navigate to="/settings/general" replace />
        )}
      </Gate>
    );
  }
  const off = state.status === "authed" && hasFeature(state.me, "usage_off");
  return (
    <Gate
      allow={off ? [] : ADMINS}
      redirects={
        off
          ? {
              guest: "/shared",
              member: "/",
              owner: "/settings/profile",
              admin: "/settings/profile",
            }
          : { guest: "/shared", member: "/" }
      }
    >
      <Usage />
    </Gate>
  );
}
const usage = createRoute({
  getParentRoute: () => settings,
  path: "/settings/usage",
  component: UsageRoute,
});

/** #2458: owners & admins open the audit log; members & guests see a direct-link message (no redirect). */
function AuditLogRoute() {
  const state = useMe();
  if (state.status !== "authed") return null;
  const role = state.me.user.role;
  if (role !== "owner" && role !== "admin")
    return <AuditLogNoAccess guest={role === "guest"} />;
  return <AuditLog />;
}
const auditLog = createRoute({
  getParentRoute: () => settings,
  path: "/settings/audit",
  validateSearch: (s: Record<string, unknown>) => ({
    ...(str(s.actor) && { actor: str(s.actor) }),
    ...(str(s.category) && { category: str(s.category) }),
    ...(str(s.range) && { range: str(s.range) }),
    ...(str(s.from) && { from: str(s.from) }),
    ...(str(s.to) && { to: str(s.to) }),
    ...(str(s.via) && { via: str(s.via) }),
    ...(str(s.target) && { target: str(s.target) }),
  }),
  component: AuditLogRoute,
});

/** #2619: Settings > Integrations (self-hosted owner/admin). */
const integrations = createRoute({
  getParentRoute: () => settings,
  path: "/settings/integrations",
  validateSearch: (s: Record<string, unknown>): IntegrationsSearch => ({
    ...(str(s.github) && { github: str(s.github) }),
    ...(str(s.app_id) && { app_id: str(s.app_id) }),
    ...(str(s.slug) && { slug: str(s.slug) }),
    ...(str(s.github_error) && { github_error: str(s.github_error) }),
  }),
  component: function IntegrationsRoute() {
    const state = useMe();
    const redesign = useFlagState(SETTINGS_REDESIGN_FLAG);
    const q = useSearch({ strict: false }) as IntegrationsSearch;
    if (redesign === null || state.status === "loading") return null;
    if (redesign) {
      const hosted = state.status === "authed" && state.me.instance.hosted;
      return (
        <Gate
          allow={ADMINS}
          redirects={{ guest: "/shared", member: "/settings/profile" }}
        >
          <Navigate
            to="/settings/workspace-ai"
            search={hosted ? undefined : (q as never)}
            hash={hosted ? undefined : "integrations"}
            replace
          />
        </Gate>
      );
    }
    return (
      <Gate
        allow={ADMINS}
        redirects={{ guest: "/shared", member: "/settings/connections" }}
      >
        <Integrations search={q} />
      </Gate>
    );
  },
});

const routeTree = root.addChildren([
  library("/", "all"),
  library("/mine", "mine"),
  library("/shared", "shared"),
  library("/team", "team"),
  inbox,
  decisions,
  search,
  archived,
  trash,
  agents,
  sessions,
  route("/agents/session/$sessionId", AgentProfilePage),
  route("/agents/role/$roleId", AgentProfilePage),
  route("/agents/profile/$artifactId", AgentProfilePage),
  agentsSubTab("/agents/namespaces", "projects", "projects"),
  agentsSubTab("/agents/roles", "roles", "roles"),
  agentsSubTab("/agents/projects", "projects", "projects"),
  // #3293: Share notices are gone; old links land on Agents.
  createRoute({
    getParentRoute: () => root,
    path: "/agents/share-notices",
    beforeLoad: () => {
      throw redirect({ to: "/agents", replace: true } as never);
    },
  }),
  route("/a/$id", ViewerRoute),
  route("/a/$id/v/$v", ViewerRoute),
  route("/a/$id/full", FullRoute),
  route("/a/$id/v/$v/presenter", PresenterRoute),
  route("/a/$id/diff/$from/$to", DiffRoute),
  // #3997, #4296: readable links. The `@` prefix keeps it off every other
  // two-segment path; the server has already gated it on artifacts.slug_urls.
  route("/@{$handle}/$slug", SlugRoute),
  folder("/f/$folderId"),
  folder("/folders/$folderId"),
  memory,
  memoryImport,
  memoryReview,
  entityTimeline,
  settings.addChildren([
    createRoute({
      getParentRoute: () => settings,
      path: "/settings",
      component: SettingsIndexRoute,
    }),
    gated("/settings/profile", [...ADMINS, "member"], "/", Profile),
    gated("/settings/preferences", [...ADMINS, "member"], "/", PreferencesPage),
    gated("/settings/notifications", [...ADMINS, "member"], "/", Notifications),
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/assistant",
      component: AssistantRoute,
    }),
    // #2864: no passkey UI, so Security is gone; old links land on Profile.
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/security",
      beforeLoad: () => {
        throw redirect({ to: "/settings/profile", replace: true } as never);
      },
    }),
    gatedAdmin("/settings/members", Members),
    gatedAdmin("/settings/login", Login),
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/spaces",
      beforeLoad: () => {
        throw redirect({ to: "/", replace: true, search: {} } as never);
      },
    }),
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/directory",
      component: DirectoryRoute,
    }),
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/connections",
      component: ConnectionsRoute,
    }),
    // #3533: Settings › Agents is a page again, holding what the Agents page
    // no longer carries. It was #1293's redirect to Connections until now;
    // Connections itself is unchanged.
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/agents",
      validateSearch: (s: Record<string, unknown>) => ({
        ...(str(s.ns) && { ns: str(s.ns) }),
        ...(str(s.proposal) && { proposal: str(s.proposal) }),
      }),
      component: AgentsSettingsRoute,
    }),
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/connectors",
      component: ConnectorsRoute,
    }),
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/general",
      component: GeneralRoute,
    }),
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/instance",
      component: InstanceRoute,
    }),
    workspaceAi,
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/experimental",
      component: ExperimentalRoute,
    }),
    integrations,
    // Owners and admins, also while the plan locks the instance.
    gatedAdmin("/settings/plan", Plan),
    auditLog,
    usage,
    createRoute({
      getParentRoute: () => settings,
      path: "/settings/machines",
      component: MachinesRoute,
    }),
  ]),
  route("/no-access", NoAccess),
  createRoute({
    getParentRoute: () => root,
    path: "/sign-in",
    // After a refused Google sign-in: `?error=` (never echoed) and `?next=`;
    // `?method=code` is the guest code page. An empty `?error=` still counts,
    // as it always has on the Access page.
    validateSearch: (s: Record<string, unknown>) => {
      const error = typeof s.error === "string" ? s.error : undefined;
      const next = str(s.next);
      const method = s.method === "code" ? "code" : undefined;
      // Which sign-in refused a no_access (#799, #3087); anything else is dropped.
      const parsedVia = SignInViaSchema.safeParse(s.via);
      const via = parsedVia.success ? parsedVia.data : undefined;
      // #2590 G2: link=1 (the server holds a refused guest's address);
      // anything else is dropped. Never an address in the URL.
      const link = s.link === "1" || s.link === 1 ? "1" : undefined;
      // #3087: relay=1 (Apple Hide My Email private relay when codes are off).
      const relay = s.relay === "1" || s.relay === 1 ? "1" : undefined;
      // #5958: the signed token from an invite email.
      const invite = str(s.invite);
      // #3029: the dashboard's own redirect from a path it has no route for.
      const dead = s.dead === "1" || s.dead === 1 ? "1" : undefined;
      return {
        ...(dead && { dead }),
        ...(error !== undefined && { error }),
        ...(next && { next }),
        ...(method && { method }),
        ...(via && { via }),
        ...(link && { link }),
        ...(relay && { relay }),
        ...(invite && { invite }),
      };
    },
    component: SignInRoute,
  }),
  route("*", NotFound),
]);

export const createAppRouter = (history?: RouterHistory) => {
  const app = createRouter({
    routeTree,
    history,
    parseSearch,
    stringifySearch,
    // A page that throws renders this in the layout's outlet, never a blank app.
    defaultErrorComponent: RenderError,
  });
  if (app.history) trackInboxVisits(app.history);
  return app;
};

export const router = createAppRouter();

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

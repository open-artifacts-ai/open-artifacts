import {
  type AgentRef,
  AgentViaSchema,
  type AudienceFilter,
  AudienceFilterSchema,
  type Format,
  HOSTED_AI_FLAG,
  viewerPath,
} from "@oa/shared";
import {
  Button,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Folder as FolderIcon, FolderPlus, FolderUsers } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { HostedAiEmptyLibraryCard } from "../ai/HostedAiOnboarding";
import { ApiClientError } from "../api/client";
import { useTopFolders } from "../api/folders";
import { useOnboardingEvents } from "../api/onboardingEvents";
import {
  qk,
  useBusAgents,
  useBusRoles,
  useOAuthClients,
  useOnboarding,
  useTokens,
} from "../api/queries";
import { useMyTeammates } from "../api/teammates";
import { useFlag } from "../api/useFlag";
import { artifactPermissions, useFrozen, useHosted } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { canUseBus } from "../bus/access";
import { FolderChip } from "../folders/FolderChip";
import { useFolderDnd } from "../folders/FolderDndContext";
import { FolderNameDialog } from "../folders/FolderNameDialog";
import {
  folderCountLabel,
  SharedBreadcrumb,
} from "../folders/SharedBreadcrumb";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import {
  AgentSetupBody,
  canConnectAgents,
  useCanSetUpAgent,
} from "../settings/AgentSetupCard";
import { copyText } from "../settings/ui";
import { PendingBadge, Shared } from "../sharing/Shared";
import { useIncoming } from "../sharing/useIncoming";
import { sharedSpaceName } from "../spaces/label";
import { useUploadSpace } from "../spaces/SpacePicker";
import { isHostedSolo } from "../spaces/solo";
import { useCurrentSpace } from "../spaces/useCurrentSpace";
import { DropZone } from "../upload/DropZone";
import { KINDS_LINE } from "../upload/openable";
import { GUEST } from "../viewer/guest";
import { AppLink } from "./AppLink";
import {
  buildUnifiedAgentCatalog,
  isMultiMemberWorkspace,
  type LibrarySort,
} from "./agentCatalog";
import { BrowseExamplesGallery } from "./BrowseExamplesGallery";
import { folderCanForSpace } from "./ContextMenu";
import { CreateArtifactMenu } from "./CreateArtifactMenu";
import { Filters } from "./Filters";
import { FirstSetupAsk } from "./FirstSetupAsk";
import { GetStarted } from "./GetStarted";
import { InspirationShelf } from "./InspirationShelf";
import { InviteStrip } from "./InviteStrip";
import { LibraryIcon } from "./icons";
import { LibraryCreationCluster } from "./LibraryCreationCluster";
import {
  LibraryEmptyMatchV2,
  LibraryErrorV2,
  LibraryOrganizedEmpty,
  LibraryToolbarV2,
} from "./LibraryHeaderV2";
import { LibraryItems } from "./LibraryItems";
import { GuestPublishNote, MemberGetStarted } from "./MemberGetStarted";
import { NeedsMyAnswerEmpty, needsCount, readAsksParam } from "./NeedsMyAnswer";
import { NewDesign } from "./NewDesign";
import {
  DocsGate,
  NewDocButton,
  useCanCreate,
  useDocsCreationAllowed,
  useGate,
} from "./NewDoc";
import { MorePins, PinReadError } from "./Pins";
import { usePromptCopy } from "./PromptCard";
import { ALERT, BAR, Empty, GRID, H1, LIST, PAGE } from "./ui";
import { uniqueItems, useSentinel } from "./useInfinite";
import { useLibraryPins } from "./useLibraryPins";
import { type Scope, useLibraryQuery } from "./useLibraryQuery";
import { useWelcomeRedirect } from "./useWelcomeRedirect";
import {
  type LibraryView,
  resolveLibraryView,
  writeStoredLibraryView,
} from "./viewPreference";
import { WhoCanSeeChips } from "./whoCanSee";

const PATH: Record<Scope, string> = {
  all: "/",
  mine: "/mine",
  shared: "/shared",
  team: "/team",
};
const TABS: { id: Scope; label: string }[] = [
  { id: "all", label: "All" },
  { id: "mine", label: "Mine" },
  { id: "shared", label: "Shared with me" },
  { id: "team", label: "Team" },
];
const ROLE_LINE = {
  viewer: "You're a viewer",
  editor: "You're an editor",
  manager: "You're a manager",
} as const;

/** Mine for callers the server won't connect: no agent wording. */
const EMPTY_NO_AGENTS: [string, React.ReactNode] = [
  "No artifacts yet",
  "Artifacts shared with you show up in Shared with me.",
];
const EMPTY: Record<Scope, [string, React.ReactNode]> = {
  all: [
    "No artifacts yet",
    "Artifacts appear here when a connected agent publishes one.",
  ],
  mine: [
    "Ask your agent to publish something",
    <>
      Artifacts you publish show up here.{" "}
      <AppLink
        href="/settings/connections"
        className="underline underline-offset-2"
      >
        Connect an agent in Settings → Connections
      </AppLink>
      .
    </>,
  ],
  shared: [
    "Nothing shared with you yet",
    "Artifacts others share with you appear here.",
  ],
  team: [
    "No team artifacts yet",
    "Artifacts shared with the whole team appear here.",
  ],
};

/**
 * The name of the caller's own connection behind `agentVia` (#589), from the
 * Settings › Connections queries: a grant's label, else its client name; a
 * token's label. Only the owner loads these, so the label stays theirs.
 * "" while the list loads; "This connection" once loaded and not found.
 */
function useConnectionName(via: string | undefined): string | undefined {
  const grant = via?.startsWith("g:") ? via.slice(2) : undefined;
  const token = via?.startsWith("t:") ? via.slice(2) : undefined;
  const clients = useOAuthClients(grant !== undefined);
  const tokens = useTokens(token !== undefined);
  if (via === undefined) return undefined;
  // No label while the list loads, so the chip never flashes the fallback.
  const q = grant !== undefined ? clients : tokens;
  if (q.isPending) return "";
  const name =
    grant !== undefined
      ? (() => {
          const c = clients.data?.find((x) => x.grantId === grant);
          return c ? (c.label ?? c.clientName) : undefined;
        })()
      : tokens.data?.find((x) => x.id === token)?.label;
  return name ?? "This connection";
}

export function Library({ scope }: { scope: Scope }) {
  const me = useMe();
  const { space } = useCurrentSpace();
  const hosted = useHosted();
  const { spaces, cap } = hosted;
  const personal = space?.kind === "personal";
  const spaceName = space
    ? personal
      ? "Personal"
      : sharedSpaceName(space.name)
    : null;
  const myRole = space
    ? (spaces.find((x) => x.id === space.id)?.myRole ?? null)
    : null;
  useDocumentTitle(
    spaceName ??
      (scope === "all"
        ? "Library"
        : (TABS.find((t) => t.id === scope)?.label ?? null)),
  );
  const navigate = useNavigate();
  const s = useSearch({ strict: false }) as {
    format?: Format;
    agent?: string;
    agentVia?: string;
    space?: string;
    audience?: AudienceFilter;
    view?: LibraryView;
    sort?: LibrarySort;
    asks?: string;
    filter?: string;
  };
  const designEnabled = useFlag("design.enabled");
  const format = s.format === "design" && !designEnabled ? undefined : s.format;
  const headerV2 = useFlag("library.header_v2");
  const inspirationEnabled = useFlag("onboarding.inspiration_v1");
  useWelcomeRedirect(scope === "all" && !inspirationEnabled);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const promptClipboard = usePromptCopy();

  useEffect(() => {
    if (!inspirationEnabled) return;
    const handler = () => setGalleryOpen(true);
    document.addEventListener("oa-open-browse-examples", handler);
    return () =>
      document.removeEventListener("oa-open-browse-examples", handler);
  }, [inspirationEnabled]);
  // The root route passes unvalidated params through: a stale filter value is
  // none. #4339: ?asks=for_me (the older ?filter=needs_answer reads as it).
  const asks = readAsksParam(s);
  const audienceParsed = AudienceFilterSchema.safeParse(s.audience);
  const audience = audienceParsed.success ? audienceParsed.data : undefined;
  const sort: LibrarySort =
    s.sort === "created" || s.sort === "title" ? s.sort : "updated";
  // And only a well-formed via.
  const agentVia = AgentViaSchema.safeParse(s.agentVia).success
    ? s.agentVia
    : undefined;
  const viaName = useConnectionName(agentVia);
  // The Agent select shows one choice, and the connection wins: an `agent` left
  // in the URL would narrow the list with nothing on screen saying so.
  const agent = agentVia ? undefined : s.agent;
  const view: LibraryView = resolveLibraryView(s.view);
  const go = (to: string, search: object) => navigate({ to, search } as never);
  const changeScope = async (id: string) => {
    // Radix moves focus before activating a tab. Each scope is a separate
    // route, so the button it focused is replaced when navigation commits.
    const hadFocus = document.activeElement?.matches('[role="tab"]');
    await go(PATH[id as Scope], {
      ...(space ? { space: space.id } : {}),
      ...(headerV2 && s.view ? { view: s.view } : {}),
      ...(headerV2 && s.sort ? { sort: s.sort } : {}),
    });
    if (hadFocus && document.activeElement === document.body) {
      document
        .querySelector<HTMLButtonElement>(
          `[data-library-scope="${id}"] [role="tab"][aria-selected="true"]`,
        )
        ?.focus({ preventScroll: true });
    }
  };
  const set = (patch: Record<string, unknown>) =>
    void navigate({
      to: PATH[scope],
      search: (prev: Record<string, unknown>) => ({ ...prev, ...patch }),
    } as never);

  const foldersEnabled = useFlag("folders.enabled");
  const sharedRoot =
    foldersEnabled && space?.kind === "shared" && scope === "all";
  const filtered = Boolean(format || agent || agentVia || asks || audience);
  const guest = me.status === "authed" && me.me.user.role === "guest";
  // #4372: the unfiltered Library root (the views that draw the Folders strip)
  // lists only unfiled pages; a filter, Shared with me, Team, a guest's home
  // and Search stay cross-folder.
  const unfiled =
    foldersEnabled &&
    !filtered &&
    !guest &&
    (scope === "all" || scope === "mine");
  const q = useLibraryQuery({
    scope,
    unfiled: unfiled || undefined,
    format,
    agent,
    agentVia,
    space: space?.id,
    audience,
    asks,
    sort: headerV2 && sort !== "updated" ? sort : undefined,
  });
  // A space-scoped 404: the caller's role in it is gone (or the space is), and
  // /me is stale. Refetch /me so it leaves the sidebar; the notice outlives the
  // param it clears, until Back to Library.
  const qc = useQueryClient();
  const [revoked, setRevoked] = useState<{ id: string; name: string } | null>(
    null,
  );
  const gone =
    space !== null &&
    q.error instanceof ApiClientError &&
    q.error.status === 404;
  const spaceId = space?.id;
  const spaceNameNow = space?.name ?? "";
  useEffect(() => {
    if (!gone || !spaceId) return;
    setRevoked((r) =>
      r?.id === spaceId ? r : { id: spaceId, name: spaceNameNow },
    );
  }, [gone, spaceId, spaceNameNow]);
  // One /me refetch per revoked space, not one per re-render of it.
  const refetchedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!revoked || refetchedFor.current === revoked.id) return;
    refetchedFor.current = revoked.id;
    void qc.invalidateQueries({ queryKey: qk.me });
  }, [revoked, qc]);
  useEffect(() => {
    if (spaceId && revoked && spaceId !== revoked.id) setRevoked(null);
  }, [spaceId, revoked]);
  const showRevoked = gone || revoked !== null;
  const authedMe = me.status === "authed" ? me.me : null;
  const meId = authedMe?.user.id;
  const rows = uniqueItems(q.data?.pages);
  const pins = useLibraryPins({
    userId: meId,
    lift: !space && scope === "all" && !filtered,
    unfiled,
    rows,
  });
  const items = pins.items;
  // Remember agents seen so far so others stay selectable while one is filtered.
  // A masked agent (another member's token, shown as "<owner>'s agent") gets
  // no chip: no filter matches it.
  const seenAgents = useRef(new Set<string>());
  const seenPublishers = useRef(new Map<string, AgentRef>());
  const seenCounts = useRef(new Map<string, number>());
  const currentCounts = new Map<string, number>();
  for (const a of items) {
    if (a.lastAgent && !a.lastAgent.masked) {
      seenAgents.current.add(a.lastAgent.name);
      const prev = seenPublishers.current.get(a.lastAgent.name);
      if (
        !prev ||
        (!prev.product && a.lastAgent.product) ||
        (!prev.animal && a.lastAgent.animal)
      ) {
        seenPublishers.current.set(a.lastAgent.name, a.lastAgent);
      }
      currentCounts.set(
        a.lastAgent.name,
        (currentCounts.get(a.lastAgent.name) ?? 0) + 1,
      );
    }
  }
  for (const [name, count] of currentCounts) {
    seenCounts.current.set(name, count);
  }
  const agents = [...seenAgents.current].sort();
  const incoming = useIncoming(
    !space && !filtered && scope === "shared" ? authedMe : null,
    "library",
  );
  const org = authedMe?.instance.name ?? "";
  // #4163: Q2 multi-member workspace check + unified Agent catalog (ONLY when flag is on).
  const workspaceTier =
    authedMe?.instance.billing?.tier ?? authedMe?.instance.tier;
  const needsTeammatesCheck =
    headerV2 &&
    authedMe !== null &&
    !guest &&
    !isHostedSolo(authedMe) &&
    workspaceTier !== "solo" &&
    workspaceTier !== "free";
  const teammatesQ = useMyTeammates(needsTeammatesCheck);
  const multiMember = isMultiMemberWorkspace(
    authedMe,
    teammatesQ.data?.members.length,
  );
  const busEnabled = headerV2 && !guest && canUseBus(authedMe);
  const busAgentsQ = useBusAgents(busEnabled);
  const busRolesQ = useBusRoles(busEnabled);
  const busAgentsError =
    busEnabled && (busAgentsQ.isError || busRolesQ.isError);
  const retryBusAgents = () => {
    if (busAgentsQ.isError) void busAgentsQ.refetch();
    if (busRolesQ.isError) void busRolesQ.refetch();
  };
  const publisherCount = seenPublishers.current.size;
  const totalCountSum = [...seenCounts.current.values()].reduce(
    (acc, n) => acc + n,
    0,
  );
  const agentCatalog = useMemo(() => {
    void publisherCount;
    void totalCountSum;
    return headerV2
      ? buildUnifiedAgentCatalog({
          busAgents: busAgentsQ.isError ? undefined : busAgentsQ.data?.agents,
          busRoles: busRolesQ.isError ? undefined : busRolesQ.data?.roles,
          busAgentsError: busAgentsQ.isError,
          busRolesError: busRolesQ.isError,
          publishers: [...seenPublishers.current.values()],
          artifactCounts: seenCounts.current,
          selectedAgent: agent,
        })
      : [];
  }, [
    headerV2,
    busAgentsQ.isError,
    busAgentsQ.data?.agents,
    busRolesQ.isError,
    busRolesQ.data?.roles,
    agent,
    publisherCount,
    totalCountSum,
  ]);
  const clearAllFilters = () =>
    set({
      format: undefined,
      agent: undefined,
      agentVia: undefined,
      audience: undefined,
      asks: undefined,
      filter: undefined,
    });
  const setAsks = (next: "for_me" | undefined) =>
    set({ asks: next, filter: undefined });
  // Guests and restricted (capped) members can't create anywhere, nor can
  // anyone on an unpaid Solo (publishing is paused for the owner too).
  const canCreate = useCanCreate();

  const canSetUpAgent = useCanSetUpAgent();
  // The plan lock (Design, #863): every publish is refused (readOnlyCap, and
  // agents fail canConnect), so the space prompt's Copy is off. The prompt
  // stays readable in the empty text.
  const frozen = useFrozen();
  const sentinel = useSentinel(q);
  const dndMenuEnabled = useFlag("library.dnd_context_menu");
  const dnd = useFolderDnd();
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const libraryFilePickerRef = useRef<HTMLInputElement>(null);
  const selectionResetKey = JSON.stringify([
    scope,
    spaceId,
    s.format,
    agent,
    agentVia,
    audience,
    asks,
    headerV2 ? sort : undefined,
  ]);
  const [selecting, setSelecting] = useState(false);
  const [prevSelectionResetKey, setPrevSelectionResetKey] =
    useState(selectionResetKey);
  if (selectionResetKey !== prevSelectionResetKey) {
    setPrevSelectionResetKey(selectionResetKey);
    if (selecting) setSelecting(false);
  }
  const hasManageableItems =
    !showRevoked && items.some((a) => artifactPermissions(a, hosted).delete);
  const effectiveSelecting = headerV2 && selecting && hasManageableItems;
  useEffect(() => {
    if (selecting && !hasManageableItems) {
      setSelecting(false);
    }
  }, [selecting, hasManageableItems]);

  const canPublishHere =
    personal || myRole === "editor" || myRole === "manager";
  // Personal-root folder creation is permitted for the personal owner even under a plan cap
  // (apps/server/src/page-reads/folders-lifecycle.ts:326); shared spaces keep uncapped publish rules.
  const canCreateFolder =
    foldersEnabled &&
    me.status === "authed" &&
    !guest &&
    (!space || personal
      ? cap === null || cap === "plan"
      : canCreate && canPublishHere);
  const showTopFolders =
    foldersEnabled &&
    !guest &&
    !filtered &&
    !showRevoked &&
    (scope === "all" || scope === "mine");
  const topFoldersQ = useTopFolders(space?.id, { enabled: showTopFolders });
  const topFolders = showTopFolders
    ? (topFoldersQ.data?.pages.flatMap((p) => p.items) ?? []).filter(
        (f) => f.kind !== "sealed",
      )
    : [];
  const libraryRoot = !filtered && !space && scope === "all" && !showRevoked;
  const inspirationRoot = inspirationEnabled && libraryRoot && canSetUpAgent;
  const onboarding = useOnboarding(inspirationRoot);
  const checkingInspiration =
    inspirationRoot &&
    (onboarding.isPending || (showTopFolders && topFoldersQ.isPending));
  const canShowEmpty =
    !pins.loading &&
    q.isSuccess &&
    !incoming.enabled &&
    topFolders.length === 0;
  // Keep the seeded page in the list. Only its ID is special, even if a
  // member gives one of their own pages the same title.
  const showInspiration =
    canShowEmpty &&
    inspirationRoot &&
    onboarding.isSuccess &&
    (!showTopFolders || topFoldersQ.isSuccess) &&
    items.every((a) => a.id === onboarding.data?.welcomeId);
  // Quick start can be visible alongside the member's seeded Welcome.
  const emptyRoot =
    libraryRoot &&
    canShowEmpty &&
    !checkingInspiration &&
    (!showTopFolders || topFoldersQ.isSuccess) &&
    (items.length === 0 || showInspiration);
  useOnboardingEvents(emptyRoot ? "empty_library" : undefined);
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const uploadSpace = useUploadSpace(space?.id);
  const noAgents = me.status === "authed" && !canConnectAgents(me.me);
  const [emptyTitle, emptyText] =
    scope === "mine" && !space && noAgents
      ? EMPTY_NO_AGENTS
      : space && scope === "all"
        ? personal
          ? [
              "Your personal folder",
              "Only you can see what's here until you share it or move it to a shared folder.",
            ]
          : canPublishHere
            ? [
                `Nothing in ${space.name} yet`,
                `Ask any AI agent to publish here, for example "publish this to ${space.name}".`,
              ]
            : [
                `Nothing in ${space.name} yet`,
                "You can view this shared folder. What its editors publish shows up here.",
              ]
        : EMPTY[scope];
  const emptyAction =
    scope === "mine" && !space ? (
      canSetUpAgent ? (
        <div className="w-full max-w-[420px]">
          <AgentSetupBody />
        </div>
      ) : undefined
    ) : space && scope === "all" && !personal && canPublishHere ? (
      <Button
        size="sm"
        variant="outline"
        className="text-[length:var(--oa-text-sm)]"
        disabled={frozen}
        onClick={() =>
          copyText(`publish this to ${space.name}`, "Prompt copied")
        }
      >
        Copy prompt
      </Button>
    ) : undefined;

  // Docs (#1100): absent from /me while the doc switch is off.
  const docsCreationAllowed = useDocsCreationAllowed();
  const docs =
    me.status === "authed" &&
    (docsCreationAllowed || me.me.instance.docs === "needs_paid")
      ? me.me.instance.docs
      : undefined;
  const gate = useGate();
  const showDocsGate =
    docs === "needs_paid" &&
    canCreate &&
    !filtered &&
    scope === "all" &&
    !showRevoked;

  // #4372: "Search all artifacts" focuses the header search, else opens Search.
  const focusSearch = () => {
    const box = document.querySelector<HTMLInputElement>(
      "input[data-library-search]",
    );
    if (box && box.offsetParent !== null) box.focus();
    else go("/search", {});
  };

  const results = (
    <>
      {showInspiration && (
        <InspirationShelf
          agentConnected={onboarding.data?.agentConnected === true}
          clipboard={promptClipboard}
          onUploadFiles={() => libraryFilePickerRef.current?.click()}
        />
      )}
      {showDocsGate && <DocsGate gateRef={gate.ref} />}
      {libraryRoot && (
        // Your own artifacts only: ones shared with you aren't your first.
        <>
          <GetStarted
            ownIds={items.filter((a) => a.owner.id === meId).map((a) => a.id)}
            loaded={q.isSuccess}
          />
          {/* #2632: a member's own card (the owner's is GetStarted). */}
          <MemberGetStarted />
          {/* #2577: asked once, after the first agent is connected. */}
          <FirstSetupAsk />
          {/* cloud#862: the owner's invites, under Get started. */}
          <InviteStrip />
        </>
      )}
      {!headerV2 && me.status === "authed" && !guest && (
        <WhoCanSeeChips
          value={audience}
          org={org}
          onChange={(next) => set({ audience: next })}
        />
      )}
      {!headerV2 && (
        <Filters
          outsider={guest}
          format={format}
          agent={agent}
          agents={agents}
          waiting={asks ? "needs_answer" : undefined}
          hasAudience={Boolean(audience)}
          onWaiting={(next) => setAsks(next ? "for_me" : undefined)}
          via={agentVia === undefined ? undefined : { label: viaName ?? "" }}
          view={view}
          onFormat={(format) => set({ format })}
          onAgent={(agent) => set({ agent, agentVia: undefined })}
          onClear={clearAllFilters}
          onView={(v) => {
            writeStoredLibraryView(v);
            set({ view: v });
          }}
        />
      )}
      <PinReadError {...pins.status} />
      {incoming.enabled && meId && (
        <Shared
          key={meId}
          uid={meId}
          view={view}
          incoming={incoming}
          localEmpty={q.isSuccess && items.length === 0}
        />
      )}
      {q.isError &&
        !showRevoked &&
        (headerV2 ? (
          <LibraryErrorV2 onRetry={() => void q.refetch()} />
        ) : (
          <div className={ALERT} role="alert">
            <span className="flex-1">
              <strong>Couldn't load the library.</strong> Your artifacts are
              safe; this is usually brief.
            </span>
            <Button
              size="sm"
              variant="outline"
              className="text-[length:var(--oa-text-sm)]"
              onClick={() => void q.refetch()}
            >
              Retry
            </Button>
          </div>
        ))}
      {(pins.loading || (q.isPending && !q.isError)) && (
        <div
          className={view === "grid" ? GRID : LIST}
          role="status"
          aria-busy="true"
          aria-label="Loading artifacts"
        >
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton
              // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
              key={i}
              className={view === "grid" ? "h-[180px]" : "h-10"}
            />
          ))}
        </div>
      )}
      {canShowEmpty &&
        !checkingInspiration &&
        !showInspiration &&
        items.length === 0 &&
        (hostedAiOn && libraryRoot && canCreate ? (
          <HostedAiEmptyLibraryCard
            spaceId={uploadSpace}
            onDraftCreated={(artifactId) =>
              void navigate({ to: viewerPath(artifactId) })
            }
          />
        ) : headerV2 && asks && !format && !agent && !agentVia && !audience ? (
          <NeedsMyAnswerEmpty
            where={spaceName ?? "Library"}
            onClear={() => setAsks(undefined)}
          />
        ) : headerV2 && filtered ? (
          <LibraryEmptyMatchV2
            title="No artifacts match these filters"
            onClear={clearAllFilters}
          />
        ) : (
          <Empty
            icon={<LibraryIcon />}
            title={
              asks
                ? "No asks need your answer."
                : filtered
                  ? "No artifacts match these filters"
                  : emptyTitle
            }
            description={
              filtered ? (
                "Try removing a filter."
              ) : canCreate ? (
                // What upload opens, before a file is picked (Design, #780).
                <>
                  {emptyText}
                  <span className="mt-[4px] block text-[length:var(--oa-text-xs)]">
                    {KINDS_LINE}
                  </span>
                </>
              ) : (
                emptyText
              )
            }
            action={filtered ? undefined : emptyAction}
          />
        ))}
      {topFolders.length > 0 && (
        <div
          className={`grid gap-[var(--oa-space-2)]${effectiveSelecting ? " libv2-folders-selecting" : ""}`}
          data-library-folders=""
        >
          <h2 className="m-0 text-[length:var(--oa-text-xs)] font-medium tracking-wide text-muted-foreground uppercase">
            Folders
          </h2>
          {dndMenuEnabled ? (
            <ul
              aria-label="Folders"
              className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-[var(--oa-space-2)] p-0 max-[860px]:grid-cols-[repeat(auto-fill,minmax(150px,1fr))]"
            >
              {topFolders.map((f) => {
                const effectiveSpaceId =
                  f.spaceId ??
                  space?.id ??
                  hosted.personalSpaceId ??
                  meId ??
                  null;
                const folderCan = folderCanForSpace(
                  { kind: f.kind, spaceId: effectiveSpaceId ?? undefined },
                  hosted,
                  meId,
                  guest,
                );
                const chipSpaceLabel =
                  space && !personal
                    ? sharedSpaceName(space.name)
                    : "My Artifacts";
                return (
                  <FolderChip
                    key={f.id}
                    folder={f}
                    spaceId={effectiveSpaceId}
                    can={folderCan}
                    readOnlyDrop={!folderCan.move && f.kind === "normal"}
                    actions={{
                      onNewSubfolder: () =>
                        dnd.openRailFolderDialog({
                          kind: "new",
                          parentId: f.id,
                          spaceId: effectiveSpaceId ?? undefined,
                        }),
                      onRename: () =>
                        dnd.openRailFolderDialog({ kind: "rename", folder: f }),
                      onMove: () =>
                        dnd.openRailFolderDialog({
                          kind: "move",
                          folder: f,
                          spaceLabel: chipSpaceLabel,
                        }),
                      onMerge: () =>
                        dnd.openRailFolderDialog({
                          kind: "merge",
                          folder: f,
                          spaceLabel: chipSpaceLabel,
                        }),
                      onShare: () =>
                        dnd.openRailFolderDialog({ kind: "share", folder: f }),
                      onTrash: () =>
                        dnd.openRailFolderDialog({ kind: "trash", folder: f }),
                    }}
                  />
                );
              })}
            </ul>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-[var(--oa-space-2)]">
              {topFolders.map((f) => (
                <AppLink
                  key={f.id}
                  href={`/f/${encodeURIComponent(f.id)}`}
                  className="flex min-w-0 items-center gap-[var(--oa-space-2)] rounded-md border border-border bg-card px-[var(--oa-space-3)] py-[var(--oa-space-2)] text-[length:var(--oa-text-sm)] font-medium text-card-foreground no-underline shadow-[var(--oa-shadow-1)] hover:bg-[var(--oa-surface-2)]"
                >
                  <FolderIcon
                    className="size-4 flex-none text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="truncate">{f.name}</span>
                </AppLink>
              ))}
            </div>
          )}
          {topFoldersQ.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="justify-self-start"
              disabled={topFoldersQ.isFetchingNextPage}
              onClick={() => void topFoldersQ.fetchNextPage()}
            >
              {topFoldersQ.isFetchingNextPage
                ? "Loading…"
                : "Load more folders"}
            </Button>
          )}
        </div>
      )}
      {q.isSuccess &&
        !pins.loading &&
        unfiled &&
        topFolders.length > 0 &&
        items.length === 0 && <LibraryOrganizedEmpty onSearch={focusSearch} />}
      {/* #4372 (DoR NMA6WY4FvwqGdMzC, state 2): root pages under Folders. */}
      {!pins.list?.pinnedCount &&
        (sharedRoot || (unfiled && topFolders.length > 0)) &&
        items.length > 0 && (
          <h2
            className="m-0 text-[length:var(--oa-text-xs)] font-medium tracking-wide text-muted-foreground uppercase"
            data-library-unfiled-heading=""
          >
            {sharedRoot ? "Pages" : "Unfiled artifacts"}
          </h2>
        )}
      {items.length > 0 && (
        <LibraryItems
          key={selectionResetKey}
          items={items}
          pins={pins.list}
          hasMore={q.hasNextPage}
          view={view}
          meId={meId}
          showSpace={!space}
          selecting={headerV2 ? effectiveSelecting : undefined}
          onSelectingChange={headerV2 ? setSelecting : undefined}
          selectionVariant={headerV2 ? "library" : undefined}
        />
      )}
      <MorePins pins={pins} />
      <div ref={sentinel} className="h-px" />
    </>
  );

  const revokedName = revoked?.name || space?.name || "this shared folder";
  const revokedPanel = (
    <Empty
      icon={<LibraryIcon />}
      title={`You no longer have access to ${revokedName}.`}
      description="Your role in it changed or the shared folder was deleted. Ask a folder manager if you think this is a mistake."
      action={
        <Button
          size="sm"
          variant="outline"
          className="text-[length:var(--oa-text-sm)]"
          onClick={() => {
            setRevoked(null);
            go("/", {});
          }}
        >
          Back to Library
        </Button>
      }
    />
  );

  return (
    <section className={PAGE}>
      {sharedRoot && !showRevoked && (
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center gap-1 text-[length:var(--oa-text-sm)] text-muted-foreground"
        >
          <SharedBreadcrumb />
          <span
            className="min-w-0 truncate"
            aria-current="page"
            title={space.name}
          >
            {space.name}
          </span>
        </nav>
      )}
      {headerV2 ? (
        <div
          className={
            sharedRoot
              ? "libv2-folder-header flex flex-wrap items-center gap-2"
              : "libv2-header-row"
          }
          data-folder-header={sharedRoot ? "" : undefined}
          data-library-header-v2=""
        >
          {sharedRoot ? (
            <>
              <div className="libv2-folder-title-wrap flex min-w-0 flex-1 items-center gap-2">
                <FolderUsers
                  className="libv2-folder-icon size-[18px] flex-none text-muted-foreground"
                  aria-hidden="true"
                />
                <h1
                  className={`${H1} libv2-folder-h1 truncate`}
                  title={space.name}
                >
                  {space.name}
                </h1>
              </div>
              {(!canPublishHere || !canCreate) && (
                <span className="text-[12px] font-medium whitespace-nowrap text-[var(--oa-text-muted)]">
                  View only
                </span>
              )}
            </>
          ) : (
            <div className="min-w-0">
              {/* #2590: a guest's home is what was shared with them. */}
              <h1 className="libv2-h1">
                {spaceName ?? (guest ? GUEST.home : "Library")}
              </h1>
              {myRole && !personal && (
                <p className="mt-[2px] text-[length:var(--oa-text-sm)] text-muted-foreground">
                  {ROLE_LINE[myRole]}
                </p>
              )}
            </div>
          )}
          <LibraryCreationCluster
            canCreateFolder={canCreateFolder}
            onNewFolder={() => setNewFolderOpen(true)}
            upload={
              guest ? (
                // #2632: where a member would publish, a guest learns how to.
                <GuestPublishNote />
              ) : (
                (!space || canPublishHere) && (
                  <DropZone
                    button
                    compact
                    allowed={canCreate}
                    spaceId={uploadSpace}
                    filePickerRef={libraryFilePickerRef}
                  />
                )
              )
            }
            menu={
              /* Shared Create Artifact Menu (DoR v2 Vi3h2zUWV3yYwz5R); hidden in read-only spaces (Design D4). */
              canCreate &&
              (!space || canPublishHere) && (
                <CreateArtifactMenu
                  trigger="header"
                  docs={docs}
                  spaceId={uploadSpace}
                  canCreateFolder={canCreateFolder}
                  onGate={showDocsGate ? gate.show : undefined}
                  onUploadFiles={() => libraryFilePickerRef.current?.click()}
                  onNewFolder={() => setNewFolderOpen(true)}
                />
              )
            }
          />
        </div>
      ) : (
        <div className={BAR}>
          <div className="min-w-0">
            {/* #2590: a guest's home is what was shared with them. */}
            <h1 className={H1}>
              {spaceName ?? (guest ? GUEST.home : "Library")}
            </h1>
            {myRole && !personal && (
              <p className="mt-[2px] text-[length:var(--oa-text-sm)] text-muted-foreground">
                {ROLE_LINE[myRole]}
              </p>
            )}
          </div>
          <span className="flex-1" />
          {canCreate && !frozen && (!space || canPublishHere) && (
            <NewDesign spaceId={uploadSpace} />
          )}
          {canCreateFolder && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setNewFolderOpen(true)}
            >
              <FolderPlus className="size-4" aria-hidden="true" />
              New folder
            </Button>
          )}
          {/* No Upload inside a space you can only view (Design D4). */}
          {docs && canCreate && (!space || canPublishHere) && (
            <NewDocButton
              docs={docs}
              spaceId={uploadSpace}
              onGate={gate.show}
            />
          )}
          {guest ? (
            // #2632: where a member would publish, a guest learns how to.
            <GuestPublishNote />
          ) : (
            (!space || canPublishHere) && (
              <DropZone button allowed={canCreate} spaceId={uploadSpace} />
            )
          )}
        </div>
      )}
      {/* One tree whether or not /me has loaded: the results never remount
          when the tabs appear (a remount detaches every card mid-use). */}
      <Tabs
        value={scope}
        data-library-scope={scope}
        onValueChange={changeScope}
        className="gap-[var(--oa-space-4)]"
      >
        {headerV2 ? (
          <LibraryToolbarV2
            leftElement={
              sharedRoot ? (
                <span
                  className="flex-1 text-[12px] text-muted-foreground"
                  data-folder-count=""
                >
                  {q.isSuccess
                    ? folderCountLabel(topFolders.length, items.length)
                    : " "}
                </span>
              ) : undefined
            }
            filterPopoverLabel={sharedRoot ? "Filter folder" : undefined}
            pendingShares={incoming.count}
            authedMember={me.status === "authed" && !guest}
            inSpace={Boolean(space)}
            multiMember={multiMember}
            format={s.format}
            audience={audience}
            agent={agent}
            via={agentVia === undefined ? undefined : { label: viaName ?? "" }}
            asks={asks}
            needsCount={
              q.isSuccess ? needsCount(rows, Boolean(q.hasNextPage)) : undefined
            }
            sort={sort}
            view={view}
            agentCatalog={agentCatalog}
            busAgentsError={busAgentsError}
            onRetryBusAgents={retryBusAgents}
            onFormat={(format) => set({ format })}
            onAudience={(next) => set({ audience: next })}
            onAgent={(next) => set({ agent: next, agentVia: undefined })}
            onAsks={setAsks}
            onClearAll={clearAllFilters}
            onSort={(next) =>
              set({ sort: next === "updated" ? undefined : next })
            }
            onView={(v) => {
              writeStoredLibraryView(v);
              set({ view: v });
            }}
            canSelect={hasManageableItems}
            selecting={effectiveSelecting}
            onSelectingChange={setSelecting}
          />
        ) : (
          /* The strip scrolls, so the hairline is an inset shadow, the
              underline sits on the bottom edge and the focus ring is inset. */
          /* A guest has one list and its heading says so: no tab strip. */
          me.status === "authed" &&
          !guest && (
            <TabsList
              variant="line"
              className="h-[34px] w-full justify-start gap-[var(--oa-space-4)] overflow-x-auto rounded-none p-0 shadow-[inset_0_-1px_0_var(--color-border)] [scrollbar-width:none]"
            >
              {TABS.filter(
                (t) =>
                  (!guest || t.id === "shared") &&
                  // Inside a space: All, Mine and Shared with me.
                  !(space && t.id === "team"),
              ).map((t) => (
                <TabsTrigger
                  key={t.id}
                  value={t.id}
                  className="h-full flex-none px-0 text-[length:var(--oa-text-sm)] group-data-[orientation=horizontal]/tabs:after:bottom-0 group-data-[orientation=horizontal]/tabs:after:h-[2px] focus-visible:outline-offset-[-2px]"
                >
                  {t.label}
                  {t.id === "shared" && <PendingBadge count={incoming.count} />}
                </TabsTrigger>
              ))}
            </TabsList>
          )
        )}
        {/* Not a tab stop: Tab goes from the tabs straight to the filters. */}
        <TabsContent value={scope} tabIndex={-1} className={PAGE}>
          {showRevoked ? revokedPanel : results}
        </TabsContent>
      </Tabs>
      {foldersEnabled && newFolderOpen && (
        <FolderNameDialog
          mode="create"
          spaceId={space?.id}
          onClose={() => setNewFolderOpen(false)}
        />
      )}
      {inspirationEnabled && galleryOpen && (
        <BrowseExamplesGallery
          clipboard={promptClipboard}
          onClose={() => setGalleryOpen(false)}
        />
      )}
    </section>
  );
}

import {
  AUTH,
  type Me,
  SETTINGS_REDESIGN_FLAG,
  SIGN_IN_PAGE,
} from "@oa/shared";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Sidebar as ShSidebar,
  SidebarBrand,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarSeparator,
  SidebarTrigger,
  useSidebar,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import {
  Outlet,
  useNavigate,
  useRouter,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import {
  Archive,
  FolderOpen,
  Inbox as InboxIcon,
  LayoutGrid,
  RadioIcon,
  Settings,
  Share,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  Activity,
  type ChangeEvent,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { ApiClientError } from "../api/client";
import { hasFeature } from "../api/contract";
import { useDesktopDownloadClick } from "../api/onboardingEvents";
import { useOnboardingWizard } from "../api/onboardingWizard";
import { qk } from "../api/queries";
import { useFlag, useKnownViewer } from "../api/useFlag";
import { BreakGlass } from "../auth/BreakGlass";
import { canPublishTo, useHosted } from "../auth/permissions";
import { useRedirect } from "../auth/redirect";
import { useSignOut } from "../auth/signOut";
import { useMe } from "../auth/useMe";
import { canUseBus } from "../bus/access";
import { isEmbed, isFullPath } from "../embed";
import { FolderDndProvider, useFolderDnd } from "../folders/FolderDndContext";
import { FolderNameDialog } from "../folders/FolderNameDialog";
import {
  compactRailInvalidReason,
  FolderTree,
  useActiveFolderPath,
} from "../folders/FolderTree";
import {
  MEMORY_DRAG_TYPE,
  useMemoryGlobalDrag,
} from "../folders/memoryDragStore";
import { inboxTotalCount } from "../foryou/model";
import { useMemoryPendingCount } from "./useMemoryPendingCount";
import "../folders/folderTree.css";
import { MeetingCaptureHost } from "../capture/MeetingCaptureModal";
import { UrlCaptureModalHost } from "../capture/UrlCaptureModal";
import { ForYouBell, NotificationOpen } from "../foryou/ForYou";
import { markPostLoginHandoff } from "../handoff/browser";
import { Handoff, OpenInApp } from "../handoff/Handoff";
import { LibraryContextMenuProvider } from "../library/ContextMenu";
import {
  CreateArtifactMenu,
  CreateArtifactSheet,
} from "../library/CreateArtifactMenu";
import { canMeCreate } from "../library/NewDoc";
import { SearchBox } from "../library/SearchBox";
import { OnboardingWizard } from "../onboarding/OnboardingWizard";
import { EdgePanel } from "../pages/Edge";
import { NotPublic } from "../pages/NotPublic";
import { PaletteHost } from "../palette/CommandPalette";
import { usePaletteCreateHost } from "../palette/usePaletteCreateHost";
import { useDeparted } from "../settings/departed";
import { settingsBreadcrumbFor } from "../settings/redesignNav";
import { SettingsLayout } from "../settings/SettingsLayout";
import {
  DesktopScope,
  DesktopSettingsSectionContext,
  SettingsBannersContext,
  SettingsReturn,
} from "../settings/SettingsReturn";
import { MEASURE } from "../settings/ui";
import { useIncoming } from "../sharing/useIncoming";
import { useUploadSpace } from "../spaces/SpacePicker";
import { useCurrentSpace } from "../spaces/useCurrentSpace";
import { filterIgnored } from "../upload/collect";
import { convertHeicPhotos } from "../upload/heic";
import { UploadDialog } from "../upload/UploadDialog";
import { GUEST } from "../viewer/guest";
import { ATTENTION, AttentionDot } from "./AttentionDot";
import { CpuBanner } from "./CpuBanner";
import { DesktopSidebar } from "./DesktopSidebar";
import {
  DesktopWorkspaceProvider,
  useDesktopWorkspace,
} from "./DesktopWorkspace";
import { DisplayNamePrompt } from "./DisplayNamePrompt";
import { GuestSharesBanner } from "./GuestSharesBanner";
import { ImpersonationBanner } from "./ImpersonationBanner";
import { PlanBanner } from "./PlanBanner";
import { QuotaBanner } from "./QuotaBanner";
import { SyncBanner, SyncDot, syncDot } from "./SyncBanner";
import { useShellHeaderRecovery } from "./shellHeader";
import { useNavigationShortcuts } from "./shortcuts";
import {
  StickySlots,
  StickySubbarSlot,
  StickyTopBarProvider,
  useStickyTopBarShell,
} from "./stickyTopBar";
import { Toaster, toast } from "./toast";
import { UpdateBanner } from "./UpdateBanner";
import { UpdateChip, UpdateDot } from "./UpdateChip";
import { UserAvatar } from "./UserAvatar";
import { instanceUpdate, shouldNudge } from "./update";

// #4525: every rail icon is a Lucide icon at one weight: 16px, stroke 1.75 on
// Lucide's 24px grid (about 1.2px rendered), like the folder icons below.
const RAIL_ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;
const I = {
  inbox: <InboxIcon {...RAIL_ICON} />,
  lib: <LayoutGrid {...RAIL_ICON} />,
  share: <Share {...RAIL_ICON} />,
  archive: <Archive {...RAIL_ICON} />,
  trash: <Trash2 {...RAIL_ICON} />,
  // #1293: Lucide "radio".
  agents: <RadioIcon {...RAIL_ICON} />,
  gear: <Settings {...RAIL_ICON} />,
  memory: <Sparkles {...RAIL_ICON} className="oa-memory-icon" />,
};

/** Routes that render without the app shell (edge pages, viewer owns its chrome). */
const bareRoute = (p: string) => publicRoute(p) || p === "/no-access";
/**
 * #4296: the artifact viewer at its readable link, `/@<handle>/<slug>`.
 * The router may hand the `@` over encoded.
 */
const SLUG_VIEWER = /^\/(?:@|%40)[^/]+\/[^/]+\/?$/i;
/** The artifact viewer, which owns its chrome: `/a/<id>…` or `/@<handle>/<slug>`. */
const viewerRoute = (raw: string) => {
  const p = raw.toLowerCase(); // the router matches case-insensitively
  return p.startsWith("/a/") || SLUG_VIEWER.test(p);
};
/** Routes an anonymous visitor may see (a viewer route decides for itself). */
const publicRoute = (raw: string) => {
  const p = raw.toLowerCase(); // the router matches case-insensitively
  // A direct agent link renders the same missing page for every outsider.
  return (
    p === "/sign-in" ||
    p === "/no-access" ||
    viewerRoute(p) ||
    /^\/agents\/(profile|session|role)\/[^/]+\/?$/.test(p)
  );
};

/** The app's one Toaster sits beside every layout below. */
export function AppLayout() {
  return (
    <>
      <DesktopWorkspaceProvider>
        <Handoff>
          <SettingsReturn>
            <Layout />
          </SettingsReturn>
        </Handoff>
      </DesktopWorkspaceProvider>
      <Toaster />
      {/* #4513: Cmd+K / Ctrl+K, only while app.command_palette is on. */}
      <PaletteHost />
      {/* #5722: URL Quick Capture dialog, only while capture.url is on. */}
      <UrlCaptureModalHost />
      {/* #5723: zero-bot meeting transcript capture, only while capture.meetings is on. */}
      <MeetingCaptureHost />
      {/* #2512 slice 3: a notification clicked while the app is open opens its page here. */}
      <NotificationOpen />
    </>
  );
}

function Layout() {
  const state = useMe();
  const redirect = useRedirect();
  const loc = useRouterState({ select: (s) => s.location });
  // The rendered leaf match: mid-navigation `location` is already the target while
  // the old match still renders, which would remount it under the other layout.
  const path =
    useRouterState({ select: (s) => s.matches.at(-1)?.pathname }) ??
    loc.pathname;
  const embed = isEmbed();
  // Break-glass outlives a /me refetch (pending, with no data), so the card
  // isn't swapped for the shell while /me is asked again.
  const breakGlass = useRef<boolean | null>(null);
  if (state.status === "breakGlass") breakGlass.current = state.fresh;
  else if (state.status !== "loading") breakGlass.current = null;
  const anonymous =
    !embed && state.status === "anonymous" && !publicRoute(path);

  // The requested address, not the matched route: an unknown path matches no
  // leaf but the root, which would send everyone back to "/" after sign-in.
  // The server and the sign-in page both pass `next` through safeNext.
  // #3029: a path with no route (only the root matches) goes to the sign-in
  // page flagged dead, with no `next`: a line says so and sign-in lands on "/".
  const router = useRouter();
  const dead = router
    .matchRoutes(loc.pathname)
    .every((m) => m.routeId === "__root__");
  useEffect(() => {
    if (anonymous) {
      markPostLoginHandoff(dead ? "/" : loc.pathname + loc.searchStr);
      redirect(
        dead
          ? `${SIGN_IN_PAGE}?dead=1`
          : `${AUTH.login}?next=${encodeURIComponent(loc.pathname + loc.searchStr)}`,
      );
    }
  }, [anonymous, dead, redirect, loc.pathname, loc.searchStr]);

  const navigate = useNavigate();
  useNavigationShortcuts(
    !embed && state.status === "authed" && state.me.user.role !== "guest",
    state.status === "authed" && canUseBus(state.me),
    navigate,
  );
  const guestHome =
    state.status === "authed" &&
    state.me.user.role === "guest" &&
    ["/", "/inbox", "/mine", "/team"].includes(path);
  const hasSpaceDeepLink = Boolean(
    new URLSearchParams(loc.searchStr).get("space")?.trim(),
  );
  const wizardEntryRoute =
    !dead &&
    (path === "/" || path === "/mine" || path === "/team") &&
    !hasSpaceDeepLink;
  const wizardEligible =
    !embed &&
    !bareRoute(path) &&
    state.status === "authed" &&
    state.me.user.role !== "guest";
  const wizardState = useOnboardingWizard(wizardEligible);
  const [wizardBannerError, setWizardBannerError] = useState<string | null>(
    null,
  );
  useEffect(() => {
    if (guestHome) void navigate({ to: "/shared" as string, replace: true });
  }, [guestHome, navigate]);

  if (anonymous || guestHome) return null;
  // The owner locked out by a directory mismatch: the card, with no app shell.
  if (!embed && breakGlass.current !== null)
    return (
      <main id="oa-main">
        <BreakGlass
          fresh={breakGlass.current}
          path={path}
          search={loc.searchStr}
        />
      </main>
    );
  // Framed: /a/<id>/full alone, with no app chrome or banners.
  if (embed)
    return (
      <main id="oa-main">{isFullPath(path) ? <Outlet /> : <NotPublic />}</main>
    );
  if (bareRoute(path))
    return (
      // The artifact view owns its height: a flex column of the viewport, so a
      // banner above the viewer takes its own height out of the viewer's
      // instead of pushing the bottom of the frame below the fold.
      <>
        <main
          id="oa-main"
          className={viewerRoute(path) ? "oa-bare" : undefined}
        >
          {state.status === "authed" && <ImpersonationBanner me={state.me} />}
          <QuotaBanner />
          {/* The artifact view owns its chrome; the banner sits above it, never over the frame. */}
          {/* Not on /full: its fixed toolbar would cover the dismiss button. */}
          {state.status === "authed" && !isFullPath(path) && (
            <UpdateBanner
              me={state.me}
              className="!mb-0 px-5 pt-[var(--oa-space-2)]"
            />
          )}
          <Outlet />
        </main>
        {state.status === "authed" &&
          viewerRoute(path) &&
          !isFullPath(path) && (
            <DisplayNamePrompt key={state.me.user.id} me={state.me} />
          )}
      </>
    );
  if (state.status === "error")
    return (
      <main id="oa-main">
        <QuotaBanner />
        <LoadError
          quota={
            state.error instanceof ApiClientError &&
            state.error.code === "quota_exceeded"
          }
        />
      </main>
    );
  const me = state.status === "authed" ? state.me : null;
  const sessionLoadingOnWizardEntry =
    state.status === "loading" && wizardEntryRoute;
  const wizardPending =
    sessionLoadingOnWizardEntry ||
    (me !== null &&
      wizardState.eligible &&
      wizardEntryRoute &&
      wizardState.query.isPending);
  const showWizard =
    me !== null &&
    wizardState.eligible &&
    wizardEntryRoute &&
    wizardState.query.data?.shouldShow === true;
  if (wizardPending) {
    return (
      <>
        <ImpersonationBanner me={me} />
        <main
          id="oa-main"
          data-onboarding-wizard-loading=""
          aria-busy="true"
          className="oa-wiz-shell"
        />
      </>
    );
  }
  if (showWizard && wizardState.query.data) {
    return (
      <>
        <ImpersonationBanner me={me} />
        <OnboardingWizard
          me={me}
          wizard={wizardState.query.data}
          externalError={wizardBannerError}
          onExternalError={setWizardBannerError}
          onRefresh={() => void wizardState.query.refetch()}
        />
      </>
    );
  }
  const suppressDisplayNamePrompt =
    wizardState.eligible &&
    wizardEntryRoute &&
    (wizardState.query.isPending ||
      wizardState.query.data?.shouldShow === true);
  return (
    <>
      <ImpersonationBanner me={me} />
      <LibraryContextMenuProvider>
        <FolderDndProvider>
          <SidebarProvider>
            <ShellWithCreate
              me={me}
              path={path}
              suppressDisplayNamePrompt={suppressDisplayNamePrompt}
            />
          </SidebarProvider>
        </FolderDndProvider>
      </LibraryContextMenuProvider>
    </>
  );
}

function ShellWithCreate({
  me,
  path,
  suppressDisplayNamePrompt = false,
}: {
  me: Me | null;
  path: string;
  suppressDisplayNamePrompt?: boolean;
}) {
  const desktopScope = useContext(DesktopScope);
  const { section: desktopSection } = useContext(DesktopSettingsSectionContext);
  const settingsRedesign = useFlag(SETTINGS_REDESIGN_FLAG);
  const isSettingsPath = desktopScope || /^\/settings(\/|$)/i.test(path);
  const settingsRedesignShell =
    settingsRedesign && isSettingsPath && me?.user.role !== "guest";
  const bannerMeasure = settingsRedesignShell
    ? ""
    : isSettingsPath
      ? MEASURE
      : "";
  const settingsCrumb = settingsRedesignShell
    ? settingsBreadcrumbFor(path, desktopScope, desktopSection)
    : null;
  const { openMobile, setOpenMobile } = useSidebar();
  // The sidebar and mobile trigger share one set of transfer summary requests.
  const hasDeparted = useDeparted(me).people.length > 0;
  const { space: currentSpace } = useCurrentSpace();
  const { spaces, personalSpaceId, cap } = useHosted();
  const uploadSpace = useUploadSpace(currentSpace?.id);
  const desktopDownloadClick = useDesktopDownloadClick();
  const { activeFolderId, activeFolder } = useActiveFolderPath(path);
  const baseCanCreate = canMeCreate(me);
  const inActiveFolder = Boolean(activeFolderId);
  const activeSpaceWritable =
    currentSpace === null ||
    (currentSpace.kind === "personal"
      ? canPublishTo({ kind: "personal", myRole: null }, cap)
      : Boolean(
          spaces.find((x) => x.id === currentSpace.id && canPublishTo(x, cap)),
        ));
  // Fail closed on /f/:folderId until folder permissions resolve so a quick
  // selection can never fall back to root creation outside the open folder.
  // Never offer CreateArtifactMenu inside a sealed Memory folder (`kind === "sealed"`).
  const targetFolder = inActiveFolder ? activeFolder : undefined;
  const isSealedFolder = targetFolder?.kind === "sealed";
  const canCreateArtifacts =
    baseCanCreate &&
    (inActiveFolder
      ? !isSealedFolder && Boolean(targetFolder?.can?.createPage)
      : activeSpaceWritable);
  const canCreateFolder =
    baseCanCreate &&
    (inActiveFolder
      ? !isSealedFolder && Boolean(targetFolder?.can?.createFolder)
      : activeSpaceWritable);
  const canCreate = canCreateArtifacts || canCreateFolder;
  const isPersonalFolder =
    Boolean(targetFolder?.spaceId) &&
    (targetFolder?.spaceId === personalSpaceId ||
      targetFolder?.spaceId === me?.user.id);
  const targetSpaceId = targetFolder
    ? targetFolder.spaceId && !isPersonalFolder
      ? targetFolder.spaceId
      : undefined
    : uploadSpace;

  const [mobileCreateOpen, setMobileCreateOpen] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [uploadBatch, setUploadBatch] = useState<{
    n: number;
    files: File[];
  } | null>(null);
  const nextBatch = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mobileCreateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const headerRef = useRef<HTMLElement>(null);
  const sticky = useStickyTopBarShell(headerRef);
  const recoverShellHeader = useShellHeaderRecovery(headerRef);
  const prevMobileCreateOpen = useRef(mobileCreateOpen);
  const prevOpenMobile = useRef(openMobile);
  useEffect(() => {
    if (
      (prevMobileCreateOpen.current && !mobileCreateOpen) ||
      (prevOpenMobile.current && !openMobile)
    ) {
      recoverShellHeader();
    }
    prevMobileCreateOpen.current = mobileCreateOpen;
    prevOpenMobile.current = openMobile;
  }, [mobileCreateOpen, openMobile, recoverShellHeader]);

  const triggerUploadFiles = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  // #4513: the palette creates where the + New menu would (flag off: nothing registers).
  usePaletteCreateHost({
    docs: canCreateArtifacts ? me?.instance.docs : undefined,
    canCreateArtifacts,
    canCreateFolder,
    spaceId: targetSpaceId,
    folderId: targetFolder?.id,
    folderName: targetFolder?.name,
    onUploadFiles:
      canCreate && canCreateArtifacts ? triggerUploadFiles : undefined,
    onNewFolder:
      canCreate && canCreateFolder ? () => setNewFolderOpen(true) : undefined,
  });

  const openMobileCreate = useCallback(
    (triggerEl: HTMLButtonElement | null) => {
      mobileCreateTriggerRef.current = triggerEl;
      setMobileCreateOpen(true);
    },
    [],
  );

  const handleMobileCreateActionSelect = useCallback(() => {
    setOpenMobile(false);
  }, [setOpenMobile]);

  const handleMobileCreateEscapeFocus = useCallback(() => {
    const trigger = mobileCreateTriggerRef.current;
    if (trigger?.isConnected) trigger.focus();
  }, []);

  const handleFilesPicked = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    const picked = filterIgnored([...(e.target.files ?? [])]);
    e.target.value = "";
    if (picked.length === 0) {
      toast({ title: "No files to upload" });
      return;
    }
    void convertHeicPhotos(picked)
      .then(({ files: next, converted }) => {
        if (converted.length > 0) {
          toast({
            title: `${converted.length} HEIC photo${converted.length === 1 ? "" : "s"} converted to JPEG`,
          });
        }
        setUploadBatch({ n: nextBatch.current++, files: next });
      })
      .catch(() => {
        toast({
          title: "Could not prepare files for upload",
          tone: "danger",
        });
      });
  }, []);

  return (
    <StickyTopBarProvider value={sticky.context}>
      <ContentScrollReset path={path} />
      <a
        href="#oa-main"
        className="sr-only z-[60] rounded-sm bg-[var(--oa-surface)] px-[var(--oa-space-2)] py-[var(--oa-space-1)] text-[var(--oa-text)] shadow-[var(--oa-shadow-2)] focus:not-sr-only focus:fixed focus:top-[var(--oa-space-2)] focus:left-[var(--oa-space-2)]"
      >
        Skip to content
      </a>
      <Sidebar
        me={me}
        hasDeparted={hasDeparted}
        path={desktopScope ? "/settings/desktop" : path}
        canCreate={canCreate}
        canCreateArtifacts={canCreateArtifacts}
        canCreateFolder={canCreateFolder}
        createSpaceId={targetSpaceId}
        createFolderId={targetFolder?.id}
        createFolderName={targetFolder?.name}
        mobileCreateOpen={mobileCreateOpen}
        onUploadFiles={triggerUploadFiles}
        onNewFolder={() => setNewFolderOpen(true)}
        onOpenMobileCreate={openMobileCreate}
      />
      {/* The inset panel (Design's sidebar B), SidebarInset's box as a div so
      the header stays the banner, outside <main>. From 768px it floats
      8px in from the chrome (0 on the sidebar side unless collapsed),
      viewport-tall, and its content (not the panel) scrolls under the
      header. Below 768px it is full-bleed and the page scrolls. */}
      <div className="oa-shell relative flex w-full min-w-0 flex-1 flex-col bg-[var(--oa-bg)] md:m-[var(--oa-space-2)] md:ml-0 md:h-[calc(100svh-2*var(--oa-space-2))] md:rounded-[var(--oa-radius-lg)] md:border md:border-[var(--oa-border)] md:peer-data-[state=collapsed]:ml-[var(--oa-space-2)]">
        <header
          ref={headerRef}
          data-sticky={sticky.enabled ? sticky.mode : undefined}
          className="oa-shell-header sticky top-0 z-[5] flex flex-none items-center gap-[10px] border-0 border-b border-[var(--oa-divider)] bg-[var(--oa-bg)] px-[var(--oa-space-5)] max-md:px-[var(--oa-space-3)] md:static md:rounded-t-[calc(var(--oa-radius-lg)-1px)]"
        >
          <MenuTrigger me={me} hasDeparted={hasDeparted} />
          {sticky.enabled && (
            <StickySlots
              setSlot={sticky.setSlot}
              setSelectionSlot={sticky.setSelectionSlot}
            />
          )}
          <TopBar
            me={me}
            sticky={sticky}
            settingsRedesignShell={settingsRedesignShell}
            settingsCrumb={settingsCrumb}
          />
        </header>
        {sticky.enabled && (
          <StickySubbarSlot
            setSubbarSlot={sticky.setSubbarSlot}
            mode={sticky.mode}
          />
        )}
        {/* Focusable (not tabbable) so the keyboard can scroll it. Positioned
        from 768px, where it scrolls: an absolute .sr-only inside sits in
        this scroller instead of stretching the document past it (#2191). */}
        <main
          id="oa-main"
          data-shell-main=""
          data-settings-redesign={settingsRedesignShell ? "true" : undefined}
          onClickCapture={desktopDownloadClick}
          tabIndex={-1}
          className="min-w-0 flex-1 outline-none md:relative md:min-h-0 md:overflow-auto md:rounded-b-[calc(var(--oa-radius-lg)-1px)] md:[scrollbar-gutter:stable]"
        >
          <QuotaBanner />
          <div
            className="oa-page"
            data-settings-redesign={settingsRedesignShell ? "true" : undefined}
          >
            {(() => {
              const banners = (
                <>
                  {/* In the page's content column: the settings measure there.
                  The Directory page's own status header replaces the sync banner. */}
                  {!/^\/settings\/directory\/?$/i.test(path) && (
                    <SyncBanner me={me} className={bannerMeasure} />
                  )}
                  <PlanBanner me={me} className={bannerMeasure} />
                  <GuestSharesBanner me={me} className={bannerMeasure} />
                  <CpuBanner
                    role={me?.user.role}
                    plan={me?.instance.plan}
                    usageOff={hasFeature(me, "usage_off")}
                    className={bannerMeasure}
                  />
                  {/* Last: notices that block work come first; one update banner only. */}
                  <UpdateBanner me={me} className={bannerMeasure} />
                </>
              );
              if (settingsRedesignShell) {
                return (
                  <SettingsBannersContext.Provider value={banners}>
                    {desktopScope && <SettingsLayout desktop />}
                    <Activity mode={desktopScope ? "hidden" : "visible"}>
                      <Outlet />
                    </Activity>
                  </SettingsBannersContext.Provider>
                );
              }
              return (
                <>
                  {banners}
                  {desktopScope && <SettingsLayout desktop />}
                  <Activity mode={desktopScope ? "hidden" : "visible"}>
                    <Outlet />
                  </Activity>
                </>
              );
            })()}
          </div>
        </main>
      </div>
      {me && !suppressDisplayNamePrompt && (
        <DisplayNamePrompt key={me.user.id} me={me} />
      )}
      {canCreate && (
        <>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            data-testid="sidebar-create-upload-files"
            onChange={handleFilesPicked}
          />
          <CreateArtifactSheet
            open={mobileCreateOpen}
            onOpenChange={setMobileCreateOpen}
            docs={canCreateArtifacts ? me?.instance.docs : undefined}
            canCreateArtifacts={canCreateArtifacts}
            spaceId={targetSpaceId}
            folderId={targetFolder?.id}
            folderName={targetFolder?.name}
            canCreateFolder={canCreateFolder}
            onUploadFiles={canCreateArtifacts ? triggerUploadFiles : undefined}
            onNewFolder={
              canCreateFolder ? () => setNewFolderOpen(true) : undefined
            }
            onActionSelect={handleMobileCreateActionSelect}
            onEscapeReturnFocus={handleMobileCreateEscapeFocus}
          />
          {uploadBatch && (
            <UploadDialog
              key={uploadBatch.n}
              files={uploadBatch.files}
              onClose={() => setUploadBatch(null)}
              spaceId={targetFolder?.spaceId ?? targetSpaceId}
              folderId={targetFolder?.id}
              folderName={targetFolder?.name}
            />
          )}
          {newFolderOpen && (
            <FolderNameDialog
              mode="create"
              parentId={targetFolder?.id}
              spaceId={targetFolder?.spaceId ?? targetSpaceId}
              onClose={() => setNewFolderOpen(false)}
            />
          )}
        </>
      )}
    </StickyTopBarProvider>
  );
}

/** Opens/collapses the sidebar. On phones, an update (Design's A) puts a dot
    on it; so does anything that lights Settings: sync trouble (D13 B) or
    departed people with artifacts to transfer. */
function MenuTrigger({
  me,
  hasDeparted,
}: {
  me: Me | null;
  hasDeparted: boolean;
}) {
  const { isMobile } = useSidebar();
  const update = instanceUpdate(me);
  const sync = syncDot(me);
  const dot = isMobile && shouldNudge(update);
  // A sync tone wins; departed people alone get the accent.
  const settingsTone =
    isMobile && !dot ? (sync ?? (hasDeparted ? "accent" : null)) : null;
  return (
    <span className="relative inline-flex">
      {/* Settings' dot keeps the trigger's name and describes it instead:
          its causes (a held sweep, a departed person) can sit for days. */}
      <SidebarTrigger
        aria-label={dot ? "Open menu, update available" : "Toggle navigation"}
        aria-describedby={settingsTone ? "oa-menu-settings" : undefined}
      />
      {dot && (
        <UpdateDot
          breaking={update.breaking === true}
          ring="page"
          className="pointer-events-none absolute top-[6px] right-[5px]"
        />
      )}
      {settingsTone && (
        <span id="oa-menu-settings" hidden>
          Settings needs attention
        </span>
      )}
      {settingsTone && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-[6px] right-[5px] block size-2 rounded-full"
          style={{
            background: `var(--oa-${settingsTone})`,
            boxShadow: "0 0 0 2px var(--oa-bg)",
          }}
        />
      )}
    </span>
  );
}

/** The daily quota is an expected state, so it gets its own copy. */
function LoadError({ quota }: { quota: boolean }) {
  const client = useQueryClient();
  return (
    <EdgePanel>
      {quota ? (
        <>
          <h1>Daily limit reached</h1>
          <p>
            This instance has used today's free-plan requests. Your artifacts
            are safe; try again after the reset.
          </p>
        </>
      ) : (
        <>
          <h1>Couldn't load your account</h1>
          <p>Something went wrong reaching the server.</p>
        </>
      )}
      <div className="oa-actions">
        <button
          type="button"
          className="oa-btn oa-primary"
          onClick={() => void client.refetchQueries({ queryKey: qk.me })}
        >
          Retry
        </button>
      </div>
    </EdgePanel>
  );
}

/** From 768px the panel's content scrolls, not the window, so a new page
    starts at its top. */
function ContentScrollReset({ path }: { path: string }) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs per page
  useEffect(() => {
    const main = document.getElementById("oa-main");
    if (main) main.scrollTop = 0;
  }, [path]);
  return null;
}

/** A router link that also closes the phone sheet. */
const useGo = () => {
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  return (e: MouseEvent, to: string, open?: () => Promise<void>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    setOpenMobile(false);
    if (open) {
      void open().catch(() =>
        toast({ title: "Desktop action failed", tone: "danger" }),
      );
      return;
    }
    void navigate({ to });
  };
};

function Link({
  to,
  open,
  active,
  icon,
  label,
  count,
  countLabel,
  countTone,
  attention,
  rootDropSpaceId,
  memoryGlobalDrop,
  action,
}: {
  to: string;
  open?: () => Promise<void>;
  active: boolean;
  icon: ReactNode;
  label: string;
  count?: number;
  /** Names what `count` counts (e.g. "pending approval"); read out and shown as a tooltip. */
  countLabel?: string;
  countTone?: "warning";
  /** A lasting dot: a sync tone (D13 B) wins over true (something there needs an admin). */
  attention?: boolean | "warning" | "danger" | null;
  /** When set and DnD is enabled, allows dropping artifacts here to move them to the root of that space. */
  rootDropSpaceId?: string;
  /** #4441: this item is the Global drop target while a project memory is dragged. */
  memoryGlobalDrop?: boolean;
  /** Optional inline action rendered on the right edge of the sidebar row (e.g. Library [+]). */
  action?: ReactNode;
}) {
  const go = useGo();
  const dnd = useFolderDnd();
  const [dropState, setDropState] = useState<{
    kind: "valid" | "invalid";
    reason?: string;
  } | null>(null);
  const canDropRoot = dnd.enabled && Boolean(rootDropSpaceId);
  const memDrag = useMemoryGlobalDrag();
  const memTarget = Boolean(memoryGlobalDrop && memDrag);
  const [memOver, setMemOver] = useState(false);
  // A drag that ends without dragleave/drop must not leave the ring on.
  useEffect(() => {
    if (!memTarget) setMemOver(false);
  }, [memTarget]);
  const memHandlers = memTarget
    ? {
        onDragOver: (e: DragEvent<HTMLLIElement>) => {
          if (!e.dataTransfer.types.includes(MEMORY_DRAG_TYPE)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (!memOver) setMemOver(true);
        },
        onDragLeave: (e: DragEvent<HTMLLIElement>) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setMemOver(false);
        },
        onDrop: (e: DragEvent<HTMLLIElement>) => {
          e.preventDefault();
          setMemOver(false);
          memDrag?.drop(e.dataTransfer.getData(MEMORY_DRAG_TYPE));
        },
      }
    : {};
  const dropInfo = canDropRoot
    ? {
        folderId: null,
        name: "My Artifacts",
        spaceId: rootDropSpaceId ?? null,
        isRail: true,
      }
    : null;
  const activeDrop = canDropRoot && dnd.dragging ? dropState : null;
  const handleDragOver = (e: DragEvent<HTMLLIElement>) => {
    if (!dropInfo || !dnd.ownsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const res = dnd.validateDrop(dropInfo);
    if (res.valid) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      if (dropState?.kind !== "valid") setDropState({ kind: "valid" });
    } else {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      if (dropState?.kind !== "invalid" || dropState.reason !== res.reason) {
        setDropState({ kind: "invalid", reason: res.reason });
      }
    }
  };
  const handleDragLeave = (e: DragEvent<HTMLLIElement>) => {
    if (!dropState) return;
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDropState(null);
  };
  const handleDrop = (e: DragEvent<HTMLLIElement>) => {
    if (!dropInfo || !dnd.ownsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropState(null);
    void dnd.dropOnTarget(dropInfo);
  };
  return (
    <SidebarMenuItem
      data-drop-target={
        canDropRoot ? "root" : memTarget ? "memory-global" : undefined
      }
      data-drop-state={
        activeDrop?.kind ?? (memTarget && memOver ? "valid" : undefined)
      }
      onDragOver={canDropRoot ? handleDragOver : undefined}
      onDragLeave={canDropRoot ? handleDragLeave : undefined}
      onDrop={canDropRoot ? handleDrop : undefined}
      {...memHandlers}
      className={
        memTarget
          ? `oa-dnd-tree-row oa-mem-rail-target${memOver ? " oa-dnd-tree-over" : ""}`
          : canDropRoot
            ? `oa-dnd-tree-row${
                activeDrop?.kind === "valid"
                  ? " oa-dnd-tree-over"
                  : activeDrop?.kind === "invalid"
                    ? " oa-dnd-tree-invalid"
                    : ""
              }`
            : undefined
      }
    >
      <SidebarMenuButton
        asChild
        isActive={active}
        className={action ? "oa-nav-has-plus" : undefined}
      >
        <a
          href={to}
          aria-current={active ? "page" : undefined}
          aria-label={attention ? `${label}${ATTENTION}` : undefined}
          onClick={(e) => go(e, to, open)}
        >
          {icon}
          <span className="min-w-0 truncate">{label}</span>
          {activeDrop?.kind === "invalid" && activeDrop.reason && (
            <span
              className="oa-dnd-rail-hint oa-dnd-rail-hint-bad ml-auto shrink-0"
              title={activeDrop.reason}
            >
              {compactRailInvalidReason(activeDrop.reason)}
            </span>
          )}
          {!activeDrop && count !== undefined && count > 0 && (
            <span
              data-inbox-count={countLabel ? undefined : ""}
              data-nav-count={countLabel ? "" : undefined}
              title={countLabel ? `${count} ${countLabel}` : undefined}
              className={
                countTone === "warning"
                  ? "ml-auto shrink-0 rounded-full bg-[var(--oa-warning-soft)] px-1.5 py-px text-[11px] font-semibold tabular-nums text-[var(--oa-warning)]"
                  : "ml-auto shrink-0 rounded-full bg-[var(--oa-sunken)] px-1.5 py-px font-[family-name:var(--oa-font-mono)] text-[11px] font-medium tabular-nums text-[var(--oa-text-2)]"
              }
            >
              {count}
              {countLabel && <span className="sr-only"> {countLabel}</span>}
            </span>
          )}
          {typeof attention === "string" ? (
            <SyncDot tone={attention} className="ml-auto shrink-0" />
          ) : (
            attention && <AttentionDot />
          )}
        </a>
      </SidebarMenuButton>
      {action}
    </SidebarMenuItem>
  );
}

function Sidebar({
  me,
  hasDeparted,
  path,
  canCreate,
  canCreateArtifacts,
  canCreateFolder,
  createSpaceId,
  createFolderId,
  createFolderName,
  mobileCreateOpen,
  onUploadFiles,
  onNewFolder,
  onOpenMobileCreate,
}: {
  me: Me | null;
  hasDeparted: boolean;
  path: string;
  canCreate: boolean;
  canCreateArtifacts: boolean;
  canCreateFolder: boolean;
  createSpaceId?: string;
  createFolderId?: string;
  createFolderName?: string;
  mobileCreateOpen: boolean;
  onUploadFiles: () => void;
  onNewFolder: () => void;
  onOpenMobileCreate: (triggerEl: HTMLButtonElement | null) => void;
}) {
  const role = me?.user.role;
  const guest = role === "guest";
  const on = (p: string) => path === p || path.startsWith(`${p}/`);
  const go = useGo();
  const home = guest ? "/shared" : "/";
  const { count: pendingShares } = useIncoming(me, "sidebar");
  const { space } = useSearch({ strict: false }) as { space?: string };
  const sharedRoots = new Map(
    (hasFeature(me, "spaces") && !guest ? (me?.spaces ?? []) : [])
      .filter((s) => s.kind === "shared" && s.id !== me?.personalSpaceId)
      .map((s) => [s.id, s]),
  );
  const inSpace =
    space &&
    sharedRoots.has(space) &&
    ["/", "/mine", "/shared", "/team"].includes(path);
  const update = instanceUpdate(me);
  const sync = syncDot(me);
  const { bridge: desktop, sync: localSync } = useDesktopWorkspace();
  const { isMobile, setOpenMobile } = useSidebar();
  const knownViewer = useKnownViewer();
  const settingsRedesign = useFlag(SETTINGS_REDESIGN_FLAG);
  const isAdmin = role === "owner" || role === "admin";
  const memoryPending = useMemoryPendingCount(knownViewer && !guest);
  const { activeFolderId, activeFolder, ancestorIds } =
    useActiveFolderPath(path);
  // #4478: inside a project memory folder the project nests under Memory (DoR gpKtJnQuMzsioG8k, State 4).
  const memoryProject =
    knownViewer &&
    activeFolder?.kind === "sealed" &&
    activeFolder.parentId !== null
      ? activeFolder
      : undefined;
  return (
    <ShSidebar variant="inset">
      <SidebarHeader
        className="h-12 justify-center gap-0 p-0 in-data-[mobile=true]:mx-2 in-data-[mobile=true]:mt-2 in-data-[mobile=true]:flex-row in-data-[mobile=true]:items-center"
        onClick={(e) => {
          if ((e.target as Element).closest("a")) go(e, home);
        }}
      >
        <SidebarBrand
          href={home}
          name={me?.instance.name || "Open Artifacts"}
        />
        {desktop && !guest && isMobile && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setOpenMobile(false)}
          >
            Done
          </Button>
        )}
      </SidebarHeader>
      {/* The phone sheet has no inset container, so it takes the desktop's
          8px itself. */}
      <SidebarContent className="in-data-[mobile=true]:px-2">
        <nav aria-label="Primary" className="min-w-0">
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                {guest ? (
                  <Link
                    to="/shared"
                    active={on("/shared")}
                    icon={I.share}
                    label={GUEST.home}
                  />
                ) : (
                  <>
                    <Link
                      to="/"
                      // The open shared root has its own current link.
                      active={
                        (path === "/" ||
                          path === "/mine" ||
                          path === "/shared" ||
                          path === "/team") &&
                        !inSpace
                      }
                      icon={I.lib}
                      label="Library"
                      count={pendingShares}
                      countLabel="pending cross-instance shares"
                      countTone="warning"
                      rootDropSpaceId={
                        me ? (me.personalSpaceId ?? me.user.id) : undefined
                      }
                      action={
                        canCreate ? (
                          <CreateArtifactMenu
                            trigger="sidebar"
                            docs={
                              canCreateArtifacts ? me?.instance.docs : undefined
                            }
                            canCreateArtifacts={canCreateArtifacts}
                            spaceId={createSpaceId}
                            folderId={createFolderId}
                            folderName={createFolderName}
                            canCreateFolder={canCreateFolder}
                            onUploadFiles={
                              canCreateArtifacts ? onUploadFiles : undefined
                            }
                            onNewFolder={
                              canCreateFolder ? onNewFolder : undefined
                            }
                            onMobileSidebarOpen={onOpenMobileCreate}
                            mobileSidebarExpanded={mobileCreateOpen}
                          />
                        ) : undefined
                      }
                    />
                    {me && (
                      <Link
                        to="/inbox"
                        active={on("/inbox")}
                        icon={I.inbox}
                        label="Inbox"
                        count={inboxTotalCount(me.inbox)}
                      />
                    )}
                    {canUseBus(me) && (
                      <Link
                        to="/agents"
                        active={on("/agents")}
                        icon={I.agents}
                        label="Agents"
                      />
                    )}
                    {knownViewer && (
                      <Link
                        to="/memory"
                        active={on("/memory")}
                        icon={I.memory}
                        label="Memory"
                        memoryGlobalDrop
                        count={memoryPending}
                        countLabel="pending approval"
                      />
                    )}
                    {memoryProject && (
                      <SidebarMenuItem data-memory-rail-project="">
                        <SidebarMenuButton
                          asChild
                          isActive
                          className="pl-[22px]"
                        >
                          <a
                            href={`/f/${memoryProject.id}`}
                            aria-current="page"
                            onClick={(e) => go(e, `/f/${memoryProject.id}`)}
                          >
                            <FolderOpen {...RAIL_ICON} />
                            <span
                              className="min-w-0 truncate"
                              title={memoryProject.name}
                            >
                              {memoryProject.name}
                            </span>
                          </a>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    )}
                  </>
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </nav>
        {me && !guest && (
          <nav aria-label="My Artifacts" className="min-w-0">
            <SidebarGroup>
              <SidebarGroupLabel>My Artifacts</SidebarGroupLabel>
              <SidebarGroupContent>
                <FolderTree
                  activeFolderId={activeFolderId}
                  ancestorIds={ancestorIds}
                />
                <DesktopSidebar />
              </SidebarGroupContent>
            </SidebarGroup>
          </nav>
        )}
        {sharedRoots.size > 0 && (
          <nav aria-label="Shared folders" className="min-w-0">
            <SidebarGroup>
              <SidebarGroupLabel>Shared folders</SidebarGroupLabel>
              <SidebarGroupContent>
                <ul className="oa-ft-list" data-folder-tree="shared">
                  {Array.from(sharedRoots.values())
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((root) => (
                      <FolderTree
                        key={root.id}
                        root={root}
                        activeRoot={Boolean(inSpace && root.id === space)}
                        inActivePath={activeFolder?.spaceId === root.id}
                        activeFolderId={activeFolderId}
                        ancestorIds={ancestorIds}
                      />
                    ))}
                </ul>
              </SidebarGroupContent>
            </SidebarGroup>
          </nav>
        )}
        {me && !guest && (
          <>
            <SidebarSeparator className="mx-2 my-1" />
            <nav aria-label="Workspace" className="min-w-0">
              <SidebarGroup>
                <SidebarGroupContent>
                  <SidebarMenu>
                    <Link
                      to="/archived"
                      active={on("/archived")}
                      icon={I.archive}
                      label="Archived"
                    />
                    <Link
                      to="/trash"
                      active={on("/trash")}
                      icon={I.trash}
                      label="Trash"
                    />
                    <Link
                      to={
                        settingsRedesign && isMobile
                          ? "/settings"
                          : isAdmin && (sync || hasDeparted)
                            ? "/settings/members"
                            : "/settings/profile"
                      }
                      active={path.startsWith("/settings")}
                      icon={I.gear}
                      label="Settings"
                      attention={isAdmin ? (sync ?? hasDeparted) : undefined}
                    />
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            </nav>
          </>
        )}
      </SidebarContent>
      {/* On phones the chip takes the nav rows' inset: 8px (content) + 8px (group). */}
      {shouldNudge(update) && (
        <SidebarFooter className="in-data-[mobile=true]:px-4 in-data-[mobile=true]:pb-3">
          <UpdateChip
            update={update}
            onSettings={(e) =>
              go(
                e,
                settingsRedesign ? "/settings/general" : "/settings/instance",
              )
            }
          />
        </SidebarFooter>
      )}
    </ShSidebar>
  );
}

function TopBar({
  me,
  sticky,
  settingsRedesignShell,
  settingsCrumb,
}: {
  me: Me | null;
  sticky: ReturnType<typeof useStickyTopBarShell>;
  settingsRedesignShell: boolean;
  settingsCrumb: { group: string; page: string } | null;
}) {
  const signOut = useSignOut();
  if (!me) return null;
  return (
    <>
      {settingsRedesignShell ? (
        <div className="oa-settings-crumb" data-testid="settings-breadcrumb">
          {settingsCrumb ? (
            <>
              <span>Settings</span>
              <span aria-hidden="true">/</span>
              <span>{settingsCrumb.group}</span>
              <span aria-hidden="true">/</span>
              <strong>{settingsCrumb.page}</strong>
            </>
          ) : (
            <strong>Settings</strong>
          )}
        </div>
      ) : sticky.enabled ? (
        // #4812: stays mounted, so the box keeps its text and scope.
        <div
          className="oa-sticky-search"
          style={
            sticky.mode === "bar" || sticky.mode === "selecting"
              ? { display: "none" }
              : undefined
          }
          {...sticky.searchProps}
        >
          <SearchBox />
        </div>
      ) : (
        <SearchBox />
      )}
      <div
        style={{
          marginLeft: "auto",
          display: sticky.mode === "selecting" ? "none" : "flex",
          gap: 8,
          alignItems: "center",
        }}
      >
        {settingsRedesignShell && (
          <div className="hidden md:block">
            <SearchBox />
          </div>
        )}
        <OpenInApp />
        <ForYouBell />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              title="Account menu"
              className="h-auto px-[2px] py-0"
            >
              {/* Named by hidden text, not aria-label, so the visible initials never contradict it. */}
              <span className="oa-sr">Account menu</span>
              <span aria-hidden="true" style={{ display: "contents" }}>
                <UserAvatar
                  name={me.user.name ?? undefined}
                  email={me.user.email}
                />
              </span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-[200px] text-[length:var(--oa-text-sm)]"
          >
            {/* Who's logged in: a label, not an item (the header hides it on phones). */}
            <DropdownMenuLabel className="truncate font-normal text-muted-foreground">
              {me.user.email}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={signOut}>Log out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}

import type { DesktopSettingsSection } from "@oa/desktop-core";
import {
  AI_BYOK_FLAG,
  HOSTED_AI_FLAG,
  type Role,
  SETTINGS_DIRECTORY_FLAG,
  SETTINGS_REDESIGN_FLAG,
} from "@oa/shared";
import { Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Bell,
  Building2,
  ChevronLeft,
  ChevronRight,
  Cpu,
  CreditCard,
  Download,
  FlaskConical,
  Folder,
  KeyRound,
  Laptop,
  Layers,
  Plug,
  Shield,
  SlidersHorizontal,
  Sparkles,
  User,
  Users,
} from "lucide-react";
import { type ReactNode, useContext, useEffect, useRef } from "react";
import { hasFeature } from "../api/contract";
import { useLoginSettings } from "../api/loginSettings";
import { useReferralsOn } from "../api/referrals";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { useMachinesAccess } from "../bus/access";
import { usePreferencesAvailable } from "../handoff/Handoff";
import { ATTENTION, AttentionDot } from "../layout/AttentionDot";
import { useDesktopWorkspace } from "../layout/DesktopWorkspace";
import { SyncDot, shownDirectoryMode, syncDot } from "../layout/SyncBanner";
import { toast } from "../layout/toast";
import { AppLink } from "../library/AppLink";
import { useNoAgentsPage } from "./AgentSetupCard";
import { DesktopSlot } from "./DesktopSlot";
import { useDeparted } from "./departed";
import {
  buildRedesignGroups,
  type SettingsNavGroup,
  type SettingsNavIcon,
} from "./redesignNav";
import {
  DesktopSettingsSectionContext,
  SettingsBannersContext,
} from "./SettingsReturn";
import { MEASURE } from "./ui";
import "./experimental.css";
import "./settingsRedesign.css";

/** Route links styled as shadcn's line tabs: the hairline is an inset
    shadow and the underline sits on it, so a wrapping second row clips
    neither; the focus ring is inset for the same reason. */
const TAB =
  "relative inline-flex h-[34px] flex-none items-center rounded-sm px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] font-medium whitespace-nowrap text-muted-foreground transition-colors after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:bg-foreground after:opacity-0 hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-ring aria-[current=page]:text-foreground aria-[current=page]:after:opacity-100 max-[600px]:px-[9px] max-[600px]:text-[12.5px]";

const TABS: {
  to: string;
  label: string;
  roles: Role[];
  /** Only where the instance reports a directory (hosted, or self-host with Workspace connected). */
  directory?: true;
  /** Hosted only: the instance reports a billing plan. */
  plan?: true;
  /** #1293: canUseBus, or revoke-only with a machine left (#1447). */
  bus?: true;
  /** #3533: canUseBus only; the page reads the bus, so revoke-only has nothing to show. */
  agents?: true;
  /** #2520: only once the server answers the login settings (an older one 404s). */
  login?: true;
  /** #3017: hidden under usage_off (hosted instances). */
  usage?: true;
  /** #2619: self-hosted instances only (hidden when hosted). */
  selfHosted?: true;
  /** #4308: Experimental; drawn with the lab icon. */
  labs?: true;
}[] = [
  {
    to: "/settings/profile",
    label: "Profile",
    roles: ["owner", "admin", "member"],
  },
  {
    to: "/settings/preferences",
    label: "Preferences",
    roles: ["owner", "admin", "member"],
  },
  {
    to: "/settings/notifications",
    label: "Notifications",
    roles: ["owner", "admin", "member"],
  },
  { to: "/settings/members", label: "Members", roles: ["owner", "admin"] },
  {
    to: "/settings/login",
    label: "Login",
    roles: ["owner", "admin"],
    login: true,
  },
  {
    to: "/settings/directory",
    label: "Directory",
    roles: ["owner", "admin"],
    directory: true,
  },
  {
    to: "/settings/connections",
    label: "AI Apps & Tokens",
    roles: ["owner", "admin", "member"],
  },
  // #3533: what the Agents page no longer carries (apps, projects, roles).
  {
    to: "/settings/agents",
    label: "Agents",
    roles: ["owner", "admin", "member"],
    agents: true,
  },
  {
    to: "/settings/connectors",
    label: "Connectors",
    roles: ["owner", "admin", "member"],
  },
  {
    to: "/settings/machines",
    label: "Machines",
    roles: ["owner", "admin", "member"],
    bus: true,
  },
  {
    to: "/settings/integrations",
    label: "Integrations",
    roles: ["owner", "admin"],
    selfHosted: true,
  },
  { to: "/settings/instance", label: "Instance", roles: ["owner", "admin"] },
  // #4308, Design of Record KYp9xQ6zYJd1Jscu v2: after Instance.
  {
    to: "/settings/experimental",
    label: "Experimental",
    roles: ["owner", "admin"],
    labs: true,
  },
  {
    to: "/settings/usage",
    label: "Usage",
    roles: ["owner", "admin"],
    usage: true,
  },
  {
    to: "/settings/plan",
    label: "Plan and billing",
    roles: ["owner", "admin"],
    plan: true,
  },
  {
    to: "/settings/audit",
    label: "Audit log",
    roles: ["owner", "admin"],
  },
];

// Reveal the selected tab when the role or a capability resolves late.
// Keep scrolling local to the strip so focus and page scroll stay put.
function revealSection(tab: HTMLAnchorElement | null) {
  const bar = tab?.parentElement;
  if (!tab || !bar) return;
  const left =
    tab.getBoundingClientRect().left - bar.getBoundingClientRect().left;
  if (left < 0 || left + tab.offsetWidth > bar.clientWidth)
    bar.scrollLeft += left;
}

const NAV_ICON_PROPS = { strokeWidth: 1.8, "aria-hidden": true } as const;

function NavIcon({ icon }: { icon: SettingsNavIcon }) {
  switch (icon) {
    case "user":
      return <User {...NAV_ICON_PROPS} />;
    case "sliders":
      return <SlidersHorizontal {...NAV_ICON_PROPS} />;
    case "bell":
      return <Bell {...NAV_ICON_PROPS} />;
    case "sparkles":
      return <Sparkles {...NAV_ICON_PROPS} />;
    case "plug":
      return <Plug {...NAV_ICON_PROPS} />;
    case "building":
      return <Building2 {...NAV_ICON_PROPS} />;
    case "users":
      return <Users {...NAV_ICON_PROPS} />;
    case "key":
      return <KeyRound {...NAV_ICON_PROPS} />;
    case "cpu":
      return <Cpu {...NAV_ICON_PROPS} />;
    case "card":
      return <CreditCard {...NAV_ICON_PROPS} />;
    case "shield":
      return <Shield {...NAV_ICON_PROPS} />;
    case "flask":
      return <FlaskConical {...NAV_ICON_PROPS} data-icon="flask-conical" />;
    case "laptop":
      return <Laptop {...NAV_ICON_PROPS} />;
    case "folder":
      return <Folder {...NAV_ICON_PROPS} />;
    case "layers":
      return <Layers {...NAV_ICON_PROPS} />;
    case "download":
      return <Download {...NAV_ICON_PROPS} />;
  }
}

function RedesignedSettingsShell({
  desktop,
  here,
  groups,
  desktopSection,
  onSelectDesktop,
}: {
  desktop: boolean;
  here: string;
  groups: SettingsNavGroup[];
  desktopSection: DesktopSettingsSection;
  onSelectDesktop: (section: DesktopSettingsSection) => void;
}) {
  const navigate = useNavigate();
  const hash = useRouterState({ select: (s) => s.location.hash });
  const banners = useContext(SettingsBannersContext);
  const contentRef = useRef<HTMLDivElement>(null);
  const isIndex = !desktop && (here === "/settings" || here === "");
  const mobileMode: "index" | "detail" = isIndex ? "index" : "detail";

  // Scroll to and focus hash anchor when present (e.g. #connectors, #machines, #directory, #integrations, #usage),
  // re-aligning as async content above the anchor settles until the user interacts.
  // Otherwise reset content pane scroll to top on navigation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll syncs on route/section/hash change
  useEffect(() => {
    const targetId = hash.replace(/^#/, "");
    const container = contentRef.current;
    if (!targetId) {
      if (container) container.scrollTop = 0;
      return;
    }

    let cancelled = false;
    let userInteracted = false;
    let focused = false;
    let lastOffsetTop: number | null = null;
    let rafId = 0;

    const align = () => {
      if (cancelled || userInteracted) return;
      const target = document.getElementById(targetId);
      if (!target) return;
      const offsetTop = target.offsetTop;
      if (lastOffsetTop !== offsetTop || !focused) {
        lastOffsetTop = offsetTop;
        target.scrollIntoView?.({ block: "start" });
      }
      if (!focused) {
        focused = true;
        if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
        target.focus?.({ preventScroll: true });
      }
    };

    const scheduleAlign = () => {
      if (cancelled || userInteracted || rafId) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          align();
        });
      } else {
        align();
      }
    };

    const stopOnUserInput = () => {
      userInteracted = true;
    };

    align();

    const mutationObserver =
      container && typeof MutationObserver !== "undefined"
        ? new MutationObserver(scheduleAlign)
        : null;
    if (container && mutationObserver) {
      mutationObserver.observe(container, { childList: true, subtree: true });
    }

    const measure = container?.querySelector(".oa-settings-measure") ?? null;
    const resizeObserver =
      measure && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleAlign)
        : null;
    if (measure && resizeObserver) {
      resizeObserver.observe(measure);
    }

    const scrollTarget: EventTarget = container ?? window;
    scrollTarget.addEventListener("wheel", stopOnUserInput, { passive: true });
    scrollTarget.addEventListener("touchmove", stopOnUserInput, {
      passive: true,
    });
    scrollTarget.addEventListener("pointerdown", stopOnUserInput, {
      passive: true,
    });
    window.addEventListener("keydown", stopOnUserInput, { passive: true });

    return () => {
      cancelled = true;
      if (rafId && typeof cancelAnimationFrame === "function")
        cancelAnimationFrame(rafId);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      scrollTarget.removeEventListener("wheel", stopOnUserInput);
      scrollTarget.removeEventListener("touchmove", stopOnUserInput);
      scrollTarget.removeEventListener("pointerdown", stopOnUserInput);
      window.removeEventListener("keydown", stopOnUserInput);
    };
  }, [here, hash, desktop, desktopSection]);

  return (
    <div
      className="oa-settings-shell"
      data-settings-redesign-shell=""
      data-mobile={mobileMode}
    >
      {/* Grouped Left Vertical Sidebar (Desktop >=768px) */}
      <nav
        className="oa-settings-nav"
        aria-label="Settings navigation"
        data-testid="settings-sidebar-nav"
      >
        {groups.map((group) => (
          // biome-ignore lint/a11y/useSemanticElements: sidebar navigation group inside <nav>, not a form fieldset
          <div
            key={group.id}
            className="oa-s-group"
            role="group"
            aria-label={group.label}
            data-settings-group={group.id}
          >
            <div className="oa-s-group-label">{group.label}</div>
            {group.items.map((item) => {
              if (item.kind === "desktop") {
                const active = desktop && desktopSection === item.section;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="oa-s-nav-item"
                    aria-current={active ? "page" : undefined}
                    data-settings-nav-item={item.id}
                    onClick={() => onSelectDesktop(item.section)}
                  >
                    <NavIcon icon={item.icon} />
                    <span className="oa-s-label">{item.label}</span>
                  </button>
                );
              }
              const active = !desktop && here === item.to;
              return (
                <AppLink
                  key={item.id}
                  href={item.to}
                  className={`oa-s-nav-item${item.labs ? " is-labs" : ""}`}
                  aria-current={active ? "page" : undefined}
                  aria-label={
                    item.dot ? `${item.label}${ATTENTION}` : undefined
                  }
                  data-settings-nav-item={item.id}
                >
                  <NavIcon icon={item.icon} />
                  <span className="oa-s-label">{item.label}</span>
                  {item.dot && (
                    <span
                      className={`oa-s-dot ${item.dot}`}
                      aria-hidden="true"
                    />
                  )}
                </AppLink>
              );
            })}
          </div>
        ))}
      </nav>

      {/* Mobile Index Drill-Down View (<=767px when at /settings) */}
      <nav
        className="oa-mobile-index"
        aria-label="Settings sections"
        data-testid="settings-mobile-index"
      >
        <h1 className="oa-m-index-title">Settings</h1>
        {groups.map((group) => (
          <div
            key={group.id}
            className="oa-m-group"
            data-settings-mobile-group={group.id}
          >
            <div className="oa-m-group-label">{group.label}</div>
            <div className="oa-m-list-card">
              {group.items.map((item) => {
                if (item.kind === "desktop") {
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="oa-m-row"
                      onClick={() => onSelectDesktop(item.section)}
                    >
                      <span className="oa-m-ic">
                        <NavIcon icon={item.icon} />
                      </span>
                      <span className="oa-m-row-text">
                        {item.label}
                        <span className="oa-m-row-sub">{item.sub}</span>
                      </span>
                      <span className="oa-m-chev" aria-hidden="true">
                        <ChevronRight strokeWidth={2} />
                      </span>
                    </button>
                  );
                }
                return (
                  <AppLink
                    key={item.id}
                    href={item.to}
                    className={`oa-m-row${item.labs ? " is-labs" : ""}`}
                    aria-label={
                      item.dot ? `${item.label}${ATTENTION}` : undefined
                    }
                  >
                    <span className="oa-m-ic">
                      <NavIcon icon={item.icon} />
                    </span>
                    <span className="oa-m-row-text">
                      {item.label}
                      <span className="oa-m-row-sub">{item.sub}</span>
                    </span>
                    {item.dot && (
                      <span
                        className={`oa-s-dot ${item.dot}`}
                        aria-hidden="true"
                      />
                    )}
                    <span className="oa-m-chev" aria-hidden="true">
                      <ChevronRight strokeWidth={2} />
                    </span>
                  </AppLink>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Detail Content Area */}
      <div className="oa-settings-content-scroll" ref={contentRef}>
        <div className="oa-settings-measure">
          <button
            type="button"
            className="oa-mobile-back"
            data-testid="settings-mobile-back"
            onClick={() => void navigate({ to: "/settings" as string })}
          >
            <ChevronLeft strokeWidth={2} aria-hidden="true" />
            Settings
          </button>
          {banners}
          {desktop ? <DesktopSlot /> : <Outlet />}
        </div>
      </div>
    </div>
  );
}

export function SettingsLayout({
  desktop = false,
}: {
  desktop?: boolean;
} = {}) {
  const state = useMe();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const role = state.status === "authed" ? state.me.user.role : null;
  const me = state.status === "authed" ? state.me : null;
  const directory = me?.instance.directory;
  const sync = syncDot(me);
  // Compare the normalized path: the router matches case-insensitively, ignoring a trailing slash.
  const here = path.toLowerCase().replace(/\/+$/, "");
  // Departed people with artifacts to transfer light the Members tab.
  const departed = useDeparted(
    state.status === "authed" ? state.me : null,
  ).people;
  const noAgents = useNoAgentsPage();
  const machines = useMachinesAccess();
  // #3933 PR 2: the consolidated Agents view folds Settings › Agents into the
  // top-level Agents page, so its Settings tab goes away when the flag is on.
  const agentsConsolidated = useFlag("agents.consolidated_view");
  const preferences = usePreferencesAvailable();
  const directoryEnabled = useFlag(SETTINGS_DIRECTORY_FLAG);
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  const connectorsOn = useFlag("ai.connectors");
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const byokOn = useFlag(AI_BYOK_FLAG);
  // cloud#862 Slice 3 (Design of Record zM5vcdAGCiDCTQP8): the owner's tab.
  const invites = useReferralsOn();
  const login = useLoginSettings(
    role === "owner" || role === "admin",
  ).isSuccess;
  const { bridge, sync: localSync } = useDesktopWorkspace();
  const { section: desktopSection, setSection: setDesktopSection } = useContext(
    DesktopSettingsSectionContext,
  );

  if (state.status === "loading") return null;
  if (role === "guest") return <Outlet />;

  if (redesign) {
    const groups = buildRedesignGroups({
      role,
      me,
      hasDeparted: departed.length > 0,
      syncTone: sync,
      noAgents,
      machinesAccess: machines,
      loginAvailable: login,
      directoryEnabled:
        directoryEnabled &&
        Boolean(directory && shownDirectoryMode(me) !== "off"),
      byokEnabled: byokOn,
      hostedAiEnabled: hostedAiOn,
      desktopAvailable: Boolean(bridge?.openDesktopSettings),
      localSync,
    });
    return (
      <RedesignedSettingsShell
        desktop={desktop}
        here={here}
        groups={groups}
        desktopSection={desktopSection}
        onSelectDesktop={(section) => {
          setDesktopSection(section);
          void bridge
            ?.openDesktopSettings?.(section)
            .catch(() =>
              toast({ title: "Desktop action failed", tone: "danger" }),
            );
        }}
      />
    );
  }

  const visible = TABS.filter(
    (t) =>
      role &&
      t.roles.includes(role) &&
      (t.to !== "/settings/preferences" || preferences) &&
      // #2009, #4838: no tab while settings.directory or directory sync is off.
      (!t.directory ||
        (directoryEnabled && directory && shownDirectoryMode(me) !== "off")) &&
      // A hosted install with no billing answer still shows the tab: Plan says paid plans open soon (#2326).
      (!t.plan || me?.instance.billing || me?.instance.hosted) &&
      (!t.bus || machines === "full" || machines === "revoke") &&
      (!t.agents ||
        hostedAiOn ||
        (machines === "full" && !agentsConsolidated)) &&
      (t.to !== "/settings/connectors" || connectorsOn) &&
      (!t.login || login) &&
      (!t.usage || !hasFeature(me, "usage_off")) &&
      (!t.selfHosted || !me?.instance.hosted) &&
      (t.to !== "/settings/connections" || !noAgents),
  );
  const personal = (path: string) =>
    [
      "/settings/profile",
      "/settings/notifications",
      "/settings/connections",
      "/settings/preferences",
    ].includes(path);
  const account = personal(here);
  const workspace = visible.find((t) => !personal(t.to));
  return (
    <div className={MEASURE}>
      <div
        className="setting-head"
        data-desktop-settings={bridge?.reportSettingsSlot ? "" : undefined}
      >
        <h1 className="text-[length:var(--oa-text-xl)] font-semibold">
          Settings
        </h1>
      </div>
      <nav
        aria-label="Settings groups"
        className={`mt-[var(--oa-space-3)] ${desktop ? "mb-[10px]" : "mb-[var(--oa-space-5)]"} flex gap-x-[var(--oa-space-1)] overflow-x-auto shadow-[inset_0_-1px_0_var(--color-border)]`}
      >
        <AppLink
          href="/settings/profile"
          className={TAB}
          aria-current={!desktop && account ? "page" : undefined}
        >
          Account
        </AppLink>
        {workspace && (
          <AppLink
            href={workspace.to}
            className={TAB}
            aria-current={!desktop && !account ? "page" : undefined}
          >
            Workspace
          </AppLink>
        )}
        {bridge?.openDesktopSettings && (
          <button
            type="button"
            className={TAB}
            aria-current={desktop ? "page" : undefined}
            onClick={() => {
              void bridge
                .openDesktopSettings?.()
                .catch(() =>
                  toast({ title: "Desktop action failed", tone: "danger" }),
                );
            }}
          >
            Desktop
          </button>
        )}
      </nav>
      {desktop ? (
        <DesktopSlot />
      ) : (
        <>
          <nav
            aria-label="Settings sections"
            className="relative mt-[-10px] mb-[var(--oa-space-5)] flex gap-x-[var(--oa-space-1)] overflow-x-auto max-[600px]:gap-x-[2px] md:flex-wrap"
          >
            {visible
              .filter((t) => personal(t.to) === account)
              .map((t) => (
                <AppLink
                  key={t.to}
                  ref={here === t.to ? revealSection : undefined}
                  href={t.to}
                  className={`${TAB} gap-[6px]`}
                  aria-current={here === t.to ? "page" : undefined}
                  aria-label={
                    (t.to === "/settings/members" && departed.length > 0) ||
                    (t.directory && sync)
                      ? `${t.label}${ATTENTION}`
                      : undefined
                  }
                >
                  {t.labs && (
                    <FlaskConical
                      className="xp-tab-icon"
                      strokeWidth={1.8}
                      aria-hidden="true"
                      data-icon="flask-conical"
                    />
                  )}
                  {t.plan && invites ? "Plan & Invites" : t.label}
                  {t.to === "/settings/members" && departed.length > 0 && (
                    <AttentionDot />
                  )}
                  {t.directory && sync && <SyncDot tone={sync} small />}
                </AppLink>
              ))}
          </nav>
          <Outlet />
        </>
      )}
    </div>
  );
}

/** Role gate: renders `children` for `allow`, else redirects per `redirects` (default `/shared`). */
export function Gate({
  allow,
  redirects,
  children,
}: {
  allow: Role[];
  redirects: Partial<Record<Role, string>>;
  children: ReactNode;
}) {
  const state = useMe();
  const role = state.status === "authed" ? state.me.user.role : null;
  const to = role && !allow.includes(role) ? (redirects[role] ?? "/") : null;
  useRedirectEffect(to);
  return role && !to ? <>{children}</> : null;
}

function useRedirectEffect(to: string | null) {
  const navigate = useNavigate();
  useEffect(() => {
    if (to) void navigate({ to: to as string, replace: true });
  }, [to, navigate]);
}

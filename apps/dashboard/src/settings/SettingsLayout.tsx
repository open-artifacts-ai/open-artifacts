import {
  HOSTED_AI_FLAG,
  LABS_EARLY_ACCESS_FLAG,
  type Role,
  SETTINGS_DIRECTORY_FLAG,
} from "@oa/shared";
import { Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { FlaskConical } from "lucide-react";
import { type ReactNode, useContext, useEffect } from "react";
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
import { ReturnToWorkspace } from "./SettingsReturn";
import { MEASURE } from "./ui";
import "./experimental.css";

/** Route links styled as shadcn's line tabs: the hairline is an inset
    shadow and the underline sits on it, so a wrapping second row clips
    neither; the focus ring is inset for the same reason. */
const TAB =
  "relative inline-flex h-[34px] flex-none items-center rounded-sm px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] font-medium whitespace-nowrap text-muted-foreground transition-colors after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:bg-foreground after:opacity-0 hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-ring aria-[current=page]:text-foreground aria-[current=page]:after:opacity-100";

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
  /** #4308: only while labs.early_access is on; drawn with the lab icon. */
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
    label: "Connections",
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
  const labs = useFlag(LABS_EARLY_ACCESS_FLAG);
  const directoryEnabled = useFlag(SETTINGS_DIRECTORY_FLAG);
  const connectorsOn = useFlag("ai.connectors");
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  // cloud#862 Slice 3 (Design of Record zM5vcdAGCiDCTQP8): the owner's tab.
  const invites = useReferralsOn();
  const login = useLoginSettings(
    role === "owner" || role === "admin",
  ).isSuccess;
  const { bridge } = useDesktopWorkspace();
  const back = useContext(ReturnToWorkspace);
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
      (!t.labs || labs) &&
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
  if (role === "guest") return <Outlet />;
  return (
    <div className={MEASURE}>
      <div
        className="setting-head"
        data-desktop-settings={bridge?.reportSettingsSlot ? "" : undefined}
      >
        <h1 className="text-[length:var(--oa-text-xl)] font-semibold">
          Settings
        </h1>
        <button type="button" className="settings-return" onClick={back}>
          ← Workspace
        </button>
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
            className="relative mt-[-10px] mb-[var(--oa-space-5)] flex gap-x-[var(--oa-space-1)] overflow-x-auto md:flex-wrap"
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

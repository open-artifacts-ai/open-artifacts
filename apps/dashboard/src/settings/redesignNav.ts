import type { DesktopSettingsSection } from "@oa/desktop-core";
import type { Me, Role } from "@oa/shared";
import { hasFeature } from "../api/contract";

export type SettingsNavIcon =
  | "user"
  | "sliders"
  | "bell"
  | "sparkles"
  | "plug"
  | "building"
  | "users"
  | "key"
  | "cpu"
  | "card"
  | "shield"
  | "flask"
  | "laptop"
  | "folder"
  | "layers"
  | "download";

export interface SettingsWebNavItem {
  kind: "web";
  id: string;
  to: string;
  label: string;
  sub: string;
  icon: SettingsNavIcon;
  labs?: true;
  dot?: "warn" | "danger";
}

export interface SettingsDesktopNavItem {
  kind: "desktop";
  id: string;
  section: DesktopSettingsSection;
  label: string;
  sub: string;
  icon: SettingsNavIcon;
}

export type SettingsNavItem = SettingsWebNavItem | SettingsDesktopNavItem;

export interface SettingsNavGroup {
  id: "account" | "workspace" | "desktop";
  label: string;
  items: SettingsNavItem[];
}

export interface SettingsNavContext {
  role: Role | null;
  me: Me | null;
  hasDeparted: boolean;
  syncTone: "warning" | "danger" | null;
  noAgents: boolean;
  machinesAccess: "full" | "revoke" | "none" | null;
  loginAvailable: boolean;
  directoryEnabled: boolean;
  byokEnabled: boolean;
  hostedAiEnabled: boolean;
  desktopAvailable: boolean;
  localSync: boolean;
}

export function buildRedesignGroups(
  ctx: SettingsNavContext,
): SettingsNavGroup[] {
  const { role, me } = ctx;
  if (!role || role === "guest") return [];

  const isAdmin = role === "owner" || role === "admin";
  const hosted = Boolean(me?.instance.hosted);
  const showAiApps =
    !ctx.noAgents ||
    ctx.machinesAccess === "full" ||
    ctx.machinesAccess === "revoke";

  const accountItems: SettingsNavItem[] = [
    {
      kind: "web",
      id: "profile",
      to: "/settings/profile",
      label: "Profile",
      sub: "Display name, handle, avatar, email",
      icon: "user",
    },
    {
      kind: "web",
      id: "preferences",
      to: "/settings/preferences",
      label: "Preferences",
      sub: "Theme, shortcuts, links, capture",
      icon: "sliders",
    },
    {
      kind: "web",
      id: "notifications",
      to: "/settings/notifications",
      label: "Notifications",
      sub: "Updates, desktop, and email alerts",
      icon: "bell",
    },
    {
      kind: "web",
      id: "assistant",
      to: "/settings/assistant",
      label: "My Assistant",
      sub: "Persona, model, credits, connectors",
      icon: "sparkles",
    },
    ...(showAiApps
      ? [
          {
            kind: "web" as const,
            id: "ai-apps",
            to: "/settings/connections",
            label: "AI Apps & Access",
            sub: "Apps, MCP, machines, API tokens",
            icon: "plug" as const,
          },
        ]
      : []),
  ];

  const groups: SettingsNavGroup[] = [
    { id: "account", label: "Account", items: accountItems },
  ];

  if (isAdmin) {
    const showBilling =
      Boolean(me?.instance.billing || hosted) || !hasFeature(me, "usage_off");
    const showSignIn = ctx.loginAvailable || ctx.directoryEnabled;
    const showWorkspaceAi = !hosted || ctx.byokEnabled || ctx.hostedAiEnabled;
    const workspaceAiLabel = hosted
      ? "Workspace AI"
      : ctx.byokEnabled
        ? "Integrations & AI"
        : "Integrations";
    const workspaceAiSub = hosted
      ? "BYOK, routing, credit allowances"
      : ctx.byokEnabled
        ? "BYOK, routing, GitHub App"
        : "GitHub App & connected repos";
    const workspaceItems: SettingsNavItem[] = [
      {
        kind: "web",
        id: "general",
        to: "/settings/general",
        label: "General",
        sub: "Workspace defaults & instance details",
        icon: "building",
      },
      {
        kind: "web",
        id: "members",
        to: "/settings/members",
        label: "Members",
        sub: "Team roster, invites, transfers",
        icon: "users",
        dot: ctx.hasDeparted ? "warn" : undefined,
      },
      ...(showSignIn
        ? [
            {
              kind: "web" as const,
              id: "identity",
              to: "/settings/login",
              label: "Sign-in & Directory",
              sub: "Auth methods, join rules, sync",
              icon: "key" as const,
              dot:
                ctx.directoryEnabled && ctx.syncTone
                  ? ctx.syncTone === "danger"
                    ? ("danger" as const)
                    : ("warn" as const)
                  : undefined,
            },
          ]
        : []),
      ...(showWorkspaceAi
        ? [
            {
              kind: "web" as const,
              id: "workspace-ai",
              to: "/settings/workspace-ai",
              label: workspaceAiLabel,
              sub: workspaceAiSub,
              icon: "cpu" as const,
            },
          ]
        : []),
      ...(showBilling
        ? [
            {
              kind: "web" as const,
              id: "billing",
              to: "/settings/plan",
              label: "Billing & Usage",
              sub: hosted
                ? "Plan, AI credits, usage meters"
                : "Instance usage meters",
              icon: "card" as const,
            },
          ]
        : []),
      {
        kind: "web",
        id: "audit",
        to: "/settings/audit",
        label: "Security & Audit",
        sub: "Workspace audit log and filters",
        icon: "shield",
      },
      {
        kind: "web",
        id: "experimental",
        to: "/settings/experimental",
        label: "Experimental",
        sub: "Labs toggles and memory limits",
        icon: "flask",
        labs: true,
      },
    ];
    groups.push({
      id: "workspace",
      label: "Workspace",
      items: workspaceItems,
    });
  }

  if (ctx.desktopAvailable) {
    const desktopItems: SettingsDesktopNavItem[] = [
      {
        kind: "desktop",
        id: "desktop-ai-apps",
        section: "apps",
        label: "AI Apps",
        sub: "Local harnesses & memory import",
        icon: "laptop",
      },
      ...(ctx.localSync
        ? [
            {
              kind: "desktop" as const,
              id: "synced-folders",
              section: "folders" as const,
              label: "Synced Folders",
              sub: "Local folders mirrored to workspace",
              icon: "folder" as const,
            },
          ]
        : []),
      {
        kind: "desktop",
        id: "workspaces",
        section: "workspaces",
        label: "Workspaces",
        sub: "Saved workspace connections",
        icon: "layers",
      },
      {
        kind: "desktop",
        id: "app-updates",
        section: "app-updates",
        label: "App & Updates",
        sub: "Startup, tray, CLI, diagnostics",
        icon: "download",
      },
    ];
    groups.push({
      id: "desktop",
      label: "Desktop",
      items: desktopItems,
    });
  }

  return groups;
}

const ROUTE_BREADCRUMBS: Record<string, { group: string; page: string }> = {
  "/settings/profile": { group: "Account", page: "Profile" },
  "/settings/preferences": { group: "Account", page: "Preferences" },
  "/settings/notifications": { group: "Account", page: "Notifications" },
  "/settings/assistant": { group: "Account", page: "My Assistant" },
  "/settings/connections": { group: "Account", page: "AI Apps & Access" },
  "/settings/general": { group: "Workspace", page: "General" },
  "/settings/members": { group: "Workspace", page: "Members" },
  "/settings/login": { group: "Workspace", page: "Sign-in & Directory" },
  "/settings/workspace-ai": { group: "Workspace", page: "Workspace AI" },
  "/settings/plan": { group: "Workspace", page: "Billing & Usage" },
  "/settings/audit": { group: "Workspace", page: "Security & Audit" },
  "/settings/experimental": { group: "Workspace", page: "Experimental" },
};

const DESKTOP_BREADCRUMBS: Record<DesktopSettingsSection, string> = {
  apps: "AI Apps",
  folders: "Synced Folders",
  workspaces: "Workspaces",
  "app-updates": "App & Updates",
};

export function settingsBreadcrumbFor(
  pathname: string,
  desktop: boolean,
  desktopSection: DesktopSettingsSection,
  opts?: { hosted?: boolean; byokEnabled?: boolean },
): { group: string; page: string } | null {
  if (desktop) {
    return {
      group: "Desktop",
      page: DESKTOP_BREADCRUMBS[desktopSection] ?? "AI Apps",
    };
  }
  const normalized = pathname.toLowerCase().replace(/\/+$/, "");
  if (normalized === "/settings/workspace-ai" && opts) {
    return {
      group: "Workspace",
      page: opts.hosted
        ? "Workspace AI"
        : opts.byokEnabled
          ? "Integrations & AI"
          : "Integrations",
    };
  }
  return ROUTE_BREADCRUMBS[normalized] ?? null;
}

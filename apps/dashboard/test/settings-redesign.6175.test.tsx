import {
  ADMIN_SUPPORT_ACCESS_FLAG,
  AI_BYOK_FLAG,
  AI_CONNECTORS_FLAG,
  APP_COMMAND_PALETTE_FLAG,
  CAPTURE_CHROME_EXTENSION_FLAG,
  CAPTURE_EMAIL_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  DESKTOP_APP_FLAG,
  DESKTOP_LOCAL_SYNC_FLAG,
  HOSTED_AI_FLAG,
  MCP_UNIFIED_MEMORY_FLAG,
  type Me,
  type OAuthClient,
  R,
  SETTINGS_DIRECTORY_FLAG,
  SETTINGS_REDESIGN_FLAG,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

type MeOpts = {
  role?: "owner" | "admin" | "member" | "guest";
  hosted?: boolean;
  redesign?: boolean;
  flags?: Partial<Me["flags"]>;
  directory?: Me["instance"]["directory"];
  billing?: Me["instance"]["billing"];
  features?: Me["instance"]["features"];
};

function stubMe(opts: MeOpts = {}) {
  const hosted = opts.hosted ?? true;
  const role = opts.role ?? "owner";
  const me: Me = {
    ...fixtures.me,
    busOn: true,
    canConnect: true,
    user: {
      ...fixtures.me.user,
      role,
    },
    instance: {
      ...fixtures.me.instance,
      name: hosted ? "Open Artifacts HQ" : "Acme Engineering",
      hosted,
      features: opts.features ?? [],
      ...(opts.directory !== undefined ? { directory: opts.directory } : {}),
      ...(opts.billing !== undefined ? { billing: opts.billing } : {}),
    },
    flags: {
      ...DEFAULT_RUNTIME_FLAGS,
      [SETTINGS_REDESIGN_FLAG]: opts.redesign ?? true,
      ...opts.flags,
    },
  };
  server.use(
    http.get(`*${R.me}`, () => HttpResponse.json(me)),
    http.get(`*${R.loginSettings}`, () =>
      HttpResponse.json({
        editable: hosted,
        autoJoin: false,
        domains: ["open-artifacts.app"],
        provable: "open-artifacts.app",
        members: 4,
        joined: 0,
        firstInviteSeen: true,
        seatLimit: null,
      }),
    ),
    http.get("*/auth/providers", () =>
      HttpResponse.json({
        providers: [{ id: "google" }, { id: "email" }],
      }),
    ),
    http.get(`*${R.usage}`, () =>
      HttpResponse.json({
        available: true,
        date: "2027-01-02",
        plan: "paid",
        metrics: [],
      }),
    ),
  );
  return me;
}

afterEach(() => {
  delete (window as { oaDesktop?: unknown }).oaDesktop;
  vi.restoreAllMocks();
});

describe("Settings Redesign (#6175, settings.redesign)", () => {
  describe("fail closed when settings.redesign is OFF", () => {
    it("keeps the existing horizontal double-tab layout and rejects new routes", async () => {
      stubMe({ redesign: false, hosted: true });
      mount("/settings/profile");

      await screen.findByRole("navigation", { name: "Settings groups" });
      await screen.findByRole("navigation", { name: "Settings sections" });
      expect(screen.queryByTestId("settings-sidebar-nav")).toBeNull();
      // Appearance stays on Profile when flag is off
      expect(
        screen.getByRole("radiogroup", { name: "Appearance" }),
      ).toBeInTheDocument();
    });

    it.each([
      "/settings/assistant",
      "/settings/general",
      "/settings/workspace-ai",
    ])(
      "returns Not found for %s when settings.redesign is OFF",
      async (path) => {
        stubMe({ redesign: false, hosted: true });
        mount(path);
        expect(
          await screen.findByRole("heading", { name: /not found/i }),
        ).toBeInTheDocument();
      },
    );
  });

  describe("grouped vertical sidebar & role isolation (flag ON)", () => {
    it("shows Account and Workspace groups for hosted Owner with breadcrumb", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: {
          [SETTINGS_DIRECTORY_FLAG]: true,
          [HOSTED_AI_FLAG]: true,
        },
      });
      mount("/settings/profile");

      const nav = await screen.findByTestId("settings-sidebar-nav");
      const accountGroup = within(nav).getByRole("group", { name: "Account" });
      const workspaceGroup = within(nav).getByRole("group", {
        name: "Workspace",
      });

      for (const label of [
        "Profile",
        "Preferences",
        "Notifications",
        "My Assistant",
        "AI Apps & Access",
      ]) {
        expect(
          within(accountGroup).getByRole("link", { name: label }),
        ).toBeInTheDocument();
      }

      for (const label of [
        "General",
        "Members",
        "Sign-in & Directory",
        "Workspace AI",
        "Billing & Usage",
        "Security & Audit",
        "Experimental",
      ]) {
        expect(
          await within(workspaceGroup).findByRole("link", { name: label }),
        ).toBeInTheDocument();
      }

      expect(screen.getByTestId("settings-breadcrumb")).toHaveTextContent(
        "Settings/Account/Profile",
      );
    });

    it("hides Workspace AI in hosted sidebar and redirects /settings/workspace-ai when AI features are off", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: { [AI_BYOK_FLAG]: false, [HOSTED_AI_FLAG]: false },
      });
      const router = mount("/settings/workspace-ai");

      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/settings/general"),
      );
      const nav = await screen.findByTestId("settings-sidebar-nav");
      const workspaceGroup = within(nav).getByRole("group", {
        name: "Workspace",
      });
      expect(
        within(workspaceGroup).queryByRole("link", { name: "Workspace AI" }),
      ).toBeNull();
    });

    it("labels self-hosted Workspace AI as Integrations when ai.byok is off and omits BYOK card", async () => {
      stubMe({
        redesign: true,
        hosted: false,
        role: "owner",
        flags: { [AI_BYOK_FLAG]: false, [HOSTED_AI_FLAG]: false },
      });
      mount("/settings/workspace-ai");

      await screen.findByRole("heading", { level: 1, name: "Integrations" });
      const nav = await screen.findByTestId("settings-sidebar-nav");
      const workspaceGroup = within(nav).getByRole("group", {
        name: "Workspace",
      });
      expect(
        within(workspaceGroup).getByRole("link", { name: "Integrations" }),
      ).toBeInTheDocument();
      expect(document.getElementById("oa-ws-ai-byok")).toBeNull();
      expect(document.getElementById("integrations")).toBeInTheDocument();
    });

    it("completely hides the Workspace group for regular Members and guards Workspace routes", async () => {
      stubMe({ redesign: true, hosted: true, role: "member" });
      mount("/settings/profile");

      const nav = await screen.findByTestId("settings-sidebar-nav");
      expect(
        within(nav).getByRole("group", { name: "Account" }),
      ).toBeInTheDocument();
      expect(
        within(nav).queryByRole("group", { name: "Workspace" }),
      ).toBeNull();
    });

    it.each([
      "/settings/general",
      "/settings/members",
      "/settings/login",
      "/settings/workspace-ai",
      "/settings/plan",
      "/settings/experimental",
      "/settings/instance",
      "/settings/directory",
      "/settings/integrations",
      "/settings/usage",
    ])(
      "redirects regular Member away from %s to /settings/profile",
      async (path) => {
        stubMe({ redesign: true, hosted: true, role: "member" });
        const router = mount(path);
        await waitFor(() =>
          expect(router.state.location.pathname).toBe("/settings/profile"),
        );
      },
    );
  });

  describe("scope separation across Account and Workspace pages (flag ON)", () => {
    it("keeps Profile strictly personal with Identity + Email & session cards and no initial dirty state", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: {
          [APP_COMMAND_PALETTE_FLAG]: true,
          [ADMIN_SUPPORT_ACCESS_FLAG]: true,
        },
      });
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            busOn: true,
            canConnect: true,
            displayName: null,
            suggestedName: "Synthetic Owner",
            handle: null,
            flags: {
              ...DEFAULT_RUNTIME_FLAGS,
              [SETTINGS_REDESIGN_FLAG]: true,
              [APP_COMMAND_PALETTE_FLAG]: true,
              [ADMIN_SUPPORT_ACCESS_FLAG]: true,
            },
          }),
        ),
      );
      mount("/settings/profile");

      await screen.findByRole("heading", { level: 1, name: "Profile" });
      expect(
        screen.getByRole("heading", { level: 2, name: "Identity" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { level: 2, name: "Email & session" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Save changes" }),
      ).toBeDisabled();
      expect(screen.queryByText("Unsaved changes")).toBeNull();
      expect(screen.queryByRole("button", { name: "Upload photo" })).toBeNull();
      expect(
        screen.queryByRole("radiogroup", { name: "Appearance" }),
      ).toBeNull();
      expect(
        screen.queryByRole("switch", { name: "Keyboard shortcuts" }),
      ).toBeNull();
      expect(screen.queryByTestId("support-access-card")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Sign out" }),
      ).toBeInTheDocument();
    });

    it("renders Preferences always visible with Appearance, Capture, and Keyboard shortcuts", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "member",
        flags: {
          [APP_COMMAND_PALETTE_FLAG]: true,
          [CAPTURE_EMAIL_FLAG]: true,
          [CAPTURE_CHROME_EXTENSION_FLAG]: true,
        },
      });
      server.use(
        http.get(`*${R.captureEmail}`, () =>
          HttpResponse.json({
            enabled: true,
            address: "save+elena@in.open-artifacts.app",
            senderPolicy: "own_email_only",
            rotatedAt: null,
          }),
        ),
        http.get(`*${R.captureChromeExtension}`, () =>
          HttpResponse.json({ connected: false }),
        ),
      );
      mount("/settings/preferences");

      await screen.findByRole("heading", { level: 1, name: "Preferences" });
      const group = screen.getByRole("radiogroup", { name: "Appearance" });
      const darkBtn = within(group).getByRole("radio", { name: "Dark" });
      fireEvent.click(darkBtn);
      await waitFor(() =>
        expect(darkBtn).toHaveAttribute("aria-checked", "true"),
      );
      expect(
        screen.getByRole("switch", { name: "Keyboard shortcuts" }),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Copy link to selected item"),
      ).toBeInTheDocument();
      expect(screen.queryByText("Quick create artifact")).toBeNull();
      expect(
        await screen.findByTestId("email-capture-address"),
      ).toHaveTextContent("save+elena@in.open-artifacts.app");
      expect(
        await screen.findByTestId("browser-clip-card"),
      ).toBeInTheDocument();
    });

    it("renders My Assistant off states cleanly when hosted_ai and connectors are off", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "member",
        flags: { [HOSTED_AI_FLAG]: false, [AI_CONNECTORS_FLAG]: false },
      });
      mount("/settings/assistant");

      await screen.findByRole("heading", { level: 1, name: "My Assistant" });
      expect(
        document.querySelector("[data-assistant-off-state]"),
      ).toBeInTheDocument();
      expect(
        document.querySelector("[data-connectors-off-state]"),
      ).toBeInTheDocument();
    });

    it("renders AI Apps & Access cleanly with harness logos and machines, without Email capture / Browser clip / Google Workspace row", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: {
          [MCP_UNIFIED_MEMORY_FLAG]: true,
          [CAPTURE_EMAIL_FLAG]: true,
          [CAPTURE_CHROME_EXTENSION_FLAG]: true,
        },
      });
      const grants: OAuthClient[] = [
        {
          grantId: "g-windsurf",
          clientName: "Windsurf",
          createdAt: "2026-12-20T10:00:00.000Z",
          lastUsedAt: "2026-12-30T14:00:00.000Z",
          versionsPublished: 2,
          resource: "/mcp",
        },
      ];
      server.use(
        http.get(`*${R.oauthClients}`, () => HttpResponse.json(grants)),
        http.get(`*${R.busMachines}`, () =>
          HttpResponse.json({ machines: [] }),
        ),
      );
      mount("/settings/connections");

      await screen.findByRole("heading", {
        level: 1,
        name: "AI Apps & Access",
      });
      expect(await screen.findByText("Windsurf")).toBeInTheDocument();
      expect(
        document.querySelector('[data-app-mark][aria-label="Windsurf"]'),
      ).toBeInTheDocument();
      expect(document.getElementById("machines")).toBeInTheDocument();
      expect(screen.queryByTestId("email-capture-address")).toBeNull();
      expect(screen.queryByTestId("browser-clip-card")).toBeNull();
    });

    it("renders General with Support access on hosted and Version card on self-hosted", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: { [ADMIN_SUPPORT_ACCESS_FLAG]: true },
      });
      server.use(
        http.get(`*${R.meSupportAccess}`, () =>
          HttpResponse.json({ state: "off" }),
        ),
      );
      mount("/settings/general");

      await screen.findByRole("heading", { level: 1, name: "General" });
      expect(
        await screen.findByRole("heading", {
          level: 2,
          name: "Workspace details",
        }),
      ).toBeInTheDocument();
      expect(
        await screen.findByLabelText("Workspace name"),
      ).toBeInTheDocument();
      expect(
        screen.getByLabelText("Default artifact visibility"),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
      expect(
        await screen.findByTestId("support-access-card"),
      ).toBeInTheDocument();
    });

    it("renders Workspace AI on hosted with AI enabled (without Integrations card)", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: { [AI_BYOK_FLAG]: true, [HOSTED_AI_FLAG]: true },
      });
      mount("/settings/workspace-ai");

      await screen.findByRole("heading", { level: 1, name: "Workspace AI" });
      expect(document.getElementById("integrations")).toBeNull();
      expect(document.getElementById("oa-ws-ai-byok")).toBeInTheDocument();
      expect(
        document.querySelector("[data-agents-pointer]"),
      ).toBeInTheDocument();
    });
  });

  describe("zero-breakage redirects (flag ON)", () => {
    it.each([
      ["/settings/instance", "/settings/general", ""],
      ["/settings/agents", "/settings/assistant", ""],
      ["/settings/connectors", "/settings/assistant", "connectors"],
      ["/settings/machines", "/settings/connections", "machines"],
      ["/settings/integrations", "/settings/workspace-ai", "integrations"],
      ["/settings/directory", "/settings/login", "directory"],
      ["/settings/usage", "/settings/plan", "usage"],
      ["/settings/security", "/settings/profile", ""],
    ])(
      "redirects %s to %s#%s when target is available",
      async (from, toPath, toHash) => {
        stubMe({
          redesign: true,
          hosted: false,
          role: "owner",
          flags: { [SETTINGS_DIRECTORY_FLAG]: true, [AI_BYOK_FLAG]: true },
          directory: {
            mode: "google",
            healthy: true,
            unhealthySince: null,
            banner: false,
            tokensUnverified: false,
            state: "ok",
            staleAt: null,
            bound: true,
            heldSweeps: 0,
          },
        });
        const router = mount(from);
        await waitFor(() => {
          expect(router.state.location.pathname).toBe(toPath);
          if (toHash) expect(router.state.location.hash).toBe(toHash);
        });
      },
    );

    it("omits unavailable hashes on redirect (hosted /settings/integrations, directory off, usage_off)", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: {
          [AI_BYOK_FLAG]: true,
          [HOSTED_AI_FLAG]: true,
          [SETTINGS_DIRECTORY_FLAG]: false,
        },
        features: ["usage_off"],
        billing: {
          tier: "team",
          status: "active",
          trialEndsAt: null,
          graceUntil: null,
          creatorsThisMonth: 4,
          readOnly: false,
          hasCustomer: true,
        },
      });

      const r1 = mount("/settings/integrations");
      await waitFor(() => {
        expect(r1.state.location.pathname).toBe("/settings/workspace-ai");
        expect(r1.state.location.hash).toBe("");
      });
      cleanup();

      const r2 = mount("/settings/directory");
      await waitFor(() => {
        expect(r2.state.location.pathname).toBe("/settings/login");
        expect(r2.state.location.hash).toBe("");
      });
      cleanup();

      const r3 = mount("/settings/usage");
      await waitFor(() => {
        expect(r3.state.location.pathname).toBe("/settings/plan");
        expect(r3.state.location.hash).toBe("");
      });
    });

    it("preserves legacy /settings/agents#roles and #projects when agents.consolidated_view is OFF without leaking legacy Assistant card", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: {
          "agents.consolidated_view": false,
          [HOSTED_AI_FLAG]: true,
        },
      });

      const rolesRouter = mount("/agents/roles");
      await waitFor(() => {
        expect(rolesRouter.state.location.pathname).toBe("/settings/agents");
        expect(rolesRouter.state.location.hash).toBe("roles");
      });
      await waitFor(() =>
        expect(document.getElementById("roles")).toBeInTheDocument(),
      );
      expect(document.getElementById("apps")).toBeInTheDocument();
      expect(document.getElementById("projects")).toBeInTheDocument();
      expect(document.getElementById("assistant")).toBeNull();
      cleanup();

      const projectsRouter = mount("/agents/projects");
      await waitFor(() => {
        expect(projectsRouter.state.location.pathname).toBe("/settings/agents");
        expect(projectsRouter.state.location.hash).toBe("projects");
      });
      await waitFor(() =>
        expect(document.getElementById("projects")).toBeInTheDocument(),
      );
      expect(document.getElementById("assistant")).toBeNull();
    });

    it("maps legacy /settings/agents hashes and ?ns= cleanly when agents.consolidated_view is ON", async () => {
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: { "agents.consolidated_view": true },
      });
      const rNs = mount("/settings/agents?ns=org/repo");
      await waitFor(() => {
        expect(rNs.state.location.pathname).toBe("/agents/roles");
        expect(rNs.state.location.searchStr).toContain("ns=org%2Frepo");
      });
      cleanup();

      const rProjects = mount("/settings/agents#projects");
      await waitFor(() => {
        expect(rProjects.state.location.pathname).toBe("/agents/projects");
      });
      cleanup();

      const rApps = mount("/settings/agents#apps");
      await waitFor(() => {
        expect(rApps.state.location.pathname).toBe("/settings/connections");
      });
    });

    it("focuses and re-aligns hash target after delayed async data renders above #directory", async () => {
      let resolveLogin!: () => void;
      const loginReady = new Promise<void>((r) => {
        resolveLogin = r;
      });
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: { [SETTINGS_DIRECTORY_FLAG]: true },
        directory: {
          mode: "google",
          healthy: true,
          unhealthySince: null,
          banner: false,
          tokensUnverified: false,
          state: "ok",
          staleAt: null,
          bound: true,
          heldSweeps: 0,
        },
      });
      server.use(
        http.get(`*${R.loginSettings}`, async () => {
          await loginReady;
          return HttpResponse.json({
            methods: { google: true, email: true, access: false },
            whoCanJoin: { mode: "invite" },
            defaultRole: "member",
            firstInviteSeen: true,
          });
        }),
      );

      mount("/settings/directory");
      const dirEl = await waitFor(() => {
        const el = document.getElementById("directory");
        expect(el).toBeInTheDocument();
        return el as HTMLElement;
      });
      const scrollSpy = vi.fn();
      dirEl.scrollIntoView = scrollSpy;
      Object.defineProperty(dirEl, "offsetTop", {
        configurable: true,
        get: () => (scrollSpy.mock.calls.length === 0 ? 100 : 620),
      });

      resolveLogin();
      await waitFor(() => expect(document.activeElement).toBe(dirEl));
      await waitFor(() => expect(scrollSpy).toHaveBeenCalled());
    });
  });

  describe("Desktop 4-item group (flag ON)", () => {
    it("renders the 4 Desktop items in the sidebar and forwards section to openDesktopSettings", async () => {
      const openDesktopSettings = vi.fn().mockResolvedValue(undefined);
      (window as { oaDesktop?: unknown }).oaDesktop = {
        isDesktop: true,
        openDesktopSettings,
        openAgentsPanel: vi.fn().mockResolvedValue(undefined),
        openSyncedFolders: vi.fn().mockResolvedValue(undefined),
        pickAndAddFolder: vi.fn().mockResolvedValue(undefined),
        openTab: vi.fn().mockResolvedValue(undefined),
        getDesktopSidebarState: vi.fn().mockResolvedValue({
          folders: [],
          liveAgentCount: 0,
          connectedAppCount: 0,
        }),
        subscribeDesktopSidebarState: vi.fn().mockReturnValue(() => {}),
      };
      stubMe({
        redesign: true,
        hosted: true,
        role: "owner",
        flags: { [DESKTOP_APP_FLAG]: true, [DESKTOP_LOCAL_SYNC_FLAG]: true },
      });
      mount("/settings/profile");

      const nav = await screen.findByTestId("settings-sidebar-nav");
      const desktopGroup = within(nav).getByRole("group", { name: "Desktop" });
      for (const label of [
        "AI Apps",
        "Synced Folders",
        "Workspaces",
        "App & Updates",
      ]) {
        expect(
          within(desktopGroup).getByRole("button", { name: label }),
        ).toBeInTheDocument();
      }

      fireEvent.click(
        within(desktopGroup).getByRole("button", { name: "App & Updates" }),
      );
      expect(openDesktopSettings).toHaveBeenCalledWith("app-updates");
    });
  });
});

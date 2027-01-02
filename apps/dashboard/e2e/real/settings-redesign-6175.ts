import {
  DESKTOP_APP_FLAG,
  DESKTOP_LOCAL_SYNC_FLAG,
  R,
  SETTINGS_REDESIGN_FLAG,
} from "@oa/shared";
import { expect, freshEmail, loginAs, test } from "./fixtures";

const redesignFlagOn = () =>
  (process.env.OA_E2E_FLAG_OVERRIDES?.split(",") ?? []).includes(
    `${SETTINGS_REDESIGN_FLAG}=true`,
  );

test(
  "settings.redesign OFF keeps legacy horizontal tabs and fails closed on new routes (#6175)",
  { tag: "@smoke" },
  async ({ page }, info) => {
    test.skip(
      redesignFlagOn(),
      "Runs when settings.redesign is off (default server flag)",
    );

    const email = freshEmail(info.project.name);
    await loginAs(page, email, "owner");

    const me = await (await page.request.get(R.me)).json();
    expect(Boolean(me.instance.hosted)).toBe(process.env.OA_E2E_HOSTED === "1");
    expect(me.flags[SETTINGS_REDESIGN_FLAG]).toBe(false);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/settings/profile");
    await expect(
      page.getByRole("navigation", { name: "Settings groups" }),
    ).toBeVisible();
    await expect(
      page.getByRole("navigation", { name: "Settings sections" }),
    ).toBeVisible();
    await expect(page.getByTestId("settings-sidebar-nav")).toHaveCount(0);

    // New routes fail closed when flag is off.
    for (const path of [
      "/settings/assistant",
      "/settings/general",
      "/settings/workspace-ai",
    ]) {
      await page.goto(path);
      await expect(
        page.getByRole("heading", { name: /not found/i }),
      ).toBeVisible();
    }
  },
);

test(
  "settings.redesign ON: grouped sidebar, scope separation, redirects, role isolation, desktop+390px light+dark (#6175)",
  { tag: "@smoke" },
  async ({ page }, info) => {
    test.skip(
      !redesignFlagOn(),
      "Requires OA_E2E_FLAG_OVERRIDES=settings.redesign=true on the local fixture",
    );

    const hosted = process.env.OA_E2E_HOSTED === "1";
    const modeTag = hosted ? "hosted" : "self-hosted";

    // 1. Owner session: full Account + Workspace sidebar, scope separation, and redirects
    const ownerEmail = freshEmail(`${info.project.name}-owner`);
    await loginAs(page, ownerEmail, "owner");
    const me = await (await page.request.get(R.me)).json();
    expect(Boolean(me.instance.hosted)).toBe(hosted);
    expect(me.flags[SETTINGS_REDESIGN_FLAG]).toBe(true);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });

    // Profile (personal only, no Appearance / Support access)
    await page.goto("/settings/profile");
    const nav = page.getByTestId("settings-sidebar-nav");
    await expect(nav).toBeVisible();
    await expect(nav.getByRole("group", { name: "Account" })).toBeVisible();
    await expect(nav.getByRole("group", { name: "Workspace" })).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 1, name: "Profile" }),
    ).toBeVisible();
    await expect(
      page.getByRole("radiogroup", { name: "Appearance" }),
    ).toHaveCount(0);
    await expect(page.getByTestId("support-access-card")).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-light-profile.png`),
    });

    // Preferences (always visible, Appearance persists across reload)
    await nav.getByRole("link", { name: "Preferences" }).click();
    await expect(page).toHaveURL(/\/settings\/preferences$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Preferences" }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-light-preferences.png`),
    });

    const appearanceGroup = page.getByRole("radiogroup", {
      name: "Appearance",
    });
    await appearanceGroup.getByRole("radio", { name: "Dark" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    // My Assistant (dark mode shot, then back to light)
    await nav.getByRole("link", { name: "My Assistant" }).click();
    await expect(page).toHaveURL(/\/settings\/assistant$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "My Assistant" }),
    ).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-dark-assistant.png`),
    });

    await nav.getByRole("link", { name: "Preferences" }).click();
    await page
      .getByRole("radiogroup", { name: "Appearance" })
      .getByRole("radio", { name: "Light" })
      .click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    await nav.getByRole("link", { name: "My Assistant" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "My Assistant" }),
    ).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-light-assistant.png`),
    });

    // AI Apps & Access
    await nav.getByRole("link", { name: "AI Apps & Access" }).click();
    await expect(page).toHaveURL(/\/settings\/connections$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "AI Apps & Access" }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-light-ai-apps.png`),
    });

    // General
    await nav.getByRole("link", { name: "General" }).click();
    await expect(page).toHaveURL(/\/settings\/general$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "General" }),
    ).toBeVisible();
    await expect(page.getByLabel("Workspace name")).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-light-general.png`),
    });

    // Workspace AI
    await nav.getByRole("link", { name: "Workspace AI" }).click();
    await expect(page).toHaveURL(/\/settings\/workspace-ai$/);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: hosted ? "Workspace AI" : "Integrations & AI",
      }),
    ).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await expect(page.locator('[data-byok-settings="loading"]')).toHaveCount(0);
    if (!hosted) {
      await expect(
        page.getByRole("heading", { name: "GitHub App" }),
      ).toBeVisible();
    }
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-light-workspace-ai.png`),
    });

    // Billing & Usage
    await nav.getByRole("link", { name: "Billing & Usage" }).click();
    await expect(page).toHaveURL(/\/settings\/plan$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Billing & Usage" }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-light-billing.png`),
    });

    // Zero-breakage redirects
    const redirects: [string, RegExp][] = [
      ["/settings/instance", /\/settings\/general$/],
      ["/settings/agents", /\/settings\/assistant$/],
      ["/settings/connectors", /\/settings\/assistant#connectors$/],
      ["/settings/machines", /\/settings\/connections#machines$/],
      ["/settings/integrations", /\/settings\/workspace-ai#integrations$/],
      ["/settings/directory", /\/settings\/login#directory$/],
      ["/settings/usage", /\/settings\/plan#usage$/],
      ["/settings/security", /\/settings\/profile$/],
    ];
    for (const [from, toRe] of redirects) {
      await page.goto(from);
      await expect(page).toHaveURL(toRe);
    }

    // Mobile 390px drill-down (index -> detail -> back to index) in light and dark
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/settings");
    const mobileIndex = page.getByTestId("settings-mobile-index");
    await expect(mobileIndex).toBeVisible();
    await expect(page.getByTestId("settings-sidebar-nav")).toBeHidden();
    await page.screenshot({
      path: info.outputPath(`${modeTag}-mobile-light-index.png`),
    });

    await mobileIndex.getByRole("link", { name: /My Assistant/ }).click();
    await expect(page).toHaveURL(/\/settings\/assistant$/);
    await expect(page.getByTestId("settings-mobile-back")).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`${modeTag}-mobile-light-detail.png`),
    });

    await page.getByTestId("settings-mobile-back").click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(mobileIndex).toBeVisible();

    // Mobile 390px dark mode shot
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
    });
    await page.screenshot({
      path: info.outputPath(`${modeTag}-mobile-dark-index.png`),
    });
  },
);

test(
  "settings.redesign ON: Member role isolation and Desktop 4-item sidebar (#6175)",
  { tag: "@smoke" },
  async ({ page, browser }, info) => {
    test.skip(
      !redesignFlagOn(),
      "Requires OA_E2E_FLAG_OVERRIDES=settings.redesign=true on the local fixture",
    );

    const hosted = process.env.OA_E2E_HOSTED === "1";
    const modeTag = hosted ? "hosted" : "self-hosted";

    // 1. Member session: Workspace group completely hidden & admin routes refused/redirected
    const memberEmail = freshEmail(`${info.project.name}-member`);
    await loginAs(page, memberEmail, "member");
    const me = await (await page.request.get(R.me)).json();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/settings/profile");

    const mNav = page.getByTestId("settings-sidebar-nav");
    await expect(mNav).toBeVisible();
    await expect(mNav.getByRole("group", { name: "Account" })).toBeVisible();
    await expect(mNav.getByRole("group", { name: "Workspace" })).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath(`${modeTag}-desktop-light-member.png`),
    });

    // Member refusal on Workspace routes
    await page.goto("/settings/general");
    await expect(page).toHaveURL(/\/settings\/profile$/);
    await page.goto("/settings/workspace-ai");
    await expect(page).toHaveURL(/\/settings\/profile$/);

    // 2. Desktop-shell session: 4-item Desktop group in the same vertical sidebar
    if (me.flags[DESKTOP_APP_FLAG]) {
      const desktopCtx = await browser.newContext({
        viewport: { width: 1280, height: 900 },
      });
      try {
        await desktopCtx.addInitScript(() => {
          const opened: string[] = [];
          (
            window as unknown as { __oaOpenedDesktopSections?: string[] }
          ).__oaOpenedDesktopSections = opened;
          (window as unknown as { oaDesktop: unknown }).oaDesktop = {
            isDesktop: true,
            platform: "darwin",
            openDesktopSettings: async (section?: string) => {
              opened.push(section ?? "default");
            },
            closeDesktopSettings: async () => {},
            reportSettingsSlot: async () => {},
            getDesktopSidebarState: async () => ({
              folders: [],
              workspaceName: "Open Artifacts",
              workspaceUrl: window.location.origin,
            }),
            subscribeDesktopSidebarState: () => () => {},
          };
        });
        const dPage = await desktopCtx.newPage();
        const ownerEmail = freshEmail(`${info.project.name}-desktop-owner`);
        await loginAs(dPage, ownerEmail, "owner");
        await dPage.goto("/settings/profile");
        const dNav = dPage.getByTestId("settings-sidebar-nav");
        await expect(dNav).toBeVisible();
        const desktopGroup = dNav.getByRole("group", { name: "Desktop" });
        await expect(desktopGroup).toBeVisible();
        const desktopItems: [string, string][] = [
          ["AI Apps", "apps"],
          ...(me.flags[DESKTOP_LOCAL_SYNC_FLAG]
            ? ([["Synced Folders", "folders"]] as [string, string][])
            : []),
          ["Workspaces", "workspaces"],
          ["App & Updates", "app-updates"],
        ];
        for (const [label, expectedSection] of desktopItems) {
          await desktopGroup.getByRole("button", { name: label }).click();
          await expect
            .poll(() =>
              dPage.evaluate(
                () =>
                  (
                    window as unknown as {
                      __oaOpenedDesktopSections?: string[];
                    }
                  ).__oaOpenedDesktopSections ?? [],
              ),
            )
            .toContain(expectedSection);
        }
        await dPage.screenshot({
          path: info.outputPath(`${modeTag}-desktop-light-desktop-mode.png`),
        });
      } finally {
        await desktopCtx.close();
      }
    }
  },
);

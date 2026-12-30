// #6106, #6107, cloud#869: Settings -> AI Apps & Tokens redesign
// Design of Record: https://hq.open-artifacts.app/a/xaF3JVQFv317pEFT (v6)
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const OUT = process.env.DESIGN_SHOTS_DIR;
const BOTH_FLAGS = "flags=auth.scoped_pats,artifacts.streams";

async function open(
  page: Page,
  width: number,
  theme: "light" | "dark",
  query: string,
) {
  await page.clock.setFixedTime(new Date("2026-12-30T15:00:00Z"));
  await page.setViewportSize({ width, height: 1000 });
  await page.emulateMedia({ colorScheme: theme });
  await page.goto(`/settings/connections?${query}`);
}

async function shot(page: Page, name: string, fullPage = true) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await page.screenshot({
    path: `${OUT}/${name}.png`,
    fullPage,
    animations: "disabled",
  });
}

const noOverflow = (page: Page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    const tag = `${width}-${theme}`;

    test(`hosted unified list + consolidated stream tokens at ${tag}`, async ({
      page,
    }) => {
      await open(page, width, theme, `mock=ai-apps&hosted=1&${BOTH_FLAGS}`);

      const nav = page.getByRole("navigation", { name: "Settings sections" });
      const activeTab = nav.getByRole("link", { name: "AI Apps & Tokens" });
      await expect(activeTab).toBeVisible();
      await expect(activeTab).toHaveAttribute("aria-current", "page");
      await expect(page).toHaveTitle(/^AI Apps & Tokens/);

      const apps = page.getByRole("region", { name: "Connected apps" });
      await expect(apps).toBeVisible();
      await expect(apps.getByText("Work laptop")).toBeVisible();
      await expect(apps.getByText("Claude", { exact: true })).toBeVisible();
      await expect(apps.getByText("Codex", { exact: true })).toBeVisible();
      await expect(
        apps.getByText("Connected app", { exact: true }),
      ).toBeVisible();
      await expect(apps).not.toContainText(/mcp gateway/i);

      // Consolidated Personal access tokens card (NO standalone Live telemetry streams card).
      await expect(
        page.getByRole("heading", { name: "Live telemetry streams" }),
      ).toHaveCount(0);
      const tokens = page.getByRole("region", {
        name: "Personal access tokens",
      });
      await expect(tokens.getByText("CI runner (primary)")).toBeVisible();
      await expect(tokens.getByText("Producer live").first()).toBeVisible();
      await expect(
        tokens.getByText("Channel shared by 2 keys").first(),
      ).toBeVisible();
      await expect(tokens.getByText("14 frames rate-limited")).toBeVisible();
      await expect(tokens.getByText("Idle")).toBeVisible();

      expect(await noOverflow(page)).toBe(true);
      await shot(page, `app-hosted-${tag}`);
      if (width === 1280) {
        await apps.scrollIntoViewIfNeeded();
        await shot(page, `app-hosted-cards-${tag}`, false);
        await tokens.scrollIntoViewIfNeeded();
        await shot(page, `app-hosted-tokens-${tag}`, false);
      }
    });

    test(`self-hosted view keeps GitHub toggles and zero gateway clutter at ${tag}`, async ({
      page,
    }) => {
      await open(page, width, theme, `mock=ai-apps&${BOTH_FLAGS}`);
      const apps = page.getByRole("region", { name: "Connected apps" });
      await expect(
        apps.getByRole("switch", { name: "GitHub repo reads for Work laptop" }),
      ).toBeVisible();
      await expect(apps).not.toContainText(/mcp gateway/i);
      const tokens = page.getByRole("region", {
        name: "Personal access tokens",
      });
      await expect(
        tokens.getByRole("switch", {
          name: "GitHub repo reads for Deploy script",
        }),
      ).toBeVisible();
      expect(await noOverflow(page)).toBe(true);
      await shot(page, `app-self-${tag}`);
      if (width === 1280) {
        await apps.scrollIntoViewIfNeeded();
        await shot(page, `app-self-cards-${tag}`, false);
        await tokens.scrollIntoViewIfNeeded();
        await shot(page, `app-self-tokens-${tag}`, false);
      }
    });

    test(`gateway revoke dialog + optimistic revoke at ${tag}`, async ({
      page,
    }) => {
      await open(page, width, theme, `mock=ai-apps&hosted=1&${BOTH_FLAGS}`);
      const apps = page.getByRole("region", { name: "Connected apps" });
      await apps.getByRole("button", { name: "Revoke Claude" }).click();
      const dlg = page.getByRole("alertdialog");
      await expect(dlg).toBeVisible();
      await expect(
        dlg.getByText('Revoke "Claude" for this workspace?'),
      ).toBeVisible();
      await expect(
        dlg.getByText(
          "Other workspaces connected to this app won't be affected.",
        ),
      ).toBeVisible();
      expect(await noOverflow(page)).toBe(true);
      await shot(page, `app-revoke-modal-${tag}`);

      await dlg.getByRole("button", { name: "Revoke access" }).click();
      await expect(apps.getByText("Claude", { exact: true })).toHaveCount(0);
      await expect(apps.getByText("Codex", { exact: true })).toBeVisible();
    });

    test(`Create token modal: standard + write-only live stream at ${tag}`, async ({
      page,
    }) => {
      await open(page, width, theme, `mock=ai-apps&hosted=1&${BOTH_FLAGS}`);
      await page.getByRole("button", { name: "Create token" }).click();
      const dlg = page.getByRole("dialog", { name: "Create token" });
      await expect(dlg).toBeVisible();
      await shot(page, `app-modal-standard-${tag}`);

      await dlg.getByText("Write-only live stream").click();
      await dlg.getByLabel("Label").fill("CI runner key");
      await dlg.getByLabel("Channel name").fill("ci-build-logs");
      await expect(
        dlg.getByRole("button", { name: "Create stream key" }),
      ).toBeEnabled();
      expect(await noOverflow(page)).toBe(true);
      await shot(page, `app-modal-stream-${tag}`);

      await dlg.getByRole("button", { name: "Create stream key" }).click();
      const created = page.getByRole("dialog", { name: "Stream key created" });
      await expect(created).toBeVisible();
      await expect(created).toContainText("oa_pat_MockCreatedSecretToken");
    });
  }
}

test("empty, long-name, and revoke-refusal rollback states", async ({
  page,
}) => {
  // Empty state: zero streams clutter, zero /api/v1/streams calls.
  const streamReqs: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/v1/streams")
      streamReqs.push(r.url());
  });
  await open(
    page,
    1280,
    "light",
    `mock=ai-apps&aiapps=empty&hosted=1&${BOTH_FLAGS}`,
  );
  await expect(page.getByText("No apps connected yet.")).toBeVisible();
  await expect(page.getByText("No tokens yet")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Live telemetry streams" }),
  ).toHaveCount(0);
  expect(streamReqs).toEqual([]);
  await shot(page, "app-empty-1280-light");

  // Long name fits without horizontal overflow at 390px.
  await open(
    page,
    390,
    "light",
    `mock=ai-apps&aiapps=long&hosted=1&${BOTH_FLAGS}`,
  );
  await expect(
    page.getByText(/Enterprise Analytics Copilot Assistant/),
  ).toBeVisible();
  expect(await noOverflow(page)).toBe(true);

  // Error rollback on gateway revoke refusal.
  await open(
    page,
    1280,
    "light",
    `mock=ai-apps&aiapps=error&hosted=1&${BOTH_FLAGS}`,
  );
  const apps = page.getByRole("region", { name: "Connected apps" });
  await apps.getByRole("button", { name: "Revoke Claude" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Revoke access" })
    .click();
  await expect(apps.getByRole("alert")).toContainText(
    "Could not revoke this app right now.",
  );
  await expect(apps.getByText("Claude", { exact: true })).toBeVisible();
});

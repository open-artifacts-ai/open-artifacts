// #3533 option C: the project rail. Leo's typed pick, 2026-12-03 (mockup
// JYp9pz9P4i6ckiDu v3, ask thread MTJgfJntajacAAX): "A left rail of projects,
// machines and apps; the list shows one project at a time".
//
// Runs at 1280 and 390, light and dark: the rail switches the grouping and the
// list narrows; a row still opens the details panel; a role that is the agent's
// own name is not repeated as a badge; a machine shows its short host, with the
// full one in the panel; and a phone never scrolls sideways.
//
// Shots only when RAIL_C_SHOTS_DIR is set; the assertions always run. The mock
// roster is rewritten here (one tailnet host, one role equal to its name) so
// the fixes that need that data are proven on the real page. To refresh the
// shots kept in the repo (e2e/shots/, so Design can open them):
//   RAIL_C_SHOTS_DIR=apps/dashboard/e2e/shots \
//     pnpm --filter @oa/dashboard exec playwright test e2e/agents-rail.spec.ts
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const OUT = process.env.RAIL_C_SHOTS_DIR;

/** A tailnet host, as a machine that never set a short label sends it. */
const FQDN = "leonardos-macbook-pro.tailb6503e.ts.net";
const SHORT = "leonardos-macbook-pro";

/** One tailnet machine, and one agent whose role repeats its own name. */
async function mockRoster(page: Page) {
  await page.addInitScript(
    ([fqdn]) => {
      const real = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const res = await real(input, init);
        const url = new Request(input, init).url;
        if (!url.includes("/api/v1/bus/agents")) return res;
        const body = await res.json();
        body.agents = body.agents.map(
          (
            a: { name: string; machineLabel: string; role?: string },
            i: number,
          ) =>
            i === 0
              ? // Its role is its own name: the row must say it once.
                { ...a, machineLabel: fqdn, role: a.name }
              : a,
        );
        // One session with no name yet, behind the calm line the page asks
        // for: "1 has no name yet · Show".
        const { id: _id, ...unnamed } = body.agents[1];
        body.agents.push({
          ...unnamed,
          id: "BaZ9nUnnamedScout",
          name: "scout",
          unnamed: true,
        });
        return new Response(JSON.stringify(body), {
          status: res.status,
          headers: { "content-type": "application/json" },
        });
      };
    },
    [FQDN],
  );
}

const rows = (page: Page) => page.locator("[data-agent-row]");
const rail = (page: Page) =>
  page.locator("nav[aria-label='Agents by project, machine and app']");
const picker = (page: Page) =>
  page.getByRole("combobox", { name: "Show agents from" });
const panel = (page: Page) =>
  page.getByRole("complementary", { name: "Agent details" });

/** A shot from the top of the page: a sticky header photographed mid-scroll
 * would otherwise land in the middle of the image. */
async function shot(page: Page, path: string) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path, fullPage: true });
}

const WIDTHS = [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
] as const;

for (const theme of ["light", "dark"] as const)
  for (const { width, height } of WIDTHS)
    test(`${theme} ${width}: the rail scopes the list, a row opens the panel`, async ({
      page,
    }) => {
      await mockRoster(page);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height });
      await page.goto("/agents?mock=bus");
      await page.waitForLoadState("networkidle");

      // Every named agent is listed to begin with.
      await expect(rows(page)).toHaveCount(8);

      // (d) A machine shows its short host, never the tailnet domain.
      const manager = rows(page).filter({ hasText: "oa-manager" }).first();
      await expect(manager).toContainText(SHORT);
      await expect(manager).not.toContainText("tailb6503e");

      // (c) No name == role badge: the name is written once, and the badge is
      // a mark whose words live in its label, not in a chip repeating the name.
      await expect(
        manager.getByText("oa-manager", { exact: true }),
      ).toHaveCount(1);
      await expect(
        manager.getByRole("img", { name: "Holds the role oa-manager" }),
      ).toBeVisible();

      // (f) Every row's second line is its status; the app, the machine and
      // the project follow it on the row instead of taking the second line.
      const lines = (await manager.innerText())
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      expect(lines[0]).toContain("oa-manager");
      expect(lines[1]).toMatch(
        /^(Live|Away|Queued|Starting|Waiting for your OK)\b/,
      );
      expect(lines.slice(2).join(" ")).toContain(SHORT);

      const desktop = width >= 1024;

      // (i) The rail says what is picked from the first render: All, with
      // nothing filtered (#3663, Design).
      if (desktop)
        await expect(
          page.getByRole("button", { name: "All projects (8)" }),
        ).toHaveAttribute("aria-pressed", "true");
      else await expect(picker(page)).toHaveValue("all");

      // (j) The status is said once: the row's own line, never a pill beside
      // it (#3663, Design).
      await expect(manager.locator("[data-slot=badge]")).toHaveCount(0);

      // (e) Nothing scrolls sideways, before or after the rail is used.
      const sideways = () =>
        page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth,
        );
      expect(await sideways()).toBe(false);

      // (a) The rail is a column at 1280 and a picker line at 390: one or the
      // other, never both, so a phone keeps its page for the list.
      await expect(rail(page))[desktop ? "toBeVisible" : "toBeHidden"]();
      await expect(picker(page))[desktop ? "toBeHidden" : "toBeVisible"]();

      if (desktop) {
        // Grouped by project to begin with: four sections, A to Z.
        await expect(page.locator("ul[aria-label^='Agents in ']")).toHaveCount(
          4,
        );
        await page.getByRole("button", { name: "open-bus (1)" }).click();
      } else {
        await picker(page).selectOption("project:open-bus");
      }
      // The list narrowed to that project alone.
      await expect(rows(page)).toHaveCount(1);
      await expect(rows(page).first()).toContainText("bus-lead");
      await expect(page.locator("ul[aria-label^='Agents in ']")).toHaveCount(1);
      expect(await sideways()).toBe(false);

      await shot(page, `${OUT ?? ""}/rail-c-${theme}-${width}-1-rail.png`);

      // (b) Clicking a row still opens the details panel, details and all.
      // Back to every project first, so the row picked is the one on the
      // tailnet machine.
      if (desktop)
        await page.getByRole("button", { name: "All projects (8)" }).click();
      else await picker(page).selectOption("all");
      await expect(rows(page)).toHaveCount(8);
      const target = rows(page).filter({ hasText: "oa-manager" }).first();
      await target.click();
      await expect(panel(page)).toBeVisible();
      await expect(panel(page)).toContainText("oa-manager");
      for (const word of [
        "App",
        "Machine",
        "Folder",
        "Project",
        "Started",
        "Role",
      ])
        await expect(panel(page)).toContainText(word);
      // The panel keeps the host the bus records, under the short name.
      await expect(panel(page)).toContainText(FQDN);
      // (g) The folder is short too, with the path the bus records under it.
      await expect(
        panel(page).getByText("open-artifacts-ai/open-artifacts", {
          exact: true,
        }),
      ).toHaveCount(1);
      await expect(panel(page)).toContainText(
        "github.com/open-artifacts-ai/open-artifacts",
      );
      // The panel is where the status pill belongs.
      await expect(panel(page).locator("[data-slot=badge]")).toHaveCount(1);
      // Details only, as #3607 left it.
      for (const name of ["Message", "Rename", "Stop"])
        await expect(panel(page).getByRole("button", { name })).toHaveCount(0);

      if (!desktop) {
        // (k) A tap on a row opens the panel below the list, out of view, so
        // opening it must bring it into view (#3663, Design).
        await expect(panel(page)).toBeInViewport({ ratio: 0.5 });
        const inView = await panel(page).boundingBox();
        if (!inView) throw new Error("no panel box");
        expect(inView.y).toBeGreaterThanOrEqual(0);
        expect(inView.y).toBeLessThan(height);
      }

      if (!desktop) {
        // Stacked: the panel starts below the list, not beside it.
        const listBox = await page
          .getByRole("list", { name: "Agents in open-artifacts" })
          .boundingBox();
        const panelBox = await panel(page).boundingBox();
        if (!listBox || !panelBox) throw new Error("no boxes");
        expect(panelBox.y).toBeGreaterThan(listBox.y + listBox.height - 1);
      }
      expect(await sideways()).toBe(false);

      await shot(page, `${OUT ?? ""}/rail-c-${theme}-${width}-2-panel.png`);

      // (h) An unnamed session is calm: one exact line opens it, and the rows
      // it opens are ordinary rows, not italics.
      const toggle = page.getByRole("button", {
        name: "1 has no name yet · Show",
      });
      await expect(toggle).toBeVisible();
      await expect(page.getByText("scout", { exact: true })).toHaveCount(0);
      await toggle.click();
      const scout = rows(page).filter({ hasText: "scout" }).first();
      await expect(scout).toBeVisible();
      await expect(scout.getByText("scout", { exact: true })).toHaveCSS(
        "font-style",
        "normal",
      );
      await expect(rows(page)).toHaveCount(9);
      await expect(
        page.getByRole("button", { name: "1 has no name yet · Hide" }),
      ).toBeVisible();
      expect(await sideways()).toBe(false);

      await shot(page, `${OUT ?? ""}/rail-c-${theme}-${width}-3-unnamed.png`);
    });

test("1280: the machine and app blocks scope the list, and only the rail lists them", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/agents?mock=bus");
  await page.waitForLoadState("networkidle");
  await expect(rows(page)).toHaveCount(8);

  // The rail is the machine and app list while it is on, so the chip row
  // keeps its three status chips and doesn't say the same thing twice.
  const chipGroup = page.getByRole("group", { name: "Filter agents" });
  await expect(chipGroup.getByRole("button")).toHaveCount(3);
  await expect(
    chipGroup.getByRole("button", { name: /home-desktop/ }),
  ).toHaveCount(0);

  // A machine: two agents on the desktop.
  await page.getByRole("button", { name: "home-desktop (2)" }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(
    page.getByRole("button", { name: "home-desktop (2)" }),
  ).toHaveAttribute("aria-pressed", "true");
  // And back to everything from the chip row.
  await chipGroup.getByRole("button", { name: /^All/ }).click();
  await expect(rows(page)).toHaveCount(8);

  // An app: one agent runs OpenCode.
  await page.getByRole("button", { name: "OpenCode (1)" }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText("planner");
  await expect(
    page.getByRole("button", { name: "OpenCode (1)" }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("1280: the rail and the search narrow together", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/agents?mock=bus");
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "open-artifacts (4)" }).click();
  await expect(rows(page)).toHaveCount(4);
  await page.getByRole("searchbox", { name: "Find an agent" }).fill("design");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText("oa-design");
});

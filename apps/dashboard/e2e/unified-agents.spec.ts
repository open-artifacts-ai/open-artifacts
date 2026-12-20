import { R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

async function mockAgents(
  page: Page,
  enabled: boolean,
  long = false,
  vacant = false,
) {
  const hosted = process.env.HOSTED === "1";
  const handlers = createHandlers({
    bus: true,
    hosted,
    flags: {
      "agents.consolidated_view": enabled,
      "artifacts.viewer_presence": true,
    },
  });
  const agent = {
    ...fixtures.busAgents[1]!,
    role: "Design",
    linked: true,
    animal: { id: "hamster", color: 7 },
    machineLabel: "Leo-Workstation",
    statusLabel: "Reviewing the mobile comments sheet",
  };
  const role = {
    ...fixtures.busRoles[0]!,
    name: "Design",
    agentId: agent.id,
    holderName: agent.name,
    vacant: false,
  };
  const agents = long
    ? Array.from({ length: 60 }, (_, i) => ({
        ...agent,
        id: `session-${i}`,
        name: `Reviewer ${i}`,
        role: `Reviewer ${i}`,
      }))
    : [agent];
  const roles = long
    ? agents.map((a) => ({
        ...role,
        id: `role-${a.id}`,
        agentId: a.id,
        holderName: a.name,
        name: a.role,
      }))
    : vacant
      ? [
          role,
          {
            ...role,
            id: "free",
            name: "Release",
            agentId: null,
            holderName: null,
            vacant: true,
          },
        ]
      : [role];
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === R.busAgents)
      return route.fulfill({ json: { live: true, agents } });
    if (url.pathname === R.busRoles)
      return route.fulfill({
        json: { live: true, roles, proposals: [] },
      });
    if (url.pathname === R.busAgentProfile) {
      const index = long ? 30 : 0;
      expect(
        url.searchParams.get("role") ?? url.searchParams.get("session"),
      ).toBe(
        url.searchParams.has("role") ? roles[index]?.id : agents[index]?.id,
      );
      return route.fulfill({
        json: {
          name: agents[index]?.role,
          owner: "Leonardo Urbina",
          animal: agent.animal,
          state: "live",
          mine: {
            machine: agent.machineLabel,
            app: agent.product,
            namespace: agent.namespace,
            role: "Design",
            status: agent.statusLabel,
          },
        },
      });
    }
    const response = await getResponse(
      handlers,
      new Request(url, { headers: { Authorization: "Bearer mock" } }),
    );
    return route.fulfill({
      status: response?.status ?? 404,
      contentType: "application/json",
      body: (await response?.text()) ?? "",
    });
  });
  return agent;
}
for (const enabled of [false, true])
  test(`Agents profile navigation with consolidation ${enabled}`, async ({
    page,
  }) => {
    const agent = await mockAgents(page, enabled);
    await page.goto("/agents?mock=off");
    await expect(
      page.getByRole("heading", { name: "Agents", exact: true }),
    ).toBeVisible();
    if (!enabled) {
      await expect(page.locator(".agents-table")).toHaveCount(0);
      await page.goto(`/agents/session/${agent.id}?mock=off`);
      await expect(page.getByText("Page not found")).toBeVisible();
      return;
    }
    for (const tab of ["Sessions", "Roles", "Projects"]) {
      await page
        .getByRole("navigation", { name: "Agents sections" })
        .getByText(tab)
        .click();
      const input = page.getByLabel("Search " + tab.toLowerCase(), {
        exact: true,
      });
      await input.fill("status:queued");
      await expect(page.getByText("No matches")).toBeVisible();
      await input.fill(
        'project:open-artifacts machine:"Leo-Workstation" -status:away',
      );
      await expect(
        page.getByRole("link", { name: /Open profile for Design/ }),
      ).toBeVisible();
      await input.fill("status:live");
      await expect(input).toHaveValue("status:live");
      await page
        .getByRole("button", { name: "Filter", exact: false })
        .first()
        .click();
      await page.locator(".pop select[name=app]").selectOption("Codex");
      await page.getByRole("button", { name: "Apply", exact: true }).click();
      await expect(input).toHaveValue("status:live app:Codex");
      await page.getByRole("link", { name: /Open profile for Design/ }).click();
      await expect(page.getByText("Where it runs")).toBeVisible();
      await expect(
        page.getByRole("link", { name: `Back to ${tab.toLowerCase()}` }),
      ).toBeFocused();
      if (tab === "Projects") await page.goBack();
      else await page.getByText(`Back to ${tab.toLowerCase()}`).click();
      await expect(input).toHaveValue("status:live app:Codex");
    }
  });

for (const width of [1280, 1024, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`Agents restore the filtered row and keyboard focus at ${width}px in ${colorScheme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await mockAgents(page, true, true);
      await page.goto("/agents?mock=off");
      for (const tab of ["Sessions", "Roles", "Projects"]) {
        await page
          .getByRole("navigation", { name: "Agents sections" })
          .getByText(tab)
          .click();
        const input = page.getByLabel(`Search ${tab.toLowerCase()}`, {
          exact: true,
        });
        await input.fill("app:Codex");
        const row = page.getByRole("link", {
          name: /Open profile for Reviewer 30 ·/,
        });
        await expect(row).toBeVisible();
        await row.evaluate((el) => {
          el.scrollIntoView({ block: "center" });
          el.focus({ preventScroll: true });
        });
        const y = () => row.evaluate((el) => el.getBoundingClientRect().top);
        const before = await y();
        expect(before).toBeGreaterThan(200);
        expect(before).toBeLessThan(550);
        const back = page.getByRole("link", {
          name: `Back to ${tab.toLowerCase()}`,
        });
        for (const method of ["link", "browser", "click"]) {
          if (method === "click") await row.click();
          else await page.keyboard.press("Enter");
          await expect(page.getByText("Where it runs")).toBeVisible();
          await expect(back).toBeFocused();
          if (method === "browser") await page.goBack();
          else await back.click();
          await expect(input).toHaveValue("app:Codex");
          await expect(row).toBeFocused();
          await expect.poll(y).toBeCloseTo(before, 0);
        }
        await input.press("Escape");
        await expect(input).toHaveValue("");
        const trigger = page.getByRole("button", {
          name: "Filter",
          exact: true,
        });
        for (const close of ["Escape", "button"]) {
          await trigger.click();
          await expect(
            page.locator('.pop select[name="project"]'),
          ).toBeFocused();
          if (close === "Escape") await page.keyboard.press("Escape");
          else
            await page.getByRole("button", { name: "Close filters" }).click();
          await expect(trigger).toBeFocused();
        }
        await input.fill("Reviewer 30");
        await expect(page.locator(".agents-table .row")).toHaveCount(1);
        await input.press("Enter");
        await expect(page.getByText("Where it runs")).toBeVisible();
        await expect(back).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(row).toBeFocused();
        await expect(input).toHaveValue("Reviewer 30");
        await page.keyboard.press("Escape");
        await expect(input).toHaveValue("");
        await expect(input).toBeFocused();
      }
    });
  }
}

for (const width of [1280, 390]) {
  test(`Compact Agents layout and independent role controls at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await mockAgents(page, true, false, true);
    await page.goto("/agents/roles?mock=off");
    const list = page.locator(".agents-table");
    const row = list.locator(".row");
    await expect(row).toBeVisible();
    await expect(list.locator("h1")).toHaveCSS("font-size", "20px");
    await expect(list.locator("nav a[aria-current]")).toHaveCSS(
      "height",
      "36px",
    );
    await expect(list.locator(".field")).toHaveCSS("height", "36px");
    await expect(list.locator(".field input")).toHaveCSS(
      "font-size",
      width === 390 ? "16px" : "12.5px",
    );
    await expect(row.locator("[data-avatar]")).toHaveCSS("width", "24px");
    await expect(row.locator(".report")).toHaveCSS("-webkit-line-clamp", "2");
    await expect(row.locator(".status")).toHaveCount(1);
    const report = await row.locator(".report").boundingBox();
    const identity = await row.locator(".identity").boundingBox();
    if (!report || !identity) throw new Error("Missing row content");
    expect(report.y >= identity.y + identity.height).toBe(width === 390);
    await row.focus();
    await page.keyboard.press("Tab");
    await expect(
      list.getByRole("button", { name: "Manage Design" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(list.getByRole("button", { name: "Assign" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(page.locator(".vp-detail [data-avatar]")).toHaveCSS(
      "width",
      "36px",
    );
    await page.keyboard.press("Escape");
    await expect(row).toBeFocused();
    await expect(row).toHaveAttribute("data-selected", "true");
  });
}

test.describe("Touch controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("Agents keeps touch targets and the toolbar stable while searching", async ({
    page,
  }) => {
    await mockAgents(page, true);
    await page.goto("/agents/roles?mock=off");
    const list = page.locator(".agents-table");
    await expect(list.locator(".row")).toBeVisible();
    for (const selector of [
      ".heading button",
      "nav a",
      ".bar > button",
      ".field",
      ".more",
    ]) {
      await expect(list.locator(selector).first()).toHaveCSS("height", "44px");
    }
    const bar = list.locator(".bar");
    const before = await bar.boundingBox();
    await list.locator("input").fill("No such agent");
    await expect(list.getByText("No matches")).toBeVisible();
    expect(await bar.boundingBox()).toEqual(before);
    await expect(list.locator(".field button")).toHaveCSS("height", "44px");
  });
});

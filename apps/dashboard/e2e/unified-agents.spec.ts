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
    animal: { id: "cat", color: 7 },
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
    const row = list.locator("a.row");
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
  test("Agents keeps touch controls compact and the toolbar stable while searching", async ({
    page,
  }) => {
    await mockAgents(page, true);
    await page.goto("/agents/roles?mock=off");
    const list = page.locator(".agents-table");
    await expect(list.locator(".row")).toBeVisible();
    for (const [selector, height] of [
      [".heading button", "28px"],
      ["nav a", "36px"],
      [".bar > button", "36px"],
      [".field", "36px"],
      [".more", "32px"],
    ] as const) {
      await expect(list.locator(selector).first()).toHaveCSS("height", height);
    }
    await expect(list.locator("input")).toHaveCSS("font-size", "16px");
    await list.getByRole("button", { name: "Filter", exact: true }).click();
    await expect(list.locator(".pop select").first()).toHaveCSS(
      "font-size",
      "16px",
    );
    await page.keyboard.press("Escape");
    const report = await list.locator(".report").boundingBox();
    const manage = await list.locator(".more").boundingBox();
    if (!report || !manage) throw new Error("Missing role controls");
    const overlaps =
      report.x < manage.x + manage.width &&
      report.x + report.width > manage.x &&
      report.y < manage.y + manage.height &&
      report.y + report.height > manage.y;
    expect(overlaps).toBe(false);
    const bar = list.locator(".bar");
    const before = await bar.boundingBox();
    await list.locator("input").fill("No such agent");
    await expect(list.getByText("No matches")).toBeVisible();
    expect(await bar.boundingBox()).toEqual(before);
    await expect(list.locator(".field button")).toHaveCSS("height", "26px");
  });
});

test("Roles has one failure and retry and no duplicate management table", async ({
  page,
}) => {
  await mockAgents(page, true);
  const url = `**${R.busRoles}`;
  await page.route(url, (route) =>
    route.fulfill({ status: 500, json: { error: "internal" } }),
  );
  await page.goto("/agents/roles?mock=off");
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(
    page.getByRole("heading", { name: "Couldn’t load roles" }),
  ).toBeVisible();
  await expect(
    page.getByText("Manage roles and requests", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add role" })).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(retry).toHaveCount(1);
  await page.unroute(url);
  await retry.click();
  await expect(page.locator(".agents-table .row")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(
    page.locator(".agents-table .roles [data-role-status]").first(),
  ).toBeVisible();
});

test("Linked Lucide animals fill the 24px tile", async ({ page }) => {
  await mockAgents(page, true);
  await page.goto("/agents/sessions?mock=off");
  const icon = page.locator(
    '.agents-table [data-avatar][data-animal="cat"] svg.lucide',
  );
  await expect(icon).toHaveCSS("width", "24px");
  await expect(icon).toHaveCSS("height", "24px");
  await expect(icon).toHaveCSS("stroke-width", "2px");
});

test("Unlinked standalone profile scales its robot and leaves page insets", async ({
  page,
}) => {
  const agent = await mockAgents(page, true);
  await page.route(`**${R.busAgentProfile}?*`, (route) =>
    route.fulfill({
      json: { name: "Design", owner: "Member", animal: null, state: "live" },
    }),
  );
  await page.goto(`/agents/session/${agent.id}?mock=off`);
  const profile = page.locator("[data-agent-profile]");
  const tile = profile.locator('[data-avatar][data-linked="false"]');
  await expect(tile).toHaveCSS("width", "36px");
  await expect(tile.locator("svg")).toHaveCSS("width", "27px");
  await expect(profile).toHaveCSS("padding-top", "16px");
  await expect(profile).toHaveCSS("padding-bottom", "48px");
});

test("At 390px status stays beside identity on all three tabs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAgents(page, true);
  await page.goto("/agents/sessions?mock=off");
  for (const name of ["Sessions", "Roles", "Projects"]) {
    await page
      .getByRole("navigation", { name: "Agents sections" })
      .getByText(name)
      .click();
    await expect(
      page.getByLabel(`Search ${name.toLowerCase()}`, { exact: true }),
    ).toBeVisible();
    const row = page.locator(".agents-table .row");
    await expect(row).toBeVisible();
    const identity = await row.locator(".identity").boundingBox();
    const status = await row.locator(".status").boundingBox();
    if (!identity || !status) throw new Error("Missing row identity or status");
    expect(status.x).toBeGreaterThanOrEqual(identity.x + identity.width);
    expect(status.y + status.height / 2).toBeCloseTo(
      identity.y + identity.height / 2,
      0,
    );
  }
});

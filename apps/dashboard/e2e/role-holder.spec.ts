import { type BusAgent, type BusRole, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

async function mockRoles(
  page: Page,
  agents: BusAgent[],
  roles: BusRole[],
  consolidated: boolean,
) {
  const handlers = createHandlers({
    bus: true,
    flags: { "agents.consolidated_view": consolidated },
  });
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === R.busAgents)
      return route.fulfill({ json: { live: true, agents } });
    if (url.pathname === R.busRoles)
      return route.fulfill({ json: { live: true, roles, proposals: [] } });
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
}

for (const width of [980, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Roles renders one consolidated table with holder session, app mark, Move/Free menu, and replacement warning at ${width}px in ${theme} mode`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      const agents = ["Product", "Manager"].map((name, i) => ({
        ...fixtures.busAgents[i]!,
        name,
        role: name,
        sessionName: `OA ${name}`,
        kind: "antigravity",
        product: "Antigravity",
        machineLabel: "leonardos-macbook-pro",
      }));
      const roles: BusRole[] = agents.map((a, i) => ({
        ...fixtures.busRoles[i]!,
        name: a.role,
        namespace: a.namespace,
        agentId: a.id,
        holderName: a.name,
        sessionName: a.sessionName,
        vacant: false,
      }));
      roles.push({
        ...roles[0]!,
        id: "BrElse0000000001",
        namespace: "other-project",
        agentId: null,
        holderName: null,
        vacant: true,
        name: "Reviewer",
      });
      await mockRoles(page, agents, roles, true);
      await page.goto("/agents/roles?mock=off");
      const table = page.locator(".agents-table .table.roles");
      await expect(
        page.getByText("Manage roles and requests", { exact: true }),
      ).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Add role" })).toHaveCount(
        1,
      );
      await expect(table.locator(".item")).toHaveCount(3);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      const row = table
        .locator(".item")
        .filter({ has: page.getByText("Product", { exact: true }) });
      await expect(row.getByText("Product", { exact: true })).toHaveCount(1);
      await expect(
        row.getByText("Held by OA Product", { exact: true }),
      ).toBeVisible();
      await expect(row.getByRole("img", { name: "Antigravity" })).toBeVisible();
      await expect(row).toContainText("leonardos-macbook-pro");
      await row.getByRole("button", { name: "Manage Product" }).click();
      await page.getByRole("menuitem", { name: "Move" }).click();
      const dialog = page.getByRole("dialog", { name: "Move Product" });
      await dialog.getByRole("combobox", { name: "Held by" }).click();
      const manager = page.getByRole("option", {
        name: /OA Manager.*leonardos-macbook-pro.*holds Manager/,
      });
      await expect(
        manager.getByRole("img", { name: "Antigravity" }),
      ).toBeVisible();
      await manager.click();
      await expect(dialog).toContainText("Manager becomes vacant.");
      await expect(dialog.getByRole("combobox")).toContainText("OA Manager");
    });
  }
}

test("legacy Roles fits a wrapped holder inside its badge and clears an away selection", async ({
  page,
}) => {
  const agent: BusAgent = {
    ...fixtures.busAgents[0]!,
    state: "away",
    name: "Product",
    sessionName: "Product planning and research for the next release",
    machineLabel: "leonardos-macbook-pro",
  };
  const role: BusRole = {
    ...fixtures.busRoles[0]!,
    name: "Product",
    namespace: agent.namespace,
    agentId: agent.id,
    holderName: agent.name,
    vacant: true,
    awayHolder: true,
  };
  await page.setViewportSize({ width: 800, height: 900 });
  await mockRoles(page, [agent], [role], false);
  await page.goto("/settings/agents?mock=off");
  const table = page.getByRole("table", { name: "Roles" });
  const badge = table
    .locator('[data-slot="badge"]')
    .filter({ hasText: agent.sessionName });
  await expect(badge).toBeVisible();
  expect(
    await badge.evaluate((el) => {
      const bounds = el.getBoundingClientRect();
      const text = [...el.querySelectorAll("span")].filter(
        (span) => !span.children.length && span.textContent,
      );
      return (
        bounds.height > 20 &&
        text.every((span) => {
          const box = span.getBoundingClientRect();
          return box.top >= bounds.top && box.bottom <= bounds.bottom;
        })
      );
    }),
  ).toBe(true);
  await table.getByRole("button", { name: "Change holder of Product" }).click();
  const dialog = page.getByRole("dialog", { name: "Change holder of Product" });
  await expect(dialog.getByRole("combobox", { name: "Held by" })).toHaveText(
    "Pick an agent open there",
  );
  await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
});

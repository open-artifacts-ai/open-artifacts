import { R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, test } from "@playwright/test";
import { getResponse } from "msw";

test("Roles shows the session behind the address and identifies the role a move vacates", async ({
  page,
}) => {
  const handlers = createHandlers({
    bus: true,
    flags: { "agents.consolidated_view": true },
  });
  const agents = ["Product", "Manager"].map((name, i) => ({
    ...fixtures.busAgents[i]!,
    name,
    role: name,
    sessionName: `OA ${name}`,
    kind: "antigravity",
    product: "Antigravity",
    machineLabel: "leonardos-macbook-pro",
  }));
  const roles = agents.map((a, i) => ({
    ...fixtures.busRoles[i]!,
    name: a.role,
    namespace: a.namespace,
    agentId: a.id,
    holderName: a.name,
    sessionName: a.sessionName,
    vacant: false,
  }));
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
  await page.goto("/agents/roles?mock=off");
  const row = page
    .getByRole("listitem")
    .filter({ has: page.getByText("Product", { exact: true }) });
  await expect(row.getByText("Product", { exact: true })).toHaveCount(1);
  await expect(row.getByText("OA Product", { exact: true })).toBeVisible();
  await expect(row.getByRole("img", { name: "Antigravity" })).toBeVisible();
  await expect(row).toContainText("leonardos-macbook-pro");
  await row.getByRole("button", { name: "Move" }).click();
  const dialog = page.getByRole("dialog", { name: "Move Product" });
  await dialog.getByRole("combobox", { name: "Held by" }).click();
  const manager = page.getByRole("option", {
    name: /OA Manager.*leonardos-macbook-pro.*holds Manager/,
  });
  await expect(manager.getByRole("img", { name: "Antigravity" })).toBeVisible();
  await manager.click();
  await expect(dialog).toContainText("Manager becomes vacant.");
  await expect(dialog.getByRole("combobox")).toContainText("OA Manager");
});

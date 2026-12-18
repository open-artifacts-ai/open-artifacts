import { R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, test } from "@playwright/test";
import { getResponse } from "msw";

for (const enabled of [false, true])
  test(`Agents profile navigation with consolidation ${enabled}`, async ({
    page,
  }) => {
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
    await page.route("**/api/v1/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === R.busAgents)
        return route.fulfill({ json: { live: true, agents: [agent] } });
      if (url.pathname === R.busRoles)
        return route.fulfill({
          json: { live: true, roles: [role], proposals: [] },
        });
      if (url.pathname === R.busAgentProfile) {
        expect(
          url.searchParams.get("role") ?? url.searchParams.get("session"),
        ).toBe(url.searchParams.has("role") ? role.id : agent.id);
        return route.fulfill({
          json: {
            name: "Design",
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
      if (tab === "Projects") await page.goBack();
      else await page.getByText(`Back to ${tab.toLowerCase()}`).click();
      await expect(input).toHaveValue("status:live app:Codex");
    }
  });

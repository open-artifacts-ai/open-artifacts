import { expect, type Page, test } from "@playwright/test";

// Design K9La5kZen6T83nzR v2, Link states. The table trigger truncates,
// but the picker must let the user distinguish the full names and ancestors.
const longName =
  "Acme Platform Architecture and Infrastructure Release Readiness Reviews";
const nestedName = "iosappreleaseautomationanddistributionconfiguration";
async function fixture(page: Page) {
  await page.addInitScript(
    ({ longName, nestedName }) => {
      const real = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : input.toString(),
          location.href,
        );
        if (url.pathname === "/api/v1/folder-project-links") {
          return Response.json({
            items: [
              {
                namespace: "github.com/open-artifacts-ai/open-artifacts",
                folderId: "FldQ4Launch00001",
                folderName: longName,
                createdAt: new Date().toISOString(),
                folderTrashed: false,
                unfiledCount: 0,
              },
            ],
            unfiledCounts: {},
          });
        }
        const result = await real(input, init);
        if (!url.pathname.startsWith("/api/v1/folders") || !result.ok)
          return result;
        const data = await result.text();
        return Response.json(
          JSON.parse(data, (_key, value) =>
            value === "Q4 Launch"
              ? longName
              : value === "Design Specs"
                ? nestedName
                : value,
          ),
        );
      };
    },
    { longName, nestedName },
  );
}

for (const scheme of ["light", "dark"] as const) {
  for (const path of ["/agents/projects", "/settings/agents"]) {
    test(`long project destinations fit at 390px in ${path} (${scheme})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: scheme });
      await fixture(page);
      const flags = `folders.enabled,folders.project_links${path.startsWith("/agents") ? ",agents.consolidated_view" : ""}`;
      await page.goto(`${path}?mock=bus&flags=${flags}`);
      if (path.startsWith("/agents"))
        await page.getByText("Manage projects", { exact: true }).click();
      const trigger = page.getByRole("button", {
        name: /Files into: open-artifacts, Acme Platform/,
      });
      await expect(trigger).toBeVisible();
      const bounds = await trigger.evaluate((el) => {
        const chevron = el
          .querySelector("svg:last-child")
          ?.getBoundingClientRect();
        const label = el.querySelector(".lbl");
        return {
          right: el.getBoundingClientRect().right,
          chevron: chevron?.right,
          label: label && getComputedStyle(label).whiteSpace,
          overflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      expect(bounds.right).toBeLessThanOrEqual(390);
      expect(bounds.chevron).toBeLessThanOrEqual(bounds.right);
      expect(bounds.label).toBe("nowrap");
      expect(bounds.overflow).toBe(0);
      await trigger.click();
      const picker = page.getByRole("dialog");
      await expect(
        picker.locator(".ancestor").filter({ hasText: longName }),
      ).toBeVisible();
      for (const name of [longName, nestedName]) {
        const rows = picker.locator(".fp-text .cut").filter({ hasText: name });
        expect(await rows.count()).toBe(name === longName ? 2 : 1);
        for (const row of await rows.all()) {
          expect(
            await row.evaluate((el) => el.scrollWidth - el.clientWidth),
          ).toBeLessThanOrEqual(1);
        }
      }
    });
  }
}

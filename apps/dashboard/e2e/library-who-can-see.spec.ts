// #3292 S4: ONE short happy-path E2E for Library "Who can see" filter chips and
// column labels at desktop (1280x900) and phone (375x812), light & dark, with axe.
// The legacy Library header: library.header_v2 is GA, so the spec pins it off.
import { createRequire } from "node:module";
import { expect, type Page, test } from "@playwright/test";

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});

const axeRun = async (page: Page): Promise<string[]> => {
  await page.addScriptTag({ path: AXE });
  return page.evaluate(async () => {
    const fmt = (
      x: { id: string; impact: string; nodes: { target: string[] }[] },
      scope: string,
    ) =>
      `[${scope}] ${x.impact} ${x.id}: ${x.nodes
        .map((n) => n.target.join(" "))
        .slice(0, 4)
        .join(" | ")}`;
    // @ts-expect-error injected
    const main = await axe.run("#oa-main", { resultTypes: ["violations"] });
    // @ts-expect-error injected
    const doc = await axe.run(document, { resultTypes: ["violations"] });
    return [
      ...main.violations.map((x: never) => fmt(x, "main")),
      ...doc.violations
        .filter(
          (x: { impact: string }) =>
            x.impact === "serious" || x.impact === "critical",
        )
        .map((x: never) => fmt(x, "doc")),
    ];
  });
};

const noOverflow = async (page: Page) => {
  const over = await page.evaluate(
    () => (document.scrollingElement?.scrollWidth ?? 0) - innerWidth,
  );
  expect(over, "horizontal overflow px").toBeLessThanOrEqual(0);
};

test.describe("Library Who can see (#3292 S4)", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`desktop 1280px ${scheme}: filter chips, list header, labels, 0 axe violations`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto("/?hosted=1&view=list&flags=library.header_v2=false");
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();

      const chips = page.getByRole("radiogroup", { name: "Who can see" });
      await expect(chips.getByRole("radio")).toHaveText([
        "All",
        "Only me",
        "Shared with people",
        "Anyone in Acme Artifacts",
        "Public",
      ]);

      const header = page.locator("[data-library-list-header]");
      await expect(header).toBeVisible();
      await expect(header).toContainText("Name");
      await expect(header).toContainText("Who can see");
      await expect(header).toContainText("Folder");
      await expect(header).toContainText("Changed");

      await expect(
        page.locator(".lib-row", { hasText: "Parser script" }),
      ).toContainText("Only me");
      await expect(
        page.locator(".lib-row", { hasText: "Landing page" }),
      ).toContainText("Shared with 1");
      await expect(
        page.locator(".lib-row", { hasText: "Shared draft" }),
      ).toContainText("Shared");
      await expect(
        page.locator(".lib-row", { hasText: "Meeting notes" }),
      ).toContainText("Anyone in Acme Artifacts with the link");
      await expect(
        page.locator(".lib-row", { hasText: "Q4 report" }),
      ).toContainText("Anyone with the link");

      await noOverflow(page);
      const violations = await axeRun(page);
      expect(violations, violations.join("\n")).toEqual([]);

      // Interactive filter flow
      await chips.getByRole("radio", { name: "Only me" }).click();
      await expect(page).toHaveURL(/audience=only_me/);
      await expect(
        page.getByRole("link", { name: "Parser script" }),
      ).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Landing page" }),
      ).toHaveCount(0);

      await chips.getByRole("radio", { name: "Shared with people" }).click();
      await expect(page).toHaveURL(/audience=shared/);
      await expect(
        page.getByRole("link", { name: "Landing page" }),
      ).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Shared draft" }),
      ).toBeVisible();

      await chips.getByRole("radio", { name: "All" }).click();
      await expect(page).not.toHaveURL(/audience=/);
    });

    test(`phone 375px ${scheme}: Who can see sits under title, no horizontal overflow, 0 axe violations`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/?hosted=1&view=list&flags=library.header_v2=false");
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();

      await expect(page.locator("[data-library-list-header]")).toBeHidden();
      await expect(
        page.getByRole("radiogroup", { name: "Who can see" }),
      ).toBeVisible();

      const firstRow = page.locator(".lib-row").first();
      const titleBox = await firstRow.locator("a").first().boundingBox();
      const badgeBox = await firstRow
        .locator("[data-who-can-see]")
        .first()
        .boundingBox();
      expect(titleBox).not.toBeNull();
      expect(badgeBox).not.toBeNull();
      expect(badgeBox!.y).toBeGreaterThanOrEqual(
        titleBox!.y + titleBox!.height - 1,
      );

      await noOverflow(page);
      const violations = await axeRun(page);
      expect(violations, violations.join("\n")).toEqual([]);
    });
  }
});

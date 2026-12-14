// #3461: ONE short happy-path E2E for Make a copy (viewer copies someone else's
// page into their own space and lands on the new private copy with "Copy made" toast).
// Every other variant is covered in apps/dashboard/test/copy-page.test.tsx.
import { createRequire } from "node:module";
import { expect, type Page, test } from "@playwright/test";

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});

const axeRun = async (page: Page): Promise<string[]> => {
  await page.addScriptTag({ path: AXE });
  return page.evaluate(async () => {
    // @ts-expect-error injected
    const r = await axe.run(document, { resultTypes: ["violations"] });
    return r.violations
      .filter(
        (x: { impact: string }) =>
          x.impact === "serious" || x.impact === "critical",
      )
      .map(
        (x: { id: string; impact: string; nodes: { target: string[] }[] }) =>
          `${x.impact} ${x.id}: ${x.nodes
            .map((n) => n.target.join(" "))
            .slice(0, 4)
            .join(" | ")}`,
      );
  });
};

test.describe("Make a copy happy path", () => {
  test.use({ colorScheme: "light", viewport: { width: 1280, height: 900 } });

  test("viewer copies someone else's page and opens private copy in a new tab", async ({
    context,
    page,
  }) => {
    await page.goto("/?hosted=1");
    await page.getByRole("link", { name: "Onboarding guide" }).first().click();
    await page.waitForURL(/\/a\//);

    // Open ••• page menu and choose Make a copy
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Make a copy" }).click();

    const dialog = page.getByRole("dialog", { name: "Make a copy" });
    await expect(dialog.getByLabel("Name")).toHaveValue(
      "Copy of Onboarding guide",
    );
    const folder = dialog.getByRole("combobox", { name: "Folder" });
    await expect(folder).toContainText("Personal");
    await folder.click();
    const list = page.getByRole("listbox");
    const shared = list.getByRole("group", { name: "Shared folders" });
    await expect(shared.getByText("Shared folders")).toBeVisible();
    await expect(shared.getByRole("option")).toHaveText(["Engineering"]);
    await expect(list.getByRole("option")).toHaveText([
      "Personal",
      "Engineering",
    ]);
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(
      dialog.getByRole("checkbox", { name: "Copy comments" }),
    ).not.toBeChecked();
    // Viewers cannot share, so "Share it with the same people" must be absent
    await expect(
      dialog.getByRole("checkbox", { name: "Share it with the same people" }),
    ).toHaveCount(0);

    const violations = await axeRun(page);
    expect(violations, violations.join("\n")).toEqual([]);

    const [copyTab] = await Promise.all([
      context.waitForEvent("page"),
      dialog.getByRole("button", { name: "Make a copy" }).click(),
    ]);
    await copyTab.waitForURL(/\/a\/[^/]+$/);
    await expect(
      copyTab.getByRole("heading", { name: "Copy of Onboarding guide" }),
    ).toBeVisible();
    await expect(copyTab.getByText("Copy made")).toBeVisible();
    await expect(copyTab.getByRole("button", { name: "Share" })).toBeVisible();
  });
});

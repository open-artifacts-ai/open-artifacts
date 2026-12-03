import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
  test(`Owner filters browse and persist across keyword edits at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/search");
    if (width === 390)
      await page.getByRole("button", { name: "Filters", exact: true }).click();
    else await page.getByRole("button", { name: "Owner ▾" }).click();
    const response = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/search?") &&
        new URL(r.url()).searchParams.get("owner") === "me",
    );
    await page.getByRole("button", { name: "Me", exact: true }).click();
    const result = await response;
    expect(result.ok()).toBe(true);
    expect((await result.json()).items.length).toBeGreaterThan(0);
    if (width === 390)
      await page.getByRole("button", { name: /^Show .*results?$/ }).click();
    else await page.keyboard.press("Escape");
    await page.getByRole("searchbox").fill("notes");
    await expect(page).toHaveURL(/q=notes/);
    expect(new URL(page.url()).searchParams.get("owner")).toBe("me");
    await page.getByLabel("Sort", { exact: true }).selectOption("updated");
    await expect(page).toHaveURL(/sort=updated/);
    await page.reload();
    await expect(page.getByLabel("Sort", { exact: true })).toHaveValue(
      "updated",
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

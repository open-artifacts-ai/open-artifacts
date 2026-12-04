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
  test(`Library and Search share multi-owner and updated filters at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ["/", "/search"]) {
      await page.goto(path);
      if (width === 390)
        await page
          .getByRole("button", { name: "Filters", exact: true })
          .click();
      else await page.getByRole("button", { name: "Owner ▾" }).click();
      await page.getByRole("button", { name: "Me", exact: true }).click();
      const request = page.waitForResponse(
        (r) =>
          new URL(r.url()).searchParams.get("owners")?.includes(",") === true &&
          new URL(r.url()).pathname ===
            (path === "/" ? "/api/v1/artifacts" : "/api/v1/search"),
      );
      await page.getByLabel("Find owners").fill("bob");
      await page.getByRole("button", { name: /Bob Builder/ }).click();
      const response = await request;
      const owners = new Set(
        (await response.json()).items.map(
          (a: { owner: { id: string } }) => a.owner.id,
        ),
      );
      expect(owners.size).toBe(2);
      if (width !== 390) {
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Updated ▾" }).click();
      }
      await page.getByRole("button", { name: "Past week" }).click();
      await expect(page).toHaveURL(/updatedSince=/);
      await page.reload();
      expect(
        new URL(page.url()).searchParams.get("owners")?.split(","),
      ).toHaveLength(2);
      if (path === "/") {
        await page.getByRole("searchbox").fill("notes");
        await expect(page).toHaveURL(/search.*q=notes/);
        expect(
          new URL(page.url()).searchParams.get("owners")?.split(","),
        ).toHaveLength(2);
        expect(new URL(page.url()).searchParams.has("updatedSince")).toBe(true);
      }
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    }
  });
}

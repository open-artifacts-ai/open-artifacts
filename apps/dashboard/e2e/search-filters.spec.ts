import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
  test(`Owner filters browse and persist across keyword edits at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/search");
    if (width === 390)
      await page.getByRole("button", { name: "Filters", exact: true }).click();
    else await page.getByRole("button", { name: "Owner", exact: true }).click();
    if (width === 390)
      await page.getByRole("button", { name: "Add a person" }).click();
    const response = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/search?") &&
        new URL(r.url()).searchParams.get("owner") === "me",
    );
    await page.getByRole("button", { name: "Me", exact: true }).click();
    const result = await response;
    expect(result.ok()).toBe(true);
    expect((await result.json()).items.length).toBeGreaterThan(0);
    if (width === 390) await page.keyboard.press("Escape");
    if (width === 390)
      await page.getByRole("button", { name: /^Show .*results?$/ }).click();
    else await page.keyboard.press("Escape");
    await page.getByRole("searchbox").fill("notes");
    await expect(page).toHaveURL(/q=notes/);
    expect(new URL(page.url()).searchParams.get("owner")).toBe("me");
    await page.getByRole("button", { name: "Sort: Best match" }).click();
    await page.getByRole("radio", { name: /Recently updated/ }).click();
    await expect(page).toHaveURL(/sort=updated/);
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Sort: Recently updated" }),
    ).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
  test(`Search combines multi-owner and updated filters at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/search");
    if (width === 390)
      await page.getByRole("button", { name: "Filters", exact: true }).click();
    else await page.getByRole("button", { name: "Owner", exact: true }).click();
    if (width === 390)
      await page.getByRole("button", { name: "Add a person" }).click();
    await page.getByRole("button", { name: "Me", exact: true }).click();
    const request = page.waitForResponse(
      (r) =>
        new URL(r.url()).searchParams.get("owners")?.includes(",") === true &&
        new URL(r.url()).pathname === "/api/v1/search",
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
      await page.getByRole("button", { name: "Updated", exact: true }).click();
    }
    if (width === 390) await page.keyboard.press("Escape");
    await page
      .getByRole(width === 390 ? "button" : "radio", { name: "Past week" })
      .click();
    await expect(page).toHaveURL(/updatedSince=/);
    await page.reload();
    expect(
      new URL(page.url()).searchParams.get("owners")?.split(","),
    ).toHaveLength(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

test("Type keeps Doc selected for an old Markdown link and adds PDF", async ({
  page,
}) => {
  await page.goto("/search?format=markdown");
  const type = page.getByRole("button", { name: "Type: Doc", exact: true });
  await expect(type).toBeVisible();
  await type.click();
  await expect(
    page.getByRole("checkbox", { name: "Doc", exact: true }),
  ).toBeChecked();
  await page.getByRole("checkbox", { name: "PDF", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Type: Doc, PDF", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Type: Doc, PDF", exact: true }),
  ).toBeVisible();
});

test("phone Type pills persist several selections and remove just one", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/search?format=markdown");
  const filters = page.getByRole("button", { name: "Filters · 1" });
  await filters.click();
  const doc = page.getByRole("button", { name: "Doc", exact: true });
  const pdf = page.getByRole("button", { name: "PDF", exact: true });
  await expect(doc).toHaveAttribute("aria-pressed", "true");
  await pdf.click();
  await expect(pdf).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await filters.click();
  await expect(doc).toHaveAttribute("aria-pressed", "true");
  await expect(pdf).toHaveAttribute("aria-pressed", "true");
  await doc.click();
  await expect(doc).toHaveAttribute("aria-pressed", "false");
  await expect(pdf).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/format=pdf/);
});

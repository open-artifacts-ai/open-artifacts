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

test("Sort popover anchors flush to Sort on wrapped desktop rows and fits mobile viewport", async ({
  page,
}) => {
  // Desktop wrapped filter rows at 768px
  await page.setViewportSize({ width: 768, height: 800 });
  await page.goto(
    "/search?q=notes&owner=me&format=html&formats=html,markdown,pdf&updatedSince=2026-12-01",
  );
  const sortBtn = page.getByRole("button", { name: "Sort: Best match" });
  await sortBtn.click();
  const sortMenu = page.locator(".sf-sortmenu");
  await expect(sortMenu).toBeVisible();
  // Filter chips wrap onto multiple rows while Sort menu settles flush beneath Sort.
  await expect
    .poll(async () => {
      const [sortBox, menuBox, chipsBox] = await Promise.all([
        sortBtn.boundingBox(),
        sortMenu.boundingBox(),
        page.locator(".sf-chips").boundingBox(),
      ]);
      if (!sortBox || !menuBox || !chipsBox) return null;
      return {
        wrapped: chipsBox.height > sortBox.height + 10,
        gap: Math.round(menuBox.y - (sortBox.y + sortBox.height)),
        rightDelta: Math.round(
          Math.abs(menuBox.x + menuBox.width - (sortBox.x + sortBox.width)),
        ),
      };
    })
    .toEqual({ wrapped: true, gap: 4, rightDelta: 0 });
  await page.keyboard.press("Escape");

  // Type menu options use --sf-ink (same color as Updated menu options, not --sf-muted).
  await page.getByRole("button", { name: /^Type:/ }).click();
  const typeOptColor = await page
    .locator(".sf-menu .sf-opt")
    .first()
    .evaluate((el) => getComputedStyle(el).color);
  expect(typeOptColor).toBe("rgb(21, 24, 28)");
  await page.keyboard.press("Escape");

  // Browse mode: disabled Best match gets no hover background.
  await page.goto("/search?owner=me");
  await page.getByRole("button", { name: "Sort: Recently updated" }).click();
  const bestOpt = page.locator(".sf-sortmenu .sf-opt").first();
  await bestOpt.hover();
  expect(
    await bestOpt.evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe("rgba(0, 0, 0, 0)");

  // Mobile 390px: Sort popover spans viewport with 8px margins and label never jumps.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/search?q=notes");
  const mobileSort = page.getByRole("button", { name: "Sort: Best match" });
  await mobileSort.click();
  await expect(sortMenu).toBeVisible();
  await expect
    .poll(async () => {
      const [mSortBox, mMenuBox, clientWidth] = await Promise.all([
        mobileSort.boundingBox(),
        sortMenu.boundingBox(),
        page.evaluate(() => document.documentElement.clientWidth),
      ]);
      if (!mSortBox || !mMenuBox) return null;
      return {
        gapOk: Math.abs(mMenuBox.y - (mSortBox.y + mSortBox.height) - 4) <= 1,
        left: Math.round(mMenuBox.x),
        rightInset: Math.round(clientWidth - (mMenuBox.x + mMenuBox.width)),
      };
    })
    .toEqual({ gapOk: true, left: 8, rightInset: 8 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.keyboard.press("Escape");

  // Phone Filters sheet keeps consistent Sort label/width, dark active toggle knob, and muted Add a person.
  const sortEl = page.locator(".sf-sort");
  const sortWidthBefore = (await sortEl.boundingBox())?.width;
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await expect(sortEl).toHaveText("Sort: Best match");
  expect((await sortEl.boundingBox())?.width).toBe(sortWidthBefore);
  const addPerson = page.getByRole("button", { name: "Add a person" });
  expect(await addPerson.evaluate((el) => getComputedStyle(el).color)).toBe(
    "rgb(144, 151, 161)",
  );
  const sharedSwitch = page.getByRole("switch", { name: "Shared with me" });
  await sharedSwitch.click();
  await expect(sharedSwitch).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(() =>
      sharedSwitch
        .locator("span")
        .evaluate((el) => getComputedStyle(el, "::after").backgroundColor),
    )
    .toBe("rgb(28, 31, 35)");
});

test("Filtered empty state keeps Clear filters bordered with or without Search all time", async ({
  page,
}) => {
  await page.goto("/search?q=zzzz-no-such-artifact&owner=me");
  const clearBtn = page.locator(".sf-empty").getByRole("button", {
    name: "Clear filters",
  });
  await expect(clearBtn).toBeVisible();
  expect(
    await clearBtn.evaluate((el) => getComputedStyle(el).borderTopColor),
  ).not.toBe("rgba(0, 0, 0, 0)");

  await page.goto(
    "/search?q=zzzz-no-such-artifact&owner=me&updatedSince=2026-12-01",
  );
  const allTimeBtn = page.locator(".sf-empty").getByRole("button", {
    name: "Search all time",
  });
  await expect(allTimeBtn).toBeVisible();
  expect(
    await clearBtn.evaluate((el) => getComputedStyle(el).borderTopColor),
  ).not.toBe("rgba(0, 0, 0, 0)");
  expect(
    await allTimeBtn.evaluate((el) => getComputedStyle(el).borderTopColor),
  ).toBe("rgba(0, 0, 0, 0)");
});

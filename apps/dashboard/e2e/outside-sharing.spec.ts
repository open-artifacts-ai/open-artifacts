import { expect, test } from "@playwright/test";

for (const { plan, width, checked } of [
  { plan: "solo", width: 390, checked: true },
  { plan: "1", width: 1280, checked: false },
]) {
  test(`owner saves outside sharing on hosted ${plan} at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/settings/instance?hosted=${plan}`);
    const toggle = page.getByRole("switch", {
      name: "Sharing with people outside your team",
    });
    await expect(toggle).toBeChecked({ checked });
    await toggle.scrollIntoViewIfNeeded();
    await info.attach("outside-sharing", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await toggle.click();
    const saved = page.waitForResponse(
      (res) =>
        res.url().endsWith("/api/v1/settings") &&
        res.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Save changes" }).click();
    expect(await (await saved).json()).toMatchObject({
      outsideSharing: !checked,
    });
    await expect(page.getByRole("button", { name: "Discard" })).toBeDisabled();
    await expect(toggle).toBeChecked({ checked: !checked });
  });
}

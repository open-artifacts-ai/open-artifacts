import { expect, test } from "@playwright/test";

const url = `/a/Cd5fGhJkLm6nPqRs?mock=agents&pageagent=own&flags=viewer.top_nav_v2,comments.permalinks&panel=open&tab=comments${process.env.HOSTED === "1" ? "&hosted=1" : ""}`;

for (const width of [1280, 390]) {
  test(`delivery faces leave the reply timestamp clickable at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(url);
    const thread = page
      .locator("[data-thread]")
      .filter({ hasText: "Can the pricing section be shorter?" });
    await thread.locator("[data-earlier]").click();
    const row = thread
      .locator("[data-comment-id]")
      .filter({ hasText: "Everyone: please confirm your part is ready." });
    const link = row.locator("[data-comment-permalink]");
    const delivery = row.locator("[data-delivery-faces]");
    await expect(delivery).toBeVisible();
    await link.hover();
    await expect(link).toHaveCSS("text-decoration-line", "underline");
    const time = await link.boundingBox();
    const faces = await delivery.boundingBox();
    if (!time || !faces) throw Error("Missing timestamp or delivery faces");
    expect(time.x + time.width).toBeLessThanOrEqual(faces.x);
    await link.click();
    await expect(row).toBeFocused();
    await expect(row).toHaveAttribute("data-comment-target", "");
  });
}

import { expect, test } from "@playwright/test";

const owner = "Cd5fGhJkLm6nPqRs";
const info = (id: string) =>
  `/a/${id}?panel=open&tab=details&flags=viewer.top_nav_v2`;

for (const width of [1280, 390]) {
  const hosted = width === 390;
  test(`Info keeps Save aligned and separates location actions at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(info(owner) + (hosted ? "&hosted=1" : ""));
    const details = page.locator("[data-flat-shelf] .oa-details");
    const save = details.getByRole("button", { name: /^Sav/ });
    const row = details.locator(".info-actions");
    await expect(save).toBeDisabled();
    await expect(row.getByRole("button")).toHaveText(
      hosted ? ["Move", "Move to trash"] : ["Move to trash"],
    );
    await expect(row).toHaveCSS("border-top-width", "1px");
    await expect(row).toHaveCSS("padding-top", "8px");
    await expect(row).toHaveCSS("gap", "8px");
    for (const button of await details.getByRole("button").all()) {
      await expect(button).toHaveCSS("height", "28px");
      await expect(button).toHaveCSS("font-size", "12px");
    }
    const desc = details.getByLabel("Description");
    await expect(save).toHaveCSS("width", "80px");
    const spacing = await details.evaluate((el) => {
      const rect = (selector: string) => {
        const node = el.querySelector(selector);
        if (!node) throw Error(`Missing ${selector}`);
        return node.getBoundingClientRect();
      };
      const field = rect("textarea");
      const save = rect('[type="submit"]');
      const row = rect(".info-actions");
      return {
        right: field.right - save.right,
        above: save.top - field.bottom,
        below: row.top - save.bottom,
        left: rect(".info-actions button").left - field.left,
      };
    });
    expect(spacing).toEqual({ right: 0, above: 8, below: 12, left: 0 });

    // Hold the first save until the busy state is checked, then force a retry.
    await page.evaluate((id) => {
      const send = window.fetch;
      const release = new Promise<void>((resolve) =>
        window.addEventListener("release-save", () => resolve(), {
          once: true,
        }),
      );
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (init?.method === "PATCH" && url.endsWith(`/artifacts/${id}`)) {
          window.fetch = send;
          await release;
          return Response.json(
            { error: { code: "conflict", message: "Retry" } },
            { status: 409 },
          );
        }
        return send(input, init);
      };
    }, owner);
    await desc.fill("Marketing mockup for review");
    await expect(save).toBeEnabled();
    await save.click();
    await expect(save).toHaveText("Saving");
    await expect(save).toHaveAttribute("aria-busy", "true");
    await expect(save).toBeDisabled();
    await expect(save).toHaveCSS("width", "80px");
    expect(
      await save.evaluate((el) => getComputedStyle(el, "::before").width),
    ).toBe("12px");
    await page.evaluate(() => window.dispatchEvent(new Event("release-save")));
    await expect(details.getByRole("status")).toContainText("just changed");
    await expect(desc).toHaveValue("Marketing mockup for review");
    await save.click();
    await expect(details.getByRole("status")).toHaveCount(0);
    await expect(save).toBeDisabled();
    if (hosted) {
      await row.getByRole("button", { name: "Move", exact: true }).click();
      const dialog = page.getByRole("dialog", {
        name: 'Move "Landing page" to',
      });
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
    await details.getByLabel("Title").fill("");
    await expect(save).toBeDisabled();
    await row.getByRole("button", { name: "Move to trash" }).click();
    await expect(
      page.getByRole("alertdialog", { name: "Delete artifact?" }),
    ).toBeVisible();
  });
}

test("read-only Info omits the form and the entire action row", async ({
  page,
}) => {
  await page.goto(info("HjAmNpQrSt2uVwXy"));
  const details = page.locator("[data-flat-shelf] .oa-details");
  await expect(details.getByText("Format")).toBeVisible();
  await expect(details.locator("form, .info-actions, button")).toHaveCount(0);
});

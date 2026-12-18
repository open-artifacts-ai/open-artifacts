import { expect, type Locator, test } from "@playwright/test";

const landing = "Cd5fGhJkLm6nPqRs";
const url = `/a/${landing}?flags=viewer.top_nav_v2,artifacts.relink_agent`;

// Compare resolved colors, so a theme change or a conflicting button
// variant cannot silently replace the Design of Record tokens.
async function expectActionColors(button: Locator, primary: boolean) {
  const colors = await button.evaluate((node, primary) => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = primary
      ? "var(--oa-accent)"
      : "var(--oa-surface)";
    probe.style.borderColor = primary ? "var(--oa-accent)" : "var(--oa-border)";
    probe.style.color = primary ? "var(--oa-accent-text)" : "var(--oa-text)";
    node.append(probe);
    const { backgroundColor, borderTopColor, color } = getComputedStyle(probe);
    probe.remove();
    return { backgroundColor, borderTopColor, color };
  }, primary);
  await expect(button).toHaveCSS("background-color", colors.backgroundColor);
  await expect(button).toHaveCSS("border-top-color", colors.borderTopColor);
  await expect(button).toHaveCSS("border-top-width", "1px");
  await expect(button).toHaveCSS("color", colors.color);
}

for (const theme of ["light", "dark"] as const) {
  test(`TopNavV2 anchors private publisher details to the visible initials at 390px, ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    for (const linked of [true, false]) {
      await page.goto(linked ? `${url}&pageagent=own` : url);
      const initials = page
        .locator("[data-topnav-mobile]")
        .getByRole("button", { name: /^Published by/ });
      await initials.click();
      const sheet = page.locator("[data-publisher-sheet]");
      await expect(sheet).toHaveAttribute("data-publisher-mode", "phone");
      await expect(sheet.getByText("Private", { exact: true })).toBeVisible();
      await expect(sheet).toContainText("Only you and invited people");
      if (linked) {
        // #5047: the publisher used to override the shared glyph with 17px.
        const tile = sheet.locator('[data-animal="fox"]').first();
        await expect(tile).toHaveCSS("width", "28px");
        await expect(tile.locator("svg")).toHaveCSS("width", "26px");
      }
      const anchor = await initials.boundingBox();
      if (!anchor) throw new Error("Missing mobile trigger");
      await expect
        .poll(async () => {
          const rect = await sheet.boundingBox();
          return (
            rect && [
              rect.x,
              390 - rect.x - rect.width,
              rect.y >= anchor.y + anchor.height,
            ]
          );
        })
        .toEqual([29, 29, true]);
      await expectActionColors(
        sheet.getByRole("button", {
          name: linked ? "Relink" : "Link agent",
          exact: true,
        }),
        true,
      );
    }
  });

  for (const width of [390, 1280]) {
    test(`pending Unlink keeps the footer and blocks other choices until rollback, ${width}px ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.addInitScript((id) => {
        const api = `/api/v1/artifacts/${id}`;
        const fetch = window.fetch.bind(window);
        const pending = new Promise<void>((resolve) =>
          window.addEventListener("reject-unlink", () => resolve(), {
            once: true,
          }),
        );
        window.fetch = async (input, init) => {
          const path = new URL(
            input instanceof Request ? input.url : String(input),
            location.href,
          ).pathname;
          if (path === `${api}/agents`) {
            return Response.json([
              {
                key: "role:EfjbhAUGRURazbuj:0123456789abcdef0123456789abcdef",
                name: "OA Design",
                owner: null,
                online: true,
              },
              {
                key: "agent:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                name: "Writer",
                owner: null,
                online: true,
              },
            ]);
          }
          const method = input instanceof Request ? input.method : init?.method;
          if (path === `${api}/linked-agent` && method === "PUT") {
            await pending;
            return Response.json(
              { error: { code: "forbidden", message: "Cannot unlink" } },
              { status: 403 },
            );
          }
          return fetch(input, init);
        };
      }, landing);
      await page.goto(`${url}&pageagent=own`);
      await page.getByRole("button", { name: /^Published by/ }).click();
      const sheet = page.locator("[data-publisher-sheet]");
      const change = sheet.getByRole("button", { name: "Change", exact: true });
      await expect(change).toBeVisible();
      await expectActionColors(change, false);
      await change.click();
      const unlink = sheet.getByRole("button", { name: "Unlink agent" });
      const other = sheet.getByRole("button", { name: /Writer/ });
      await expect(other).toBeEnabled();
      const initialHeight = (await sheet.boundingBox())?.height;
      await unlink.click();
      await expect(unlink.locator(".animate-spin")).toBeVisible();
      await expect(unlink).toBeDisabled();
      await expect(other).toBeDisabled();
      await expect(
        sheet.getByRole("button", { name: "Choose agent" }),
      ).toBeDisabled();
      expect((await sheet.boundingBox())?.height).toBe(initialHeight);
      await page.evaluate(() =>
        window.dispatchEvent(new Event("reject-unlink")),
      );
      await expect(change).toBeEnabled();
      await expect(sheet.getByText("OA Design", { exact: true })).toBeVisible();
      await change.click();
      await expect(other).toBeEnabled();
      await expect(unlink).toBeEnabled();
      await expect(unlink.locator(".animate-spin")).toHaveCount(0);
    });
  }
}

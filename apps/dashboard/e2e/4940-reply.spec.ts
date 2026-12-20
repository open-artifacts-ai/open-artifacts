import { expect, type Locator, test } from "@playwright/test";

const hosted = process.env.HOSTED === "1" ? "&hosted=1" : "";
const url = `/a/Cd5fGhJkLm6nPqRs?mock=agents&pageagent=own&panel=open&tab=comments&flags=viewer.top_nav_v2${hosted}`;

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`Reply stays blue beside Resolve and Reopen at ${width}px in ${colorScheme} mode`, async ({
      page,
    }) => {
      const dark = colorScheme === "dark";
      const blue = dark ? "rgb(127, 156, 255)" : "rgb(35, 80, 208)";
      const ink = dark ? "rgb(19, 21, 24)" : "rgb(255, 255, 255)";
      const border = dark ? "rgb(103, 110, 120)" : "rgb(132, 139, 149)";
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.goto(url);
      if (width === 390) await page.locator("[data-sheet-handle]").click();

      const checkThread = async (
        card: Locator,
        action: "Resolve" | "Reopen",
      ) => {
        const reply = card.getByRole("button", { name: "Reply", exact: true });
        const status = card.getByRole("button", { name: action, exact: true });
        const checkPair = async (empty = false) => {
          await expect(status).toHaveAttribute("data-variant", "outline");
          await expect(status).toHaveCSS("border-color", border);
          await expect(status).not.toHaveCSS("background-color", blue);
          await expect(reply).toHaveCSS("background-color", blue);
          await expect(reply).toHaveCSS("color", ink);
          await expect(reply).toHaveCSS("opacity", empty ? "0.5" : "1");
          await expect(reply).toBeEnabled({ enabled: !empty });
        };
        await checkPair();
        // The collapsed trigger keeps the original outline's hit area.
        await expect(reply).toHaveCSS("border-width", "1px");
        await expect(reply).toHaveCSS("height", "24px");
        await reply.hover();
        await expect(reply).toHaveCSS(
          "background-color",
          dark ? "rgb(163, 184, 255)" : "rgb(29, 69, 184)",
        );
        await reply.click();
        await page.mouse.move(0, 0);
        const field = card.getByRole("textbox", { name: "Reply" });
        await expect(field).toBeFocused();
        await checkPair(true);
        await field.fill("Yes, I checked the link.");
        await checkPair();
      };

      await checkThread(
        page.locator("[data-thread]", {
          hasText: "Can you check the footer link?",
        }),
        "Resolve",
      );
      await page
        .locator(".filter-pills")
        .getByRole("button", { name: /^Resolved/ })
        .click();
      await checkThread(
        page.locator("[data-thread]", { hasText: "Looks good overall." }),
        "Reopen",
      );
    });
  }
}

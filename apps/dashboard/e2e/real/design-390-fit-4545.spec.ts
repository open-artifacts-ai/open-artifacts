import { randomUUID } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { DesignCommitSchema, viewerPath } from "@oa/shared";
import { APP, expect, test } from "./fixtures";

// #4545: at 390px a fresh load fits the first board inside the viewport.
// The design of record (3nv1EXEswZHjRzgZ, Section 4): "On 390px viewports,
// the canvas fits one artboard at a time."
const BOARDS = `<section data-artboard data-name="Checkout" data-width="480" data-height="320">
<h1>Checkout</h1>
</section>
<section data-artboard data-name="Receipt" data-width="480" data-height="320">
<h1>Receipt</h1>
</section>`;

for (const scheme of ["light", "dark"] as const) {
  test(`A fresh 390px load fits the first HTML board (${scheme})`, async ({
    page,
    member,
    browserName,
  }, testInfo) => {
    test.skip(browserName !== "chromium", "Shots run in Chrome");
    page.setDefaultTimeout(10_000);
    const client = new Client({ name: "Design 390 fit", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", APP), {
        requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
      }),
    );
    try {
      const create = await client.callTool({
        name: "design_create",
        arguments: {
          requestId: randomUUID(),
          title: "390 fit",
          html: BOARDS,
        },
      });
      const { id } = DesignCommitSchema.parse(create.structuredContent);
      await page.emulateMedia({ colorScheme: scheme });
      // The reviewer's flow (#4540): the design was opened on a desktop
      // first, which saved a 100% camera for it. The 390px load that follows
      // must still fit the board rather than reuse that camera.
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(viewerPath(id));
      const desktopZoom = page.getByRole("button", { name: /^Canvas zoom/ });
      await expect(desktopZoom).toBeVisible();
      await expect(
        page
          .getByRole("region", { name: "Canvas", exact: true })
          .getByRole("region", { name: "Checkout" }),
      ).toBeVisible();
      const shots = process.env.OA_4545_SHOTS;
      const prefix = process.env.OA_4545_PREFIX ?? "after";
      if (shots && scheme === "light")
        await page.screenshot({ path: `${shots}/${prefix}-1280-light.png` });
      await desktopZoom.press("ControlOrMeta+0");
      await expect(desktopZoom).toHaveAccessibleName("Canvas zoom 100%");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      const canvas = page.getByRole("region", { name: "Canvas", exact: true });
      const first = canvas.getByRole("region", { name: "Checkout" });
      await expect(first).toBeVisible();
      const zoom = page.getByRole("button", { name: /^Canvas zoom/ });
      await expect(zoom).toBeVisible();
      // The frame's own content has rendered, so the shot is not a blank board.
      await expect(
        first.frameLocator("iframe").getByText("Checkout"),
      ).toBeVisible();
      // Shot before the assertions so a failing run still leaves the picture.
      if (shots)
        await page.screenshot({ path: `${shots}/${prefix}-390-${scheme}.png` });
      await expect(zoom).not.toHaveAccessibleName("Canvas zoom 100%");
      const view = page.viewportSize();
      const box = await first.boundingBox();
      if (!view || !box) throw new Error("Missing geometry");
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(view.width);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(view.height);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(390);
      testInfo.annotations.push({
        type: "zoom",
        description: (await zoom.getAttribute("aria-label")) ?? "",
      });
    } finally {
      await client.close();
    }
  });
}

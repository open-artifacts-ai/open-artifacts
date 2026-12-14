// #1100: New doc in the Library (Design's docs mockup, step 1 and the
// self-hosted free-plan step). The created doc opens in the editor, served by a
// local doc room (e2e/doc-room.mjs). Writes PNGs to SHOTS_DIR when set.
import type { ChildProcess } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const DIR = process.env.SHOTS_DIR;

test.describe.configure({ mode: "serial" });

let room: ChildProcess | undefined;
test.beforeEach(async ({ page }, info) => {
  room = await startRoom(info, page, ["--blank"]);
});
test.afterEach(async () => {
  await stopRoom(room);
});

const shot = async (page: Page, name: string) => {
  await page.waitForFunction(() =>
    document.getAnimations().every((x) => x.playState !== "running"),
  );
  if (DIR) await page.screenshot({ path: `${DIR}/${name}` });
};

for (const [scheme, width] of [["light", 1280]] as const) {
  test.describe(`${scheme} ${width}`, () => {
    test.use({ colorScheme: scheme, viewport: { width, height: 800 } });
    const tag = `${scheme}-${width}`;

    test("New doc opens a blank doc with the cursor in it", {
      tag: tag === "light-1280" ? "@smoke" : [],
    }, async ({ page }) => {
      await page.goto("/?mock=newdoc");
      // library.header_v2 is GA: a doc starts from the header's "New ▾" menu.
      const newMenu = page.locator('[data-create-artifact-trigger="header"]');
      await expect(newMenu).toBeVisible();
      await expect(page.getByText(/Your agents can make docs too/)).toHaveCount(
        0,
      );
      await shot(page, `new-doc-library-${tag}.png`);
      await newMenu.click();
      await page
        .getByRole("menu", { name: "Create artifact" })
        .getByRole("menuitem", { name: /^Doc\b/ })
        .click();
      await expect(page).toHaveURL(/\/a\/[^/?]+/);
      const prose = page.locator(".ProseMirror");
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      await expect(prose).toBeVisible();
      // The title opens focused with its text selected, and the toast says so.
      await expect(title).toBeFocused();
      await expect(title).toHaveValue("Untitled");
      expect(
        await title.evaluate((el: HTMLInputElement) => [
          el.selectionStart,
          el.selectionEnd,
        ]),
      ).toEqual([0, "Untitled".length]);
      await expect(
        page.getByText("Type a title, then press Enter to start writing."),
      ).toBeVisible();
      await expect(page.locator("p.oa-doc-empty")).toBeVisible();
      await shot(page, `new-doc-blank-${tag}.png`);
      // Typing replaces it; Enter moves to the body; it saves as the title.
      await page.keyboard.type("Launch plan");
      await page.keyboard.press("Enter");
      await expect(prose).toBeFocused();
      await expect(page.locator(".oa-viewer h1").first()).toHaveText(
        "Launch plan",
      );
      await page.keyboard.type("First line");
      await expect(prose).toContainText("First line");
      await shot(page, `new-doc-titled-${tag}.png`);
    });

    test("an existing doc opens with the cursor in the body", {
      tag: tag === "light-1280" ? "@smoke" : [],
    }, async ({ page }) => {
      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=doc");
      await expect(page.locator(".ProseMirror")).toBeFocused();
    });

    test("an older server capability shows the update note", async ({
      page,
    }) => {
      await page.goto("/?mock=newdoc-gate");
      const note = page.getByRole("region", {
        name: "Update this instance to enable Docs",
      });
      await expect(note).toBeVisible();
      // The header's "New ▾" menu (library.header_v2 is GA). The Doc item is
      // aria-disabled: Playwright would wait for it to enable; people can press it.
      await page.locator('[data-create-artifact-trigger="header"]').click();
      await page
        .getByRole("menu", { name: "Create artifact" })
        .getByRole("menuitem", { name: /^Doc\b/ })
        .click({ force: true });
      await expect(note).toBeFocused();
      await shot(page, `new-doc-gate-${tag}.png`);
    });
  });
}

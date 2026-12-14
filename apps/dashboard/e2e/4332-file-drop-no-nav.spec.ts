// #4332: Chrome must never navigate the tab to a dropped file. These drive
// real, trusted OS-style file drags through CDP `Input.dispatchDragEvent`, so
// Blink's own drag controller decides whether the page handled the drop. A
// drop the page never sees (or sees and leaves un-prevented) is exactly the
// drop Chrome turns into "open image in tab"; headless Chromium skips that
// navigation, so each test asserts its precondition instead: the drop reached
// the page and was default-prevented. Zero sleeps: time moves only by
// page.clock.

import { writeFileSync } from "node:fs";
import { expect, type Page, type TestInfo, test } from "@playwright/test";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const FLAGS_DND = "flags=folders.enabled,library.dnd_context_menu";
const FLAGS_V2 = "flags=library.header_v2";

type DropLog = { prevented: boolean }[];

/**
 * Records every drop that reaches the window (any drop on a connected node
 * does); its outcome is read after dispatch, other listeners included.
 */
async function recordDrops(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __drops: Event[] };
    w.__drops = [];
    window.addEventListener("drop", (e) => w.__drops.push(e), true);
  });
}

const drops = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __drops: Event[] }).__drops.map((e) => ({
      prevented: e.defaultPrevented,
    })),
  ) as Promise<DropLog>;

/** A file dragged in from the OS (Finder, a screenshot thumbnail). */
async function osFileDrag(page: Page, info: TestInfo) {
  const file = info.outputPath("Screenshot.png");
  writeFileSync(file, PNG);
  const cdp = await page.context().newCDPSession(page);
  const data = { items: [], files: [file], dragOperationsMask: 1 | 2 | 16 };
  const at = async (sel: string) => {
    const box = await page.locator(sel).first().boundingBox();
    if (!box) throw new Error(`no box for ${sel}`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const send = async (type: string, sel: string) => {
    const p = await at(sel);
    await cdp.send("Input.dispatchDragEvent", {
      type,
      ...p,
      data,
    } as never);
  };
  return {
    enter: (sel: string) => send("dragEnter", sel),
    over: (sel: string) => send("dragOver", sel),
    drop: (sel: string) => send("drop", sel),
  };
}

const uploadDialog = (page: Page) =>
  page.getByRole("dialog", { name: "Create artifact" });

test.describe("#4332 external file drops never navigate the tab", () => {
  test("route with no DropZone: the drop is caught and prevented", async ({
    page,
  }, info) => {
    await recordDrops(page);
    await page.goto("/trash");
    await page.getByRole("heading", { level: 1 }).first().waitFor();
    const drag = await osFileDrag(page, info);
    await drag.enter("main");
    await drag.over("main");
    await drag.drop("main");
    await expect.poll(() => drops(page)).toEqual([{ prevented: true }]);
    expect(page.url()).toContain("/trash");
    await expect(uploadDialog(page)).toHaveCount(0);
  });

  test("upload popover: a drop on a new element inside it opens the upload", async ({
    page,
  }, info) => {
    await recordDrops(page);
    await page.goto(`/?${FLAGS_V2}`);
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    await page.locator("[data-upload-trigger-v2]").click();
    await expect(page.locator("[data-upload-popover]")).toBeVisible();
    const drag = await osFileDrag(page, info);
    await drag.enter("[data-upload-dropzone]");
    await drag.over("[data-upload-dropzone]");
    // Released the instant the pointer crosses onto the popover's title: in
    // Chrome that tick is decided by dragenter alone.
    await drag.drop("[data-upload-popover] strong");
    await expect(uploadDialog(page)).toBeVisible();
    expect(await drops(page)).toEqual([{ prevented: true }]);
  });

  test("file dragged onto a Library folder chip opens the upload", async ({
    page,
  }, info) => {
    await recordDrops(page);
    await page.goto(`/?${FLAGS_DND}`);
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    const chip = '[data-folder-chip="FldResearch00003"]';
    await expect(page.locator(chip)).toBeVisible();
    const drag = await osFileDrag(page, info);
    await drag.enter(chip);
    await drag.drop(chip);
    await expect(uploadDialog(page)).toBeVisible();
    expect(await drops(page)).toEqual([{ prevented: true }]);
  });

  test("rail folder row after a lost artifact dragend: no stale move, drop caught", async ({
    page,
  }, info) => {
    await recordDrops(page);
    await page.goto(`/?${FLAGS_DND}`);
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    await expect(
      page.locator("article.lib-card[draggable='true']").first(),
    ).toBeVisible();
    // An artifact drag whose dragend never reached the document (its source
    // card was replaced mid-drag) leaves the folder DnD state armed.
    await page.evaluate(() => {
      const card = document.querySelector("article.lib-card[draggable='true']");
      card?.dispatchEvent(
        new DragEvent("dragstart", {
          bubbles: true,
          cancelable: true,
          dataTransfer: new DataTransfer(),
        }),
      );
    });
    // Trash has no DropZone: only the rail's folder rows take drops.
    await page.getByRole("link", { name: "Trash" }).click();
    await page.waitForURL(/\/trash/);
    const row = 'nav [data-drop-target^="Fld"]';
    await expect(page.locator(row).first()).toBeVisible();
    await expect(page.locator("[data-drag-ghost]")).toHaveCount(1);
    const drag = await osFileDrag(page, info);
    await drag.enter(row);
    // A file from the OS ends the stale artifact drag...
    await expect(page.locator("[data-drag-ghost]")).toHaveCount(0);
    await drag.over(row);
    // ...so the folder row never claims it as a move.
    await expect(page.locator(row).first()).not.toHaveAttribute(
      "data-drop-state",
      /.+/,
    );
    await drag.drop(row);
    await expect.poll(() => drops(page)).toEqual([{ prevented: true }]);
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: /Moved/ }),
    ).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(page.url()).toContain("/trash");
  });

  test("paused drag (> stuck timeout): overlay node survives, drop uploads", async ({
    page,
  }, info) => {
    await page.clock.install();
    await recordDrops(page);
    await page.goto("/");
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    const drag = await osFileDrag(page, info);
    await drag.enter("main");
    await drag.over("main");
    const overlay = page.locator(".up-drop");
    await expect(overlay).toBeVisible();
    const node = await overlay.elementHandle();
    // The user holds still past the old 400ms dragover-silence timer.
    await page.clock.runFor(1_000);
    await expect(overlay).toBeVisible();
    // And past the current one: the overlay hides but its node stays put, so
    // a drop aimed at it still bubbles to the window.
    await page.clock.runFor(1_000);
    await expect(overlay).toBeHidden();
    expect(await node?.evaluate((el) => el.isConnected)).toBe(true);
    await drag.drop("main");
    await expect(uploadDialog(page)).toBeVisible();
    expect(await drops(page)).toEqual([{ prevented: true }]);
  });

  test("internal folder DnD still moves a card with the guard installed", async ({
    page,
  }) => {
    await page.goto(`/?${FLAGS_DND}`);
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    const chip = page.locator('[data-folder-chip="FldResearch00003"]');
    const card = page.locator("article.lib-card[draggable='true']").nth(2);
    await expect(chip).toBeVisible();
    await card.dragTo(chip);
    await expect(
      page
        .locator("[data-sonner-toast]")
        .filter({ hasText: /Moved ".*" to Research Notes/i })
        .first(),
    ).toBeVisible();
    await expect(page.locator(".up-drop")).toBeHidden();
    await expect(uploadDialog(page)).toHaveCount(0);
  });
});

// #4142 Slice 2: Docs Floating Bottom Bar & Comment-Backed Ask Agent. Zero sleeps. Supports
// OA_4142_S2_SHOTS_DIR for reviewer visual capture across desktop 1280x800 and
// mobile 390x844 in light and dark modes.

import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const LANDING = "Cd5fGhJkLm6nPqRs";
const SHOTS_DIR = process.env.OA_4142_S2_SHOTS_DIR;

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
}

async function selectWordInEditor(page: Page, word: string) {
  await page.evaluate((target) => {
    const root = document.querySelector(".ProseMirror");
    if (!root) throw new Error("No ProseMirror root");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Text | null = walker.nextNode() as Text | null;
    while (node) {
      const idx = node.data.indexOf(target);
      if (idx !== -1) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + target.length);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        return;
      }
      node = walker.nextNode() as Text | null;
    }
    throw new Error(`Text not found: ${target}`);
  }, word);
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

for (const scheme of ["light", "dark"] as const) {
  test.describe(`Desktop 1280x800 (${scheme})`, () => {
    test.use({
      colorScheme: scheme,
      viewport: { width: 1280, height: 800 },
    });
    let room: ChildProcess | undefined;
    test.afterEach(async () => {
      await stopRoom(room);
      room = undefined;
    });

    test("floating bottom bar replaces top toolbar, formatting submenus work, and Ask Agent posts anchored comment to sidebar", async ({
      page,
    }, info) => {
      room = await startRoom(info, page, []);
      await page.goto(`/a/${LANDING}?mock=doc`);
      const editor = page.locator(".ProseMirror");
      await expect(editor).toBeVisible();
      await expect(editor).toContainText("Thursday");

      // Top toolbar replaced by floating bottom bar.
      await expect(
        page.getByRole("toolbar", { name: "Formatting" }),
      ).toHaveCount(0);
      const bottomBar = page.getByRole("toolbar", {
        name: "Floating bottom bar",
      });
      await expect(bottomBar).toBeVisible();
      // Design parity (#4142 / #6117): desktop dock includes live Table picker, Image, and Mention (@).
      await expect(bottomBar.locator("[data-tool='table']")).toBeVisible();
      await expect(bottomBar.locator("[data-tool='table']")).toBeEnabled();
      await expect(bottomBar.locator("[data-tool='image']")).toBeVisible();
      await expect(bottomBar.locator("[data-tool='image']")).toBeDisabled();
      await expect(bottomBar.locator("[data-tool='mention']")).toBeVisible();
      await snap(page, `s2-desktop-${scheme}-bottom-bar`);

      // Open 4x4 Table insert popover and dismiss with Escape.
      await bottomBar.locator("[data-tool='table']").click();
      const tablePopover = page.locator("[data-table-insert-popover]");
      await expect(tablePopover).toBeVisible();
      await expect(tablePopover.locator(".oa-grid-cell")).toHaveCount(16);
      await page.keyboard.press("Escape");
      await expect(tablePopover).toBeHidden();

      // Open Text/Headings submenu & More formatting submenu.
      await bottomBar.locator("[data-tool='headings']").click();
      await expect(page.locator("[data-tool-menu='headings']")).toBeVisible();
      await snap(page, `s2-desktop-${scheme}-headings-menu`);
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-tool-menu='headings']")).toBeHidden();

      await bottomBar.locator("[data-tool='more']").click();
      await expect(page.locator("[data-tool-menu='more']")).toBeVisible();
      await snap(page, `s2-desktop-${scheme}-more-menu`);
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-tool-menu='more']")).toBeHidden();

      // Select prose and open Ask Agent via Cmd/Ctrl+J.
      await editor.click();
      await expect(editor).toBeFocused();
      await selectWordInEditor(page, "Thursday");
      await expect(page.locator(".oa-doc-selcomment")).toBeVisible();
      const mod = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.press(`${mod}+j`);

      const composer = page.locator("[data-ask-composer]");
      await expect(composer).toBeVisible();
      await expect(composer.locator("[data-ask-anchor]")).toContainText(
        "Thursday",
      );
      await expect(composer.locator("[data-ask-q1]")).toHaveText(
        "Suggests edits",
      );
      const targetBtn = composer.locator("[data-ask-target]");
      await expect(targetBtn).toBeVisible();
      await snap(page, `s2-desktop-${scheme}-ask-open`);

      // Switch target agent in the dropdown.
      await targetBtn.click();
      await expect(page.locator("[data-ask-target-menu]")).toBeVisible();
      await page.locator("[data-ask-agent-opt='agent:manager-2']").click();
      await expect(page.locator("[data-ask-target-menu]")).toBeHidden();
      await expect(targetBtn).toContainText("@OA Manager-2");

      // Submit Ask Agent prompt -> real comment appears in the Comments sidebar!
      const askInput = page.getByLabel("Ask Agent prompt");
      await askInput.fill("Confirm launch date with QA");
      await composer.locator("[data-ask-send]").click();

      await expect(composer.locator("[data-ask-status]")).toContainText(
        "Posted to Comments",
      );
      const activeThread = page.locator("[data-thread][data-active]");
      await expect(activeThread).toContainText("Confirm launch date with QA");
      await expect(activeThread).toContainText("tracked suggestions");
      await snap(page, `s2-desktop-${scheme}-ask-submitted`);

      // Escape dismisses Ask Agent cleanly.
      await askInput.focus();
      await expect(askInput).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(composer).toBeHidden();

      await expectNoHorizontalOverflow(page);
    });

    test("empty doc shows Whole doc, Drafts directly, and 3 starter chips", async ({
      page,
    }, info) => {
      room = await startRoom(info, page, ["--blank"]);
      await page.goto(`/a/${LANDING}?mock=doc`);
      await expect(page.locator(".ProseMirror")).toBeVisible();

      await page.locator("[data-ask-trigger]").click();
      const composer = page.locator("[data-ask-composer]");
      await expect(composer).toBeVisible();
      await expect(composer.locator("[data-ask-anchor]")).toHaveText(
        "Whole doc",
      );
      await expect(composer.locator("[data-ask-q1]")).toHaveText(
        "Drafts directly",
      );
      const chips = composer.locator("[data-starter-chip]");
      await expect(chips).toHaveCount(3);
      await snap(page, `s2-desktop-${scheme}-empty-starters`);

      await chips.first().click();
      const input = page.getByLabel("Ask Agent prompt");
      await expect(input).toHaveValue(/Write a first draft/);
      await composer.locator("[data-ask-send]").click();
      await expect(page.locator("[data-thread][data-active]")).toContainText(
        "draft directly",
      );
      await expectNoHorizontalOverflow(page);
    });

    test("empty-bus state shows calm warning without broken selector and still posts teammate comment", async ({
      page,
    }, info) => {
      room = await startRoom(info, page, []);
      await page.goto(`/a/${LANDING}?mock=doc&agents=none`);
      await expect(page.locator(".ProseMirror")).toBeVisible();

      await page.locator("[data-ask-trigger]").click();
      const composer = page.locator("[data-ask-composer]");
      await expect(composer.locator("[data-ask-empty-bus]")).toBeVisible();
      await expect(composer.locator("[data-ask-target]")).toHaveCount(0);
      await snap(page, `s2-desktop-${scheme}-empty-bus`);

      const input = page.getByLabel("Ask Agent prompt");
      await input.fill("Teammate note without live agent");
      await composer.locator("[data-ask-send]").click();
      await expect(page.locator("[data-thread][data-active]")).toContainText(
        "Teammate note without live agent",
      );
      await expectNoHorizontalOverflow(page);
    });
  });
}

test.describe("Read-only viewer and Commenter guardrails", () => {
  let room: ChildProcess | undefined;
  test.afterEach(async () => {
    await stopRoom(room);
    room = undefined;
  });

  test("Read-only viewer hides floating bottom bar and Ask Agent completely", async ({
    page,
  }, info) => {
    room = await startRoom(info, page, ["--hello", "read:access"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/a/${LANDING}?mock=doc-viewer`);
    await expect(page.locator(".ProseMirror")).toBeVisible();
    await expect(page.locator("[data-doc-bottom-dock]")).toHaveCount(0);
    await expect(page.locator("[data-ask-trigger]")).toHaveCount(0);
    await snap(page, "s2-desktop-light-readonly");
  });

  test("Commenter in Suggesting mode sees Ask Agent without direct formatting controls", async ({
    page,
  }, info) => {
    room = await startRoom(info, page, ["--hello", "suggest"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/a/${LANDING}?mock=doc-commenter`);
    await expect(page.locator(".ProseMirror")).toBeVisible();
    const bottomBar = page.getByRole("toolbar", {
      name: "Floating bottom bar",
    });
    await expect(bottomBar).toBeVisible();
    await expect(bottomBar).toHaveAttribute("data-bar-mode", "suggesting");
    await expect(bottomBar.locator("[data-tool='bold']")).toHaveCount(0);
    await expect(bottomBar.locator("[data-ask-trigger]")).toBeVisible();
    await snap(page, "s2-desktop-light-commenter");
  });
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(`Mobile 390x844 (${scheme})`, () => {
    test.use({
      colorScheme: scheme,
      viewport: { width: 390, height: 844 },
    });
    let room: ChildProcess | undefined;
    test.beforeEach(async ({ page }, info) => {
      room = await startRoom(info, page, []);
    });
    test.afterEach(async () => {
      await stopRoom(room);
    });

    test("40px+ touch targets, Ask Agent open, zero horizontal overflow", async ({
      page,
    }) => {
      await page.goto(`/a/${LANDING}?mock=doc`);
      await expect(page.locator(".ProseMirror")).toBeVisible();

      const bottomBar = page.getByRole("toolbar", {
        name: "Floating bottom bar",
      });
      await expect(bottomBar).toBeVisible();

      // Verify compact 28px faces with 44px transparent vertical touch targets and zero clipping inside 390px viewport.
      const askTrigger = bottomBar.locator("[data-ask-trigger]");
      const boldBtn = bottomBar.locator("[data-tool='bold']");
      const triggerBox = await askTrigger.boundingBox();
      const boldBox = await boldBtn.boundingBox();
      expect(triggerBox?.height ?? 0).toBe(28);
      expect(boldBox?.height ?? 0).toBe(28);
      expect(boldBox?.width ?? 0).toBe(28);
      for (const control of [askTrigger, boldBtn]) {
        expect(
          await control.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return [-7, 7].every((dy) => {
              const hit = document.elementFromPoint(
                r.x + r.width / 2,
                dy < 0 ? r.top + dy : r.bottom + dy,
              );
              return hit === el || el.contains(hit);
            });
          }),
        ).toBe(true);
      }
      const pillBox = await bottomBar.boundingBox();
      expect(pillBox).not.toBeNull();
      if (pillBox) {
        expect(pillBox.x).toBeGreaterThanOrEqual(0);
        expect(pillBox.x + pillBox.width).toBeLessThanOrEqual(390);
      }
      await expectNoHorizontalOverflow(page);
      await snap(page, `s2-mobile-${scheme}-bottom-bar`);

      // Open Ask Agent on mobile 390px and verify input/target/send touch targets and zero overlap/overflow.
      await askTrigger.click();
      const composer = page.locator("[data-ask-composer]");
      await expect(composer).toBeVisible();
      const targetBtn = composer.locator(".oa-ask-target");
      const askInput = composer.locator(".oa-ask-input");
      const sendBtn = composer.locator("[data-ask-send]");
      expect((await targetBtn.boundingBox())?.height ?? 0).toBe(28);
      expect((await sendBtn.boundingBox())?.height ?? 0).toBe(28);
      await askInput.fill("Check touch targets");
      for (const control of [targetBtn, sendBtn]) {
        expect(
          await control.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return [-7, 7].every((dy) => {
              const hit = document.elementFromPoint(
                r.x + r.width / 2,
                dy < 0 ? r.top + dy : r.bottom + dy,
              );
              return hit === el || el.contains(hit);
            });
          }),
        ).toBe(true);
      }
      expect(
        await askInput.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.x + r.width / 2, r.top + 1);
          return hit === el || el.contains(hit);
        }),
      ).toBe(true);
      await askInput.fill("");
      await expectNoHorizontalOverflow(page);
      await snap(page, `s2-mobile-${scheme}-ask-open`);

      // Simulate mobile soft-keyboard resize and pan via visualViewport (unscrolled & panned).
      const simulateKeyboard = (keyboardPx: number, offsetTop: number) =>
        page.evaluate(
          ([kb, top]) => {
            const vv = window.visualViewport as VisualViewport;
            const def = (k: string, val: number) =>
              Object.defineProperty(vv, k, {
                configurable: true,
                get: () => val,
              });
            def("height", window.innerHeight - kb);
            def("offsetTop", top);
            document.documentElement.style.transform = top
              ? `translateY(-${top}px)`
              : "";
            vv.dispatchEvent(new Event("resize"));
            vv.dispatchEvent(new Event("scroll"));
          },
          [keyboardPx, offsetTop],
        );

      const keyboardPx = 336;
      const simulatedViewportHeight = 844 - keyboardPx;

      for (const offsetTop of [0, 120]) {
        await simulateKeyboard(keyboardPx, offsetTop);
        await expect(page.locator("[data-doc-bottom-dock]")).toHaveAttribute(
          "data-keyboard",
          "",
        );
        const composerBox = await composer.boundingBox();
        const kbSendBox = await sendBtn.boundingBox();
        expect(composerBox).not.toBeNull();
        expect(kbSendBox).not.toBeNull();
        if (composerBox && kbSendBox) {
          expect(composerBox.y).toBeGreaterThanOrEqual(-1);
          expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(
            simulatedViewportHeight + 1,
          );
          expect(kbSendBox.y).toBeGreaterThanOrEqual(-1);
          expect(kbSendBox.y + kbSendBox.height).toBeLessThanOrEqual(
            simulatedViewportHeight + 1,
          );
        }
        await expectNoHorizontalOverflow(page);
      }

      // Reset simulated keyboard transform cleanly.
      await simulateKeyboard(0, 0);
    });

    test("empty doc target, starter chips, input, and send have non-overlapping 44px touch targets", async ({
      page,
    }, info) => {
      await stopRoom(room);
      room = await startRoom(info, page, ["--blank"]);
      await page.goto(`/a/${LANDING}?mock=doc`);
      await expect(page.locator(".ProseMirror")).toBeVisible();
      await page.locator("[data-ask-trigger]").click();
      const composer = page.locator("[data-ask-composer]");
      await expect(composer).toBeVisible();
      const targetBtn = composer.locator(".oa-ask-target");
      const firstChip = composer.locator("[data-starter-chip]").first();
      const askInput = composer.locator(".oa-ask-input");
      const sendBtn = composer.locator("[data-ask-send]");
      await expect(firstChip).toBeVisible();
      expect((await targetBtn.boundingBox())?.height ?? 0).toBe(28);
      expect((await firstChip.boundingBox())?.height ?? 0).toBe(28);
      expect((await sendBtn.boundingBox())?.height ?? 0).toBe(28);
      await askInput.fill("Draft a summary");
      for (const control of [targetBtn, firstChip, sendBtn]) {
        expect(
          await control.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return [-7, 7].every((dy) => {
              const hit = document.elementFromPoint(
                r.x + r.width / 2,
                dy < 0 ? r.top + dy : r.bottom + dy,
              );
              return hit === el || el.contains(hit);
            });
          }),
        ).toBe(true);
      }
      expect(
        await askInput.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.x + r.width / 2, r.top + 1);
          return hit === el || el.contains(hit);
        }),
      ).toBe(true);
      await expectNoHorizontalOverflow(page);
    });
  });
}

// #4142 Slice 1: Docs Suggesting mode, top-right mode pill, Comments sidebar
// suggestion cards (Replace grouping, Accept/Reject, Undo, threaded replies),
// and Commenter mode-lock. Zero sleeps.

import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const LANDING = "Cd5fGhJkLm6nPqRs";
const SHOTS_DIR = process.env.OA_4142_SHOTS_DIR;

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`) });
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

for (const scheme of ["light", "dark"] as const) {
  test.describe(`Editor Suggesting flow (${scheme}, 1280px)`, () => {
    test.use({
      colorScheme: scheme,
      viewport: { width: 1280, height: 800 },
    });
    let room: ChildProcess | undefined;
    test.beforeEach(async ({ page }, info) => {
      room = await startRoom(info, page, []);
    });
    test.afterEach(async () => {
      await stopRoom(room);
    });

    test("switches Editing -> Suggesting, groups Replace, replies, Accepts, Undoes, and Rejects", async ({
      page,
    }) => {
      await page.goto(`/a/${LANDING}?mock=doc`);
      const editor = page.locator(".ProseMirror");
      await expect(editor).toBeVisible();
      await expect(editor).toContainText("Thursday");

      // Editor starts in Editing mode with floating bottom bar replacing top toolbar.
      const modePill = page.getByRole("button", { name: /Document mode:/ });
      await expect(modePill).toHaveAttribute("data-doc-mode", "editing");
      await expect(
        page.getByRole("toolbar", { name: "Formatting" }),
      ).toHaveCount(0);
      const bottomBar = page.getByRole("toolbar", {
        name: "Floating bottom bar",
      });
      await expect(bottomBar).toBeVisible();
      await expect(bottomBar.locator("[data-tool='bold']")).toBeVisible();

      // Switch to Suggesting mode via mode switcher menu.
      await modePill.click();
      await expect(page.locator("[data-mode-pick='editing']")).toBeVisible();
      await page.locator("[data-mode-pick='suggesting']").click();
      await expect(
        page.locator("[data-slot='dropdown-menu-content']"),
      ).toBeHidden();
      await expect(modePill).toHaveAttribute("data-doc-mode", "suggesting");
      await expect(modePill).toHaveClass(/is-suggesting/);
      await expect(bottomBar).toHaveAttribute("data-bar-mode", "suggesting");
      await expect(bottomBar.locator("[data-tool='bold']")).toHaveCount(0);

      // Replace "Thursday" with "Friday" in Suggesting mode -> grouped Replace suggestion.
      await editor.click();
      await expect(editor).toBeFocused();
      await selectWordInEditor(page, "Thursday");
      await page.keyboard.type("Friday");

      await expect(editor.locator("del.oa-sug-del")).toHaveText("Thursday");
      await expect(editor.locator("ins.oa-sug-ins")).toHaveText("Friday");

      // Clicking the inline suggestion opens the Comments sidebar with the paired card.
      await editor.locator("ins.oa-sug-ins").click();
      const card = page.locator("[data-suggestion-card]").first();
      await expect(card).toBeVisible();
      await expect(card).toContainText("Replace:");
      await expect(card.locator(".oa-sug-del")).toHaveText("Thursday");
      await expect(card.locator(".oa-sug-ins")).toHaveText("Friday");

      // Flat-shelf filter pills reflect the active suggestion alongside the 1 open note.
      const filters = page.getByRole("group", { name: "Filter comments" });
      await expect(
        filters.getByRole("button", { name: "All (2)" }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(
        filters.getByRole("button", { name: "Resolved (1)" }),
      ).toBeVisible();

      // Post a threaded reply on the suggestion card.
      const replyInput = card.locator("input.oa-sug-reply-in");
      await replyInput.fill("Looks great for launch!");
      await replyInput.press("Enter");
      await expect(card).toContainText("Looks great for launch!");
      await snap(page, `live-desktop-${scheme}-suggesting`);

      // Open mode menu for visual check.
      await modePill.click();
      await expect(page.locator("[data-mode-pick='editing']")).toBeVisible();
      await snap(page, `live-desktop-${scheme}-menu`);
      await page.keyboard.press("Escape");
      await expect(
        page.locator("[data-slot='dropdown-menu-content']"),
      ).toBeHidden();

      // Accept commits "Friday" and removes "Thursday" in one atomic transaction,
      // moving the resolved session card into the Resolved bucket (hidden under All).
      await card.getByRole("button", { name: "Accept" }).click();
      await expect(page.locator("[data-suggestion-card]")).toHaveCount(0);
      await expect(
        page.locator("[data-suggestion-resolved='accepted']"),
      ).toHaveCount(0);
      await expect(
        filters.getByRole("button", { name: "All (1)" }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(editor.locator("ins.oa-sug-ins")).toHaveCount(0);
      await expect(editor.locator("del.oa-sug-del")).toHaveCount(0);
      await expect(editor).toContainText("Friday");
      await expect(editor).not.toContainText("Thursday");

      // Switching to the Resolved filter reveals the accepted card with an Accepted pill + Undo.
      // (LANDING fixture seeds 1 resolved standalone note, plus this accepted suggestion card
      // whose paired reply thread stays attached rather than double-counting as 3.)
      const resolvedPill = filters.getByRole("button", {
        name: "Resolved (2)",
      });
      await expect(resolvedPill).toBeVisible();
      await resolvedPill.click();
      await expect(
        page.locator("[data-suggestion-resolved='accepted']"),
      ).toHaveCount(1);
      await expect(card).toContainText("Accepted");
      await expect(card).toContainText("Looks great for launch!");

      // Clicking the resolved card's Undo button reverts the atomic Yjs transaction.
      await card.getByRole("button", { name: "Undo" }).click();
      await expect(editor.locator("del.oa-sug-del")).toHaveText("Thursday");
      await expect(editor.locator("ins.oa-sug-ins")).toHaveText("Friday");
      await expect(page.locator("[data-suggestion-resolved]")).toHaveCount(0);
      await expect(
        filters.getByRole("button", { name: "All (2)" }),
      ).toBeVisible();
      await expect(
        filters.getByRole("button", { name: "Resolved (1)" }),
      ).toBeVisible();

      // Switch back to All, accept again, then verify Ctrl/Cmd+Z in the editor
      // also restores the active card.
      await filters.getByRole("button", { name: "All (2)" }).click();
      await expect(card).toBeVisible();
      await card.getByRole("button", { name: "Accept" }).click();
      await expect(
        filters.getByRole("button", { name: "Resolved (2)" }),
      ).toBeVisible();
      await editor.click();
      const mod = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.press(`${mod}+z`);
      await expect(editor.locator("del.oa-sug-del")).toHaveText("Thursday");
      await expect(editor.locator("ins.oa-sug-ins")).toHaveText("Friday");
      await expect(card).toBeVisible();
      await expect(page.locator("[data-suggestion-resolved]")).toHaveCount(0);

      // Reject restores "Thursday" and deletes "Friday", retaining a Rejected + Undo card
      // in the Resolved filter. (Matches /^Resolved \(/ after editor Mod+Z above,
      // which leaves the earlier resolved paired reply thread untouched.)
      await page
        .locator("[data-suggestion-card]")
        .first()
        .getByRole("button", { name: "Reject" })
        .click();
      await expect(editor).toContainText("Thursday");
      await expect(editor).not.toContainText("Friday");
      await filters.getByRole("button", { name: /^Resolved \(/ }).click();
      await expect(
        page.locator("[data-suggestion-resolved='rejected']"),
      ).toHaveCount(1);
      await expect(card).toContainText("Rejected");
      // Undo from Rejected restores the suggestion, then Reject once more and switch back to All.
      await card.getByRole("button", { name: "Undo" }).click();
      await expect(editor.locator("ins.oa-sug-ins")).toHaveText("Friday");
      await filters.getByRole("button", { name: "All (2)" }).click();
      await card.getByRole("button", { name: "Reject" }).click();
      await expect(editor).toContainText("Thursday");
      await expect(editor).not.toContainText("Friday");
      await expect(page.locator("[data-suggestion-card]")).toHaveCount(0);
      await expect(
        filters.getByRole("button", { name: /^Resolved \(/ }),
      ).toBeVisible();
      await filters.getByRole("button", { name: /^Resolved \(/ }).click();
      await expect(
        page.locator("[data-suggestion-resolved='rejected']"),
      ).toHaveCount(1);
      await filters.getByRole("button", { name: "All (1)" }).click();
      await expect(page.locator("[data-suggestion-card]")).toHaveCount(0);

      // Switch to Viewing mode: editor becomes non-editable.
      await modePill.click();
      await page.locator("[data-mode-pick='viewing']").click();
      await expect(modePill).toHaveAttribute("data-doc-mode", "viewing");
      await expect(editor).toHaveAttribute("contenteditable", "false");

      // Zero horizontal overflow at desktop 1280px.
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  });
}

test.describe("Commenter & Read-only Viewer roles", () => {
  let room: ChildProcess | undefined;
  test.afterEach(async () => {
    await stopRoom(room);
  });

  test("Commenter gets locked Suggesting mode, disabled Editing option, and Withdraw (no Accept)", async ({
    page,
  }, info) => {
    room = await startRoom(info, page, ["--hello", "suggest"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/a/${LANDING}?mock=doc-commenter`);
    const editor = page.locator(".ProseMirror");
    await expect(editor).toBeVisible();
    await expect(editor).toContainText("Thursday");

    // Defaults to Suggesting with floating bottom bar (no direct-edit formatting controls).
    const modePill = page.getByRole("button", { name: /Document mode:/ });
    await expect(modePill).toHaveAttribute("data-doc-mode", "suggesting");
    await expect(page.getByRole("toolbar", { name: "Formatting" })).toHaveCount(
      0,
    );
    const bottomBar = page.getByRole("toolbar", {
      name: "Floating bottom bar",
    });
    await expect(bottomBar).toBeVisible();
    await expect(bottomBar).toHaveAttribute("data-bar-mode", "suggesting");
    await expect(bottomBar.locator("[data-tool='bold']")).toHaveCount(0);

    // Editing option is disabled ("Editors only").
    await modePill.click();
    const editOpt = page.locator("[data-mode-pick='editing']");
    await expect(editOpt).toHaveAttribute("data-disabled", "");
    await expect(editOpt).toContainText("Editors only");
    await snap(page, "live-desktop-light-commenter-menu");
    await page.keyboard.press("Escape");
    await expect(
      page.locator("[data-slot='dropdown-menu-content']"),
    ).toBeHidden();

    // Commenter makes a tracked Replace suggestion.
    await editor.click();
    await expect(editor).toBeFocused();
    await selectWordInEditor(page, "Thursday");
    await page.keyboard.type("Monday");
    await expect(editor.locator("ins.oa-sug-ins")).toHaveText("Monday");

    // Open Comments sidebar: Accept is hidden, Withdraw is available for own suggestion.
    await editor.locator("ins.oa-sug-ins").click();
    const card = page.locator("[data-suggestion-card]").first();
    await expect(card).toBeVisible();
    await expect(card.getByRole("button", { name: "Accept" })).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Withdraw" })).toBeVisible();

    await card.getByRole("button", { name: "Withdraw" }).click();
    await expect(page.locator("[data-suggestion-card]")).toHaveCount(0);
    await expect(editor).toContainText("Thursday");
    await expect(editor).not.toContainText("Monday");
  });

  test("Read-only Viewer sees static Viewing pill only", async ({
    page,
  }, info) => {
    room = await startRoom(info, page, ["--hello", "read:access"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/a/${LANDING}?mock=doc-viewer`);
    const editor = page.locator(".ProseMirror");
    await expect(editor).toBeVisible();
    await expect(editor).toHaveAttribute("contenteditable", "false");
    const pill = page.locator("[data-doc-mode-readonly]");
    await expect(pill).toBeVisible();
    await expect(pill).toContainText("Viewing");
    await expect(
      page.getByRole("button", { name: /Document mode:/ }),
    ).toHaveCount(0);
  });
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(`Phone 390px layout (${scheme})`, () => {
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

    test("zero horizontal overflow and 40px+ mobile touch buttons on suggestion sheet", async ({
      page,
    }) => {
      await page.goto(`/a/${LANDING}?mock=doc`);
      const editor = page.locator(".ProseMirror");
      await expect(editor).toBeVisible();

      const modePill = page.getByRole("button", { name: /Document mode:/ });
      await modePill.click();
      await page.locator("[data-mode-pick='suggesting']").click();
      await expect(
        page.locator("[data-slot='dropdown-menu-content']"),
      ).toBeHidden();
      await expect(modePill).toHaveAttribute("data-doc-mode", "suggesting");
      // Mode pill must remain completely inside the 390px viewport (never clipped left/right).
      const pillBox = await modePill.boundingBox();
      expect(pillBox).not.toBeNull();
      if (pillBox) {
        expect(pillBox.x).toBeGreaterThanOrEqual(0);
        expect(pillBox.x + pillBox.width).toBeLessThanOrEqual(390);
      }

      const overflowDoc = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflowDoc).toBeLessThanOrEqual(0);

      await editor.click();
      await expect(editor).toBeFocused();
      await selectWordInEditor(page, "Thursday");
      await page.keyboard.type("Friday");
      await snap(page, `live-mobile-${scheme}-doc`);
      await editor.locator("ins.oa-sug-ins").click();

      const acceptBtn = page
        .locator("[data-suggestion-card]")
        .first()
        .getByRole("button", { name: "Accept" });
      await expect(acceptBtn).toBeVisible();
      await snap(page, `live-mobile-${scheme}-sheet`);
      const box = await acceptBtn.boundingBox();
      expect(box?.height ?? 0).toBe(28);
      expect(
        await acceptBtn.evaluate((el) => {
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

      const overflowSheet = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflowSheet).toBeLessThanOrEqual(0);
    });

    test("long title with Suggesting mode pill at 390px truncates only the title without clipping or overlap", async ({
      page,
    }) => {
      const longTitle =
        "Quarterly planning notes: calibration study, harness results and the follow-ups nobody owns yet";
      await page.addInitScript(
        ({ id, title }) => {
          const origFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const res = await origFetch(input, init);
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            if (
              (!init?.method || init.method.toUpperCase() === "GET") &&
              url.includes(`/api/v1/artifacts/${id}`) &&
              new URL(url, location.origin).pathname ===
                `/api/v1/artifacts/${id}`
            ) {
              const json = (await res.clone().json()) as Record<
                string,
                unknown
              >;
              return new Response(JSON.stringify({ ...json, title }), {
                status: res.status,
                statusText: res.statusText,
                headers: res.headers,
              });
            }
            return res;
          };
        },
        { id: LANDING, title: longTitle },
      );
      await page.goto(`/a/${LANDING}?mock=doc`);
      const editor = page.locator(".ProseMirror");
      await expect(editor).toBeVisible();

      const mobileBar = page.locator("[data-topnav-mobile]");
      const modePill = mobileBar.getByRole("button", {
        name: /Document mode:/,
      });
      await expect(modePill).toBeVisible();
      await modePill.click();
      await page.locator("[data-mode-pick='suggesting']").click();
      await expect(modePill).toHaveAttribute("data-doc-mode", "suggesting");
      await expect(modePill).toHaveAccessibleName(/Document mode: Suggesting/);

      const geometry = await mobileBar.evaluate((bar) => {
        const wrap = bar.querySelector<HTMLElement>(".mob-title-wrap");
        const title =
          bar.querySelector<HTMLElement>("h1 [data-rename-title]") ??
          bar.querySelector<HTMLElement>("h1");
        const pill = bar.querySelector<HTMLElement>("[data-doc-mode]");
        if (!wrap || !title || !pill)
          throw new Error("missing mobile elements");
        const wr = wrap.getBoundingClientRect();
        const pr = pill.getBoundingClientRect();
        return {
          docOverflow:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
          titleScrollWidth: title.scrollWidth,
          titleClientWidth: title.clientWidth,
          pillLeft: pr.left,
          pillRight: pr.right,
          pillScrollWidth: pill.scrollWidth,
          pillClientWidth: pill.clientWidth,
          wrapRight: wr.right,
          viewportWidth: window.innerWidth,
        };
      });

      expect(geometry.docOverflow).toBeLessThanOrEqual(0);
      expect(geometry.titleScrollWidth).toBeGreaterThan(
        geometry.titleClientWidth,
      );
      expect(geometry.pillLeft).toBeGreaterThanOrEqual(
        geometry.wrapRight - 0.5,
      );
      expect(geometry.pillRight).toBeLessThanOrEqual(geometry.viewportWidth);
      expect(geometry.pillScrollWidth).toBeLessThanOrEqual(
        geometry.pillClientWidth + 1,
      );
    });
  });
}

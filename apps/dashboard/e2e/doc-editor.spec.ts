// #1100: the collaborative doc editor, against a local doc room
// (e2e/doc-room.mjs) with two people and an agent as remote collaborators.
// One flow, light at 1280 (#2711): the tooltip, link popover, size limit,
// read-only and caret-flag timing are unit tests in test/doc-editor.test.tsx.
// The first flow drives the top Formatting toolbar: docs.suggesting_and_ask_bar
// is GA (the floating bottom bar), so that flow pins it off.
import type { ChildProcess } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const LANDING = "Cd5fGhJkLm6nPqRs";
test.use({
  colorScheme: "light",
  viewport: { width: 1280, height: 800 },
});

let room: ChildProcess | undefined;
test.beforeEach(async ({ page }, info) => {
  room = await startRoom(info, page, ["--fakes"]);
});
test.afterEach(async () => {
  await stopRoom(room);
});

const caretOf = (page: Page, name: string) =>
  page.locator(`.oa-doc-caret[data-key="${name}"]`);
const flagShown = (page: Page, name: string) =>
  caretOf(page, name)
    .locator(".oa-doc-flag")
    .evaluate((el) => getComputedStyle(el).opacity === "1");

test("two people and an agent, while editing", async ({ page }) => {
  await page.goto(
    `/a/${LANDING}?mock=doc&flags=docs.suggesting_and_ask_bar=false`,
  );
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await expect(page.getByText("Launch plan")).toBeVisible();
  // Three remote cursors: two people, one agent.
  await expect(page.locator(".oa-doc-caret")).toHaveCount(3);
  await expect(page.getByRole("toolbar")).toBeVisible();
  await expect(page.locator('.oa-doc-flag[data-kind="agent"]')).toHaveText(
    "Docs agent",
  );
  await expect(page.locator('.oa-doc-flag[data-kind="user"]')).toHaveText([
    "Maya Chen",
    "Sam Okafor",
  ]);
  // Bold and Heading 2 at the caret: bold the word "Checklist".
  await page
    .getByRole("heading", { name: "Checklist" })
    .click({ position: { x: 1, y: 8 } });
  for (let i = 0; i < "Checklist".length; i++)
    await page.keyboard.press("Shift+ArrowRight");
  await page.getByRole("button", { name: "Bold" }).click();
  await page
    .getByRole("heading", { name: "Checklist" })
    .click({ position: { x: 40, y: 8 } });
  await expect(page.getByRole("button", { name: "Bold" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("button", { name: "Heading 2" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // #4139: normal editing and saving stays quiet (no "Saving…" or "Saved").
  await expect(page.locator(".oa-docstate")).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({ hasText: /Saving|Saved/ }),
  ).toHaveCount(0);
  // Flags collapse to the caret and a dot after a move (a signal, not a sleep).
  for (const n of ["Maya Chen", "Sam Okafor", "Docs agent"])
    await expect
      .poll(() => flagShown(page, n), { timeout: 10_000 })
      .toBe(false);
  // Hovering a caret opens its flag; the others stay collapsed.
  const box = await caretOf(page, "Maya Chen").boundingBox();
  if (!box) throw new Error("no caret");
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await expect.poll(() => flagShown(page, "Maya Chen")).toBe(true);
  expect(await flagShown(page, "Sam Okafor")).toBe(false);
  expect(await flagShown(page, "Docs agent")).toBe(false);
});

// The doc's title shows once, visibly in the title bar (with inline rename),
// and is not repeated inside the doc canvas.
for (const width of [1280, 390]) {
  test(`the doc's title shows once in the title bar and not in the doc canvas at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/a/${LANDING}?mock=doc`);
    await expect(page.locator(".ProseMirror")).toBeVisible();
    await expect(page.locator(".oa-doc-page .oa-doc-title")).toHaveCount(0);
    await expect(page.locator(".oa-doc-page > input")).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Title" })).toHaveCount(0);
    await expect(page.locator(".oa-doc-print-title")).toBeHidden();
    const h1 = page
      .locator(".oa-vt")
      .getByRole("heading", { level: 1, name: "Landing page" });
    await expect(h1).toHaveCount(1);
    const box = await h1.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(1);
    await expect(
      page.locator(".oa-vt").getByRole("button", { name: "Landing page" }),
    ).toHaveAttribute("data-rename-title", "");
  });
}

test("the collaborative document prints in full without editor controls", async ({
  page,
}) => {
  await page.goto(`/a/${LANDING}?mock=doc`);
  const editor = page.locator(".ProseMirror");
  await expect(editor).toContainText("Launch plan");
  await page.evaluate(() => {
    window.print = () => document.body.setAttribute("data-printed", "");
  });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Print / Save as PDF" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-printed", "");
  await page.emulateMedia({ media: "print" });
  await expect(editor).toBeVisible();
  await expect(page.locator(".oa-doc-print-title")).toBeVisible();
  await expect(page.locator(".oa-doc-print-title")).toHaveText("Landing page");
  await expect(page.getByRole("toolbar")).toBeHidden();
  await expect(page.getByRole("button", { name: "More actions" })).toBeHidden();
  await expect(page.locator(".oa-doc-scroll")).toHaveCSS(
    "overflow-y",
    "visible",
  );
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await expect(editor).toBeHidden();
  await expect(page.locator(".oa-doc-print-title")).toBeHidden();
  await expect(page.getByText(/choose Print \/ Save as PDF/i)).toBeVisible();
});

// #4139: normal edits show no Saving/Saved status, while Offline, View only,
// and error states remain visible.
test("hides Saving/Saved on normal edits while keeping Offline, View only, and doc_too_large visible", async ({
  page,
}, info) => {
  await page.goto(`/a/${LANDING}?mock=doc`);
  await expect(page.getByRole("toolbar")).toBeVisible();
  await expect(page.locator(".ProseMirror")).toContainText("Launch plan");
  await expect(page.locator(".oa-docstate")).toHaveCount(0);

  // Typing triggers a normal save cycle without showing Saving… or Saved.
  await page.locator(".ProseMirror").click();
  await page.keyboard.type(" edited");
  await expect(page.locator(".ProseMirror")).toContainText("edited");
  await expect(page.locator(".oa-docstate")).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({ hasText: /Saving|Saved/ }),
  ).toHaveCount(0);

  // Dropping the room shows Offline.
  await stopRoom(room);
  room = undefined;
  await expect(
    page.locator('.oa-docstate[data-state="offline"]'),
  ).toBeVisible();
  await expect(page.locator('.oa-docstate[data-state="offline"]')).toHaveText(
    "Offline",
  );

  // Reader sees View only.
  room = await startRoom(info, page, ["--hello", "read:access"]);
  await page.goto(`/a/${LANDING}?mock=doc`);
  await expect(page.locator(".ProseMirror")).toContainText("Launch plan");
  await expect(page.locator('.oa-docstate[data-state="view"]')).toBeVisible();
  await expect(page.locator('.oa-docstate[data-state="view"]')).toHaveText(
    "View only",
  );

  // Full doc shows the doc_too_large error alert.
  await stopRoom(room);
  room = await startRoom(info, page, ["--full"]);
  await page.goto(`/a/${LANDING}?mock=doc`);
  await expect(page.getByRole("alert")).toContainText(
    "This doc is full (2 MB) and is read-only. Start a new doc to keep writing.",
  );
  await expect(page.locator(".ProseMirror")).toHaveAttribute(
    "contenteditable",
    "false",
  );
});

// #4139: floating selection Comment pill must have a fully opaque elevated
// surface background (alpha === 1) in light and dark modes at 1280px and 390px.
for (const scheme of ["light", "dark"] as const) {
  for (const width of [1280, 390] as const) {
    test(`selection Comment pill is opaque in ${scheme} mode at ${width}px`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/a/${LANDING}?mock=doc`);
      await expect(page.locator(".ProseMirror")).toContainText("We ship");

      await page.evaluate(() => {
        const blocks = [
          ...document.querySelectorAll<HTMLElement>(".ProseMirror > *"),
        ];
        const p = blocks.find((b) => b.textContent?.includes("We ship"));
        if (!p) throw new Error("no paragraph");
        const r = document.createRange();
        r.selectNodeContents(p);
        const s = getSelection();
        s?.removeAllRanges();
        s?.addRange(r);
      });

      const pill = page.locator(".oa-doc-selcomment");
      const button = pill.getByRole("button", { name: "Comment" });
      await expect(button).toBeVisible();

      const expectedBg =
        scheme === "dark" ? "rgb(233, 235, 238)" : "rgb(21, 24, 28)";
      const expectedHoverBg = expectedBg;
      const readStyles = () =>
        button.evaluate((el) => {
          const btn = getComputedStyle(el);
          const wrap = getComputedStyle(el.parentElement as HTMLElement);
          return {
            btnBg: btn.backgroundColor,
            wrapBg: wrap.backgroundColor,
            borderWidth: btn.borderTopWidth,
            borderColor: btn.borderTopColor,
            color: btn.color,
            shadow: btn.boxShadow,
          };
        });

      const rest = await readStyles();
      expect(rest.btnBg).toMatch(/^rgb\(\d+,\s*\d+,\s*\d+\)$/);
      expect(rest.btnBg).toBe(expectedBg);
      expect(
        await button.evaluate((el) => getComputedStyle(el, "::after").width),
      ).toBe("10px");
      expect(rest.borderWidth).toBe("0px");
      expect(rest.shadow).not.toBe("none");

      // Hover state must also remain fully opaque (not dark:hover:bg-input/50).
      await button.hover();
      await expect
        .poll(() =>
          button.evaluate((el) => getComputedStyle(el).backgroundColor),
        )
        .toBe(expectedHoverBg);
      const hovered = await readStyles();
      expect(hovered.btnBg).toMatch(/^rgb\(\d+,\s*\d+,\s*\d+\)$/);
    });
  }
}

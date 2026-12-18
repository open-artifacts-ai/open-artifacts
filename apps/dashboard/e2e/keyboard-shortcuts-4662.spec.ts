import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const flags =
  "?mock=bus&flags=app.command_palette,library.dnd_context_menu,folders.enabled";
const toggle = (page: Page) =>
  page.getByRole("switch", { name: "Keyboard shortcuts" });
const palette = (page: Page) =>
  page.getByRole("dialog", { name: "Command palette" });
const nav = (page: Page) => palette(page).locator('[data-group="nav"]');
async function chord(page: Page, key: string) {
  await page.keyboard.press("g");
  await page.keyboard.press(key);
}

test("all five chords, including Decided search and Settings from a focused card", async ({
  page,
}) => {
  await page.goto(`/settings/profile${flags}`);
  await expect(toggle(page)).not.toBeChecked();
  await expect(toggle(page)).toHaveAccessibleDescription(
    /Cmd\/Ctrl\+K for the command palette/,
  );
  await chord(page, "i");
  await expect(page).toHaveURL(/\/settings\/profile\?/);
  await toggle(page).click();
  await expect(toggle(page)).toBeChecked();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(nav(page).locator("kbd")).toHaveText([
    "G",
    "L",
    "G",
    "I",
    "G",
    "D",
    "G",
    "A",
    "G",
    "S",
  ]);
  await page.keyboard.press("Escape");
  await page.keyboard.down("Shift");
  await chord(page, "i");
  await page.keyboard.up("Shift");
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(page.locator("[data-inbox-shortcuts-trigger]")).toBeVisible();
  await chord(page, "d");
  await expect(page).toHaveURL(/\/inbox\?q=is%3Adecided$/);
  await expect(page.locator("[data-inbox-search-clear]")).toBeVisible();
  await chord(page, "a");
  await expect(page).toHaveURL(/\/agents$/);
  await chord(page, "l");
  await expect(page).toHaveURL(/\/$/);
  const card = page.locator("article.lib-card a").first();
  await card.focus();
  await chord(page, "s");
  await expect(page).toHaveURL(/\/settings\/profile$/);
});

test("expiry, inputs, open popovers, palette and unavailable destinations", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("oa:shortcuts", "on"));
  await page.clock.install();
  await page.goto("/inbox?flags=app.command_palette,asks.phase2=false");
  const help = page.locator("[data-inbox-shortcuts-trigger]");
  await expect(help).toBeVisible();
  const start = page.url();
  await page.keyboard.press("g");
  await page.clock.fastForward(800);
  await page.keyboard.press("s");
  await chord(page, "a");
  await chord(page, "d");
  await expect(page).toHaveURL(start);
  await help.click();
  const popover = page.locator("[data-inbox-shortcuts-popover]");
  await expect(popover).toBeVisible();
  await chord(page, "s");
  await expect(popover).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(nav(page)).toBeVisible();
  await expect(nav(page).locator("kbd")).toHaveText([
    "G",
    "L",
    "G",
    "I",
    "G",
    "S",
  ]);
  await chord(page, "s");
  await expect(palette(page).getByRole("combobox")).toHaveValue("gs");
  await page.keyboard.press("Escape");
  const input = page.locator("[data-inbox-search-input]");
  await input.focus();
  await chord(page, "s");
  await expect(input).toHaveValue("gs");
  await expect(page).toHaveURL(/\/inbox/);
});

test("persists immediately across tabs, removes hints and disables both Inbox keys and Cmd/Ctrl+K", async ({
  page,
  context,
}) => {
  await page.goto(`/settings/profile${flags}`);
  await toggle(page).click();
  await expect(toggle(page)).toBeChecked();
  const inbox = await context.newPage();
  await inbox.goto(`/inbox${flags}`);
  const help = inbox.locator("[data-inbox-shortcuts-trigger]");
  await expect(help).toBeVisible();
  await inbox.keyboard.press("?");
  await expect(inbox.locator("[data-inbox-shortcuts-popover]")).toBeVisible();
  await toggle(page).click();
  await expect(toggle(page)).not.toBeChecked();
  await expect(help).toHaveCount(0);
  await expect(inbox.locator(".oa-ib-kbd")).toHaveCount(0);
  await page.reload();
  await expect(toggle(page)).not.toBeChecked();
  const start = inbox.url();
  for (const key of ["j", "k", "x", "e", "h", "/", "?"]) {
    await inbox.keyboard.press(key);
    await expect(
      inbox.locator(
        "[data-focused=true], [data-selected=true], [data-inbox-snooze-menu], [data-inbox-shortcuts-popover]",
      ),
    ).toHaveCount(0);
    await expect(inbox.locator("[data-inbox-search-input]")).not.toBeFocused();
  }
  for (const key of ["s", "a", "l", "d"]) await chord(inbox, key);
  await expect(inbox).toHaveURL(start);
  for (const mod of ["Control", "Meta"]) {
    await inbox.keyboard.press(`${mod}+k`);
    await expect(palette(inbox)).toBeHidden();
  }
  await toggle(page).click();
  await expect(help).toBeVisible();
  await inbox.keyboard.press("ControlOrMeta+k");
  await expect(palette(inbox)).toBeVisible();
  await inbox.keyboard.press("Escape");
  await expect(palette(inbox)).toBeHidden();
  await chord(inbox, "s");
  await expect(inbox).toHaveURL(/\/settings\/profile$/);
});

test("disabled Library shortcuts preserve menu navigation, dismissal and normal controls", async ({
  page,
}) => {
  await page.goto(`/settings/profile${flags}`);
  await expect(toggle(page)).not.toBeChecked();
  await page.goto(`/${flags}`);
  await expect(
    page.getByRole("button", { name: "Open command palette" }),
  ).toHaveCount(0);
  const card = page.locator("article.lib-card[draggable=true]").nth(2);
  const chip = page.locator('[data-folder-chip="FldResearch00003"]');
  const menu = page.locator("[data-ctx-menu]");
  for (const target of [card, chip]) {
    await target.locator("a").first().focus();
    for (const key of ["F2", "m", "s", "c"]) await page.keyboard.press(key);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await target.click({ button: "right" });
    await expect(menu).toBeVisible();
    await expect(
      menu.locator(".oa-ctx-kbd").filter({ hasText: /^(E|F2|M|S|C|A|⌫)$/ }),
    ).toHaveCount(0);
    for (const key of ["e", "F2", "m", "s", "c", "a", "Backspace", "Delete"]) {
      await page.keyboard.press(key);
      await expect(menu).toBeVisible();
    }
    await page.keyboard.press("ArrowDown");
    await expect(menu.locator('[role="menuitem"]:focus')).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
  await page.keyboard.press("/");
  await expect(page.getByRole("searchbox")).not.toBeFocused();
});

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`Profile and palette at ${width}px, ${colorScheme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`/settings/profile${flags}`);
      for (const enabled of [false, true]) {
        if (enabled) await toggle(page).click();
        await expect(toggle(page)).toHaveAttribute(
          "aria-checked",
          String(enabled),
        );
        await expect(toggle(page)).toHaveCSS("width", "44px");
        await expect(toggle(page)).toHaveCSS("height", "44px");
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - innerWidth,
          ),
        ).toBe(0);
        await page.keyboard.press("ControlOrMeta+k");
        if (!enabled) {
          await expect(palette(page)).toHaveCount(0);
          continue;
        }
        await expect(nav(page).getByRole("option")).toHaveCount(5);
        const keys = nav(page).locator("kbd");
        await expect(keys).toHaveCount(10);
        await expect(keys.first()).toBeVisible();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - innerWidth,
          ),
        ).toBe(0);
        await page.keyboard.press("Escape");
        await expect(palette(page)).toHaveCount(0);
      }
    });
  }
}

test("focused sandbox respects Profile changes and relays complete G chords and Cmd/Ctrl+K", async ({
  page,
  context,
}) => {
  const dist = join(process.cwd(), "../../packages/runtime/dist");
  const manifest = JSON.parse(
    readFileSync(join(dist, "runtime.manifest.json"), "utf8"),
  );
  await context.route("https://content.example.com/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/_oa/")) {
      const file = path.endsWith("/runtime.js")
        ? manifest["src/index.ts"].file
        : path.split("/").pop();
      return route.fulfill({
        contentType: "text/javascript",
        path: join(dist, file),
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><meta name="oa-format" content="html">
        <script>
          window.addEventListener("message", e => {
            if (e.data?.type === "shortcuts.set") document.body.dataset.keys = e.data.enabled;
          });
        </script>
        <script src="/_oa/runtime.js"></script>
        <button>Read</button><input><div contenteditable="true">Write</div>
        <script>window.openArtifacts.ready.then(() => document.body.dataset.ready = "yes");</script>`,
    });
  });
  const url = `/a/Cd5fGhJkLm6nPqRs${flags}`;
  const frame = page.frameLocator("iframe.oa-vframe");
  const read = frame.getByRole("button", { name: "Read" });
  const profile = await context.newPage();
  await profile.goto(`/settings/profile${flags}`);
  await page.goto(url);
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "yes");
  await read.click();
  await chord(page, "i");
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette(page)).toBeHidden();
  await expect(page).toHaveURL(/\/a\//);
  await toggle(profile).click();
  await expect(frame.locator("body")).toHaveAttribute("data-keys", "true");
  for (const target of [
    frame.locator("input"),
    frame.locator("[contenteditable]"),
  ]) {
    await target.click();
    await chord(page, "i");
  }
  await expect(frame.locator("input")).toHaveValue("gi");
  await expect(frame.locator("[contenteditable]")).toContainText("gi");
  await read.click();
  await page.keyboard.press(
    process.platform === "darwin" ? "Control+k" : "Meta+k",
  );
  await expect(palette(page)).toBeHidden();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette(page)).toBeHidden();
  await toggle(profile).click();
  await expect(frame.locator("body")).toHaveAttribute("data-keys", "false");
  await read.click();
  await chord(page, "l");
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette(page)).toBeHidden();
  await toggle(profile).click();
  for (const [key, destination] of [
    ["l", /\/$/],
    ["i", /\/inbox$/],
    ["a", /\/agents$/],
  ] as const) {
    if (key !== "l") await page.goto(url);
    await expect(frame.locator("body")).toHaveAttribute("data-keys", "true");
    await read.click();
    if (key === "i") await page.keyboard.down("Shift");
    await chord(page, key);
    await page.keyboard.up("Shift");
    await expect(page).toHaveURL(destination);
  }
});

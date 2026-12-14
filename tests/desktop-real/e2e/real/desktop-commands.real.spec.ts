import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  assertRealDashboard,
  launchDesktop,
  signIn,
  workspaceView,
} from "./app.ts";
import { seedWorkspace } from "./seed.ts";
import { openBrowserLeg, uniq } from "./session.ts";
import { resolveTarget } from "./target.ts";

test("Desktop imports, searches and prints a private page, then drives a sandboxed Presenter window", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local", "Uses a disposable local workspace");
  const leg = await openBrowserLeg(target);
  const seed = await seedWorkspace(target, leg);
  const desktop = await launchDesktop(target);
  const { app, chrome } = desktop;
  const menu = (action: string) =>
    app.evaluate(({ Menu }, id) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById(id);
      if (!item) throw Error("Missing menu command");
      item.click();
    }, `oa-${action}`);
  try {
    await signIn(desktop, target, leg);
    const view = await workspaceView(desktop, target);
    await assertRealDashboard(view, target);
    const home = await app.evaluate(({ app }) => app.getPath("home"));
    const title = `Paper${uniq()}`;
    const file = join(home, `${title}.md`);
    writeFileSync(file, "# Quarterly operating results");
    await menu("next");
    await expect(chrome.locator("[data-oa-webview-slot]")).toBeVisible();
    await app.evaluate(
      ({ app }, file) => app.emit("open-file", { preventDefault() {} }, file),
      file,
    );
    const dialog = chrome.getByRole("dialog");
    await expect(
      dialog.getByRole("button", { name: /Sync parent/ }),
    ).toBeDisabled();
    await dialog.getByText("Cancel").click();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [path],
      });
    }, file);
    await menu("import");
    await dialog.getByText("Choose files...").click();
    await expect(dialog).toContainText("Imported 1 file into Library");
    await dialog.getByText("Open Library").click();
    await expect(dialog).toHaveCount(0);
    await menu("quick-open");
    const query = chrome.getByRole("combobox");
    await query.fill(title);
    await expect(
      dialog.getByRole("option", { name: new RegExp(title) }),
    ).toBeVisible();
    await query.press("Enter");
    const doc = () =>
      app
        .context()
        .pages()
        .find((p) => p.url().startsWith(`${target.origin}/a/`));
    await expect.poll(() => !!doc()).toBe(true);
    const current = doc();
    if (!current) throw Error("Missing imported page");
    await assertRealDashboard(current, target);
    await expect(current.locator("body")).toContainText(title);
    const pdf = join(home, "Export.pdf");
    await app.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = async () => ({ filePath: path, canceled: false });
    }, pdf);
    await menu("export");
    await expect
      .poll(() => existsSync(pdf) && readFileSync(pdf).toString("ascii", 0, 4))
      .toBe("%PDF");
    await chrome.evaluate(
      (url) =>
        (
          window as unknown as {
            oaDesktop: { tabs: { open(url: string): Promise<unknown> } };
          }
        ).oaDesktop.tabs.open(url),
      `${target.origin}/a/${seed.slides.id}`,
    );
    const findPage = (part: string) =>
      app
        .context()
        .pages()
        .find((p) => p.url().includes(part));
    await expect.poll(() => !!findPage(seed.slides.id)).toBe(true);
    const audience = findPage(seed.slides.id);
    if (!audience) throw Error("Missing audience");
    await expect(audience.locator("iframe").first()).toBeVisible();
    await menu("presenter");
    await expect.poll(() => !!findPage("/presenter")).toBe(true);
    const presenter = findPage("/presenter");
    if (!presenter) throw Error("Missing presenter");
    const bar = presenter.locator(".desktop-presenter-toolbar");
    await expect(bar).toContainText("Slide 1 /");
    for (const page of [current, audience, presenter]) {
      expect(
        await page.evaluate(() =>
          ["process", "require", "ipcRenderer"].some((name) => name in window),
        ),
      ).toBe(false);
    }
    expect(await presenter.evaluate(() => "oaDesktop" in window)).toBe(false);
    await expect(
      presenter
        .frameLocator('iframe[title="Next slide preview"]')
        .locator('.os-page:not([hidden]) [data-slide-id="opportunity"]'),
    ).toBeAttached();
    await presenter.getByText("Next →").click();
    await expect(bar).toContainText("Slide 2 /");
    await bar.getByText("End", { exact: true }).click();
    await expect.poll(() => presenter.isClosed()).toBe(true);

    // Hold actual room traffic after the editor has joined. The Doc's own
    // beforeunload listener must keep this tab alive until the queue drains.
    const plan = seed.docs["desktop-light"];
    if (!plan) throw Error("Missing test Doc");
    await audience.goto(`${target.origin}/a/${plan.id}`);
    const editor = audience.locator(".ProseMirror");
    await expect(editor).toContainText(plan.heading);
    const mode = audience.getByRole("button", { name: /^Document mode:/ });
    await expect(mode).toBeVisible();
    if (!/Editing/.test((await mode.getAttribute("aria-label")) ?? "")) {
      await mode.click();
      await audience.locator('[data-mode-pick="editing"]').click();
    }
    await editor.locator("p").last().click();
    await audience.evaluate(() => {
      const send = WebSocket.prototype.send;
      const held: Array<() => void> = [];
      WebSocket.prototype.send = function (data) {
        // Model the browser's nonempty send queue until release.
        Object.defineProperty(this, "bufferedAmount", {
          configurable: true,
          value: 1,
        });
        held.push(() => {
          Reflect.deleteProperty(this, "bufferedAmount");
          send.call(this, data);
        });
      };
      window.addEventListener(
        "release-room",
        () => {
          WebSocket.prototype.send = send;
          for (const flush of held) flush();
        },
        { once: true },
      );
    });
    const text = uniq();
    const release = () =>
      audience.evaluate(() => window.dispatchEvent(new Event("release-room")));
    try {
      await audience.keyboard.type(text);
      await expect(editor).toContainText(text);
      await expect
        .poll(() =>
          audience.evaluate(() =>
            window.dispatchEvent(
              new Event("beforeunload", { cancelable: true }),
            ),
          ),
        )
        .toBe(false);
      await menu("quit");
      await expect(dialog).toContainText(plan.title);
      await dialog.getByText("Cancel").click();
      await menu("close");
      await expect(dialog).toContainText("closing this tab");
      await dialog.getByRole("button", { name: /Wait & save/ }).click();
      await release();
      await expect.poll(() => audience.isClosed()).toBe(true);
      await expect
        .poll(async () => {
          const result = await seed.agent.call("get_artifact", { id: plan.id });
          return result.text + JSON.stringify(result.data);
        })
        .toContain(text);
    } finally {
      if (!audience.isClosed()) await release().catch(() => undefined);
    }
  } finally {
    await desktop.close();
    await seed.cleanup();
    await leg.dispose();
  }
});

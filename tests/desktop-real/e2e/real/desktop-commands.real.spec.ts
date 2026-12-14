import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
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
    async function resize(width: number) {
      await app.evaluate(
        ({ BrowserWindow }, width) =>
          BrowserWindow.getAllWindows()[0]?.setContentSize(width, 820),
        width,
      );
      await expect.poll(() => chrome.evaluate(() => innerWidth)).toBe(width);
    }
    const title = `Paper${uniq()}${"Quarterly".repeat(12)}`;
    const file = join(home, `${title}.md`);
    writeFileSync(
      file,
      `# Quarterly operating results\n\n${"Operating costs and revenue.\n\n".repeat(60)}End of financial report.`,
    );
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
    await menu("quick-open");
    await menu("find");
    await dialog.getByText("Cancel").click();
    await expect(dialog).toHaveCount(0);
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
    await query.fill(title.slice(0, 20));
    await expect(
      dialog.getByRole("option", { name: new RegExp(title) }),
    ).toBeVisible();
    const option = dialog.getByRole("option", { name: new RegExp(title) });
    for (const width of [390, 1100]) {
      await resize(width);
      await expect(option.locator(".oa-sp-version")).toHaveText("· v1");
      expect(
        await option.evaluate((row) => {
          const title = row.querySelector("strong");
          const version = row.querySelector(".oa-sp-version");
          if (!title || !version) return false;
          return (
            title.scrollWidth > title.clientWidth &&
            getComputedStyle(title).textOverflow === "ellipsis" &&
            version.scrollWidth <= version.clientWidth &&
            version.getBoundingClientRect().right <= innerWidth &&
            row.scrollWidth === row.clientWidth
          );
        }),
      ).toBe(true);
    }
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
    async function checkPdf(name: string, ...expected: string[]) {
      const pdf = join(home, `${name}.pdf`);
      await app.evaluate(({ dialog }, path) => {
        dialog.showSaveDialog = async () => ({
          filePath: path,
          canceled: false,
        });
      }, pdf);
      await menu("export");
      await expect
        .poll(
          () => existsSync(pdf) && readFileSync(pdf).toString("ascii", 0, 4),
        )
        .toBe("%PDF");
      const pdfTask = getDocument({
        data: new Uint8Array(readFileSync(pdf)),
        useSystemFonts: true,
      });
      try {
        const document = await pdfTask.promise;
        const lines: string[] = [];
        for (let page = 1; page <= document.numPages; page++) {
          const content = await (await document.getPage(page)).getTextContent();
          for (const item of content.items)
            if ("str" in item) lines.push(item.str);
        }
        const text = lines.join("").replace(/\s/g, "");
        expect(text).not.toContain("Toprinttheentireartifact");
        for (const line of expected)
          expect(text).toContain(line.replace(/\s/g, ""));
      } finally {
        await pdfTask.destroy();
      }
    }
    await expect(
      current.locator("iframe.oa-vframe[data-painted]"),
    ).toBeVisible();
    await checkPdf(
      "Markdown",
      "Quarterly operating results",
      "End of financial report.",
    );
    await current.goto(`${target.origin}/a/${seed.html.id}`);
    await expect(
      current.frameLocator("iframe.oa-vframe").locator("#out"),
    ).toHaveText(seed.html.marker);
    await checkPdf("HTML", seed.html.marker);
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
    await expect(audience.locator("iframe.oa-vframe").first()).toBeVisible();
    await menu("presenter");
    await expect.poll(() => !!findPage("/presenter")).toBe(true);
    const presenter = findPage("/presenter");
    if (!presenter) throw Error("Missing presenter");
    const bar = presenter.locator(".desktop-presenter-toolbar");
    await expect(bar).toContainText("Slide 1 /");
    expect(await presenter.evaluate(() => window.opener === null)).toBe(true);
    // A real sandboxed deck has allow-popups. It must get no opener
    // and no native control channel, even while Presenter is active.
    const windows = () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    const count = await windows();
    const forged =
      target.origin +
      "/a/" +
      seed.slides.id +
      "/v/1/presenter#session=0123456789abcdefghijkL";
    expect(
      await audience
        .frameLocator("iframe.oa-vframe")
        .locator("body")
        .evaluate((_, url) => {
          const opened = window.open(url, "_blank");
          return opened === null && !("oaDesktop" in window);
        }, forged),
    ).toBe(true);
    expect(await windows()).toBe(count);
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
    const preview = presenter.frameLocator(
      'iframe[title="Next slide preview"]',
    );
    for (const command of ["swap", "end"]) {
      expect(
        await preview.locator("body").evaluate(
          (_, { command, origin }) => {
            window.dispatchEvent(
              new CustomEvent("oa-presenter-command", { detail: command }),
            );
            return (
              window.open(`${origin}/__desktop/${command}`, "_blank") === null
            );
          },
          { command, origin: target.origin },
        ),
      ).toBe(true);
    }
    expect(await windows()).toBe(count);
    await presenter.getByText("Next →").click();
    await expect(bar).toContainText("Slide 2 /");
    await bar.getByText("End", { exact: true }).click();
    await expect.poll(() => presenter.isClosed()).toBe(true);
    await checkPdf("Slides", "Great work starts with clear focus.");

    // Hold actual room traffic after the editor has joined. The Doc's own
    // beforeunload listener must keep this tab alive until the queue drains.
    const plan = seed.docs["desktop-light"];
    if (!plan) throw Error("Missing test Doc");
    await audience.goto(`${target.origin}/a/${plan.id}`);
    const editor = audience.locator(".ProseMirror");
    await expect(editor).toContainText(plan.heading);
    await checkPdf("Doc", plan.heading, "Second paragraph for edits.");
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
      await resize(390);
      const longTitle = `${plan.title} ${"Quarterly".repeat(12)}`;
      await audience.evaluate((title) => {
        document.title = title;
      }, longTitle);
      const checkGuard = async () => {
        await expect(dialog).toContainText(longTitle);
        const badge = dialog.getByText("Unsaved", { exact: true });
        await expect(badge).toBeVisible();
        expect(
          await badge.evaluate((node) => {
            const title = node.parentElement?.querySelector("[title]");
            const dialog = node.closest('[role="dialog"]');
            return (
              !!title &&
              !!dialog &&
              title.scrollWidth > title.clientWidth &&
              getComputedStyle(title).textOverflow === "ellipsis" &&
              node.getBoundingClientRect().right <= innerWidth &&
              dialog.scrollWidth === dialog.clientWidth
            );
          }),
        ).toBe(true);
      };
      await menu("quit");
      await checkGuard();
      await menu("quick-open");
      await menu("find");
      await dialog.getByText("Cancel").click();
      await expect(dialog).toHaveCount(0);
      await menu("close");
      await expect(dialog).toContainText("closing this tab");
      await checkGuard();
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

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  applyVariant,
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
    const markdown = current.frameLocator("iframe.oa-vframe");
    await expect(markdown.locator("html[data-oa-rendered]")).toContainText(
      "End of financial report.",
    );
    await expect
      .poll(() =>
        markdown
          .locator(".oa-doc")
          .evaluate(
            (doc) =>
              getComputedStyle(doc).paddingTop !== "0px" &&
              document.documentElement.scrollHeight > window.innerHeight,
          ),
      )
      .toBe(true);
    await checkPdf(
      "Markdown",
      "Quarterly operating results",
      "End of financial report.",
    );
    await current.goto(`${target.origin}/a/${seed.html.id}`);
    await expect(
      current.locator("iframe.oa-vframe[data-painted]"),
    ).toBeVisible();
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
    await expect(
      audience.locator("iframe.oa-vframe[data-painted]").first(),
    ).toBeVisible();
    await audience.waitForFunction(
      () =>
        (window as unknown as { oaDesktop?: { isDesktop?: boolean } }).oaDesktop
          ?.isDesktop === true,
    );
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

for (const [theme, staleScale] of [
  ["light", false],
  ["dark", false],
  ["light", true],
] as const) {
  test(`Quick Open exports the full first Slides PDF at 1280×900 in ${theme}${staleScale ? " with a stale 2× scale and scrollbar gutters" : ""}`, async () => {
    const target = resolveTarget();
    test.skip(target.kind !== "local", "Uses a disposable local workspace");
    const leg = await openBrowserLeg(target);
    const seed = await seedWorkspace(target, leg);
    const desktop = await launchDesktop(target);
    const { app, chrome } = desktop;
    try {
      await signIn(desktop, target, leg);
      const view = await workspaceView(desktop, target);
      await applyVariant(desktop, view, {
        key: theme,
        viewport: "desktop",
        theme,
        width: 1280,
        height: 900,
      });
      const pdf = join(
        await app.evaluate(({ app }) => app.getPath("home")),
        "First.pdf",
      );
      await app.evaluate(({ dialog }, path) => {
        dialog.showSaveDialog = async () => ({
          filePath: path,
          canceled: false,
        });
      }, pdf);
      await view.goto(`${target.origin}/a/${seed.slides.id}`);
      await expect(
        view.locator("iframe.oa-vframe[data-painted]"),
      ).toBeVisible();
      const deck = view.frameLocator("iframe.oa-vframe");
      await expect(deck.locator('[data-slide-id="cover"] h1')).toBeVisible();
      if (staleScale) {
        // Keep the fixture's 10px scrollbars and stale screen transform
        // through beforeprint, even on a 1x CI display.
        await deck.locator("#os-frame").evaluate((node) => {
          document.documentElement.style.scrollbarGutter = "stable";
          document.documentElement.style.overflow = "scroll";
          document.body.style.overflow = "scroll";
          const scale =
            (2 * node.getBoundingClientRect().width) / node.clientWidth;
          window.addEventListener(
            "beforeprint",
            () => {
              node.style.transform = `scale(${scale})`;
            },
            { once: true },
          );
        });
      }
      await app.evaluate(({ Menu }) =>
        Menu.getApplicationMenu()?.getMenuItemById("oa-quick-open")?.click(),
      );
      const query = chrome.getByRole("combobox");
      await query.fill("pdf");
      await chrome
        .getByRole("option", { name: /Export current page as PDF/ })
        .click();
      await expect.poll(() => existsSync(pdf)).toBe(true);
      const task = getDocument({
        data: new Uint8Array(readFileSync(pdf)),
        useSystemFonts: true,
      });
      try {
        const doc = await task.promise;
        const page = await doc.getPage(1);
        const { items } = await page.getTextContent();
        const text = items
          .map((item) => ("str" in item ? item.str : ""))
          .join("")
          .replace(/\s/g, "");
        expect(doc.numPages).toBe(1);
        expect(text).toContain("Ideasintoaction.");
        expect(text).toContain("STRATEGY/2027");
        expect(text).toContain("OPENSLIDE×OPENARTIFACTS");
        expect(text).toContain("01/04");

        // Text extraction alone can include clipped glyphs. Rasterize the
        // actual sheet and check the navy corners and both sides of the sun.
        const viewport = page.getViewport({ scale: 0.5 });
        expect(viewport.width / viewport.height).toBeCloseTo(16 / 9, 2);
        const factory = doc.canvasFactory as {
          create(
            width: number,
            height: number,
          ): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D };
        };
        const { canvas, context } = factory.create(
          viewport.width,
          viewport.height,
        );
        await page.render({ canvas, viewport }).promise;
        const pixel = (x: number, y: number) =>
          context.getImageData(x, y, 1, 1).data;
        for (const x of [3, canvas.width - 4]) {
          for (const y of [3, canvas.height - 4]) {
            const [r, g, b] = pixel(x, y);
            expect(
              Math.max(Math.abs(r - 17), Math.abs(g - 31), Math.abs(b - 51)),
            ).toBeLessThan(12);
          }
        }
        for (const x of [0.65, 0.85]) {
          const [red, , blue] = pixel(canvas.width * x, canvas.height * 0.48);
          expect(red).toBeGreaterThan(200);
          expect(red - blue).toBeGreaterThan(65);
        }
        await expect(deck.locator('style[id^="oa-print-"]')).toHaveCount(0);
      } finally {
        await task.destroy();
      }
    } finally {
      await desktop.close();
      await seed.cleanup();
      await leg.dispose();
    }
  });
}

test("workspace Cmd/Ctrl+K opens the palette after Profile opt-in", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local", "Uses a disposable local workspace");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target);
  try {
    await signIn(desktop, target, leg);
    const view = await workspaceView(desktop, target);
    await assertRealDashboard(view, target);
    await view.goto(`${target.origin}/settings/profile`);
    const toggle = view.getByRole("switch", { name: "Keyboard shortcuts" });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    const press = () =>
      desktop.app.evaluate(({ webContents }) => {
        const profile = webContents
          .getAllWebContents()
          .find((w: { getURL(): string }) =>
            w.getURL().includes("/settings/profile"),
          );
        if (!profile) throw Error("Missing Profile");
        profile.focus();
        for (const type of ["keyDown", "keyUp"] as const) {
          profile.sendInputEvent({
            type,
            keyCode: "K",
            modifiers: [process.platform === "darwin" ? "meta" : "control"],
          });
        }
      });
    const quick = desktop.chrome.getByRole("dialog", { name: "Quick Open" });
    const palette = view.getByRole("dialog", { name: "Command palette" });
    await press();
    await expect(palette).toBeVisible();
    await expect(quick).toHaveCount(0);
    await view.keyboard.press("Escape");
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await press();
    await expect(quick).toBeVisible();
    await expect(palette).toHaveCount(0);
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});

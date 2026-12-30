/// <reference types="node" />
// The cells of the matrix (#4270 P02): what a person does on each surface of
// the real workspace, inside the app's workspace view. Every cell starts by
// checking that the page is the real dashboard (assertRealDashboard), and
// most end by reading the result back from the server through the agent's
// MCP connection, so a cell cannot pass on what the page merely draws.
import { expect, type FrameLocator, type Page } from "@playwright/test";
import {
  assertRealDashboard,
  type Desktop,
  downloadBytes,
  expectCopied,
} from "./app.ts";
import type { Variant } from "./matrix.ts";
import type { SeededDoc, Workspace } from "./seed.ts";
import { type BrowserLeg, uniq } from "./session.ts";
import type { Target } from "./target.ts";
import { realTimeout } from "./timeouts.ts";

export interface Ctx {
  readonly desktop: Desktop;
  readonly view: Page;
  readonly target: Target;
  readonly leg: BrowserLeg;
  readonly ws: Workspace & { readonly doc: SeededDoc };
  readonly variant: Variant;
  /** Something a passing cell could not exercise: goes in the matrix. */
  note(text: string): void;
}

export interface Surface {
  readonly id: string;
  readonly label: string;
  run(ctx: Ctx): Promise<void>;
}

/** How long a content frame gets to show its document. */
const FRAME = { timeout: realTimeout(8_000) };

/** Loads a workspace path in the view, and refuses a stand-in. */
async function open(ctx: Ctx, path: string): Promise<void> {
  await ctx.view.goto(`${ctx.target.origin}${path}`);
  await assertRealDashboard(ctx.view, ctx.target);
}

/** A link of the sidebar. At 390px the sidebar sits behind its toggle. */
async function sidebar(ctx: Ctx, name: RegExp): Promise<void> {
  const { view } = ctx;
  if (ctx.variant.viewport === "390")
    await view.getByRole("button", { name: /^Toggle navigation/ }).click();
  await view
    .getByRole("navigation", { name: "Primary" })
    .getByRole("link", { name })
    .click();
}

/** The artifact's own document, on the content origin. */
const contentFrame = (view: Page): FrameLocator =>
  view.frameLocator("iframe.oa-vframe");

const editorOf = (view: Page) => view.locator(".ProseMirror");

async function setDocMode(view: Page, mode: "editing" | "suggesting") {
  const pill = view.getByRole("button", { name: /^Document mode:/ });
  await pill.click();
  await view.locator(`[data-mode-pick='${mode}']`).click();
  await expect(view.locator("[data-slot='dropdown-menu-content']")).toHaveCount(
    0,
  );
  await expect(pill).toHaveAccessibleName(new RegExp(mode, "i"));
}

/**
 * The seeded Doc, in Editing mode, with its text on screen. The Doc cells of
 * a variant share one load: the Doc room admits about three joins a minute
 * per person (apps/server/src/docs/room.ts), and a reload for every cell
 * would be turned away as too many reconnects.
 */
const docLoadedFor = new WeakMap<Page, string>();
async function openDoc(ctx: Ctx) {
  const { view, ws, variant } = ctx;
  const editor = editorOf(view);
  const here =
    docLoadedFor.get(view) === variant.key &&
    new URL(view.url()).pathname === `/a/${ws.doc.id}` &&
    (await editor.isVisible());
  if (here) {
    // Whatever the last cell left open: a menu, a composer.
    await view.keyboard.press("Escape");
    await assertRealDashboard(view, ctx.target);
  } else {
    await open(ctx, `/a/${ws.doc.id}`);
    docLoadedFor.set(view, variant.key);
  }
  await expect(editor).toBeVisible();
  await expect(editor).toContainText(ws.doc.heading);
  const pill = view.getByRole("button", { name: /^Document mode:/ });
  await expect(pill).toBeVisible();
  if (!/Editing/.test((await pill.getAttribute("aria-label")) ?? ""))
    await setDocMode(view, "editing");
  return editor;
}

/** The key that moves the caret to the end of the document. */
const DOC_END =
  process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End";

async function typeAtEnd(view: Page, text: string) {
  // At 390px the side panel is a sheet over the lower half of the Doc, and
  // it keeps the keyboard: close it before typing in the Doc.
  const close = view.getByRole("button", { name: "Close panel" });
  if (await close.isVisible()) {
    await close.click();
    await expect(close).toHaveCount(0);
  }
  await editorOf(view).locator("p").last().click();
  await view.keyboard.press(DOC_END);
  await view.keyboard.type(text);
}

/** What the server holds, read by the agent rather than from the page. */
const serverHas = (
  ctx: Ctx,
  tool: string,
  args: Record<string, unknown>,
  needle: string,
) =>
  expect
    .poll(
      async () => {
        const res = await ctx.ws.agent.call(tool, args);
        return `${res.text}\n${JSON.stringify(res.data)}`.includes(needle);
      },
      { timeout: realTimeout(20_000) },
    )
    .toBe(true);

/** The comments panel, on its Comments tab, whatever was open before. */
export async function openComments(view: Page) {
  const box = view.getByRole("textbox", { name: "Comment on the whole page" });
  if (await box.isVisible()) return;
  const tab = view.getByRole("tab", { name: /^Comments/ });
  if (await tab.isVisible()) {
    await tab.click();
  } else {
    // On phones this button changes its name when pending asks arrive.
    await view
      .getByRole("button", { name: /^(Comments|\d+ asks? for you$)/ })
      .first()
      .click();
  }
  await expect(box).toBeVisible();
}

export const SURFACES: readonly Surface[] = [
  {
    id: "library",
    label: "Library",
    async run(ctx) {
      const { view, ws } = ctx;
      await open(ctx, "/");
      await expect(
        view.getByRole("heading", { name: "Library", exact: true }),
      ).toBeVisible();
      const link = (title: string) =>
        view.getByRole("link", { name: title, exact: true }).first();
      for (const seeded of [ws.html, ws.doc, ws.slides, ws.design, ws.pdf])
        await expect(link(seeded.title)).toBeVisible();
      // A card opens its artifact in the same view, and the way back works.
      await link(ws.html.title).click();
      await expect(view).toHaveURL(new RegExp(`/a/${ws.html.id}`));
      await expect(
        view.getByRole("button", { name: ws.html.title, exact: true }),
      ).toBeVisible();
      await view.goBack();
      await expect(link(ws.html.title)).toBeVisible();
    },
  },
  {
    id: "desktop-sidebar",
    label: "Desktop sidebar and Agents panel",
    async run(ctx) {
      const { view, desktop, variant } = ctx;
      await open(ctx, "/");
      if (variant.viewport === "390") {
        await view.getByRole("button", { name: /^Toggle navigation/ }).click();
        const header = view.locator('[data-sidebar="header"]:visible');
        await expect(
          header.getByRole("button", { name: "Done" }),
        ).toBeVisible();
        // "Done" becomes visible while the sheet is still sliding in. Its
        // fractional translation can put two aligned edges on different pixels.
        const sheet = view.locator(
          '[data-sidebar="sidebar"][data-mobile="true"]',
        );
        await expect(sheet).toBeInViewport({ ratio: 1 });
        const fits = await header.evaluate(async (el) => {
          await document.fonts.ready;
          const box = el.getBoundingClientRect();
          return ["a", "button"].every((selector) => {
            const item = el.querySelector(selector)?.getBoundingClientRect();
            return (
              item &&
              item.top >= box.top &&
              item.bottom <= box.bottom &&
              item.left >= box.left &&
              item.right <= box.right
            );
          });
        });
        expect(fits).toBe(true);
      }
      const nav = view.getByRole("navigation", { name: "Primary" });
      const tree = view.getByRole("navigation", { name: "My Artifacts" });
      await tree.getByRole("button", { name: "Synced Folders" }).click();
      await expect(tree.getByText("Manage folders")).toBeVisible();
      await expect(nav.getByText("Sync a folder")).toHaveCount(0);
      await expect(view.getByText("Desktop Settings")).toHaveCount(0);
      await nav.getByRole("link", { name: "Agents" }).click();
      await expect(view).toHaveURL(/\/agents/);
      await view.getByRole("button", { name: "Connect AI apps" }).click();
      const groups = view.getByRole("navigation", { name: "Settings groups" });
      const heading = view.getByRole("heading", {
        name: "Settings",
        exact: true,
      });
      await expect(
        view.getByRole("button", { name: "← Workspace" }),
      ).toHaveCount(0);
      const leaveSettings = async () => {
        if (variant.viewport === "390")
          await view
            .getByRole("button", { name: /^Toggle navigation/ })
            .click();
        await nav.getByRole("link", { name: "Agents" }).click();
      };
      const shell = async () =>
        Promise.all([
          heading.boundingBox(),
          groups.boundingBox(),
          view.locator("header:visible").first().boundingBox(),
        ]);
      async function nativeSettings() {
        await expect(
          groups.getByRole("button", { name: "Desktop" }),
        ).toHaveAttribute("aria-current", "page");
        await expect
          .poll(() =>
            desktop.app
              .context()
              .pages()
              .some((p) => p.url() === "about:blank"),
          )
          .toBe(true);
        const child = desktop.app
          .context()
          .pages()
          .find((p) => p.url() === "about:blank");
        if (!child) throw Error("Missing native settings view");
        await expect(
          child.getByRole("navigation", { name: "Desktop sections" }),
        ).toBeVisible();
        expect(
          await child.evaluate(() => Reflect.has(window, "oaDesktop")),
        ).toBe(false);
        await expect(
          view.getByRole("navigation", { name: "Desktop sections" }),
        ).toHaveCount(0);
        await expect
          .poll(() =>
            desktop.app.evaluate(
              ({ BrowserWindow }) =>
                BrowserWindow.getAllWindows()[0]?.contentView.children.filter(
                  (c: { getVisible(): boolean }) => c.getVisible(),
                ).length,
            ),
          )
          .toBe(2);
        return child;
      }
      const apps = await nativeSettings();
      await expect(
        apps.getByRole("heading", { name: "Connect your AI apps" }),
      ).toBeVisible();
      await leaveSettings();
      await expect.poll(() => apps.isClosed()).toBe(true);
      await expect(view).toHaveURL(/\/agents/);
      if (variant.viewport === "390")
        await view.getByRole("button", { name: /^Toggle navigation/ }).click();
      await view.getByRole("link", { name: /^Settings/ }).click();
      await expect(view).toHaveURL(/\/settings\/profile/);
      await expect(
        groups.getByRole("link", { name: "Account" }),
      ).toHaveAttribute("aria-current", "page");
      expect(
        desktop.app
          .context()
          .pages()
          .some((p) => p.url() === "about:blank"),
      ).toBe(false);
      const bounds = await shell();
      await groups.getByRole("link", { name: "Workspace" }).click();
      await expect(
        groups.getByRole("link", { name: "Workspace" }),
      ).toHaveAttribute("aria-current", "page");
      await expect.poll(shell).toEqual(bounds);
      await groups.getByRole("button", { name: "Desktop" }).click();
      const reopened = await nativeSettings();
      await expect.poll(shell).toEqual(bounds);
      await reopened.getByRole("button", { name: "Synced folders" }).click();
      await expect(
        reopened.getByRole("heading", { name: "Synced folders" }),
      ).toBeVisible();
      await groups.getByRole("link", { name: "Account" }).click();
      await expect(view).toHaveURL(/\/settings\/profile/);
      await expect.poll(() => reopened.isClosed()).toBe(true);
      await expect.poll(shell).toEqual(bounds);
      await groups.getByRole("link", { name: "Workspace" }).click();
      await expect(
        groups.getByRole("link", { name: "Workspace" }),
      ).toHaveAttribute("aria-current", "page");
      await expect.poll(shell).toEqual(bounds);
      await leaveSettings();
      await expect(view).toHaveURL(/\/agents/);
      await expect(
        desktop.chrome.locator("[data-oa-webview-slot]"),
      ).toBeAttached();
    },
  },
  {
    id: "inbox",
    label: "Inbox",
    async run(ctx) {
      const { view, ws, variant } = ctx;
      await open(ctx, "/");
      await sidebar(ctx, /^Inbox/);
      await expect(view).toHaveURL(/\/inbox/);
      await expect(
        view.getByRole("heading", { name: "Inbox", exact: true }),
      ).toBeVisible();
      const tabs = view.getByRole("tablist", { name: "Inbox views" });
      await expect(tabs.getByRole("tab")).toHaveCount(2);
      await expect(
        tabs.getByRole("tab", { name: /^Needs you/, selected: true }),
      ).toBeVisible();
      await expect(tabs.getByRole("tab", { name: /^Updates/ })).toBeVisible();
      // The seeded agent can be in the collapsed Away group.
      const ask = ws.asks[variant.key];
      if (!ask) throw new Error(`no ask seeded for ${variant.key}`);
      const question = view.getByRole("link", {
        name: ask.question,
        exact: true,
      });
      const away = view.getByRole("button", {
        name: /^Away or stale agents/,
        expanded: false,
      });
      await expect(question.or(away).first()).toBeVisible();
      if (await away.isVisible()) await away.click();
      await expect(question).toBeVisible();
    },
  },
  {
    id: "doc-edit",
    label: "Doc editing",
    async run(ctx) {
      const { view, ws, variant } = ctx;
      const editor = await openDoc(ctx);
      const token = `edited-${variant.key}-${uniq()}`;
      await typeAtEnd(view, ` ${token}`);
      await expect(editor).toContainText(token);
      // The edit left the app through the Doc room and reached the server.
      await serverHas(ctx, "get_artifact", { id: ws.doc.id }, token);
    },
  },
  {
    id: "doc-suggest",
    label: "Doc suggesting",
    async run(ctx) {
      const { view, variant } = ctx;
      const editor = await openDoc(ctx);
      await setDocMode(view, "suggesting");
      try {
        const token = `suggested-${variant.key}-${uniq()}`;
        await typeAtEnd(view, ` ${token}`);
        const inserted = editor.locator("ins.oa-sug-ins", { hasText: token });
        await expect(inserted).toBeVisible();
        await inserted.click();
        const card = view
          .locator("[data-suggestion-card]")
          .filter({ hasText: token })
          .first();
        await expect(card).toBeVisible();
        await card.getByRole("button", { name: "Accept" }).click();
        await expect(inserted).toHaveCount(0);
        await expect(editor).toContainText(token);
      } finally {
        // At 390px the suggestion click above opens the bottom sheet over the
        // page; close it before clicking the mode pill in the top bar.
        const close = view.getByRole("button", { name: "Close panel" });
        if (await close.isVisible()) {
          await close.click();
          await expect(close).toHaveCount(0);
        }
        // The mode is remembered: the next cell expects Editing.
        await setDocMode(view, "editing");
      }
    },
  },
  {
    id: "doc-comments",
    label: "Doc comments",
    async run(ctx) {
      const { view, ws, variant } = ctx;
      await openDoc(ctx);
      await openComments(view);
      const body = `Comment from the app ${variant.key} ${uniq()}`;
      await view
        .getByRole("textbox", { name: "Comment on the whole page" })
        .fill(body);
      await view.getByRole("button", { name: "Comment", exact: true }).click();
      await expect(view.getByText(body).first()).toBeVisible();
      await serverHas(ctx, "list_comments", { id: ws.doc.id }, body);
    },
  },
  {
    id: "doc-mentions",
    label: "Doc @-mentions",
    async run(ctx) {
      const { view, ws } = ctx;
      const editor = await openDoc(ctx);
      await typeAtEnd(view, " @");
      const menu = view.locator("[data-doc-mention-menu]");
      await expect(menu).toBeVisible();
      const kind = ws.teammate ? "person" : "artifact";
      if (!ws.teammate)
        ctx.note(
          "No second member could be added, so the mention names an artifact, not a person.",
        );
      const chips = editor.locator(`[data-chip-kind="${kind}"]`);
      const before = await chips.count();
      // Typing on narrows the list to the one person.
      if (ws.teammate)
        await view.keyboard.type(ws.teammate.split(" ")[0] ?? "");
      const option = ws.teammate
        ? menu.getByRole("option", { name: new RegExp(ws.teammate) })
        : menu.locator('[data-mention-item="artifact"]').first();
      await option.click();
      await expect(menu).toHaveCount(0);
      await expect(chips).toHaveCount(before + 1);
    },
  },
  {
    id: "ask-agent",
    label: "Ask Agent",
    async run(ctx) {
      const { view, ws, variant } = ctx;
      await openDoc(ctx);
      await view.getByRole("button", { name: /^Ask Agent/ }).click();
      const prompt = `Tighten the intro ${variant.key} ${uniq()}`;
      await view
        .getByRole("textbox", { name: "Ask Agent prompt" })
        .fill(prompt);
      await view.locator("[data-ask-send]").click();
      await expect(view.getByText("Posted to Comments")).toBeVisible();
      await serverHas(ctx, "list_comments", { id: ws.doc.id }, prompt);
      ctx.note(
        "No agent is live on the bus in this walk: the composer says so and posts the prompt to Comments. Delivery to a live agent is not exercised.",
      );
    },
  },
  {
    id: "share-link",
    label: "Share link",
    async run(ctx) {
      const { view, ws, variant, leg, target, desktop } = ctx;
      await openDoc(ctx);
      await view.getByRole("button", { name: "Share", exact: true }).click();
      const manage = view.getByRole("button", { name: /^Manage access,/ });
      await expect(manage).toBeVisible();
      if ((await manage.getAttribute("aria-expanded")) === "false") {
        await manage.click();
        await expect(manage).toHaveAttribute("aria-expanded", "true");
      }
      // A made-up address under the test account's own domain.
      const email = `share-${variant.key}-${uniq()}@${leg.email.split("@")[1]}`;
      await view.getByRole("textbox", { name: "Email" }).fill(email);
      await view.getByRole("button", { name: "Add", exact: true }).click();
      await expect(
        view.getByRole("combobox", { name: `Role for ${email}` }),
      ).toBeVisible();
      const link = `${target.origin}/a/${ws.doc.id}`;
      await expect(
        view.getByRole("textbox", { name: "Artifact link" }),
      ).toHaveValue(link);
      // The button beside the link field (the panel has a second one below).
      const field = view.getByRole("textbox", { name: "Artifact link" });
      const copy = field.locator("xpath=..").getByRole("button");
      await expectCopied(desktop, () => copy.click(), link);
      await expect(copy).toHaveText("✓ Copied");
    },
  },
  {
    id: "download-pdf",
    label: "Download PDF",
    async run(ctx) {
      const { view, ws, desktop } = ctx;
      await openDoc(ctx);
      const index = (await desktop.downloads()).length;
      await view.getByRole("button", { name: "More actions" }).click();
      await view.getByRole("menuitem", { name: "Download PDF" }).click();
      await expect
        .poll(async () => (await desktop.downloads())[index]?.state, {
          timeout: 60_000,
        })
        .toBe("completed");
      const file = (await desktop.downloads())[index];
      if (!file) throw new Error("the download was not recorded");
      expect(file.filename).toBe(`${ws.doc.title}.pdf`);
      expect(file.mime).toBe("application/pdf");
      expect(downloadBytes(file).subarray(0, 5).toString("latin1")).toBe(
        "%PDF-",
      );
      ctx.note(
        "The app has no download handler of its own. The walk names the file, so the native Save dialog a person gets is not exercised.",
      );
    },
  },
  {
    id: "html-page",
    label: "HTML page",
    async run(ctx) {
      const { view, ws } = ctx;
      await open(ctx, `/a/${ws.html.id}`);
      await expect(
        view.getByRole("button", { name: ws.html.title, exact: true }),
      ).toBeVisible();
      // The page's own script ran, in its frame on the content origin.
      await expect(contentFrame(view).locator("#out")).toHaveText(
        ws.html.marker,
        FRAME,
      );
    },
  },
  {
    id: "inline-edit",
    label: "Inline Edit",
    async run(ctx) {
      const { view, ws, variant } = ctx;
      await open(ctx, `/a/${ws.html.id}`);
      if (variant.viewport === "390") {
        await view.getByRole("button", { name: "More actions" }).click();
        await view.getByRole("menuitem", { name: "Edit", exact: true }).click();
      } else {
        await view.getByRole("button", { name: "Edit artifact" }).click();
      }
      const banner = view.locator("[data-inline-edit-banner]");
      await expect(banner).toBeVisible();
      const heading = contentFrame(view).locator("#headline");
      await expect(heading).toHaveAttribute("contenteditable", /.*/, FRAME);
      const token = `inline-${variant.key}-${uniq()}`;
      await heading.click();
      // In offscreen Electron the click can leave focus on the iframe.
      // Target the editable heading for the first keystroke.
      await heading.press("End");
      await view.keyboard.type(` ${token}`);
      await expect(heading).toContainText(token);
      await view.locator("[data-inline-edit-done]").click();
      await expect(banner).toHaveCount(0);
      await serverHas(ctx, "get_artifact", { id: ws.html.id }, token);
    },
  },
  {
    id: "ask-cards",
    label: "Ask cards",
    async run(ctx) {
      const { view, ws, variant } = ctx;
      const ask = ws.asks[variant.key];
      if (!ask) throw new Error(`no ask seeded for ${variant.key}`);
      await open(ctx, `/a/${ws.html.id}`);
      await openComments(view);
      await expect(view.getByText(ask.question).first()).toBeVisible();
      await view.getByRole("button", { name: new RegExp(ask.pick) }).click();
      // Commit past the 5s AskUndo grace window instead of racing the default timeout.
      await view.getByRole("button", { name: "Send now", exact: true }).click();
      await expect(
        view.getByRole("button", {
          name: new RegExp(`${ask.pick}.*You decided`),
        }),
      ).toBeVisible();
    },
  },
  {
    id: "decisions",
    label: "Inbox decision history",
    async run(ctx) {
      const { view, ws, variant } = ctx;
      const ask = ws.asks[variant.key];
      if (!ask) throw new Error(`no ask seeded for ${variant.key}`);
      // #4739: past decisions are an all-Inbox search, reached from old bookmarks too.
      await open(ctx, "/decisions");
      await expect(view).toHaveURL(/\/inbox\?q=is%3Adecided$/);
      await expect(view.getByText("All Inbox", { exact: true })).toBeVisible();
      const row = view.getByRole("listitem").filter({
        has: view.getByRole("link", { name: ask.question, exact: true }),
      });
      await expect(
        row.getByText(`Decided: ${ask.pick}`, { exact: true }),
      ).toBeVisible();
    },
  },
  {
    id: "slides",
    label: "Slides",
    async run(ctx) {
      const { view, ws } = ctx;
      await open(ctx, `/a/${ws.slides.id}`);
      await expect(
        view.getByRole("button", { name: ws.slides.title, exact: true }),
      ).toBeVisible();
      await expect(
        contentFrame(view).locator('[data-slide-id="cover"]'),
      ).toBeVisible(FRAME);
    },
  },
  {
    id: "design",
    label: "Design",
    async run(ctx) {
      const { view, ws } = ctx;
      await open(ctx, `/a/${ws.design.id}`);
      const canvas = view.getByRole("region", { name: "Canvas", exact: true });
      await expect(
        canvas.getByRole("region", { name: ws.design.board }),
      ).toBeVisible();
      // The artboard's own HTML, in its frame on the content origin.
      await expect(
        canvas
          .frameLocator("iframe")
          .first()
          .getByRole("heading", { name: ws.design.board }),
      ).toBeVisible(FRAME);
    },
  },
  {
    id: "pdf-page",
    label: "PDF page",
    async run(ctx) {
      const { view, ws } = ctx;
      await open(ctx, `/a/${ws.pdf.id}`);
      const first = contentFrame(view).locator('.page[data-page-number="1"]');
      await expect(first.locator("canvas")).toBeVisible(FRAME);
      await expect(first.locator(".textLayer")).toContainText(ws.pdf.text);
    },
  },
  {
    id: "memory",
    label: "Memory",
    async run(ctx) {
      const { view, ws } = ctx;
      await open(ctx, "/");
      await sidebar(ctx, /^Memory/);
      await expect(view).toHaveURL(/\/memory/);
      if (ws.memory) {
        await expect(view.getByText(ws.memory.title).first()).toBeVisible();
      } else {
        ctx.note(
          "Memory has no saved entry on this install: only its first-run page was checked.",
        );
        await expect(
          view.getByRole("heading", {
            name: "Teach your agents how you like to work",
          }),
        ).toBeVisible();
      }
    },
  },
];

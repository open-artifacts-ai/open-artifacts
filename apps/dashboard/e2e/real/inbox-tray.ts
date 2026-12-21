import { readFileSync } from "node:fs";
import { R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import { APP, artifactFrame, expect, publishViaApi } from "./fixtures";
import { mcpWithToken } from "./mcp-client";

// Test agents have no verified presence. Filter on the Asks themselves.
export const filtered = "/inbox?scope=needs_you&q=type%3Aask+is%3Aopen";

export async function openFilteredInbox(page: Page, email: string) {
  await page.goto(freshSignInUrl(email, filtered));
  // Search can return before /me. The bell mounts once the same /me response
  // that enables the tray has rendered. Earlier clicks follow full-page links.
  await expect(page.locator("[data-for-you-bell]").first()).toBeAttached();
}

type Ask = { id: string; title: string; threadId: string; commentId: string };
function memoPage(pat: string, title: string) {
  const memo = process.env.OA_4788_MEMO;
  const html = memo ? readFileSync(memo, "utf8") : "<h1>%title%</h1>";
  return publishViaApi(pat, {
    title,
    format: "html",
    content: html.replace("%title%", title),
    comments: true,
  });
}

export async function trayAsks(pat: string) {
  const agent = await mcpWithToken(pat, "Analyst");
  async function ask(title: string): Promise<Ask> {
    const { id } = await memoPage(pat, title);
    const result = await agent.call("add_comment", {
      id,
      body: "Please review the latest forecast.",
      ask: {
        question: "Use the revised numbers for the board?",
        options: [
          { id: "revised", label: "Use the revised target" },
          { id: "keep", label: "Keep $4.5M" },
        ],
        recommended: {
          optionId: "revised",
          why: "Show $4.8M with the latest renewals.",
        },
        to: [{ key: "me" }],
      },
    });
    expect(result.ok, result.text).toBe(true);
    const { threadId, commentId } = result.data as {
      threadId: string;
      commentId: string;
    };
    return { id, title, threadId, commentId };
  }
  try {
    const last = await ask("Pricing review");
    const board = await ask("Board memo");
    const first = await ask("Launch brief");
    return { first, board, last };
  } finally {
    await agent.close();
  }
}

// Scope the rollout to this one client in CI. The installation (including
// the other Inbox specs), auth, metadata, comments and writes stay real.
export async function trayFlag(page: Page, enabled: boolean, undoSend = true) {
  await page.unroute(`**${R.me}`);
  // Electron's workspace cookies belong to its own session partition.
  const flags = page.url().startsWith(`${APP}/`)
    ? await page.evaluate(
        async (path) => (await (await fetch(path)).json()).flags,
        R.me,
      )
    : (await (await page.request.get(APP + R.me)).json()).flags;
  if (
    flags?.["inbox.slide_over_tray"] === enabled &&
    (!enabled || flags["asks.undo_send"] === undoSend)
  )
    return;
  await page.route(`**${R.me}`, async (route) => {
    const response = await route.fetch();
    const me = await response.json();
    await route.fulfill({
      response,
      json: {
        ...me,
        flags: {
          ...me.flags,
          "inbox.slide_over_tray": enabled,
          "asks.undo_send": undoSend,
        },
      },
    });
  });
}

export function review(page: Page) {
  const tray = page.locator("[data-inbox-tray]");
  const rows = page.locator("[data-inbox-search-row]");
  const row = (a: Ask) =>
    page.locator(`[data-inbox-search-row="ask:${a.commentId}"]`);
  const link = (a: Ask) => row(a).locator(".oa-ib-row-link");
  const title = artifactFrame(page).getByRole("heading");
  const button = (name: string) =>
    tray.getByRole("button", { name, exact: true });
  const close = button("Close (Esc)");
  const full = tray.getByRole("link", { name: "Open full page" });
  const choice = tray.locator('[data-option="revised"]');
  async function opened(a: Ask, position: number) {
    await expect(tray).toBeVisible();
    await expect(tray.locator(".oa-tray-count")).toHaveText(`${position} of 3`);
    await expect(title).toHaveText(a.title);
    await expect(tray.locator(`[data-thread="${a.threadId}"]`)).toBeVisible();
    const url = new URL(page.url());
    expect(url.pathname).toBe("/inbox");
    expect(url.searchParams.get("open")).toBe(a.id);
    expect(url.searchParams.get("thread")).toBe(a.threadId);
    expect(url.searchParams.get("q")).toBe("type:ask is:open");
    expect(url.searchParams.get("scope")).toBe("needs_you");
  }
  async function fullPage(a: Ask) {
    await expect(page).toHaveURL((url) => url.pathname === `/a/${a.id}`);
    await expect(tray).toHaveCount(0);
    await expect(title).toHaveText(a.title);
  }
  return {
    tray,
    rows,
    row,
    link,
    title,
    button,
    close,
    full,
    choice,
    opened,
    fullPage,
  };
}

type Width = 390 | 960 | 1280;
type Size = (width: Width, theme: "light" | "dark") => Promise<void>;

export function screenshots(
  page: Page,
  client: "web" | "desktop",
  resize: Size,
) {
  return async (state: string, width: Width = 1280, keepPointer = false) => {
    const dir = process.env.OA_4788_SHOTS;
    if (!dir) return;
    const hosted =
      process.env.OA_E2E_HOSTED === "1" || process.env.HOSTED === "1";
    if (!keepPointer) await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    for (const theme of ["light", "dark"] as const) {
      await resize(width, theme);
      await page.screenshot({
        path: `${dir}/${hosted ? "hosted" : "self"}-${width}-${client}-${theme}-${state}.png`,
        animations: "disabled",
      });
    }
  };
}

// A real server, three real decisions and the same Viewer in Chromium,
// WebKit and the Desktop WebContentsView. Hold the metadata response
// to prove that Close and queue controls work even on a failed cold open.
export async function reviewQueue(
  page: Page,
  asks: Awaited<ReturnType<typeof trayAsks>>,
  shot: ReturnType<typeof screenshots>,
  back: () => Promise<unknown>,
) {
  const { first, board, last } = asks;
  const { tray, rows, row, link, close, button, choice, opened } = review(page);
  await expect(rows).toHaveCount(3);
  await shot("inbox");
  const check = row(first).locator('input[type="checkbox"]');
  await check.check();
  const list = await page.locator("[data-inbox-search-v2]").elementHandle();
  const original = page.url();
  const closed = async () => {
    await expect(tray).toHaveCount(0);
    await expect(page).toHaveURL(original);
    expect(await list.evaluate((n) => n.isConnected)).toBe(true);
    await expect(check).toBeChecked();
    await expect(link(board)).toBeFocused();
  };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const meta = `**${R.artifact(board.id)}`;
  // The unavailable page cannot deliver a live hello. Otherwise its
  // automatic metadata refresh can recover before the user presses Retry.
  let offline = true;
  await page.routeWebSocket(`**${R.events(board.id)}`, (ws) => {
    if (!offline) ws.connectToServer();
  });
  await page.route(meta, async (route) => {
    await held;
    await route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  try {
    await link(board).click();
    await expect(
      tray.getByRole("status", { name: "Loading artifact" }),
    ).toBeVisible();
    await expect(close).toBeVisible();
    await shot("load");
  } finally {
    release();
  }
  await expect(tray.getByRole("alert")).toContainText(
    "Couldn’t open Board memo",
  );
  await shot("wait");
  offline = false;
  await page.unroute(meta);
  await button("Retry").click();
  await opened(board, 2);
  await expect(choice).toBeVisible();
  await expect(tray.locator("[data-topnav-bar2]")).toHaveCount(1);
  await expect(tray.locator("[data-topnav-bar1]")).toHaveCount(0);
  await expect
    .poll(() =>
      tray.evaluate((el) =>
        Math.round((el.clientWidth / window.innerWidth) * 100),
      ),
    )
    .toBe(84);
  await shot("base");
  const note = tray.getByRole("textbox", { name: "Comment on the whole page" });
  await note.fill("Can we show renewals separately?");
  await shot("write");
  await note.clear();
  await button("Next (J)").click();
  await opened(last, 3);
  await expect(button("Next (J)")).toBeDisabled();
  await shot("next");
  await page.keyboard.press("k");
  await opened(board, 2);
  await button("Previous (K)").click();
  await opened(first, 1);
  await expect(button("Previous (K)")).toBeDisabled();
  await shot("prev");
  await page.keyboard.press("j");
  await opened(board, 2);
  await choice.click();
  await expect(button("Undo send")).toBeVisible();
  await expect(row(board)).toHaveCount(0);
  await expect(tray.locator(".oa-tray-count")).toHaveText("2 of 3");
  await shot("undo");
  await button("Undo send").click();
  await expect(row(board)).toBeAttached();
  await back();
  await closed();
  for (const leave of [
    () => page.keyboard.press("Escape"),
    () => page.mouse.click(15, 100),
    () => close.click(),
  ]) {
    await link(board).click();
    await opened(board, 2);
    await leave();
    await closed();
  }
}

export async function fallbacks(
  page: Page,
  board: Ask,
  resize: Size,
  shot: ReturnType<typeof screenshots>,
) {
  const { link, fullPage } = review(page);
  for (const width of [1280, 390] as const) {
    await resize(width, "light");
    await trayFlag(page, false);
    await page.goto(APP + filtered);
    await link(board).click();
    await fullPage(board);
    await shot("flag", width);
  }
  await trayFlag(page, true);
  await page.goto(APP + filtered);
  await link(board).click();
  await fullPage(board);
  await shot("base", 390);
}

// A copied link may no longer be present in the filtered queue.
export async function standaloneReview(
  page: Page,
  pat: string,
  shot: ReturnType<typeof screenshots>,
  asks?: Awaited<ReturnType<typeof trayAsks>>,
) {
  const { tray, rows, button, title, close, opened } = review(page);
  const long =
    "Quarterly regional revenue and customer renewals for the international launch planning group";
  for (const name of ["Board memo", long]) {
    const { id } = await memoPage(pat, name);
    await page.goto(`${APP}${filtered}&open=${id}`);
    await expect(title).toHaveText(name);
    await expect(
      tray.getByText("No comments yet", { exact: true }),
    ).toBeVisible();
    // The browser starts empty. Desktop already has the three review Asks.
    await expect(rows).toHaveCount(asks ? 3 : 0);
    await expect(tray.locator(".oa-tray-count")).toHaveText(
      asks ? "1 of 4" : "1 of 1",
    );
    await expect(button("Previous (K)")).toBeDisabled();
    await expect(button("Next (J)")).toBeEnabled({ enabled: !!asks });
    await expect
      .poll(() =>
        tray
          .locator("[data-topnav-bar2]")
          .evaluate((n) => n.scrollWidth <= n.clientWidth),
      )
      .toBe(true);
    await shot(name === long ? "longtitle" : "empty");
    if (asks) {
      await button("Next (J)").click();
      await opened(asks.first, 1);
    }
    await close.click();
    await expect(tray).toHaveCount(0);
  }
}

// #4933: exercise the same divider in a real browser and Electron workspace.
export async function resizeComments(
  page: Page,
  { board, last }: Awaited<ReturnType<typeof trayAsks>>,
  resize: Size,
  shot: ReturnType<typeof screenshots>,
) {
  const { tray, link, opened, close, choice, button, full, fullPage } =
    review(page);
  const handle = page.getByRole("separator", { name: "Resize comments" });
  const body = tray.locator(".oa-vbody");
  const saved = () =>
    page.evaluate(() => localStorage.getItem("oa.comments.width"));
  const check = async (width: number) => {
    await expect(handle).toHaveAttribute("aria-valuenow", String(width));
    await expect(tray.locator("[data-flat-shelf]")).toHaveCSS(
      "width",
      `${width}px`,
    );
    expect(
      await tray
        .locator(".oa-vmain")
        .evaluate((el) => el.getBoundingClientRect().width),
    ).toBeGreaterThanOrEqual(480);
  };
  const limit = async () =>
    Math.floor(await body.evaluate((el) => el.getBoundingClientRect().width)) -
    480;
  await link(board).click();
  await opened(board, 2);
  await expect(choice).toBeVisible();
  for (const viewport of [1280, 960] as const) {
    await resize(viewport, "light");
    const initial = viewport === 1280 ? 360 : 320;
    const max = await limit();
    await expect(handle).toHaveAttribute("aria-valuemax", String(max));
    await expect(handle).toHaveCSS("width", "10px");
    await expect(handle).toHaveCSS("cursor", "col-resize");
    await check(initial);
    await shot("default", viewport);
    await handle.hover();
    await expect
      .poll(() =>
        handle.evaluate((el) => {
          const line = getComputedStyle(el, "::after");
          return (
            line.width === "2px" && line.backgroundColor !== "rgba(0, 0, 0, 0)"
          );
        }),
      )
      .toBe(true);
    await shot("hover", viewport, true);
    await page.mouse.move(0, 0);
    await handle.press("Home");
    await check(300);
    await expect(handle).toBeFocused();
    await expect(handle).not.toHaveCSS("box-shadow", "none");
    await shot("focus", viewport);
    await handle.blur();
    await shot("narrow", viewport);
    await handle.press("End");
    await check(max);
    await handle.blur();
    await shot("wide", viewport);
    await handle.press("Enter");
    await check(initial);
    await handle.blur();
    expect(await saved()).toBeNull();
    await shot("reset", viewport);
  }
  await resize(1280, "light");
  await check(360);
  for (const [key, width] of [
    ["ArrowLeft", 376],
    ["Shift+ArrowLeft", 440],
    ["ArrowRight", 424],
    ["Shift+ArrowRight", 360],
  ] as const) {
    await handle.press(key);
    await check(width);
  }
  await handle.press("End");
  await handle.dblclick();
  await check(360);
  expect(await saved()).toBeNull();
  const box = await handle.boundingBox();
  if (!box) throw new Error("Missing divider");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 140, y);
  await expect(body).toHaveAttribute("data-resizing", "");
  await check(500);
  expect(await saved()).toBeNull();
  await page.mouse.up();
  expect(await saved()).toBe("500");
  await button("Next (J)").click();
  await opened(last, 3);
  await check(500);
  await close.click();
  await link(board).click();
  await opened(board, 2);
  await check(500);
  await page.reload();
  await opened(board, 2);
  await check(500);

  // Follow the canonical full-view URL in this workspace (Desktop opens a new tab).
  const inbox = page.url();
  await page.goto(await full.evaluate((a) => (a as HTMLAnchorElement).href));
  await fullPage(board);
  await expect(handle).toHaveAttribute("aria-valuenow", "500");
  await handle.press("End");
  expect(await saved()).toBe("800");
  await page.goto(inbox);
  await opened(board, 2);
  for (const viewport of [1280, 960, 1280] as const) {
    await resize(viewport, "light");
    await check(await limit());
    expect(await saved()).toBe("800");
    await shot("clamped", viewport);
  }
  await resize(390, "light");
  await fullPage(board);
  await expect(handle).toHaveCount(0);
  if (await page.locator("[data-topnav-mobile]").count()) {
    await expect(page.locator("[data-sheet-height]")).toBeVisible();
  }
  await expect(page.locator(`[data-thread="${board.threadId}"]`)).toBeVisible();
  expect(await saved()).toBe("800");
  await shot("phone", 390);
}

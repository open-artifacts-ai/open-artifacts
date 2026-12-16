import { readFileSync } from "node:fs";
import { R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { APP, artifactFrame, expect, publishViaApi } from "./fixtures";
import { mcpWithToken } from "./mcp-client";

// Test agents have no verified presence. Filter on the Asks themselves.
export const filtered = "/inbox?scope=needs_you&q=type%3Aask+is%3Aopen";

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
export async function trayFlag(page: Page, enabled: boolean) {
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
    (!enabled || flags["asks.undo_send"])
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
          "asks.undo_send": true,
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

type Width = 390 | 1280;
type Size = (width: Width, theme: "light" | "dark") => Promise<void>;

export function screenshots(
  page: Page,
  client: "web" | "desktop",
  resize: Size,
) {
  return async (state: string, width: Width = 1280) => {
    const dir = process.env.OA_4788_SHOTS;
    if (!dir) return;
    const hosted =
      process.env.OA_E2E_HOSTED === "1" || process.env.HOSTED === "1";
    await page.mouse.move(0, 0);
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
) {
  const { tray, button, title, close } = review(page);
  const long =
    "Quarterly regional revenue and customer renewals for the international launch planning group";
  for (const name of ["Board memo", long]) {
    const { id } = await memoPage(pat, name);
    await page.goto(`${APP}${filtered}&open=${id}`);
    await expect(title).toHaveText(name);
    await expect(
      tray.getByText("No comments yet", { exact: true }),
    ).toBeVisible();
    await expect(tray.locator(".oa-tray-count")).toHaveText("1 of 1");
    await expect(button("Previous (K)")).toBeDisabled();
    await expect(button("Next (J)")).toBeDisabled();
    await expect
      .poll(() =>
        tray
          .locator("[data-topnav-bar2]")
          .evaluate((n) => n.scrollWidth <= n.clientWidth),
      )
      .toBe(true);
    await shot(name === long ? "longtitle" : "empty");
    await close.click();
    await expect(tray).toHaveCount(0);
  }
}

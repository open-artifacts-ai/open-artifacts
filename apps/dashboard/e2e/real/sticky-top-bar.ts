// #4812 Slice 1 (DoR A5ZTAxjtCUSB6zHg v5) + Slice 2 (DoR 1PGhwMPwMxXAaP1u v2).
// The flag is read only by the dashboard, so each test sets it on the real
// server's own /me answer.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import { APP, expect, publishViaApi, test } from "./fixtures";
import { mcpWithToken } from "./mcp-client";

const FLAG = "dashboard.sticky_top_bar";
const header = (page: Page) => page.locator(".oa-shell-header");
const bar = (page: Page) => page.locator(".oa-sticky-slot");
const subbar = (page: Page) => page.locator(".oa-sticky-subbar");

async function setFlag(page: Page, on: boolean) {
  await page.route(`**${R.me}`, async (route) => {
    const res = await route.fetch();
    if (!res.ok()) return route.fulfill({ response: res });
    const me = await res.json();
    await route.fulfill({
      response: res,
      json: { ...me, flags: { ...me.flags, [FLAG]: on } },
    });
  });
}

/** #oa-main scrolls on desktop, the window on a phone. */
const scrollTo = (page: Page, y: number) =>
  page.evaluate((top) => {
    const main = document.getElementById("oa-main");
    if (main) main.scrollTop = top;
    window.scrollTo(0, top);
  }, y);

async function seed(page: Page, pat: string) {
  const make = async (name: string, parentId?: string) => {
    const res = await page.request.post(R.folders, {
      headers: { "X-OA-Request": "1" },
      data: { name, ...(parentId ? { parentId } : {}) },
    });
    await expect(res).toBeOK();
    return (await res.json()).id as string;
  };
  const launch = await make("Launch");
  const rollout = await make("Q4 rollout", launch);
  const research = await make("Customer research", rollout);
  let askTargetId = "";
  for (let i = 1; i <= 14; i++) {
    for (const folderId of [undefined, research]) {
      const pub = await publishViaApi(pat, {
        title: `${folderId ? "Interview" : "Release note"} ${i}`,
        folderId,
        format: "markdown",
        content: `# Note ${i}`,
        ...(i === 1 && !folderId ? { comments: true } : {}),
      });
      if (i === 1 && !folderId) askTargetId = pub.id;
    }
  }
  // Seed Inbox asks via MCP agent session so /inbox has enough rows to scroll
  // past the morph line.
  const agent = await mcpWithToken(pat, "Design reviewer");
  try {
    for (let i = 1; i <= 10; i++) {
      const ask = await agent.call("add_comment", {
        id: askTargetId,
        body: `Review item ${i} before shipping.`,
        ask: {
          question: `Approve sticky bar review item ${i}?`,
          options: [
            { id: "approve", label: "Approve" },
            { id: "revise", label: "Revise" },
          ],
          to: [{ key: "me" }],
        },
      });
      expect(ask.ok, ask.text).toBe(true);
    }
  } finally {
    await agent.close();
  }
  // Seed Archived items (18 rows) so /archived scrolls past 150px on 1280x620 too.
  for (let i = 1; i <= 18; i++) {
    const pub = await publishViaApi(pat, {
      title: `Archived design note ${i}`,
      format: "markdown",
      content: `# Archived ${i}`,
    });
    const res = await page.request.patch(R.artifact(pub.id), {
      headers: { "X-OA-Request": "1" },
      data: { archived: true },
    });
    await expect(res).toBeOK();
  }
  // Seed Memory notes via /memory/mcp so /memory renders MemoryFolderView with
  // Always-on budget meter and enough rows to scroll past the morph line.
  const memAgent = await mcpWithToken(
    pat,
    "Memory seeder",
    `${APP}/memory/mcp`,
  );
  try {
    for (let i = 1; i <= 12; i++) {
      const saved = await memAgent.call("save_memory", {
        title: `Workspace rule ${i}`,
        summary: `Standing convention ${i} for agents`,
        body: `Keep replies concise and verify item ${i} before merging.`,
        confirmNew: true,
      });
      expect(saved.ok, saved.text).toBe(true);
    }
  } finally {
    await memAgent.close();
  }
  // Seed Trash items (16 rows) so /trash scrolls past the 170px phone morph line.
  for (let i = 1; i <= 16; i++) {
    const pub = await publishViaApi(pat, {
      title: `Old draft ${i}`,
      format: "markdown",
      content: `# Draft ${i}`,
    });
    const res = await page.request.delete(R.artifact(pub.id), {
      headers: { "X-OA-Request": "1" },
    });
    await expect(res).toBeOK();
  }
  return research;
}

export function stickyTopBarSpec() {
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test.describe(`Sticky top bar · ${width}px · ${colorScheme}`, () => {
        const height = width === 390 ? 700 : 620;
        test.use({
          viewport: { width, height },
          colorScheme,
          reducedMotion: "reduce",
        });
        const phone = width === 390;

        test("flag on and off across Library, deep folder, filter chips, Inbox, Archived, Trash, Memory, and Desktop", async ({
          page,
          member,
        }) => {
          test.setTimeout(180_000);
          const hostedMode = process.env.OA_E2E_HOSTED === "1";
          const modeSlug = hostedMode ? "hosted" : "self-hosted";
          const shotsDir = process.env.OA_SHOTS_DIR;
          if (shotsDir) mkdirSync(shotsDir, { recursive: true });
          const shot = async (name: string) => {
            await page.screenshot({
              path: test.info().outputPath(`${name}.png`),
            });
            if (shotsDir) {
              await page.screenshot({
                path: join(
                  shotsDir,
                  `${modeSlug}-${width}-${colorScheme}-${name}.png`,
                ),
              });
            }
          };
          const login = await page.request.get(
            freshSignInUrl(member.email, "/"),
            { maxRedirects: 0 },
          );
          expect(login.status()).toBe(302);
          const me = await (await page.request.get(R.me)).json();
          expect(Boolean(me.instance.hosted)).toBe(hostedMode);
          const folder = await seed(page, member.pat);
          const cards = page.locator("article[data-artifact-id]");
          const search = header(page).getByRole("searchbox");

          // Off: today's header, however far the page is scrolled.
          await setFlag(page, false);
          await page.goto("/");
          await expect(cards.first()).toBeVisible();
          await scrollTo(page, 900);
          await expect(search).toBeVisible();
          await expect(bar(page)).toHaveCount(0);
          await expect(subbar(page)).toHaveCount(0);
          await expect(header(page)).not.toHaveAttribute("data-sticky");
          await shot("off-scrolled");

          await page.unroute(`**${R.me}`);
          await setFlag(page, true);
          await page.goto("/");
          await expect(cards.first()).toBeVisible();
          await expect(header(page)).toHaveAttribute("data-sticky", "top");
          await expect(search).toBeVisible();
          await shot("top");

          await scrollTo(page, 900);
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(bar(page).getByText("Library")).toBeVisible();
          await expect(search).toBeHidden();
          await expect(header(page)).toHaveCSS("height", "48px");
          const controls = bar(page).locator(".libv2-btn:not(.libv2-seg-btn)");
          await expect(controls).toHaveCount(phone ? 3 : 5);
          for (const box of await controls.evaluateAll((nodes) =>
            nodes.map((n) => n.getBoundingClientRect().toJSON()),
          )) {
            expect(box.height).toBe(30);
            expect(box.right).toBeLessThanOrEqual(width);
          }
          if (!phone) {
            const view = bar(page).locator(".libv2-seg");
            expect((await view.boundingBox())?.height).toBe(30);
            const seg = await view
              .locator(".libv2-seg-btn")
              .first()
              .boundingBox();
            const box = await view.boundingBox();
            expect(seg?.height).toBe(24);
            expect((seg?.y ?? 0) - (box?.y ?? 0)).toBe(3);
            // Whole pixels, as drawn.
            expect(box?.y).toBe(18);
          }
          await shot("scrolled");
          await bar(page).getByRole("button", { name: "Search" }).click();
          await expect(search).toBeFocused();
          await shot("search");
          await search.press("Escape");
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(
            bar(page).getByRole("button", { name: "Search" }),
          ).toBeFocused();

          await bar(page)
            .getByRole("button", { name: /Filter/ })
            .click();
          const filters = page.locator("[data-library-filter-popover]");
          await expect(filters).toBeVisible();
          await shot("filter");
          await page.keyboard.press("Escape");
          await expect(filters).toBeHidden();

          // Slice 2: active filter chips while scrolled (desktop inline vs mobile strip).
          const readActiveFocus = () =>
            page.evaluate(() => {
              const el = document.activeElement as HTMLElement | null;
              if (!el)
                return {
                  tag: "NONE",
                  label: "",
                  visible: false,
                  isFilter: false,
                  isChipRm: false,
                };
              const r = el.getBoundingClientRect();
              return {
                tag: el.tagName,
                label:
                  el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "",
                visible:
                  r.width > 0 && r.height > 0 && el.offsetParent !== null,
                isFilter: el.hasAttribute("data-library-filter-trigger"),
                isChipRm: el.classList.contains("oa-bar-chip-rm"),
              };
            });
          await page.goto("/?format=markdown&audience=only_me");
          await expect(cards.first()).toBeVisible();
          await scrollTo(page, 900);
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          if (phone) {
            const strip = subbar(page).locator('[data-sticky-chips="strip"]');
            await expect(strip).toBeVisible();
            await expect(strip.getByText("Format: Markdown")).toBeVisible();
            await expect(strip.getByText("Visibility: Only me")).toBeVisible();
            const hBox = await header(page).boundingBox();
            const sBox = await strip.boundingBox();
            expect(sBox && hBox ? sBox.y : 0).toBeGreaterThanOrEqual(
              (hBox?.y ?? 0) + (hBox?.height ?? 0) - 1,
            );
            await shot("library-chips-scrolled");
            // Mobile touch-target check: BOTH chip remove and Clear ::after must reach >= 44×44px.
            for (const btn of [
              strip.getByRole("button", { name: "Remove Format: Markdown" }),
              strip.getByRole("button", { name: "Clear" }),
            ]) {
              const target = await btn.evaluate((el) => {
                const s = getComputedStyle(el, "::after");
                return {
                  w: Number.parseFloat(s.width),
                  h: Number.parseFloat(s.height),
                };
              });
              expect(target.w).toBeGreaterThanOrEqual(44);
              expect(target.h).toBeGreaterThanOrEqual(44);
            }
            // Keyboard Enter on 1st chip remove -> never drops focus to BODY.
            const firstRm = strip.getByRole("button", {
              name: "Remove Format: Markdown",
            });
            await firstRm.focus();
            await page.keyboard.press("Enter");
            await expect(page).not.toHaveURL(/format=markdown/);
            await expect(page).toHaveURL(/audience=only_me/);
            await expect(cards.first()).toBeVisible();
            await expect
              .poll(async () => {
                const f = await readActiveFocus();
                return f.visible && (f.isChipRm || f.isFilter);
              })
              .toBe(true);
            await scrollTo(page, 900);
            await expect(strip.getByText("Visibility: Only me")).toBeVisible();
            // Keyboard Enter on Clear -> focuses a visible Filter trigger (never BODY).
            const clearBtn = strip.getByRole("button", { name: "Clear" });
            await clearBtn.focus();
            await page.keyboard.press("Enter");
            await expect(strip).toHaveCount(0);
            await expect(cards.first()).toBeVisible();
            await expect
              .poll(async () => {
                const f = await readActiveFocus();
                return f.visible && f.isFilter;
              })
              .toBe(true);
          } else {
            const inline = bar(page).locator('[data-sticky-chips="inline"]');
            await expect(inline).toBeVisible();
            await expect(inline.getByText("Format: Markdown")).toBeVisible();
            await expect(inline.getByText("Visibility: Only me")).toBeVisible();
            await expect(
              subbar(page).locator('[data-sticky-chips="strip"]'),
            ).toHaveCount(0);
            await shot("library-chips-scrolled");
            // Keyboard Enter on 1st chip remove -> focuses surviving chip or visible Filter trigger (never BODY).
            const firstRm = inline.getByRole("button", {
              name: "Remove Format: Markdown",
            });
            await firstRm.focus();
            await page.keyboard.press("Enter");
            await expect(page).not.toHaveURL(/format=markdown/);
            await expect(page).toHaveURL(/audience=only_me/);
            await expect(cards.first()).toBeVisible();
            await expect
              .poll(async () => {
                const f = await readActiveFocus();
                return f.visible && (f.isChipRm || f.isFilter);
              })
              .toBe(true);
            await scrollTo(page, 900);
            await expect(inline.getByText("Format: Markdown")).toHaveCount(0);
            await expect(inline.getByText("Visibility: Only me")).toBeVisible();
            // Keyboard Enter on last chip remove -> focuses visible Filter trigger (never BODY).
            const lastRm = inline.getByRole("button", {
              name: "Remove Visibility: Only me",
            });
            await lastRm.focus();
            await page.keyboard.press("Enter");
            await expect(page).not.toHaveURL(/audience=only_me/);
            await expect(cards.first()).toBeVisible();
            await expect
              .poll(async () => {
                const f = await readActiveFocus();
                return f.visible && f.isFilter;
              })
              .toBe(true);
          }

          await page.goto("/");
          await expect(cards.first()).toBeVisible();
          await scrollTo(page, 900);
          await bar(page).getByRole("button", { name: /^New/ }).click();
          await expect(page.getByRole("menuitem").first()).toBeVisible();
          await shot("new");
          await page.keyboard.press("Escape");
          await expect(page.getByRole("menuitem")).toHaveCount(0);

          if (!phone) {
            await bar(page)
              .getByRole("button", { name: /^Sort:/ })
              .click();
            await page.getByRole("menuitem", { name: "Title" }).click();
            await expect(page).toHaveURL(/sort=title/);
            await scrollTo(page, 900);
            await bar(page).getByRole("button", { name: "List view" }).click();
            await expect(page).toHaveURL(/view=list/);
            await page.goto("/?view=grid");
            await expect(cards.first()).toBeVisible();
            await scrollTo(page, 900);
          }

          // Select: the bar holds the actions on desktop; on a phone they
          // stay in the bottom bar.
          if (phone) {
            await scrollTo(page, 0);
            await page.getByRole("button", { name: "Select" }).click();
          } else {
            await bar(page).getByRole("button", { name: "Select" }).click();
          }
          await page.getByRole("checkbox").nth(8).check();
          await scrollTo(page, 900);
          const actions = page.locator("[data-library-selection-bar]");
          await expect(actions).toHaveCount(1);
          await expect(
            actions.getByRole("button", { name: "Move" }),
          ).toBeInViewport();
          await expect(header(page)).toHaveAttribute(
            "data-sticky",
            phone ? "bar" : "selecting",
          );
          await shot("selecting");

          await page.goto(`/f/${folder}`);
          await expect(cards.first()).toBeVisible();
          await shot("deep-top");
          await scrollTo(page, 900);
          if (phone) {
            await expect(
              bar(page).getByText("Customer research"),
            ).toBeVisible();
          } else {
            const path = bar(page).getByRole("navigation", {
              name: "Folder path",
            });
            await expect(path).toContainText("…");
            await expect(path).toContainText("Q4 rollout");
            await expect(path).toContainText("Customer research");
            await expect(path).not.toContainText("Launch");
          }
          await shot("deep-scrolled");
          if (!phone) {
            // Deep folder + 2 active filter chips at 1280px and 1101px:
            // breadcrumb yields and every chip remove button stays reachable.
            await page.goto(`/f/${folder}?format=markdown&audience=only_me`);
            await expect(cards.first()).toBeVisible();
            for (const testWidth of [width, 1101]) {
              await page.setViewportSize({ width: testWidth, height });
              await scrollTo(page, 900);
              const inline = bar(page).locator('[data-sticky-chips="inline"]');
              await expect(inline).toBeVisible();
              await expect(inline).toHaveCSS("overflow-x", "auto");
              const inlineBox = await inline.boundingBox();
              expect(inlineBox?.width ?? 0).toBeGreaterThan(0);
              for (const label of [
                "Remove Format: Markdown",
                "Remove Visibility: Only me",
              ]) {
                const rm = inline.getByRole("button", { name: label });
                await rm.scrollIntoViewIfNeeded();
                await expect(rm).toBeInViewport();
                const box = await rm.boundingBox();
                expect(box?.width ?? 0).toBeGreaterThanOrEqual(14);
                expect(box?.height ?? 0).toBeGreaterThanOrEqual(14);
                if (box && inlineBox) {
                  expect(box.x).toBeGreaterThanOrEqual(inlineBox.x - 1);
                  expect(box.x + box.width).toBeLessThanOrEqual(
                    inlineBox.x + inlineBox.width + 1,
                  );
                }
              }
            }
            await page.setViewportSize({ width, height });
            await page.goto(`/f/${folder}`);
            await expect(cards.first()).toBeVisible();
            await scrollTo(page, 900);

            // A long name costs the parent and its arrow, then itself.
            const nav = bar(page).getByRole("navigation", {
              name: "Folder path",
            });
            const long = "Customer research interviews and follow ups ".repeat(
              2,
            );
            await expect(
              await page.request.patch(R.folder(folder), {
                headers: { "X-OA-Request": "1" },
                data: { name: long.trim() },
              }),
            ).toBeOK();
            await page.reload();
            await expect(cards.first()).toBeVisible();
            await scrollTo(page, 900);
            await expect(nav).not.toContainText("Q4 rollout");
            await expect(nav.locator("svg")).toHaveCount(1);
            await expect(nav.locator("[aria-current]")).toBeInViewport();
            await shot("deep-long");
          }

          if (!phone) {
            await bar(page).getByRole("button", { name: "Select" }).click();
            await page.getByRole("checkbox").nth(8).check();
            await expect(header(page)).toHaveAttribute(
              "data-sticky",
              "selecting",
            );
            await expect(
              header(page).getByRole("button", { name: "Archive" }),
            ).toBeInViewport();
            await shot("folder-selecting");
          }

          // Slice 2: Inbox sticky morphing top bar
          await page.goto("/inbox");
          await expect(
            page.getByRole("heading", { name: "Inbox" }),
          ).toBeVisible();
          await expect(
            page.locator("[data-inbox-search-row]").first(),
          ).toBeVisible();
          await expect(header(page)).toHaveAttribute("data-sticky", "top");
          await shot("inbox-top");
          await scrollTo(page, 900);
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(header(page)).toHaveCSS("height", "48px");
          await expect(bar(page).getByText("Inbox")).toBeVisible();
          await expect(
            bar(page).locator("[data-sticky-inbox-pill]"),
          ).toBeVisible();
          await expect(
            bar(page).locator("[data-sticky-inbox-sort]"),
          ).toBeVisible();
          if (phone) {
            await expect(
              bar(page).locator("[data-sticky-inbox-group]"),
            ).toHaveCount(0);
          } else {
            await expect(
              bar(page).locator("[data-sticky-inbox-group]"),
            ).toBeVisible();
          }
          await shot("inbox-scrolled");

          // Slice 2: Archived sticky morphing top bar
          await page.goto("/archived");
          await expect(
            page.getByRole("heading", { name: "Archived" }),
          ).toBeVisible();
          await expect(
            page.getByText("Archived design note 1", { exact: true }),
          ).toBeVisible();
          await expect(header(page)).toHaveAttribute("data-sticky", "top");
          await shot("archived-top");
          await scrollTo(page, 900);
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(header(page)).toHaveCSS("height", "48px");
          await expect(bar(page).getByText("Archived")).toBeVisible();
          await expect(
            bar(page).locator("[data-sticky-archived-count]"),
          ).toHaveText("18");
          await shot("archived-scrolled");

          // Slice 2: Trash sticky morphing top bar
          await page.goto("/trash");
          await expect(
            page.getByRole("heading", { name: "Trash" }),
          ).toBeVisible();
          await expect(
            page.getByText("Old draft 1", { exact: true }),
          ).toBeVisible();
          await expect(header(page)).toHaveAttribute("data-sticky", "top");
          await shot("trash-top");
          await scrollTo(page, 900);
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(header(page)).toHaveCSS("height", "48px");
          await expect(bar(page).getByText("Trash")).toBeVisible();
          if (phone) {
            await expect(
              bar(page).locator("[data-sticky-trash-retention]"),
            ).toHaveCount(0);
          } else {
            await expect(
              bar(page).locator("[data-sticky-trash-retention]"),
            ).toHaveText("30-day retention");
          }
          await shot("trash-scrolled");

          // Slice 2: Memory sticky morphing top bar
          await page.goto("/memory");
          await expect(
            page.getByRole("heading", { name: "Memory" }),
          ).toBeVisible();
          await expect(
            page.getByText("Workspace rule 1", { exact: true }),
          ).toBeVisible();
          await expect(header(page)).toHaveAttribute("data-sticky", "top");
          await shot("memory-top");
          await scrollTo(page, 900);
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(header(page)).toHaveCSS("height", "48px");
          await expect(bar(page).getByText("Memory")).toBeVisible();
          await expect(
            bar(page).locator("[data-sticky-memory-budget]"),
          ).toBeVisible();
          if (phone) {
            await expect(
              bar(page).locator("[data-sticky-memory-sealed]"),
            ).toHaveCount(0);
          } else {
            await expect(
              bar(page).locator("[data-sticky-memory-sealed]"),
            ).toHaveText("Sealed");
          }
          await shot("memory-scrolled");

          // Non-opted-in settings routes still keep today's header.
          await page.goto("/settings/profile");
          await expect(header(page)).toHaveAttribute("data-sticky", "top");
          await expect(bar(page)).toBeEmpty();

          // Slice 2: Desktop shell coexistence (window.oaDesktop.isDesktop = true)
          // Installed via addInitScript BEFORE navigation so the bridge is live at boot.
          await page.addInitScript(() => {
            Object.defineProperty(window, "oaDesktop", {
              configurable: true,
              value: { isDesktop: true },
            });
          });
          await page.goto("/");
          await expect(cards.first()).toBeVisible();
          expect(
            await page.evaluate(() =>
              Boolean(
                (window as { oaDesktop?: { isDesktop?: boolean } }).oaDesktop
                  ?.isDesktop,
              ),
            ),
          ).toBe(true);
          await scrollTo(page, 900);
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(bar(page).getByText("Library")).toBeVisible();
          await expect(
            bar(page).getByRole("button", { name: "Back" }),
          ).toHaveCount(0);
          await expect(
            bar(page).getByRole("button", { name: "Forward" }),
          ).toHaveCount(0);
          await shot("desktop-coexist-scrolled");
        });
      });
    }
  }
}

// Regression test: on a phone viewport when the comments sheet is scrolled down
// in a long comment section, typing @ in a composer must place the mention menu
// right next to the composer and inside the visible area (including when the
// on-screen keyboard shrinks/pans the visual viewport).
import { devices, expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const { defaultBrowserType: _d, ...phone } = devices["iPhone 14"];

function makeLongThreads() {
  const now = new Date().toISOString();
  return Array.from({ length: 12 }, (_, i) => ({
    id: `t-${i + 1}`,
    anchor: { kind: "note" },
    version: 1,
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: now,
    comments: [
      {
        id: `c-${i + 1}-1`,
        body: `Thread ${i + 1}: reviewing the section layout and scroll behavior on mobile devices.`,
        author: { kind: "user", name: "Leo", me: true },
        createdAt: now,
        editedAt: null,
        typed: true,
        can: { edit: true, delete: true },
      },
      {
        id: `c-${i + 1}-2`,
        body: `Reply ${i + 1}: confirming this takes enough vertical height to require scrolling the sheet.`,
        author: { kind: "agent", name: "OA Reviewer", me: false },
        createdAt: now,
        editedAt: null,
        typed: false,
        can: { edit: false, delete: false },
      },
    ],
  }));
}

async function mockLongComments(page: Page) {
  const threads = makeLongThreads();
  await page.addInitScript(
    ({ id, threads }) => {
      const real = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new Request(input, init).url;
        if (url.includes(`/api/v1/artifacts/${id}/comments`)) {
          return new Response(
            JSON.stringify({
              threads,
              open: threads.length,
              truncated: false,
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        if (url.includes(`/api/v1/artifacts/${id}/agents`)) {
          const started = new Date().toISOString();
          return new Response(
            JSON.stringify([
              {
                key: "role:EfjbhAUGRURazbuj:0123456789abcdef0123456789abcdef",
                name: "OA Manager L",
                online: true,
                state: "online",
                lastActiveAt: null,
                machine: "MacBook",
                linked: true,
                product: "Claude Code",
                animal: { id: "parrot", color: 3 },
                folder: "open-artifacts",
                startedAt: started,
                owner: null,
                askState: "listening",
              },
              {
                key: "agent:reviewer",
                name: "OA Reviewer",
                online: true,
                state: "online",
                lastActiveAt: null,
                machine: "workstation",
                product: "Codex",
                folder: "open-artifacts",
                startedAt: started,
                owner: null,
                askState: "listening",
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return real(input, init);
      };
    },
    { id: ID, threads },
  );
}

const setVisualViewport = (
  page: Page,
  { height, offsetTop = 0 }: { height: number; offsetTop?: number },
) =>
  page.evaluate(
    ({ height, offsetTop }) => {
      const vv = window.visualViewport as VisualViewport;
      Object.defineProperty(vv, "height", {
        configurable: true,
        get: () => height,
      });
      Object.defineProperty(vv, "offsetTop", {
        configurable: true,
        get: () => offsetTop,
      });
      vv.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("scroll"));
    },
    { height, offsetTop },
  );

test.use({
  ...phone,
  launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks"] },
});

test.describe("mention menu on scrolled phone comments sheet", () => {
  test("stays adjacent to composer and inside visible area when sheet is scrolled down", async ({
    page,
  }) => {
    await mockLongComments(page);
    await page.goto(`/a/${ID}?mock=agents`);
    await page.getByRole("button", { name: /^Comments/ }).click();
    const sheet = page.locator("[data-sheet-height]");
    await expect(sheet).toBeVisible();

    // Scroll the sheet's scroller all the way down to the last thread
    await sheet.evaluate((s) => {
      for (const el of s.querySelectorAll<HTMLElement>("*")) {
        const o = getComputedStyle(el).overflowY;
        if (
          (o === "auto" || o === "scroll") &&
          el.scrollHeight > el.clientHeight
        ) {
          el.scrollTop = el.scrollHeight;
          break;
        }
      }
    });

    // Open reply box on the last thread and wait for the sheet to expand to full height
    const lastThread = sheet.locator("[data-thread]").last();
    await lastThread.scrollIntoViewIfNeeded();
    await lastThread.getByRole("button", { name: "Reply" }).click();
    const replyBox = lastThread.getByRole("textbox");
    await replyBox.waitFor({ state: "visible" });
    await replyBox.click();
    await expect(sheet).toHaveAttribute("data-sheet-height", "full");
    // Wait for the sheet's height transition (50dvh -> 90dvh) to finish before
    // scrolling to the bottom so the composer sits deterministically inside the viewport.
    await expect
      .poll(() =>
        sheet.evaluate(
          (s) =>
            s.getBoundingClientRect().height >= window.innerHeight * 0.85 &&
            s.getAnimations().length === 0,
        ),
      )
      .toBe(true);
    await sheet.evaluate((s) => {
      for (const el of s.querySelectorAll<HTMLElement>("*")) {
        const o = getComputedStyle(el).overflowY;
        if (
          (o === "auto" || o === "scroll") &&
          el.scrollHeight > el.clientHeight
        ) {
          el.scrollTop = el.scrollHeight;
          break;
        }
      }
    });
    await replyBox.fill("@");

    const menu = page.getByRole("listbox", { name: "Agents on this page" });
    await expect(menu).toBeVisible();
    // #3452: linked role holder shows its animal tile in the @ option row.
    const mgrOption = menu.getByRole("option", { name: /OA Manager L/ });
    await expect(
      mgrOption.locator('[data-avatar="agent"][data-linked="true"]'),
    ).toHaveAttribute("data-animal", "parrot");

    const metrics = await page.evaluate(() => {
      const m = document.querySelector<HTMLElement>('[role="listbox"]');
      const ta = document.activeElement as HTMLElement | null;
      const mr = m?.getBoundingClientRect();
      const tr = ta?.getBoundingClientRect();
      const vv = window.visualViewport;
      return {
        menu: mr
          ? {
              top: mr.top,
              bottom: mr.bottom,
              left: mr.left,
              right: mr.right,
              height: mr.height,
            }
          : null,
        composer: tr
          ? {
              top: tr.top,
              bottom: tr.bottom,
              left: tr.left,
              right: tr.right,
              height: tr.height,
            }
          : null,
        innerHeight: window.innerHeight,
        innerWidth: window.innerWidth,
        vvTop: vv?.offsetTop ?? 0,
        vvBottom: vv ? vv.offsetTop + vv.height : window.innerHeight,
        menuStyle: m?.getAttribute("style"),
      };
    });

    expect(metrics.menu).not.toBeNull();
    expect(metrics.composer).not.toBeNull();
    if (!metrics.menu || !metrics.composer) return;
    const m = metrics.menu;
    const c = metrics.composer;
    // Must be inside visible viewport
    expect(m.top).toBeGreaterThanOrEqual(metrics.vvTop);
    expect(m.bottom).toBeLessThanOrEqual(metrics.vvBottom);
    expect(m.left).toBeGreaterThanOrEqual(0);
    expect(m.right).toBeLessThanOrEqual(metrics.innerWidth + 1);
    // Must sit right next to the composer (above or below, within 16px)
    const gapBelow = Math.abs(m.top - c.bottom);
    const gapAbove = Math.abs(c.top - m.bottom);
    expect(Math.min(gapBelow, gapAbove)).toBeLessThanOrEqual(16);

    // Scrolling the sheet while the menu is open (keeping the composer in view)
    // keeps the menu glued to the composer (#3435).
    const beforeTop = c.top;
    await sheet.evaluate((s) => {
      for (const el of s.querySelectorAll<HTMLElement>("*")) {
        const o = getComputedStyle(el).overflowY;
        if (
          (o === "auto" || o === "scroll") &&
          el.scrollHeight > el.clientHeight
        ) {
          el.scrollTop = Math.max(0, el.scrollTop - 40);
          break;
        }
      }
    });
    await expect
      .poll(async () =>
        page.evaluate((prevTop) => {
          const mEl = document.querySelector<HTMLElement>('[role="listbox"]');
          const ta = document.activeElement as HTMLElement | null;
          if (!mEl || !ta) return null;
          const mr = mEl.getBoundingClientRect();
          const tr = ta.getBoundingClientRect();
          return {
            moved: Math.abs(tr.top - prevTop) >= 20,
            inView: tr.top >= 0 && tr.bottom <= window.innerHeight,
            gap: Math.min(
              Math.abs(mr.top - tr.bottom),
              Math.abs(tr.top - mr.bottom),
            ),
          };
        }, beforeTop),
      )
      .toEqual({
        moved: true,
        inView: true,
        gap: expect.any(Number),
      });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const mEl = document.querySelector<HTMLElement>('[role="listbox"]');
          const ta = document.activeElement as HTMLElement | null;
          if (!mEl || !ta) return Number.POSITIVE_INFINITY;
          const mr = mEl.getBoundingClientRect();
          const tr = ta.getBoundingClientRect();
          return Math.min(
            Math.abs(mr.top - tr.bottom),
            Math.abs(tr.top - mr.bottom),
          );
        }),
      )
      .toBeLessThanOrEqual(16);
  });

  test("stays inside visual viewport above keyboard when keyboard opens on scrolled sheet", async ({
    page,
  }) => {
    await mockLongComments(page);
    await page.goto(`/a/${ID}?mock=agents`);
    await page.getByRole("button", { name: /^Comments/ }).click();
    const sheet = page.locator("[data-sheet-height]");
    await expect(sheet).toBeVisible();

    // Open reply box on the last thread
    const lastThread = sheet.locator("[data-thread]").last();
    await lastThread.scrollIntoViewIfNeeded();
    await lastThread.getByRole("button", { name: "Reply" }).click();
    const replyBox = lastThread.getByRole("textbox");
    await replyBox.waitFor({ state: "visible" });
    await replyBox.click();

    // Simulate iOS keyboard shrinking visualViewport to 420px and panning by 60px
    await setVisualViewport(page, { height: 420, offsetTop: 60 });
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.style.getPropertyValue("--oa-kb"),
        ),
      )
      .not.toBe("0px");
    await replyBox.scrollIntoViewIfNeeded();
    await replyBox.fill("@");

    const menu = page.getByRole("listbox", { name: "Agents on this page" });
    await expect(menu).toBeVisible();
    // #3452: linked role holder shows its animal tile in the @ option row.
    const mgrOption = menu.getByRole("option", { name: /OA Manager L/ });
    await expect(
      mgrOption.locator('[data-avatar="agent"][data-linked="true"]'),
    ).toHaveAttribute("data-animal", "parrot");

    await expect
      .poll(async () => {
        const metrics = await page.evaluate(() => {
          const m = document.querySelector<HTMLElement>('[role="listbox"]');
          const ta = document.activeElement as HTMLElement | null;
          const mr = m?.getBoundingClientRect();
          const tr = ta?.getBoundingClientRect();
          const vv = window.visualViewport;
          if (!mr || !tr) return null;
          return {
            top: mr.top,
            bottom: mr.bottom,
            vvTop: vv?.offsetTop ?? 0,
            vvBottom: vv ? vv.offsetTop + vv.height : window.innerHeight,
            gap: Math.min(
              Math.abs(mr.top - tr.bottom),
              Math.abs(tr.top - mr.bottom),
            ),
          };
        });
        if (!metrics) return false;
        return (
          metrics.top >= metrics.vvTop &&
          metrics.bottom <= metrics.vvBottom &&
          metrics.gap <= 16
        );
      })
      .toBe(true);
  });
});

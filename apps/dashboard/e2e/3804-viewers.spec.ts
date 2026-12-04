// #3804 audit: the pictured ask card as each viewer, in each state, at both widths and themes.
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const OUT = process.env.VIEWER_SHOTS_DIR;
const HERO = "Which hero goes on the landing page?";

type V = { name: string; q: string };
const VIEWERS: V[] = [
  { name: "decider-open", q: "pv=decider-open" },
  { name: "decider-decided", q: "pv=decider-decided" },
  { name: "decider-answered", q: "pv=decider-answered" },
  { name: "weigher-open", q: "pv=weigher-open" },
  { name: "weigher-picked", q: "pv=weigherpicked-open" },
  { name: "weigher-decided", q: "pv=weigher-decided" },
  { name: "reader-open", q: "pv=reader-open" },
  { name: "reader-decided", q: "pv=reader-decided" },
  { name: "asker-open", q: "pv=asker-open" },
  { name: "asker-decided", q: "pv=asker-decided" },
  { name: "signedout-open", q: "mock=signed-out&pv=reader-open" },
  { name: "signedout-decided", q: "mock=signed-out&pv=reader-decided" },
  { name: "guest-open", q: "role=guest&pv=weigher-open" },
  { name: "guest-decided", q: "role=guest&pv=weigher-decided" },
  { name: "guestreader-open", q: "role=guest&pv=reader-open" },
];

async function open(page: Page, w: number, theme: string, q: string) {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width: w, height: 1000 });
  await page.emulateMedia({ colorScheme: theme as "light" | "dark" });
  await page.goto(`/a/${ID}?${q.includes("mock=") ? q : `mock=asks&${q}`}`);
  const forYou = page.getByRole("button", { name: /asks? for you$/ });
  if (await forYou.count()) await forYou.first().click();
  else
    await page
      .getByRole("button", { name: /comments/i })
      .first()
      .click();
  const card = page.locator("[data-comment]").filter({ hasText: HERO }).first();
  await expect(card).toBeVisible();
  return card;
}

for (const v of VIEWERS)
  for (const w of [1280, 390])
    for (const theme of ["light", "dark"])
      test(`${v.name} ${w} ${theme}`, async ({ page }) => {
        const card = await open(page, w, theme, v.q);
        // Every picture has settled (loaded or drawn as gone) before the shot.
        await card.scrollIntoViewIfNeeded();
        await expect
          .poll(() =>
            card
              .locator("img")
              .evaluateAll((els) =>
                els.every((i) => (i as HTMLImageElement).naturalWidth > 0),
              ),
          )
          .toBe(true);
        const info = {
          text: await card.innerText(),
          boxes: await card.locator("[data-option-box]").count(),
          pics: await card.locator("button[data-picture]").count(),
          enlarge: await card.locator("[data-picture-enlarge]").count(),
          enabledOptions: await card
            .locator("[data-option]:not([disabled])")
            .count(),
          buttons: await card
            .getByRole("button")
            .evaluateAll((els) =>
              els.map(
                (e) =>
                  `${(e as HTMLElement).innerText.trim().replace(/\s+/g, " ").slice(0, 40)}${(e as HTMLButtonElement).disabled ? " [disabled]" : ""}`,
              ),
            ),
          overflow: await page.evaluate(
            () => document.documentElement.scrollWidth,
          ),
        };
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await card.screenshot({
            path: `${OUT}/product-${v.name}-${w}-${theme}.png`,
          });
          writeFileSync(
            `${OUT}/info-${v.name}-${w}-${theme}.json`,
            JSON.stringify(info, null, 1),
          );
        }
        expect(info.overflow).toBeLessThanOrEqual(w);
      });

for (const v of ["decider-open", "reader-open"])
  for (const w of [1280, 390])
    for (const theme of ["light", "dark"])
      test(`gone ${v} ${w} ${theme}`, async ({ page }) => {
        const card = await open(page, w, theme, `pv=${v}`);
        await card
          .locator("button[data-picture] img")
          .first()
          .dispatchEvent("error");
        await expect(card.locator("[data-picture=gone]")).toHaveCount(1);
        if (OUT)
          await card.screenshot({
            path: `${OUT}/product-${v.split("-")[0]}-gone-${w}-${theme}.png`,
          });
      });

// What each viewer can do with the card (results go to interactions.json).
test("interactions per viewer", async ({ page }) => {
  test.setTimeout(400_000);
  const log: Record<string, string[]> = {};
  const note = (k: string, s: string) => {
    const list = log[k] ?? [];
    list.push(s);
    log[k] = list;
  };
  const shotsOf = async (k: string, card: ReturnType<Page["locator"]>) => {
    note(
      k,
      `buttons: ${(await card.getByRole("button").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").slice(0, 30)).join(" / ")}`,
    );
  };
  for (const v of VIEWERS) {
    const card = await open(page, 1280, "light", v.q);
    // The corner opens the picture and never picks.
    const pic = card.locator("button[data-picture]").first();
    if (await pic.count()) {
      await pic.click();
      note(
        v.name,
        `corner opens lightbox: ${await page.locator("[data-lightbox]").isVisible()}`,
      );
      await page.keyboard.press("Escape");
      note(
        v.name,
        `answer line after corner click: ${await card.locator("[data-ask-answer]").count()}`,
      );
    }
    const first = card.locator("[data-option]").first();
    if (await first.count()) {
      note(v.name, `option enabled: ${await first.isEnabled()}`);
      if (await first.isEnabled()) {
        const more = card.getByRole("button", { name: "Something else…" });
        if (await more.count()) {
          await more.click();
          note(
            v.name,
            `Something else opens: textbox=${await card.getByRole("textbox").count()} buttons=${(await card.getByRole("button").allInnerTexts()).join(" / ").replace(/\s+/g, " ")}`,
          );
          await page.reload();
          await open(page, 1280, "light", v.q);
        }
        await card.locator("[data-option]").nth(1).click();
        await page.waitForFunction(() => document.body.innerText.length > 0);
        note(
          v.name,
          `after clicking B: ${(await card.innerText()).replace(/\s+/g, " ").slice(-260)}`,
        );
        await shotsOf(v.name, card);
      }
    }
    const change = card.getByRole("button", { name: /^Change( my answer)?$/ });
    if (await change.count()) {
      await change.first().click();
      note(
        v.name,
        `Change reopens options: boxes=${await card.locator("[data-option-box]").count()} enabled=${await card.locator("[data-option]:not([disabled])").count()}`,
      );
    }
    const show = card.getByRole("button", { name: "Show other options" });
    if (await show.count()) {
      await show.click();
      note(
        v.name,
        `Show brings back boxes: ${await card.locator("[data-option-box]").count()}`,
      );
    }
  }
  if (OUT)
    writeFileSync(`${OUT}/interactions.json`, JSON.stringify(log, null, 1));
});

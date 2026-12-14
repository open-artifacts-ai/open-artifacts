// #3794 viewer matrix: every viewer x state of the decision card, shot at both
// widths and themes. Shots only when DESIGN_SHOTS_DIR is set; also dumps what
// each viewer can do (footer, clickable options, "Something else") to facts.jsonl.
// The pre-v2 cards: comments.ask_cards_v2 is GA, so the spec pins it off.
import { appendFileSync, mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const OUT = process.env.DESIGN_SHOTS_DIR;

type V = {
  viewer: string;
  role?: "guest";
  open?: string;
  decided?: string;
};
const VIEWERS: V[] = [
  {
    viewer: "decider",
    open: "Which hero image goes on the launch post?",
    decided: "Which empty state do we draw?",
  },
  {
    viewer: "weigher",
    open: "Which pricing table goes on the landing page?",
    decided: "Which plan card is shown first?",
  },
  {
    viewer: "reader",
    open: "Which footer goes on the docs?",
    decided: "Which sidebar goes on the docs?",
  },
  {
    viewer: "asker",
    open: "Which badge shape do we ship?",
    decided: "Which badge colour do we ship?",
  },
  {
    viewer: "askerdecider",
    open: "Which toast position do we ship?",
    decided: "Which tooltip delay do we ship?",
  },
  {
    viewer: "guest",
    role: "guest",
    open: "Which footer goes on the docs?",
    decided: "Which sidebar goes on the docs?",
  },
  {
    viewer: "guestnamed",
    role: "guest",
    open: "Which pricing table goes on the landing page?",
    decided: "Which plan card is shown first?",
  },
];

const goto = async (page: Page, w: number, theme: string, role?: string) => {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width: w, height: 1400 });
  await page.emulateMedia({ colorScheme: theme as "light" | "dark" });
  await page.goto(
    `/a/${ID}?mock=deciders&flags=comments.ask_cards_v2=false${role ? `&role=${role}` : ""}`,
  );
  // On a phone the visible control is "N asks for you" (there is no Comments button).
  await page
    .getByRole("button", { name: w < 600 ? /asks? for you$/ : /^Comments/ })
    .click();
};
const shot = async (loc: ReturnType<Page["locator"]>, name: string) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};
const facts = async (loc: ReturnType<Page["locator"]>, tag: string) => {
  if (!OUT) return;
  const f = await loc.evaluate((el) => ({
    text: (el as HTMLElement).innerText,
    optionButtons: el.querySelectorAll(
      "button[data-option], [data-option-box] button",
    ).length,
    options: [...el.querySelectorAll("[data-option]")].map((o) => ({
      id: o.getAttribute("data-option"),
      tag: o.tagName,
      disabled: (o as HTMLButtonElement).disabled ?? null,
      text: (o as HTMLElement).innerText.replace(/\n/g, " | "),
    })),
    buttons: [...el.querySelectorAll("button")].map((b) => ({
      t: (b as HTMLElement).innerText.replace(/\n/g, " "),
      d: b.disabled,
    })),
    outsideViews: el.querySelectorAll("[data-option-views]").length,
  }));
  appendFileSync(`${OUT}/facts.jsonl`, JSON.stringify({ tag, ...f }) + "\n");
};

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const v of VIEWERS) {
      test(`${v.viewer} ${w} ${theme}`, async ({ page }) => {
        await goto(page, w, theme, v.role);
        const open = page
          .locator("[data-comment]")
          .filter({ has: page.getByText(v.open!, { exact: true }) });
        await expect(open.first()).toBeVisible();
        await facts(open.first(), `${v.viewer}-open-${w}-${theme}`);
        await shot(open.first(), `product-${v.viewer}-open-${w}-${theme}`);
        // Every weigh-in is drawn inside the option it was made for, and no
        // decision tick shows on an open card.
        await expect(
          open.first().locator("[data-option] [data-weigh-ins]").first(),
        ).toBeVisible();
        await expect(open.first().locator("[data-decided-tag]")).toHaveCount(0);
        await expect(open.first().locator("[data-option-views]")).toHaveCount(
          0,
        );

        // A guest has no Decisions tab, so the decided card is not reachable for them.
        if (v.role === "guest") return;
        await goto(page, w, theme, v.role);
        await page
          .getByRole("tab", { name: /Decisions/ })
          .first()
          .click();
        await page
          .locator("[data-decision]")
          .filter({ hasText: v.decided! })
          .getByRole("button")
          .click();
        const t = page.locator("[data-decision-thread]");
        await t.locator("[data-ask-decided]").click();
        await facts(t, `${v.viewer}-decided-${w}-${theme}`);
        // The decision tick sits inside the chosen option, with that option's
        // weigh-in under it, and nowhere else.
        await expect(t.locator("[data-decided-tag]")).toHaveCount(1);
        const box = t
          .locator("[data-option]")
          .filter({ has: page.locator("[data-decided-tag]") });
        await expect(box).toHaveCount(1);
        await expect(box.locator("[data-weigh-ins]")).toHaveCount(1);
        // The decider's own pick is the tick: no face or name for them in the box.
        await expect(box.locator("[data-weigh-ins]")).not.toContainText(
          /Maya|You weighed/,
        );
        // Unchosen boxes carry no tick, and every face in a box sits on one row.
        const other = t
          .locator("[data-option]")
          .filter({ hasNot: page.locator("[data-decided-tag]") });
        await expect(other.first()).toBeVisible();
        await expect(other.locator("[data-decided-tag]")).toHaveCount(0);
        for (const o of await t.locator("[data-option]").all()) {
          expect(
            await o.locator("[data-weigh-ins]").count(),
          ).toBeLessThanOrEqual(1);
        }
        await expect(t.locator("[data-option-views]")).toHaveCount(0);
        await shot(t, `product-${v.viewer}-decided-${w}-${theme}`);
      });
    }
  }
}

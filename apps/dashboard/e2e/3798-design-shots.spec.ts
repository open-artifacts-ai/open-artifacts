// #3798: the "Everyone signs off" card as design 72J9 tab "2 Shapes" draws it.
// Asserts the mock's copy and structure for both states; PNGs only when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const OUT = process.env.DESIGN_SHOTS_DIR;
const QUESTION = "Is the waitlist ready to open?";
const FLAGS = "flags=comments.ask_cards_v2";

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const state of ["waiting", "split"] as const) {
      test(`everyone signs off, ${state}, at ${width}px in ${theme}`, async ({
        page,
      }) => {
        await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(
          `/a/${ID}?mock=deciders${state === "waiting" ? "&signoff=waiting" : ""}&${FLAGS}`,
        );
        await page.getByRole("button", { name: /asks? for you$/ }).click();
        const card = page
          .locator("[data-comment]")
          .filter({ has: page.getByText(QUESTION, { exact: true }) })
          .filter({
            has: page.locator("[data-signoff-head]", {
              hasText: state === "waiting" ? "2 of 3" : "Split",
            }),
          });
        await expect(card).toHaveCount(1);
        const head = card.locator("[data-signoff-head]");
        await expect(head).toHaveText(
          state === "waiting"
            ? "All three sign off2 of 3"
            : "All three sign offSplit",
        );
        const rows = card.locator("[data-signoff-row]");
        await expect(rows).toHaveCount(3);
        // Rendered mock has a 1px solid top divider above the first signer as well as subsequent rows.
        await expect(rows.nth(0)).toHaveCSS("border-top-width", "1px");
        await expect(rows.nth(0)).toHaveCSS("border-top-style", "solid");
        await expect(rows.nth(0)).toContainText("Maya Chen");
        await expect(rows.nth(0)).toContainText("✓ Ready");
        await expect(rows.nth(1)).toContainText("✓ Ready");
        await expect(rows.nth(2)).toContainText("(you)");
        // A face on every row.
        await expect(
          card.locator("[data-signoff-row] [data-avatar]"),
        ).toHaveCount(3);
        // The mock's face (72J9 .av): filled, round, one white letter.
        const face = rows.nth(0).locator("[data-avatar]");
        await expect(face).toHaveText("M");
        await expect(face).toHaveCSS("color", "rgb(255, 255, 255)");
        await expect(face).toHaveCSS("width", "22px");
        if (state === "waiting") {
          await expect(rows.nth(2)).toContainText("Waiting");
          await expect(card.locator("[data-signoff-reason]")).toHaveCount(0);
          await expect(card.locator("[data-signoff-undecided]")).toHaveCount(0);
          await expect(card).toContainText(
            "Sign-off records readiness. Actions need a separate ask.",
          );
          // The mock's footnote (72J9 .foot): 13px, muted, 10px above it.
          const note = card.locator("[data-signoff-footnote]");
          await expect(note).toHaveCSS("font-size", "13px");
          await expect(note).not.toHaveCSS("color", "rgb(21, 24, 28)");
          const gap = await card.evaluate((el) => {
            const acts = el.querySelector("[data-signoff-actions]");
            const foot = el.querySelector("[data-signoff-footnote]");
            const rows = el.querySelectorAll("[data-signoff-row]");
            const last = rows[rows.length - 1];
            if (!acts || !foot || !last) return null;
            const a = acts.getBoundingClientRect();
            return {
              buttons: Math.round(a.top - last.getBoundingClientRect().bottom),
              note: Math.round(foot.getBoundingClientRect().top - a.bottom),
            };
          });
          expect(gap).toEqual({ buttons: 10, note: 10 });
          await expect(
            card.getByRole("button", { name: "Ready" }),
          ).toBeVisible();
          await expect(
            card.getByRole("button", { name: "Not yet" }),
          ).toBeVisible();
        } else {
          await expect(rows.nth(2)).toContainText("Not yet");
          // The reason is a quoted line under the name, with no em dash.
          await expect(card.locator("[data-signoff-reason]")).toHaveText(
            '"Check the approval email in Apple Mail."',
          );
          await expect(card).not.toContainText("—");
          // The mock's split card ends at the "Not decided" line: no footnote.
          await expect(card).not.toContainText("Sign-off records readiness");
          const undecided = card.locator("[data-signoff-undecided]");
          await expect(undecided).toContainText(
            /^Not decided\. It's decided when .+ changes to Ready\./,
          );
          // "Close and ask one person" is a link-styled button in that line.
          const link = undecided.getByRole("button", {
            name: "Close and ask one person",
          });
          await expect(link).toBeVisible();
          await expect(link).toHaveCSS("text-decoration-line", "underline");
          await expect(link).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        }
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await card.screenshot({
            path: `${OUT}/product-${state}-${width}-${theme}.png`,
          });
        }
      });
    }
  }
}

test("flag off preserves legacy sign-off summary", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/${ID}?mock=deciders&flags=comments.ask_cards_v2=false`);
  await page.getByRole("button", { name: /asks? for you$/ }).click();
  const card = page
    .locator("[data-comment]")
    .filter({ has: page.getByText(QUESTION, { exact: true }) });
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("Split · 2 of 3 Ready");
  await expect(card.locator("[data-signoff-head]")).toHaveCount(0);
  await expect(card.locator("[data-signoff-row]")).toHaveCount(0);
  await expect(card).toContainText(
    "Sign-off records readiness. Actions need a separate ask.",
  );
});

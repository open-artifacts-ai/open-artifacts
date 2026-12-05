// #3798 audit: the sign-off card as each viewer sees it. PNGs only when DESIGN_SHOTS_DIR is set.
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, type Locator, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const OUT = process.env.DESIGN_SHOTS_DIR;
const Q = "Is the waitlist ready to open?";
const FLAGS = "flags=comments.ask_cards_v2";

// The viewer of a card, read from semantic attributes and tags: who is asked, who asked, my row's tag.
const nameOf = async (c: Locator): Promise<string> => {
  const headTag = (
    await c.locator("[data-signoff-head] [data-signoff-tag]").textContent()
  )?.trim();
  const split = headTag === "Split";
  const state = split ? "split" : "waiting";
  const asker =
    (await c.locator("[data-ask-head][data-ask-by-me]").count()) > 0;
  const youRow = c.locator("[data-signoff-row][data-signoff-me]");
  const pend =
    split &&
    (await c
      .locator("[data-signoff-row] [data-signoff-tag]", { hasText: "Waiting" })
      .count()) > 0
      ? "-pending"
      : "";
  if ((await youRow.count()) > 0) {
    const tag = (
      await youRow.locator("[data-signoff-tag]").textContent()
    )?.trim();
    const mine =
      tag === "✓ Ready" ? "signed" : tag === "Not yet" ? "notyet" : "waiting";
    return `signer-${mine}-${state}${asker ? "-asker" : ""}`;
  }
  return `${asker ? "asker" : "reader"}-${state}${pend}`;
};

test("viewer matrix shots", async ({ page }) => {
  test.setTimeout(240_000);
  const facts: string[] = [];
  for (const width of [1280, 720, 390]) {
    for (const theme of ["light", "dark"] as const) {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(`/a/${ID}?mock=deciders&signoff=viewers&${FLAGS}`);
      await page
        .getByRole("button", { name: /asks? for you$|comments/i })
        .first()
        .click();
      const cards = page
        .locator("[data-comment]")
        .filter({ has: page.locator("[data-signoff-head]") });
      await expect(cards.first()).toBeVisible();
      const n = await cards.count();
      facts.push(`${width}-${theme}: ${n} signoff cards`);
      for (let i = 0; i < n; i++) {
        const c = cards.nth(i);
        const txt = (await c.innerText()).replace(/\n+/g, " | ");
        const name = await nameOf(c);
        facts.push(`${width}-${theme} ${name}: ${txt}`);
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await c.screenshot({
            path: `${OUT}/product-${name}-${width}-${theme}.png`,
          });
        }
      }
    }
  }
  // Signed out: /me returns 401 so comments.ask_cards_v2 is false (legacy SignoffSummary, no controls).
  for (const width of [1280, 720, 390]) {
    for (const theme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(
        `/a/${ID}?mock=deciders&signoff=viewers&as=signed-out&${FLAGS}`,
      );
      await expect(page.getByText("Log in").first()).toBeVisible();
      await page
        .getByRole("button", { name: /asks? for you$|comments/i })
        .first()
        .click();
      const cards = page
        .locator("[data-comment]")
        .filter({ has: page.getByText(Q, { exact: true }) });
      await expect(cards.first()).toBeVisible();
      await expect(page.locator("[data-signoff-head]")).toHaveCount(0);
      await expect(page.locator("[data-signoff-row]")).toHaveCount(0);
      const count = await cards.count();
      expect(count).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < count; i++) {
        const c = cards.nth(i);
        await expect(c).toContainText(/· \d+ of 3 Ready/);
        await expect(c).not.toContainText("You ·");
        await expect(
          c.getByRole("button", { name: "Ready", exact: true }),
        ).toHaveCount(0);
        await expect(
          c.getByRole("button", { name: "Not yet", exact: true }),
        ).toHaveCount(0);
        await expect(
          c.getByRole("button", { name: "Close and ask one person" }),
        ).toHaveCount(0);
      }
    }
  }
  if (OUT) writeFileSync(`${OUT}/facts.txt`, facts.join("\n"));
  void Q;
});

// What each viewer can do: the people asked get Ready / Not yet; the asker gets the close link; a reader nothing.
test("viewer actions", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/${ID}?mock=deciders&signoff=viewers&${FLAGS}`);
  await page
    .getByRole("button", { name: /asks? for you$|comments/i })
    .first()
    .click();
  const cards = page
    .locator("[data-comment]")
    .filter({ has: page.locator("[data-signoff-head]") });
  await expect(cards.first()).toBeVisible();
  const by: Record<string, ReturnType<typeof cards.nth>> = {};
  for (let i = 0; i < (await cards.count()); i++)
    by[await nameOf(cards.nth(i))] = cards.nth(i);
  const acts: string[] = [];
  const disabled = await by["signer-signed-waiting"]
    .getByRole("button", { name: "Ready", exact: true })
    .isDisabled();
  acts.push(`signer-signed-waiting Ready disabled=${disabled}`);
  for (const [k, c] of Object.entries(by))
    acts.push(
      `${k}: ready=${await c.getByRole("button", { name: "Ready", exact: true }).count()} notyet=${await c.getByRole("button", { name: "Not yet", exact: true }).count()} close=${await c.getByRole("button", { name: "Close and ask one person" }).count()}`,
    );
  // Reader and asker (not asked) must have neither Ready nor Not yet.
  for (const k of [
    "reader-waiting",
    "reader-split",
    "asker-waiting",
    "asker-split",
  ]) {
    await expect(
      by[k].getByRole("button", { name: "Ready", exact: true }),
    ).toHaveCount(0);
    await expect(
      by[k].getByRole("button", { name: "Not yet", exact: true }),
    ).toHaveCount(0);
  }
  for (const k of [
    "reader-split",
    "reader-waiting",
    "asker-waiting",
    "signer-signed-split",
    "signer-notyet-split",
  ])
    await expect(
      by[k].getByRole("button", { name: "Close and ask one person" }),
    ).toHaveCount(0);
  await expect(
    by["asker-split"].getByRole("button", { name: "Close and ask one person" }),
  ).toHaveCount(1);
  // A signer: Not yet needs a reason; Ready completes the card.
  const wid = await by["signer-waiting-waiting"].getAttribute("data-comment");
  const w = page.locator(`[data-comment="${wid}"]`);
  await w.getByRole("button", { name: "Not yet", exact: true }).click();
  await expect(w.getByLabel("What needs to change?")).toBeVisible();
  if (OUT) writeFileSync(`${OUT}/actions.txt`, acts.join("\n"));
  await w.getByRole("button", { name: "Ready", exact: true }).click();
  await expect(w).toContainText("Everyone is Ready");
  if (OUT)
    await w.screenshot({
      path: `${OUT}/product-signer-allready-1280-light.png`,
    });
  writeFileSync(`${OUT ?? "/tmp"}/ready-text.txt`, await w.innerText());
});

// #3798 audit: the sign-off card as each viewer sees it. PNGs only when DESIGN_SHOTS_DIR is set.
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const OUT = process.env.DESIGN_SHOTS_DIR;
const Q = "Is the waitlist ready to open?";

// The viewer of a card, read from what it draws: who is asked, who asked, my row's tag.
const nameOf = (txt: string): string => {
  const split = txt.includes("| Split |");
  const state = split ? "split" : "waiting";
  const you = txt.match(/\(you\) \| (?:"[^"]*" \| )?(✓ Ready|Not yet|Waiting)/);
  const asker = txt.startsWith("AL |");
  const pend = split && txt.includes("Waiting") ? "-pending" : "";
  if (you) {
    const mine =
      you[1] === "✓ Ready"
        ? "signed"
        : you[1] === "Not yet"
          ? "notyet"
          : "waiting";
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
      await page.goto(`/a/${ID}?mock=deciders&signoff=viewers`);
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
        const name = nameOf(txt);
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
  // Signed out: the page chrome is the visitor's; the server sends the card the reader's data (no `me`, no canSignOff).
  for (const width of [1280, 720, 390]) {
    for (const theme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(`/a/${ID}?mock=deciders&signoff=viewers&as=signed-out`);
      await expect(page.getByText("Log in").first()).toBeVisible();
      await page
        .getByRole("button", { name: /asks? for you$|comments/i })
        .first()
        .click();
      const cards = page
        .locator("[data-comment]")
        .filter({ has: page.locator("[data-signoff-head]") });
      await expect(cards.first()).toBeVisible();
      for (let i = 0; i < (await cards.count()); i++) {
        const c = cards.nth(i);
        const txt = (await c.innerText()).replace(/\n+/g, " | ");
        const name = nameOf(txt);
        if (!name.startsWith("reader")) continue;
        facts.push(`${width}-${theme} signedout-${name}: ${txt}`);
        if (OUT)
          await c.screenshot({
            path: `${OUT}/product-signedout-${name.replace("reader-", "")}-${width}-${theme}.png`,
          });
      }
    }
  }
  if (OUT) writeFileSync(`${OUT}/facts.txt`, facts.join("\n"));
  void Q;
});

// What each viewer can do: the people asked get Ready / Not yet; the asker gets the close link; a reader nothing.
test("viewer actions", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/${ID}?mock=deciders&signoff=viewers`);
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
    by[nameOf((await cards.nth(i).innerText()).replace(/\n+/g, " | "))] =
      cards.nth(i);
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

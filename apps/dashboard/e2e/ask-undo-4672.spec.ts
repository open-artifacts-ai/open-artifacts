import { expect, type Locator, test } from "@playwright/test";

const hosted = process.env.HOSTED === "1" ? "&hosted=1" : "";

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Undo send and Unsend at ${width}px in ${theme}`, async ({ page }) => {
      test.setTimeout(90_000);
      const writes: string[] = [];
      page.on("request", (r) => {
        if (new URL(r.url()).pathname.endsWith("/answer"))
          writes.push(r.method());
      });
      await page.clock.install({ time: new Date("2026-12-13T10:00:00Z") });
      await page.setViewportSize({ width, height: 1200 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(
        `/a/Cd5fGhJkLm6nPqRs?mock=deciders&flags=asks.undo_send${hosted}`,
      );
      await page.getByRole("button", { name: /asks? for you$/ }).click();
      const card = page
        .locator("[data-ask]")
        .filter({ hasText: "Which hero image goes on the launch post?" });
      const button = (name: string) =>
        card.getByRole("button", { name, exact: true });
      const choice = card.locator('[data-option="b"]');
      await expect(choice).toBeVisible();
      await page.clock.pauseAt(new Date("2026-12-13T10:02:00Z"));
      await choice.click();
      await expect(card).toContainText("Sending in 5s");
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      const pending = card.locator(".snack");
      const timer = pending.getByRole("status");
      const clear = "rgba(0, 0, 0, 0)";
      await expect(pending).toHaveCSS("background-color", clear);
      await expect(pending).toHaveCSS("box-shadow", "none");
      await expect(timer).not.toHaveCSS("background-color", clear);
      await expect(button("Send now")).toHaveCSS("background-color", clear);
      await expect(button("Undo send")).not.toHaveCSS(
        "background-color",
        clear,
      );
      await expect(button("Undo send")).toBeFocused();
      const dial = timer.locator(".dial");
      await expect(dial).toHaveCSS("background-image", /conic-gradient.*100%/);
      const shot = async (state: string, target = card) => {
        const bar = target.locator(".snack");
        if (await bar.isVisible()) {
          expect(
            await bar.evaluate((el) => el.scrollWidth <= el.clientWidth),
          ).toBe(true);
        }
        if (process.env.DESIGN_SHOTS_DIR) {
          await page.mouse.move(0, 0);
          if (await bar.isVisible()) {
            await bar.screenshot({
              path: `${process.env.DESIGN_SHOTS_DIR}/bar-${width}-${theme}-${state}.png`,
              animations: "disabled",
            });
          }
          await target.screenshot({
            path: `${process.env.DESIGN_SHOTS_DIR}/app-${width}-${theme}-${state}.png`,
            animations: "disabled",
          });
        }
      };
      const checkActions = async (target: Locator, vote = false) => {
        const row = target.locator(".ask-undo-actions");
        const receipt = target
          .locator(
            vote ? "[data-ask-answer] > span" : "[data-ask-decided-foot]",
          )
          .first();
        const change = row.getByRole("button", { name: "Change", exact: true });
        await expect(change).toBeVisible();
        const bounds = await change.boundingBox();
        if (!bounds) throw Error("Missing Change link");
        const height = width === 390 ? 28 : 26;
        expect(bounds.height).toBeGreaterThanOrEqual(height);
        expect(bounds.height).toBeLessThanOrEqual(30);
        if (width === 390) {
          expect(
            await change.evaluate((el) => {
              const r = el.getBoundingClientRect();
              return [-7, 7].every(
                (dy) =>
                  document.elementFromPoint(
                    r.x + r.width / 2,
                    dy < 0 ? r.top + dy : r.bottom + dy,
                  ) === el,
              );
            }),
          ).toBe(true);
        }
        await expect(receipt).toBeVisible();
        const status = await receipt.boundingBox();
        expect(bounds.y).toBeGreaterThanOrEqual(
          (status?.y ?? 0) + (status?.height ?? 0),
        );
        await expect(row.getByText("·", { exact: true })).toHaveCount(
          vote ? 0 : 1,
        );
        if (vote) {
          expect(bounds.width).toBeGreaterThanOrEqual(60);
          return;
        }
        const add = row.getByRole("button", { name: "Add to your answer" });
        const box = await add.boundingBox();
        const dot = await row.getByText("·", { exact: true }).boundingBox();
        if (!dot || !box || !status) throw Error("Missing decided footer");
        expect(box.height).toBeGreaterThanOrEqual(height);
        expect(box.y).toBe(bounds.y);
        expect(bounds.x).toBe(status.x);
        expect(dot.x - bounds.x - bounds.width).toBe(8);
        expect(box.x - dot.x - dot.width).toBe(8);
        // The text is narrower than its centered hit area.
        expect(bounds.width).toBeLessThan(60);
        expect(
          await change.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return [-29, 29].every(
              (offset) =>
                document.elementFromPoint(
                  r.x + r.width / 2 + offset,
                  r.y + r.height / 2,
                ) === el,
            );
          }),
        ).toBe(true);
        const sent = target.locator(".snack.sent");
        if (await sent.isVisible()) {
          await expect(sent).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
          await expect(sent).toHaveCSS("box-shadow", "none");
          expect((await sent.getByRole("status").boundingBox())?.x).toBe(
            status.x,
          );
        }
      };
      await shot("pending");
      await page.clock.fastForward(4000);
      await expect(card).toContainText("Sending in 1s");
      await expect(dial).toHaveCSS("background-image", /conic-gradient.*20%/);
      await button("Undo send").click();
      await page.clock.fastForward(1100);
      expect(writes).toEqual([]);
      await expect(choice).toBeEnabled();
      await choice.click();
      await page.clock.resume();
      await button("Send now").click();
      await expect(button("Unsend")).toBeVisible();
      await expect(button("Add to your answer")).toBeVisible();
      await checkActions(card);
      await shot("sent");
      await button("Add to your answer").click();
      const editor = card.getByPlaceholder("Add context");
      await expect(editor).toBeFocused();
      await expect(button("Send")).toBeDisabled();
      await expect(card.locator("[data-ask-decided-foot]")).toBeVisible();
      await shot("editor");
      await editor.fill("Keep the caption");
      await expect(button("Send")).toBeEnabled();
      await button("Cancel").click();
      await expect(editor).toHaveCount(0);
      await button("Change").click();
      await card.locator('[data-option="a"]').click();
      await button("Undo send").click();
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      await expect(button("Change")).toBeFocused();
      expect(writes).toEqual(["POST"]);
      await button("Unsend").click();
      await expect(choice).toBeEnabled();
      await expect(card).toContainText("Answer unsent");
      expect(writes).toEqual(["POST", "DELETE"]);
      await choice.click();
      await page.clock.fastForward(5000);
      await expect(button("Unsend")).toBeVisible();
      await page.clock.fastForward(300000);
      await expect(card.locator(".snack")).toHaveCount(0);
      await expect(button("Change")).toBeVisible();
      await expect(button("Add to your answer")).toBeVisible();
      await checkActions(card);
      await shot("late");
      const links = card.locator("[data-ask-decided-links]");
      const dot = links.getByText("·", { exact: true });
      await links.evaluate((el) => {
        el.style.width = "215px";
      });
      await expect(dot).toBeHidden();
      await expect(links.locator(".ask-undo-actions")).toHaveCSS(
        "flex-direction",
        "column",
      );
      await links.evaluate((el) => {
        el.style.width = "216px";
      });
      await expect(dot).toBeVisible();
      await links.evaluate((el) => {
        el.style.removeProperty("width");
      });
      expect(writes).toEqual(["POST", "DELETE", "POST"]);

      const vote = page
        .locator("[data-ask]")
        .filter({ hasText: "Which pricing table goes on the landing page?" });
      await vote.locator('[data-option="b"]').click();
      await vote.getByRole("button", { name: "Send now" }).click();
      await expect(vote.getByRole("button", { name: "Unsend" })).toBeVisible();
      await checkActions(vote, true);
      await shot("vote", vote);
      await page.clock.fastForward(300000);
      await expect(vote.locator(".snack")).toHaveCount(0);
      await checkActions(vote, true);
      await shot("vote-late", vote);
    });
  }
}

test.describe("Touch countdown", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("Compact faces retain a 44px tap area without reaction overlap", async ({
    page,
  }) => {
    await page.clock.install({ time: new Date("2026-12-13T10:00:00Z") });
    await page.goto(
      `/a/Cd5fGhJkLm6nPqRs?mock=deciders&flags=asks.undo_send${hosted}`,
    );
    await page.getByRole("button", { name: /asks? for you$/ }).click();
    const card = page
      .locator("[data-ask]")
      .filter({ hasText: "Which hero image goes on the launch post?" });
    const choice = card.locator('[data-option="b"]');
    await expect(choice).toBeVisible();
    await page.clock.pauseAt(new Date("2026-12-13T10:02:00Z"));
    await choice.tap();
    const bar = card.locator(".snack");
    await expect(bar.getByRole("status")).toHaveText("Sending in 5s");
    await expect(bar.getByRole("status")).toHaveCSS("height", "28px");
    await expect(bar).toHaveCSS("height", "28px");
    await bar.hover();
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    for (const name of ["Send now", "Undo send"]) {
      const button = bar.getByRole("button", { name });
      await expect(button).toHaveCSS("height", "28px");
      expect(
        await button.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return [r.top - 7, r.bottom - 2, r.bottom + 7].every((y) =>
            el.contains(document.elementFromPoint(r.left + r.width / 2, y)),
          );
        }),
        name,
      ).toBe(true);
    }
  });
});

for (const shelf of [320, 360]) {
  test(`Compact countdown fits the ${shelf}px comments shelf`, async ({
    page,
  }) => {
    await page.addInitScript((width) => {
      if (window === window.top)
        localStorage.setItem("oa.comments.width", String(width));
    }, shelf);
    await page.clock.install({ time: new Date("2026-12-16T10:00:00Z") });
    await page.goto(
      `/a/Cd5fGhJkLm6nPqRs?mock=asks&panel=open&tab=comments&flags=viewer.top_nav_v2,asks.undo_send${hosted}`,
    );
    const panel = page.locator("[data-flat-shelf]");
    await expect(panel).toHaveCSS("width", `${shelf}px`);
    const choice = panel.locator('[data-option="wide"]');
    await expect(choice).toBeVisible();
    await page.clock.pauseAt(new Date("2026-12-16T10:02:00Z"));
    await choice.click();
    const bar = panel.locator(".snack");
    await expect(bar.locator(".dial")).toBeVisible();
    await expect(bar).toHaveCSS("height", "28px");
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    // Hover the comment and confirm quick reactions never intercept Undo send or
    // Send now at 90% button height.
    const commentKey = await bar
      .locator("xpath=ancestor::*[@data-comment][1]")
      .getAttribute("data-comment");
    if (!commentKey) throw new Error("Missing data-comment id");
    const stableComment = panel.locator(`[data-comment="${commentKey}"]`);
    await stableComment.hover();
    for (const label of ["Undo send", "Send now"]) {
      const btn = bar.getByRole("button", { name: label });
      await expect(btn).toBeVisible();
      const hitSelf = await btn.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height * 0.9;
        const hit = document.elementFromPoint(x, y);
        return hit === el || el.contains(hit);
      });
      expect(hitSelf, `${label} intercepted on hover at ${shelf}px`).toBe(true);
    }
    // After sending (during the 5-minute post-send Unsend window), Quick
    // reactions AND post-send footer buttons must stay hit-testable on hover.
    await page.clock.resume();
    await bar.getByRole("button", { name: "Send now" }).click();
    const sent = panel.locator(".snack.sent");
    await expect(sent).toBeVisible();
    await stableComment.hover();
    const quickReact = stableComment.locator(
      'button[data-reaction-quick="👍"]',
    );
    await expect(quickReact).toBeVisible();
    await expect(stableComment.locator("[data-reaction-bar]")).not.toHaveCSS(
      "visibility",
      "hidden",
    );
    await expect
      .poll(() =>
        quickReact.evaluate((el) => {
          if (getComputedStyle(el).opacity === "0") return false;
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(
            r.left + r.width / 2,
            r.top + r.height / 2,
          );
          return hit === el || el.contains(hit);
        }),
      )
      .toBe(true);
    for (const label of ["Unsend", "Add to your answer"]) {
      const target = stableComment.getByRole("button", { name: label });
      if ((await target.count()) === 0) continue;
      const ok = await target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(
          r.left + r.width / 2,
          r.top + r.height * 0.9,
        );
        return hit === el || el.contains(hit);
      });
      expect(ok, `${label} intercepted post-send at ${shelf}px`).toBe(true);
    }
    // After Unsend, Quick reactions must still be hit-testable on hover.
    await sent.getByRole("button", { name: "Unsend" }).click();
    await expect(sent).toHaveCount(0);
    await stableComment.hover();
    await expect
      .poll(() =>
        quickReact.evaluate((el) => {
          if (getComputedStyle(el).opacity === "0") return false;
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(
            r.left + r.width / 2,
            r.top + r.height / 2,
          );
          return hit === el || el.contains(hit);
        }),
      )
      .toBe(true);
  });
}

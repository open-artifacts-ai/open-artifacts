import { expect, type Page, test } from "@playwright/test";

// #3831: the mock's strip "Comments · Chat with <agent>" (Q4s step 2; "Chat"
// on a phone, TUC) in the title bar and on the panel tab. The agent is named
// only while it answers. Shots go to CHAT_SHOTS_DIR when it is set (CI sets none).
const PAGE = "/a/Cd5fGhJkLm6nPqRs?mock=bus";
const shotsDir = process.env.CHAT_SHOTS_DIR;

const pick = async (page: Page, agent: RegExp) => {
  await page.getByRole("button", { name: "Pick an agent" }).click();
  const select = page.getByLabel("Who answers this page?");
  const label = await select
    .locator("option")
    .filter({ hasText: agent })
    .first()
    .textContent();
  await select.selectOption({ label: label ?? "" });
  await page.getByRole("button", { name: "Save agent" }).click();
};

for (const scheme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`chat label at ${width}px ${scheme}: named while answering, one click from the title bar`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 844 });
      await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
      await page.goto(PAGE);
      const strip = page.locator("[data-chat-bar]");
      const phone = width === 390;
      // No agent yet: nobody is named.
      await expect(strip).toHaveText("Chat");
      if (shotsDir)
        await page.screenshot({
          path: `${shotsDir}/titlebar-${width}-${scheme}-none.png`,
        });

      // One click from the title bar opens the panel on Chat.
      await strip.click();
      await expect(
        page.getByRole("textbox", { name: "Message" }),
      ).toBeVisible();
      await expect(
        page.getByRole("tab", { name: "Chat", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await expect(strip).toHaveAttribute("aria-expanded", "true");
      await expect(strip.locator("b")).toHaveText("Chat");

      // A role nobody holds is not named.
      await pick(page, /^reviewer/);
      await expect(strip).toHaveText("Chat");
      await expect(
        page.getByRole("tab", { name: "Chat", exact: true }),
      ).toBeVisible();

      // An agent that is live answers: named on desktop, "Chat" on a phone.
      await pick(page, /^manager/);
      await expect(page.getByText("No agent is answering.")).toHaveCount(0);
      const live = phone ? "Chat" : "Chat with manager";
      await expect(
        page.getByRole("tab", { name: live, exact: true }),
      ).toBeVisible();
      await expect(strip).toHaveText(live);
      if (shotsDir)
        await page.screenshot({
          path: `${shotsDir}/panel-${width}-${scheme}-live.png`,
        });

      // Toggling from the bar closes the panel again; the bar keeps the name.
      await strip.click();
      await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(
        0,
      );
      await expect(strip).toHaveText(live);
      if (shotsDir)
        await page.screenshot({
          path: `${shotsDir}/titlebar-${width}-${scheme}-live.png`,
        });
    });
  }
}

for (const width of [1280, 390]) {
  test(`a long agent name ends in an ellipsis and keeps its full name in the title at ${width}px`, async ({
    page,
  }) => {
    const long = "platform-backend-release-reviewer-lead";
    await page.setViewportSize({ width, height: 844 });
    await page.goto(PAGE);
    // The mock worker is ready once the bar has drawn.
    await expect(page.locator("[data-chat-bar]")).toBeVisible();
    // The mock bus accepts any role name; hand it to a live agent.
    await page.evaluate(async (name) => {
      const res = await fetch("/api/v1/bus/roles", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          namespace: "github.com/open-artifacts-ai/open-artifacts",
          name,
          agentId: "BaA1nPqRsTu4vWxY",
        }),
      });
      if (!res.ok) throw new Error(`role put ${res.status}`);
    }, long);
    const bar = page.locator("[data-chat-bar]");
    await bar.click();
    await pick(page, new RegExp(`^${long}`));
    const full = `Chat with ${long}`;
    // The phone says only "Chat" (TUC); the long name is a desktop concern.
    const wide = width === 1280;
    if (wide) {
      const tab = page.getByRole("tab", { name: full });
      const tabLabel = tab.locator("span[title]").first();
      await expect(tabLabel).toHaveAttribute("title", full);
      await expect(bar).toHaveAttribute("title", full);
      for (const el of [bar.locator("span.truncate"), tabLabel]) {
        const cut = await el.evaluate((n) => ({
          overflow: getComputedStyle(n).textOverflow,
          wider: n.scrollWidth > n.clientWidth,
        }));
        expect(cut).toEqual({ overflow: "ellipsis", wider: true });
      }
    } else {
      await expect(bar).toHaveText("Chat");
    }
    // Two buttons never push the bar past the viewport.
    const fits = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(fits).toBe(true);
  });
}

test("the Comments button keeps its name and behavior beside the Chat button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(PAGE);
  const comments = page.getByRole("button", { name: /^Comments/ }).first();
  await comments.click();
  await expect(comments).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("tab", { name: "Comments", exact: false }).first(),
  ).toHaveAttribute("aria-selected", "true");
  await comments.click();
  await expect(comments).toHaveAttribute("aria-expanded", "false");
});

for (const width of [1280, 390]) {
  test(`the Chat label sits in the title bar without the mock strip's divider or extra height at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(PAGE);
    const strip = page.locator("[data-chat-strip]");
    await expect(strip).toBeVisible();
    const border = await strip.evaluate(
      (n) => getComputedStyle(n).borderBottomWidth,
    );
    expect(border).toBe("0px");
    const comments = page.getByRole("button", { name: /^Comments/ }).first();
    const [s, c] = await Promise.all([
      strip.boundingBox(),
      comments.boundingBox(),
    ]);
    expect(s).not.toBeNull();
    expect(c).not.toBeNull();
    expect(s?.height ?? 99).toBeLessThanOrEqual(c?.height ?? 0);
  });
}

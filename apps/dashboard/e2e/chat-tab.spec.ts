import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const axeScript = createRequire(import.meta.url).resolve(
  "axe-core/axe.min.js",
  {
    paths: [new URL("../../../packages/ui", import.meta.url).pathname],
  },
);

for (const width of [1280, 390]) {
  test(`chat at ${width}px: pick an answering role and send`, async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width, height: 844 });
    await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
    await page
      .getByRole("button", { name: /^Comments/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    await expect(page.getByText("No agent is answering.")).toBeVisible();
    await page.getByRole("button", { name: "Pick an agent" }).click();
    await page.getByLabel("Who answers this page?").selectOption({
      label: "manager (github.com/open-artifacts-ai/open-artifacts)",
    });
    await page.getByRole("button", { name: "Save agent" }).click();
    await expect(page.getByText("No agent is answering.")).toHaveCount(0);
    const input = page.getByRole("textbox", { name: "Message" });
    // #3832: the one-line bar, named for the agent, with its Send in view.
    await expect(input).toHaveAttribute("placeholder", /^Message .+…$/);
    await expect(page.getByRole("button", { name: "Take photo" })).toHaveCount(
      0,
    );
    await expect(page.getByRole("button", { name: "Attach" })).toHaveCount(0);
    const inView = async (
      name: string | RegExp,
      role: "button" | "textbox",
    ) => {
      const box = await page.getByRole(role, { name }).boundingBox();
      expect(box).not.toBeNull();
      expect(box?.y).toBeGreaterThanOrEqual(0);
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(844);
    };
    await inView("Message", "textbox");
    await inView("Send", "button");
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
    // Shift+Enter is a newline, not a send.
    await input.fill("first");
    await input.press("Shift+Enter");
    await input.pressSequentially("second");
    await expect(input).toHaveValue("first\nsecond");
    await input.fill("Are you there?");
    await input.press("Enter");
    await expect(
      page.getByText("Are you there?", { exact: true }),
    ).toBeVisible();
    // A write outside the composer does not invalidate its cache: the visible
    // panel receives it on its next poll.
    await page.evaluate(async () => {
      const response = await fetch("/api/v1/artifacts/Cd5fGhJkLm6nPqRs/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OA-Request": "1" },
        body: JSON.stringify({ text: "From another window" }),
      });
      if (!response.ok)
        throw new Error(`Chat POST returned ${response.status}`);
    });
    await page.clock.fastForward(5000);
    await expect(
      page.getByText("From another window", { exact: true }),
    ).toBeVisible();
    const camera = page.locator('#oa-panel-chat input[capture="environment"]');
    await expect(camera).toHaveAttribute("accept", "image/*");
    const upload = page.waitForRequest(
      (req) =>
        req.method() === "PUT" && req.url().includes("/__mock-chat-upload/"),
    );
    const picker =
      width === 390
        ? camera
        : page.locator("#oa-panel-chat [data-attach-input]");
    await inView("Send", "button");
    await picker.setInputFiles(
      fileURLToPath(new URL("./fixtures/chat-photo.heic", import.meta.url)),
    );
    expect((await upload).headers()["content-type"]).toBe("image/jpeg");
    await inView("Send", "button");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const photo = page.getByRole("log").getByRole("img", { name: "Photo 1" });
    await expect(photo).toBeVisible();
    await expect
      .poll(() =>
        photo.evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    await page.addScriptTag({ path: axeScript });
    const violations = await page.evaluate(async () => {
      // @ts-expect-error injected by addScriptTag
      const result = await axe.run("#oa-panel-chat", {
        resultTypes: ["violations"],
      });
      return result.violations.map((v: { id: string }) => v.id);
    });
    expect(violations).toEqual([]);
    const screenshot = testInfo.outputPath("chat.png");
    await page.screenshot({ path: screenshot });
    await testInfo.attach("chat", {
      path: screenshot,
      contentType: "image/png",
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

// #3832 review + #3438/#3448: TUC renders the empty Send tile at full opacity
// (disabled, not dimmed). On desktop (1280px), the field keeps the mock's
// 13.5px type with a 20.925px line (13.5px x body line-height 1.55); on phone
// (390px), it floors at 16px (24.8px line) so iOS Safari never auto-zooms.
for (const scheme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`chat bar at ${width}px, ${scheme}: empty Send is disabled at full opacity, field type matches viewport rules`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 844 });
      await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      await page.getByRole("tab", { name: "Chat", exact: true }).click();
      await page.getByRole("button", { name: "Pick an agent" }).click();
      await page.getByLabel("Who answers this page?").selectOption({
        label: "manager (github.com/open-artifacts-ai/open-artifacts)",
      });
      await page.getByRole("button", { name: "Save agent" }).click();
      const send = page.getByRole("button", { name: "Send", exact: true });
      await expect(send).toBeDisabled();
      expect(await send.evaluate((el) => getComputedStyle(el).opacity)).toBe(
        "1",
      );
      const field = page.getByRole("textbox", { name: "Message" });
      const type = await field.evaluate((el) => {
        const s = getComputedStyle(el);
        return { size: s.fontSize, line: s.lineHeight };
      });
      expect(type).toEqual(
        width === 390
          ? { size: "16px", line: "24.8px" }
          : { size: "13.5px", line: "20.925px" },
      );
    });
  }
}

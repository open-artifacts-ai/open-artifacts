// #3821: a new page version must not throw the open Chat tab back to Comments
// or lose the words typed in it. The agent that publishes and then replies is
// the case that matters: the reply has to land in the Chat the person has open.
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { DEBOUNCE_MS } from "../src/viewer/useLiveVersions";

const LANDING = "Cd5fGhJkLm6nPqRs"; // owned, private, v2 current

const ARTIFACT = `<!doctype html><script>
  const nonce = new URLSearchParams(location.hash.slice(1)).get("oa");
  parent.postMessage({ oa: 1, type: "hello", protocol: 1, kind: "html", nonce }, "*");
</script><h1>Q3 pipeline</h1>`;

test.beforeEach(async ({ context }) => {
  await context.route("https://content.example.com/**", (r) =>
    r.fulfill({ contentType: "text/html", body: ARTIFACT }),
  );
});

const publish = (page: Page) =>
  page.evaluate(async (id) => {
    const r = await fetch(`/api/v1/artifacts/${id}/versions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, format: "html", content: "<p>next</p>" }),
    });
    return ((await r.json()) as { version: number }).version;
  }, LANDING);

/** The page's agent calling post_chat (mock only). */
const agentSays = (page: Page, text: string) =>
  page.evaluate(
    async ([id, text]) => {
      const r = await fetch(`/api/v1/artifacts/${id}/chat/__mock-agent`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-OA-Request": "1" },
        body: JSON.stringify({ text }),
      });
      if (!r.ok) throw new Error(`mock agent returned ${r.status}`);
    },
    [LANDING, text],
  );

const shot = async (page: Page, name: string) => {
  const body = await page.screenshot({ animations: "disabled" });
  await test.info().attach(name, { body, contentType: "image/png" });
  if (process.env.CHAT_SHOTS_DIR)
    writeFileSync(`${process.env.CHAT_SHOTS_DIR}/${name}.png`, body);
};

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Chat stays open with its unsent words across a new version (${width}, ${theme})`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 844 });
      await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
      await page.goto(`/a/${LANDING}?mock=bus`);
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      const chatTab = page.getByRole("tab", { name: "Chat", exact: true });
      await chatTab.click();
      await expect(chatTab).toHaveAttribute("aria-selected", "true");
      const box = page.getByRole("textbox", { name: "Message" });
      await box.fill("Make the headline shorter");
      await shot(page, `before-${width}-${theme}`);

      const v = await publish(page);
      await page.clock.fastForward(DEBOUNCE_MS + 500);
      // The new version is in: it swaps in at once (side panel) or waits on
      // "View" in the title bar (a phone's open sheet counts as in use).
      const view = page.getByRole("button", { name: `View version ${v}` });
      if (width < 600) {
        await page.keyboard.press("Escape");
        await view.click();
        await page
          .getByRole("button", { name: /^Comments/ })
          .first()
          .click();
      } else if (await view.isVisible()) await view.click();
      await expect(page.locator("iframe.oa-vframe")).toHaveCount(1);
      await expect(
        page.locator(".oa-vlayer iframe.oa-vframe").first(),
      ).toBeVisible();

      await expect(chatTab).toHaveAttribute("aria-selected", "true");
      await expect(box).toHaveValue("Make the headline shorter");
      await shot(page, `after-${width}-${theme}`);

      // The agent's reply (it published, then called post_chat) shows live.
      await agentSays(page, "Done: the headline is shorter.");
      await page.clock.fastForward(5000);
      await expect(
        page
          .getByRole("log")
          .getByText("Done: the headline is shorter.", { exact: true }),
      ).toBeVisible();
      await expect(chatTab).toHaveAttribute("aria-selected", "true");
    });
  }
}

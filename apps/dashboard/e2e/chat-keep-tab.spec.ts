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

// A send still in flight when the version swaps must clear only the draft it
// sent: words typed in the new version's Chat survive, even the same words.
const swapWhileSending = async (page: Page, outcome: "ok" | "fail" = "ok") => {
  await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
  await page.goto(`/a/${LANDING}?mock=bus`);
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("message already sent");
  // Hold the send's response until the test releases it. The mock API runs
  // inside the page, so the hold wraps the page's own fetch.
  await page.evaluate((failing) => {
    const w = window as unknown as {
      __chatHeld?: boolean;
      __chatRelease?: () => void;
      __chatPosts?: number;
    };
    w.__chatPosts = 0;
    let first = true;
    const real = window.fetch.bind(window);
    const gate = new Promise<void>((r) => {
      w.__chatRelease = r;
    });
    window.fetch = async (input, init) => {
      const req = new Request(input, init);
      const isSend = req.method === "POST" && /\/chat$/.test(req.url);
      if (isSend) w.__chatPosts = (w.__chatPosts ?? 0) + 1;
      // Only the first send is held; a retry goes straight through.
      if (isSend && first) {
        first = false;
        w.__chatHeld = true;
        if (failing) {
          await gate;
          return new Response(JSON.stringify({ error: "boom" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        const response = await real(req);
        await gate;
        return response;
      }
      return real(req);
    };
  }, outcome === "fail");
  await box.press("Enter");
  await page.waitForFunction(
    () => (window as unknown as { __chatHeld?: boolean }).__chatHeld === true,
  );
  const v = await publish(page);
  await page.clock.fastForward(DEBOUNCE_MS + 500);
  const view = page.getByRole("button", { name: `View version ${v}` });
  if (await view.isVisible()) await view.click();
  await expect(page.locator("iframe.oa-vframe")).toHaveCount(1);
  await expect(
    page.locator(".oa-vlayer iframe.oa-vframe").first(),
  ).toBeVisible();
  // The new panel is up: its textarea is not locked by the old panel's pending send.
  await expect(box).toBeEnabled();
  const release = () =>
    page.evaluate(() =>
      (window as unknown as { __chatRelease: () => void }).__chatRelease(),
    );
  return { box, release };
};

const posts = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __chatPosts: number }).__chatPosts,
  );

const sentLog = (page: Page) =>
  page.getByRole("log").getByText("message already sent", { exact: true });

for (const draft of ["new unsent draft", "message already sent"]) {
  test(`An earlier send keeps the new draft "${draft}" after a version swap`, async ({
    page,
  }) => {
    const { box, release } = await swapWhileSending(page);
    // The box still holds the sent words until the send lands: erase, then retype.
    await box.fill("");
    await box.fill(draft);
    await release();
    await page.clock.fastForward(5000);
    await expect(sentLog(page)).toBeVisible();
    await expect(box).toHaveValue(draft);
  });
}

test("A send that finishes after a version swap still clears an untouched box", async ({
  page,
}) => {
  const { box, release } = await swapWhileSending(page);
  await release();
  await page.clock.fastForward(5000);
  await expect(sentLog(page)).toBeVisible();
  await expect(box).toHaveValue("");
});

test("The same in-flight draft cannot be sent again after a version swap", async ({
  page,
}) => {
  const { box, release } = await swapWhileSending(page);
  await expect(box).toHaveValue("message already sent");
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await box.press("Enter");
  await send.click({ force: true });
  expect(await posts(page)).toBe(1);
  await release();
  await page.clock.fastForward(5000);
  await expect(sentLog(page)).toHaveCount(1);
  await expect(box).toHaveValue("");
  expect(await posts(page)).toBe(1);
});

test("A send that fails after a version swap can be retried once", async ({
  page,
}) => {
  const { box, release } = await swapWhileSending(page, "fail");
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await release();
  await expect(send).toBeEnabled();
  await expect(box).toHaveValue("message already sent");
  await send.click();
  await page.clock.fastForward(5000);
  await expect(sentLog(page)).toHaveCount(1);
  expect(await posts(page)).toBe(2);
});

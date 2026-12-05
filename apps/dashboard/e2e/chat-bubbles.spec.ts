// #3830: chat messages are the mock's bubbles. The viewer's own are right-aligned
// ".b.me" labelled "You" (never their email); the agent's are left ".b.ag" with its
// name; other members and the page keep their earlier rendering. Shots go to CHAT_SHOTS_DIR only when it is set; assertions always run.
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const OUT = process.env.CHAT_SHOTS_DIR;
const ID = "Cd5fGhJkLm6nPqRs";

for (const scheme of ["light", "dark"] as const)
  for (const width of [1280, 390]) {
    test(`chat bubbles at ${width}px, ${scheme}: own "You" on the right, agent on the left`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 844 });
      await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
      // Others' messages, added to the mock's own list (the mock API answers
      // inside the page, so wrap its fetch).
      await page.addInitScript((id) => {
        const real = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : "GET")
          ).toUpperCase();
          const res = await real(input, init);
          if (method !== "GET" || !url.endsWith(`/artifacts/${id}/chat`))
            return res;
          const data = await res.json();
          const base = {
            inReplyTo: null,
            done: true,
            suggestedByPage: false,
          };
          data.messages.push(
            {
              ...base,
              id: "m-agent",
              author: { kind: "agent", id: "a1", name: "Nutrition Coach" },
              text: "Logged: about 620 kcal.",
              createdAt: "2026-12-03T12:00:01Z",
            },
            {
              ...base,
              id: "m-page",
              author: { kind: "page", id: null, name: "page" },
              text: "Snap your next meal.",
              createdAt: "2026-12-03T12:00:02Z",
            },
            {
              ...base,
              id: "m-other",
              author: { kind: "user", id: "someone-else", name: "Sam Rivera" },
              text: "Looks good to me",
              createdAt: "2026-12-03T12:00:03Z",
            },
          );
          return new Response(JSON.stringify(data), {
            status: res.status,
            headers: res.headers,
          });
        };
      }, ID);
      await page.goto(`/a/${ID}?mock=bus`);
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      await page.getByRole("tab", { name: "Chat", exact: true }).click();
      const input = page.getByRole("textbox", { name: "Message" });
      // The mock API is up once the tab is.
      const me = await page.evaluate(
        async () =>
          (await (await fetch("/api/v1/me")).json()) as {
            user: { id: string; email: string };
          },
      );
      await input.fill("dinner");
      const camera = page.locator(
        '#oa-panel-chat input[capture="environment"]',
      );
      const picker =
        width === 390
          ? camera
          : page.locator("#oa-panel-chat [data-attach-input]");
      await picker.setInputFiles(
        fileURLToPath(new URL("./fixtures/chat-photo.heic", import.meta.url)),
      );
      const send = page.getByRole("button", { name: "Send", exact: true });
      await expect(send).toBeEnabled({ timeout: 30_000 });
      await send.click();

      const log = page.getByRole("log", { name: "Messages" });
      const mine = log.locator(".b.me", { hasText: "dinner" });
      await expect(mine).toBeVisible();
      await expect(mine.locator("small").first()).toHaveText("You");
      await expect(mine.locator("a.pic")).toHaveCSS("width", "170px");
      await expect(mine.locator("a.pic img")).toBeVisible();
      const agent = log.locator(".b.ag", { hasText: "Logged: about 620" });
      await expect(agent.locator("small").first()).toHaveText(
        "Nutrition Coach",
      );
      // The mock draws no other member or page message: they keep today's
      // rendering (article, strong author), with no bubble class.
      const other = log.locator("article", { hasText: "Looks good" });
      await expect(other.locator("strong")).toHaveText("Sam Rivera");
      await expect(other).not.toHaveClass(/\bb\b/);
      const pageMsg = log.locator("article", { hasText: "Snap your next" });
      await expect(pageMsg.locator("strong")).toHaveText(/^Page, for /);
      await expect(pageMsg).not.toHaveClass(/\bb\b/);
      await expect(log.locator(".b")).toHaveCount(2);
      // Never the person's email.
      await expect(log).not.toContainText(me.user.email);
      // Sides: own bubble ends at the right edge of the log, the agent's starts at the left.
      const logBox = await log.boundingBox();
      const meBox = await mine.boundingBox();
      const agBox = await agent.boundingBox();
      if (!logBox || !meBox || !agBox) throw new Error("no boxes");
      expect(meBox.x).toBeGreaterThan(agBox.x);
      expect(logBox.x + logBox.width - (meBox.x + meBox.width)).toBeLessThan(
        16,
      );
      expect(agBox.x - logBox.x).toBeLessThan(16);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await page.screenshot({
          path: `${OUT}/product-${width}-${scheme}.png`,
        });
      }
    });
  }

// #3830 round 2: a member who is not the page owner keeps the plain rendering,
// even viewing their own message. The shared draft is owned by someone else
// and the mock viewer is its editor.
test("a non-owner editor's own message on the shared draft is plain, no bubble", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto("/a/JkBnPqRsTu5vWxYz?mock=bus");
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  await page.getByRole("textbox", { name: "Message" }).fill("dinner");
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeEnabled();
  await send.click();
  const log = page.getByRole("log", { name: "Messages" });
  const mine = log.locator("article", { hasText: "dinner" });
  await expect(mine).toBeVisible();
  await expect(mine).not.toHaveClass(/\bb\b/);
  await expect(log.locator(".b")).toHaveCount(0);
  await expect(log.locator(".b.me")).toHaveCount(0);
  await expect(log).not.toContainText("You");
});

// #3910: an install with page chat off (?mock=chat-off): no Chat tab, no Chat
// button and no chat panel for an owner, a member or a guest; comments still work.
import { expect, test } from "@playwright/test";

const LANDING = "Cd5fGhJkLm6nPqRs";

// The signed-out mock must be the first `mock` value (it reads only the first).
const viewers = [
  { name: "owner", query: "?mock=chat-off" },
  { name: "member", query: "?mock=chat-off&role=member" },
  { name: "guest", query: "?mock=chat-off&role=guest" },
  { name: "signed out", query: "?mock=signed-out&mock=chat-off" },
] as const;

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    for (const viewer of viewers) {
      test(`${theme} ${width}px: ${viewer.name} sees no chat, comments still open`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 844 });
        const chatCalls: string[] = [];
        page.on("request", (r) => {
          if (/\/api\/v1\/artifacts\/[^/]+\/chat/.test(r.url()))
            chatCalls.push(r.url());
        });
        await page.goto(`/a/${LANDING}${viewer.query}`);
        // The entry reads as it does without chat: Comments, never Chat.
        const entry = page.getByRole("button", { name: /^Comments/ }).first();
        await expect(entry).toBeVisible();
        await expect(page.getByRole("button", { name: /Chat/ })).toHaveCount(0);
        await entry.click();
        await expect(page.getByRole("tab", { name: /^Chat/ })).toHaveCount(0);
        await expect(page.locator("#oa-panel-chat")).toHaveCount(0);
        await expect(
          page.getByRole("textbox", { name: "Message" }),
        ).toHaveCount(0);
        // The comments panel is up.
        await expect(page.locator("#oa-panel-comments")).toBeVisible();
        expect(chatCalls).toEqual([]);
      });
    }
  }
}

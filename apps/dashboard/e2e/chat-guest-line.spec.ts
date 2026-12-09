// #3826: a guest and a signed-out visitor read the chat and are told why there
// is no box. Shots only when CHAT_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const OUT = process.env.CHAT_SHOTS_DIR;
const LANDING = "Cd5fGhJkLm6nPqRs";

async function openChat(page: Page, query: string) {
  await page.goto(`/a/${LANDING}${query}`);
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("tab", { name: /^Chat( with .+)?$/ }).click();
}

const cases = [
  {
    name: "guest",
    query: "?mock=chat-seeded&role=guest",
    line: "Guests can read this chat but can't write in it.",
  },
  {
    name: "signed-out",
    query: "?mock=signed-out",
    line: "Sign in to write in this chat.",
  },
] as const;

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    for (const c of cases) {
      test(`${theme} ${width}px: ${c.name} reads the chat, no box, and the line`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 844 });
        await openChat(page, c.query);
        await expect(page.locator("#oa-panel-chat .sys").first()).toHaveText(
          c.line,
        );
        await expect(
          page.getByRole("textbox", { name: "Message" }),
        ).toHaveCount(0);
        if (c.name === "signed-out") {
          const link = page.getByRole("link", { name: "Sign in", exact: true });
          await expect(link).toHaveAttribute("href", /^\/sign-in\?next=/);
        }
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await page
            .locator("#oa-panel-chat")
            .screenshot({ path: `${OUT}/${c.name}-${theme}-${width}.png` });
        }
      });
    }
  }
}

test("signed out, with the page's agent named, the line names it", async ({
  page,
}) => {
  await openChat(page, "?mock=signed-out&mock=chat-seeded");
  await expect(page.locator("#oa-panel-chat .sys").first()).toHaveText(
    "Sign in to write to Onboarding Coach.",
  );
});

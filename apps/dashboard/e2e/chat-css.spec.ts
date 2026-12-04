import { expect, test } from "@playwright/test";

const tokens = {
  light: {
    "--oa-chat-bg": "#fbfaf7",
    "--oa-chat-fg": "#1d1c1a",
    "--oa-chat-mut": "#6b675f",
    "--oa-chat-card": "#fff",
    "--oa-chat-line": "#e6e2d9",
    "--oa-chat-acc": "#2f5bd3",
    "--oa-chat-grn": "#1d7a46",
    "--oa-chat-amb": "#8a5a00",
    "--oa-chat-ambs": "#fdf3dc",
    "--oa-chat-bub": "#eef2fc",
    "--oa-chat-me": "#e8f4ec",
    "--oa-chat-sys": "#f3f1ec",
  },
  dark: {
    "--oa-chat-bg": "#161614",
    "--oa-chat-fg": "#ecebe6",
    "--oa-chat-mut": "#a29e94",
    "--oa-chat-card": "#1f1f1c",
    "--oa-chat-line": "#34332e",
    "--oa-chat-acc": "#86a6ff",
    "--oa-chat-grn": "#6fd49a",
    "--oa-chat-amb": "#f0c674",
    "--oa-chat-ambs": "#3a3020",
    "--oa-chat-bub": "#1e2740",
    "--oa-chat-me": "#17301f",
    "--oa-chat-sys": "#26251f",
  },
} as const;

for (const scheme of ["light", "dark"] as const) {
  test(`chat.css is loaded with the mock tokens (${scheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
    await page
      .getByRole("button", { name: /^Comments/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    const panel = page.locator("#oa-panel-chat");
    await expect(panel).toHaveClass(/\boa-chat\b/);
    const got = await page.evaluate((names) => {
      const s = getComputedStyle(document.documentElement);
      return Object.fromEntries(
        names.map((n) => [n, s.getPropertyValue(n).trim().toLowerCase()]),
      );
    }, Object.keys(tokens[scheme]));
    expect(got).toEqual(tokens[scheme]);
  });
}

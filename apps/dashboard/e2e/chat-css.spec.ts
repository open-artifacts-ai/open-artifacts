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

    // The rendered rules, not just the tokens: TUC's .top strip and bubbles.
    const rgb = (hex: string) => {
      const h =
        hex.length === 4
          ? hex
              .slice(1)
              .split("")
              .map((c) => c + c)
              .join("")
          : hex.slice(1);
      const [r, g, b] = [0, 2, 4].map((i) =>
        Number.parseInt(h.slice(i, i + 2), 16),
      );
      return `rgb(${r}, ${g}, ${b})`;
    };
    const rules = await page.evaluate(() => {
      const panel = document.querySelector("#oa-panel-chat");
      const bar = document.createElement("div");
      bar.className = "oa-chat-bar";
      bar.innerHTML = "<span>Fuel</span><span>Comments · <b>Chat</b></span>";
      document.body.append(bar);
      const me = document.createElement("div");
      me.className = "b me";
      me.innerHTML = "<small>You</small>hi";
      panel?.append(me);
      const s = getComputedStyle(bar);
      const m = getComputedStyle(me);
      const out = {
        barFont: s.fontSize,
        barPadding: s.padding,
        barBorder: `${s.borderBottomWidth} ${s.borderBottomStyle} ${s.borderBottomColor}`,
        barWeight: s.fontWeight,
        boldColor: getComputedStyle(bar.querySelector("b") as Element).color,
        meBackground: m.backgroundColor,
        meRadius: m.borderRadius,
        mePadding: m.padding,
      };
      bar.remove();
      me.remove();
      return out;
    });
    expect(rules).toEqual({
      barFont: "12.5px",
      barPadding: "8px 12px",
      barBorder: `1px solid ${rgb(tokens[scheme]["--oa-chat-line"])}`,
      barWeight: "600",
      boldColor: rgb(tokens[scheme]["--oa-chat-fg"]),
      meBackground: rgb(tokens[scheme]["--oa-chat-me"]),
      meRadius: "12px",
      mePadding: "7px 10px",
    });
  });
}

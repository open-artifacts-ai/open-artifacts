// #5215: TopNavV2 current version chip (vN) — Design of Record pick `build_in_actions`.
// Verifies latest, older explicit version, Version History click-through, live
// publish auto-reload ("Updated to vN" -> settles to "vN"), and long title
// truncation across desktop + 390px, light + dark, hosted + self-hosted.
// Zero sleeps: deterministic Playwright locators & auto-retrying assertions only.
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { DEBOUNCE_MS } from "../src/viewer/useLiveVersions";

const LANDING = "Cd5fGhJkLm6nPqRs"; // owned, private, v2 current
const LIVE_MS = DEBOUNCE_MS + 3_000;

const ARTIFACT = `<!doctype html><style>body{font:16px system-ui;margin:24px}</style>
<script>
  const nonce = new URLSearchParams(location.hash.slice(1)).get("oa");
  addEventListener("message", (e) => {
    if (e.data && e.data.type === "welcome")
      document.documentElement.dataset.oaReady = "1";
  });
  parent.postMessage({ oa: 1, type: "hello", protocol: 1, kind: "html", nonce }, "*");
</script><h1>January 2027 Launch Plan</h1><p>Live viewer content.</p>`;

const publish = (page: Page, id = LANDING) =>
  page.evaluate(async (id) => {
    const r = await fetch(`/api/v1/artifacts/${id}/versions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, format: "html", content: "<p>next</p>" }),
    });
    return ((await r.json()) as { version: number }).version;
  }, id);

const loaded = async (page: Page) => {
  await expect(page.locator(".oa-vlayer iframe.oa-vframe")).toHaveCount(1);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            __oaEvents: { connections(id: string): number };
          }
        ).__oaEvents.connections(location.pathname.split("/")[2] ?? ""),
      ),
    )
    .toBe(1);
  await expect(
    page.frameLocator("iframe.oa-vframe").locator("html"),
  ).toHaveAttribute("data-oa-ready", "1");
};

async function expectNoClipping(page: Page, width: number) {
  const m = await page.evaluate((w) => {
    const bar = document.querySelector<HTMLElement>(
      w <= 600
        ? ".oa-vlayer:not([inert]) [data-topnav-mobile]"
        : ".oa-vlayer:not([inert]) [data-topnav-bar2]",
    );
    if (!bar) throw new Error("Missing visible top bar");
    const chip = bar.querySelector<HTMLElement>("[data-versions-chip]");
    if (!chip) throw new Error("Missing version chip");
    const chipRect = chip.getBoundingClientRect();
    const clipped = Array.from(
      bar.querySelectorAll<HTMLElement>("button, h1"),
    ).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.right > w + 0.5 || r.left < -0.5);
    }).length;
    return {
      doc: document.documentElement.scrollWidth,
      barScroll: bar.scrollWidth,
      barClient: bar.clientWidth,
      chipHeight: Math.round(chipRect.height),
      clipped,
    };
  }, width);
  expect(m.doc).toBeLessThanOrEqual(width);
  expect(m.barScroll).toBeLessThanOrEqual(m.barClient);
  expect(m.clipped).toBe(0);
  // Desktop action cluster chip is 26px; mobile sub-row chip is 22px.
  expect(m.chipHeight).toBe(width <= 600 ? 22 : 26);
}

const shot = async (page: Page, name: string) => {
  if (!process.env.SHOTS_DIR) return;
  const body = await page.screenshot({ animations: "disabled" });
  writeFileSync(`${process.env.SHOTS_DIR}/${name}.png`, body);
};

test.beforeEach(async ({ context }) => {
  await context.route("https://content.example.com/**", (r) =>
    r.fulfill({ contentType: "text/html", body: ARTIFACT }),
  );
});

for (const hosted of [false, true]) {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1280, 390] as const) {
      test(`latest, older, Version History, and long title (${width}px, ${theme}, ${hosted ? "hosted" : "self-hosted"})`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.emulateMedia({ colorScheme: theme });
        const q = `flags=viewer.top_nav_v2${hosted ? "&hosted=1" : ""}`;
        const barSelector =
          width <= 600 ? "[data-topnav-mobile]" : "[data-topnav-bar2]";

        // 1. Latest version (v2) + Version History click-through.
        await page.goto(`/a/${LANDING}?${q}`);
        const bar = page.locator(barSelector);
        const chip = bar.locator("[data-versions-chip]");
        await expect(chip).toBeVisible();
        await expect(chip).toHaveText("v2");
        await expect(chip).toHaveAccessibleName("v2, the latest version");
        await expect(chip).toHaveAttribute("aria-expanded", "false");
        await expectNoClipping(page, width);
        await shot(
          page,
          `latest-${width}-${theme}-${hosted ? "hosted" : "sh"}`,
        );

        await chip.click();
        await expect(chip).toHaveAttribute("aria-expanded", "true");
        await expect(chip).toHaveAttribute(
          "aria-controls",
          "oa-versions-panel",
        );
        await expect(page.locator("#oa-versions-panel")).toBeVisible();
        await chip.click();
        await expect(chip).toHaveAttribute("aria-expanded", "false");

        // 2. Older explicit version (v1 when v2 exists).
        await page.goto(`/a/${LANDING}/v/1?${q}`);
        const olderChip = bar.locator("[data-versions-chip]");
        await expect(olderChip).toBeVisible();
        await expect(olderChip).toHaveClass(/\bolder\b/);
        await expect(olderChip).toHaveAccessibleName(
          "Version 1, not the latest",
        );
        await expect(
          bar.getByRole("button", { name: "New version" }),
        ).toBeVisible();
        await expectNoClipping(page, width);
        await shot(page, `older-${width}-${theme}-${hosted ? "hosted" : "sh"}`);

        // Clicking "New version" returns to latest (v2).
        await bar.getByRole("button", { name: "New version" }).click();
        await expect(bar.locator("[data-versions-chip]")).toHaveText("v2");
        await expect(bar.locator("[data-versions-chip]")).not.toHaveClass(
          /\bolder\b/,
        );

        // 3. Long artifact title truncation with zero clipping.
        const longTitle =
          "Q1 2027 Enterprise Launch Readiness, Security Audit, and Self-Hosted Deployment Parity Checklist";
        await bar.locator("[data-rename-title]").click();
        const titleInput = bar.getByRole("textbox", { name: "Title" });
        await titleInput.fill(longTitle);
        await titleInput.press("Enter");
        await expect(bar.locator("h1")).toContainText(
          "Q1 2027 Enterprise Launch Readiness",
        );
        await expect(bar.locator("[data-versions-chip]")).toHaveText("v2");
        await expectNoClipping(page, width);
        await shot(page, `long-${width}-${theme}-${hosted ? "hosted" : "sh"}`);
      });
    }
  }
}

for (const width of [1280, 390] as const) {
  test(`live publish auto-reload shows Updated to vN cue then settles to vN (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`/a/${LANDING}?flags=viewer.top_nav_v2`);
    await loaded(page);

    const bar = page.locator(
      width <= 600
        ? ".oa-vlayer:not([inert]) [data-topnav-mobile]"
        : ".oa-vlayer:not([inert]) [data-topnav-bar2]",
    );
    const chip = bar.locator("[data-versions-chip]");
    await expect(chip).toHaveText("v2");

    const v3 = await publish(page);
    expect(v3).toBe(3);

    // Brief "Updated to v3" cue appears immediately on auto-reload.
    await expect(chip).toHaveText("Updated to v3", { timeout: LIVE_MS });
    await expect(chip).toHaveClass(/\bupdated\b/);
    await expect(page.locator(".oa-vlayer")).toHaveCount(1);
    await expectNoClipping(page, width);
    await shot(page, `updated-${width}-light`);

    // Settles back to calm "v3" after the 4s cue expires.
    await expect(chip).toHaveText("v3", { timeout: 6_000 });
    await expect(chip).not.toHaveClass(/\bupdated\b/);
    await expect(chip).toHaveAccessibleName("v3, the latest version");
    await expectNoClipping(page, width);
  });
}

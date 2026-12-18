// #5117. Hosted includes Live Docs. Run self-hosted with OA_E2E_PLAN=paid.
import { R, viewerPath } from "@oa/shared";
import { expect, publishViaApi, test } from "./fixtures";

const hosted = process.env.OA_E2E_HOSTED === "1";
const longName = "Open-artifacts stargazers artifacts";
const extremeName =
  "Open-artifacts stargazers artifact community research specialist";

test.skip(
  !hosted && process.env.OA_E2E_PLAN !== "paid",
  "Live Docs requires OA_E2E_PLAN=paid on self-hosts",
);

for (const { width, panel } of [
  { width: 1280, panel: false },
  { width: 1024, panel: false },
  { width: 1024, panel: true },
  { width: 390, panel: false },
]) {
  const size = `${width}px${panel ? " with the side panel" : ""}`;
  test(`Live Docs keeps the agent and edit badge together at ${size}`, {
    tag: "@smoke",
  }, async ({ page, member }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    const { id } = await publishViaApi(member.pat, {
      format: "doc",
      title: "Community research",
      content: "Every frontier lab wants to keep track of these projects.",
      comments: true,
    });
    // Keep the Worker and live document real even without a connected machine.
    await page.route(R.artifactAgents(id), (route) =>
      route.fulfill({
        json: [longName, extremeName].map((name, i) => ({
          key: `agent:research-${i}`,
          name,
          product: "Claude Code",
          online: true,
        })),
      }),
    );
    const search = panel ? "?panel=open&tab=versions" : "?panel=closed";
    await page.goto(viewerPath(id) + search);
    const block = page.locator(".oa-doc-prose p").first();
    await expect(block).toContainText("Every frontier");
    await block.click();
    await page.locator("[data-ask-trigger]").click();
    const composer = page.locator("[data-ask-composer]");
    const target = composer.locator("[data-ask-target]");
    await expect(composer.locator("[data-ask-anchor]")).toHaveText(
      /^Block: "Every frontier.*…"$/,
    );
    await expect(composer.locator("[data-ask-q1]")).toHaveText(
      "Suggests edits",
    );

    for (const name of [longName, extremeName]) {
      if (name === extremeName) {
        await target.click();
        await expect(page.locator("[data-ask-target-menu]")).toBeInViewport({
          ratio: 1,
        });
        await page.locator('[data-ask-agent-opt="agent:research-1"]').click();
      }
      await expect(target).toHaveAccessibleName(`Target agent: ${name}`);
      await expect(target.locator(".oa-ask-target-name")).toHaveText(
        `@${name}`,
      );
      await page.evaluate(() => document.fonts.ready);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(composer).toBeInViewport({ ratio: 1 });
        const layout = await composer.evaluate((bar) => {
          const anchor = bar.querySelector("[data-ask-anchor]");
          const target = bar.querySelector("[data-ask-target]");
          const label = bar.querySelector(".oa-ask-target-name");
          const badge = bar.querySelector("[data-ask-q1]");
          if (!anchor || !target || !label || !badge)
            throw new Error("Missing Ask Agent header controls");
          const center = (node: Element) => {
            const rect = node.getBoundingClientRect();
            return rect.y + rect.height / 2;
          };
          const bounds = bar.getBoundingClientRect();
          return {
            width: bounds.width,
            fits: [document.documentElement, bar, target, badge].every(
              (node) => node.scrollWidth <= node.clientWidth,
            ),
            contained: [
              anchor,
              badge,
              ...bar.querySelectorAll("input, button"),
            ].every((node) => {
              const { left, right, width } = node.getBoundingClientRect();
              return width > 0 && left >= bounds.left && right <= bounds.right;
            }),
            anchorOffset: Math.abs(center(anchor) - center(target)),
            anchorFits:
              anchor.scrollWidth <= anchor.clientWidth ||
              getComputedStyle(anchor).textOverflow === "ellipsis",
            badgeOffset: Math.abs(center(badge) - center(target)),
            badgeWrap: getComputedStyle(badge).whiteSpace,
            truncated: label.scrollWidth > label.clientWidth,
            overflow: getComputedStyle(label).overflow,
            ellipsis: getComputedStyle(label).textOverflow,
          };
        });
        expect(layout.fits, `${colorScheme}, ${name.length} characters`).toBe(
          true,
        );
        expect(layout.contained).toBe(true);
        expect(layout.anchorFits).toBe(true);
        expect(layout.badgeOffset).toBeLessThan(1);
        expect(layout.badgeWrap).toBe("nowrap");
        if (width > 390) {
          if (panel) expect(layout.width).toBeLessThan(720);
          else expect(layout.width).toBe(720);
          expect(layout.anchorOffset).toBeLessThan(1);
          if (name === longName) expect(layout.truncated).toBe(false);
        } else {
          expect(layout.width).toBe(width - 16);
        }
        if (name === extremeName) expect(layout.truncated).toBe(true);
        if (layout.truncated) {
          expect(layout.overflow).toBe("hidden");
          expect(layout.ellipsis).toBe("ellipsis");
        }
      }
    }
  });
}

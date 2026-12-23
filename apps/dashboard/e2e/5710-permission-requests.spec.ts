// #5710 (DoR KM84VGVaxBGjbJgC v3): the permission prompt, the gold dot on
// Share and Review into the switches, on the mock server, self-hosted and
// hosted (?hosted=1), at 1280 and 390px, light and dark. The page is real
// runtime code in the sandbox, so its refused calls reach the shell the way a
// page's do. Shots go to the test output dir. No sleeps.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const ON = "viewer.top_nav_v2,share.panel_v2,viewer.permission_requests";
const OFF = "viewer.top_nav_v2,share.panel_v2";
const HOSTS = [
  { name: "self", query: "" },
  { name: "hosted", query: "&hosted=1" },
] as const;
const SIZES = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
] as const;
const THEMES = ["light", "dark"] as const;

const dist = join(process.cwd(), "../../packages/runtime/dist");
const manifest = JSON.parse(
  readFileSync(join(dist, "runtime.manifest.json"), "utf8"),
);
const PAGE = `<!doctype html><meta name="oa-format" content="html">
<style>body{font:14px system-ui;margin:40px}button{margin:4px}</style>
<script src="/_oa/runtime.js"></script>
<h2>Launch checklist</h2><p>Keep track of what's ready for Friday.</p>
<button id="vote">Save a vote</button><button id="who">Who is here</button>
<output id="out"></output>
<script>
const done = (p) => p.then(() => out.textContent = "ok", (e) => out.textContent = e.code || e.message);
window.openArtifacts.ready.then(() => {
  const oa = window.openArtifacts;
  vote.onclick = () => done(oa.db.collection("votes").set("a", { n: 1 }));
  who.onclick = () => done(oa.viewer.get());
  document.body.dataset.ready = "yes";
});
</script>`;

async function open(
  page: Page,
  host: (typeof HOSTS)[number],
  size: (typeof SIZES)[number],
  theme: (typeof THEMES)[number],
  flags: string,
) {
  await page.context().route("https://content.example.com/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/_oa/")) {
      const file = path.endsWith("/runtime.js")
        ? manifest["src/index.ts"].file
        : path.split("/").pop();
      return route.fulfill({
        contentType: "text/javascript",
        path: join(dist, file as string),
      });
    }
    return route.fulfill({ contentType: "text/html", body: PAGE });
  });
  await page.setViewportSize(size);
  await page.emulateMedia({ colorScheme: theme });
  await page.goto(`/a/${ID}?flags=${flags}${host.query}`);
  const frame = page.frameLocator("iframe.oa-vframe");
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "yes");
  return frame;
}

const dot = (page: Page) => page.locator(".oa-perm-dot");
const prompt = (page: Page) => page.locator("[data-permission-prompt]");

for (const host of HOSTS) {
  for (const size of SIZES) {
    for (const theme of THEMES) {
      const tag = `${host.name}-${size.name}-${theme}`;

      test(`no requests leaves the toolbar as it was (${tag})`, async ({
        page,
      }) => {
        await open(page, host, size, theme, ON);
        const share = page.getByRole("button", { name: "Share", exact: true });
        await expect(share).toBeVisible();
        await expect(share).toHaveText("");
        await expect(dot(page)).toHaveCount(0);
        await expect(prompt(page)).toHaveCount(0);
        await page.screenshot({
          clip: { x: 0, y: 0, width: size.width, height: 130 },
          path: test.info().outputPath(`zero-on-${tag}.png`),
        });
      });

      test(`flag off: the same page asks and nothing shows (${tag})`, async ({
        page,
      }) => {
        const frame = await open(page, host, size, theme, OFF);
        await frame.getByRole("button", { name: "Save a vote" }).click();
        await expect(frame.locator("#out")).toHaveText("capability_denied");
        await expect(dot(page)).toHaveCount(0);
        await expect(prompt(page)).toHaveCount(0);
        await page.screenshot({
          clip: { x: 0, y: 0, width: size.width, height: 130 },
          path: test.info().outputPath(`zero-off-${tag}.png`),
        });
      });

      test(`prompt, dot, Review and an explicit switch (${tag})`, async ({
        page,
      }) => {
        const frame = await open(page, host, size, theme, ON);
        const shot = (name: string) =>
          page.screenshot({
            path: test.info().outputPath(`${name}-${tag}.png`),
          });

        await frame.getByRole("button", { name: "Save a vote" }).click();
        await expect(frame.locator("#out")).toHaveText("capability_denied");
        await expect(prompt(page)).toContainText(
          "Page requests shared data access",
        );
        await shot("one");

        await frame.getByRole("button", { name: "Who is here" }).click();
        await expect(prompt(page)).toContainText("2 permissions requested");
        await shot("two");

        await page
          .getByRole("button", { name: "Dismiss permission notice" })
          .click();
        await expect(prompt(page)).toHaveCount(0);
        await expect(dot(page)).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Share, 2 permissions requested" }),
        ).toBeFocused();
        await shot("dismissed");

        await page.getByRole("button", { name: /^Share, / }).click();
        const popover = page.getByRole("dialog", { name: "Share artifact" });
        await expect(popover.getByText("Add people")).toHaveCount(0);
        await shot("compact");
        await popover
          .getByRole("button", { name: /2 permissions requested/ })
          .click();
        const data = popover.getByRole("switch", { name: "Shared page data" });
        await expect(data).toBeFocused();
        // The switch Review lands on carries the design's focus ring.
        await expect(data).toHaveCSS("outline-style", "solid");
        await expect(data).toHaveCSS("outline-width", "2px");
        await expect(data).toHaveAttribute("aria-checked", "false");
        await expect(popover.getByText("Add people")).toBeVisible();
        await expect(
          popover.getByText("This page asked for viewer identity."),
        ).toBeVisible();
        await shot("review");

        await data.click();
        await expect(
          popover.getByText("Shared page data enabled."),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Share, 1 permission requested" }),
        ).toBeVisible();
        await shot("enabled");
        await popover.getByRole("button", { name: "Close share" }).click();
        await expect(popover).toHaveCount(0);
        await expect(page.getByText("Shared page data enabled.")).toBeVisible();
        await shot("confirmed");
      });
    }
  }
}

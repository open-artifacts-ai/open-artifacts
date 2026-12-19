// Live version updates (mock, Design option B): a version published while
// the viewer is open swaps in when provably safe (following Current, the
// frame said hello and is untouched, nothing open), otherwise the chip.
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { DEBOUNCE_MS } from "../src/viewer/useLiveVersions";

/** The debounce plus slack for a loaded runner: a deadline, not a budget. */
const LIVE_MS = DEBOUNCE_MS + 3_000;

const LANDING = "Cd5fGhJkLm6nPqRs"; // owned, private, v2 current

/** The artifact: says hello, and reports dirty form edits (input/change) like the runtime. */
const ARTIFACT = `<!doctype html><style>body{font:16px system-ui;margin:24px}</style>
<script>
  const nonce = new URLSearchParams(location.hash.slice(1)).get("oa");
  addEventListener("message", (e) => {
    if (e.data && e.data.type === "welcome")
      document.documentElement.dataset.oaReady = "1";
  });
  parent.postMessage({ oa: 1, type: "hello", protocol: 1, kind: "html", nonce }, "*");
  const markDirty = (e) => {
    if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement)) return;
    removeEventListener("input", markDirty, true);
    removeEventListener("change", markDirty, true);
    parent.postMessage({ oa: 1, type: "interacted", nonce }, "*");
  };
  addEventListener("input", markDirty, true);
  addEventListener("change", markDirty, true);
</script><h1>Q3 pipeline</h1><input aria-label="Note" value="Follow up with Ac">`;

test.beforeEach(async ({ context }) => {
  await context.route("https://content.example.com/**", (r) =>
    r.fulfill({ contentType: "text/html", body: ARTIFACT }),
  );
});

/** Publishes a new version through the mock API, as an agent would. */
const publish = (page: Page, id = LANDING) =>
  page.evaluate(async (id) => {
    const r = await fetch(`/api/v1/artifacts/${id}/versions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, format: "html", content: "<p>next</p>" }),
    });
    return ((await r.json()) as { version: number }).version;
  }, id);

/** The frame said hello (the slow notice is off and the bridge is live). */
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
  // Wait for the shell's welcome reply, proving hello landed.
  await expect(
    page.frameLocator("iframe.oa-vframe").locator("html"),
  ).toHaveAttribute("data-oa-ready", "1");
};

const clickFrame = (page: Page) =>
  page.frameLocator("iframe.oa-vframe").getByRole("heading").click();

const dirtyFrameInput = (page: Page) =>
  page.frameLocator("iframe.oa-vframe").getByLabel("Note").fill("Unsaved note");

/** Attached to the report; also saved to $SHOTS_DIR (the PR's shots). */
const shot = async (page: Page, name: string) => {
  const body = await page.screenshot({ animations: "disabled" });
  await test.info().attach(name, { body, contentType: "image/png" });
  if (process.env.SHOTS_DIR)
    writeFileSync(`${process.env.SHOTS_DIR}/${name}.png`, body);
};

// One viewport and theme: the layout at other sizes is not what these flows test.
{
  const width = 1280;
  const theme = "light" as const;
  const tag = `${width}-${theme}`;
  test.describe(`${tag}`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 720 });
    });

    test(`dashboard: untouched swaps quietly within 2 s (${tag})`, async ({
      page,
    }) => {
      await page.goto(`/a/${LANDING}`);
      await loaded(page);
      const before = await page.locator("iframe.oa-vframe").getAttribute("src");
      const v = await publish(page);
      const note = page.getByText(`Updated to v${v}`);
      await expect(note).toBeVisible({ timeout: LIVE_MS });
      await expect(
        page.getByRole("button", { name: `Version: v${v} · Current` }),
      ).toBeVisible();
      // Design (option C): a brief "Updated to vN", no Undo, gone in about 3 s.
      await expect(page.getByRole("button", { name: /^Undo/ })).toHaveCount(0);
      await expect(note).toHaveCount(0, { timeout: 5_000 });
      await expect(page.locator("iframe.oa-vframe")).toHaveCount(1);
      const after = await page.locator("iframe.oa-vframe").getAttribute("src");
      expect(after?.split("#oa=")[1]).not.toBe(before?.split("#oa=")[1]);
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: `Updated to version ${v}.` }),
      ).toHaveCount(1);
      await shot(page, `swapped-dashboard-${tag}`);
    });

    test(`dashboard: dirty form input shows the chip, View swaps (${tag})`, async ({
      page,
    }) => {
      await page.goto(`/a/${LANDING}`);
      await loaded(page);
      await dirtyFrameInput(page);
      const before = await page.locator("iframe.oa-vframe").getAttribute("src");
      const v = await publish(page);
      const view = page.getByRole("button", { name: `View version ${v}` });
      await expect(view).toBeVisible({ timeout: LIVE_MS });
      await expect(
        page.getByText(`v${v} available`, {
          exact: true,
        }),
      ).toBeVisible();
      // Never swapped: same frame load.
      expect(await page.locator("iframe.oa-vframe").getAttribute("src")).toBe(
        before,
      );
      await expect(page.getByTestId("versions-dot").first()).toBeVisible();
      await shot(page, `chip-dashboard-${tag}`);
      await view.click();
      await expect(view).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: `Version: v${v} · Current` }),
      ).toBeVisible();
      await expect(page.locator("iframe.oa-vframe")).toHaveCount(1);
    });

    test(`/full: untouched swaps, touched gets the pill (${tag})`, async ({
      page,
    }) => {
      await page.goto(`/a/${LANDING}/full`);
      await loaded(page);
      let v = await publish(page);
      await expect(page.getByText(`Updated to v${v}`)).toBeVisible({
        timeout: LIVE_MS,
      });
      await shot(page, `swapped-full-${tag}`);
      await expect(page.getByText(`Updated to v${v}`)).toHaveCount(0, {
        timeout: 5_000,
      });
      await dirtyFrameInput(page);
      v = await publish(page);
      const pill = page.getByRole("button", { name: `View version ${v}` });
      await expect(pill).toBeVisible({ timeout: LIVE_MS });
      await expect(pill).toHaveText(`v${v} available · View`);
      await shot(page, `chip-full-${tag}`);
      // Always its short text, in the 32px group (no collapse).
      await expect(pill).toHaveAttribute("data-open", "true");
      expect((await pill.boundingBox())?.height).toBe(32);
      expect((await page.locator(".oa-fsbar").boundingBox())?.height).toBe(32);
      await pill.click();
      await expect(pill).toHaveCount(0);
    });
  });
}

test("an open menu means the chip, which stays until View", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto(`/a/${LANDING}`);
  await loaded(page);
  await page.getByRole("button", { name: "More actions" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  const v = await publish(page);
  await page.clock.runFor(DEBOUNCE_MS + 100);
  // The menu is modal (the rest is aria-hidden): the chip shows under it.
  await expect(page.locator(".oa-lchip")).toContainText(`v${v} available`, {
    timeout: LIVE_MS,
  });
  await page.keyboard.press("Escape");
  const view = page.getByRole("button", { name: `View version ${v}` });
  await expect(view).toBeVisible();
  // Design: a version shown as a chip never auto-swaps later.
  await page.clock.runFor(DEBOUNCE_MS + 500);
  await expect(view).toBeVisible();
  await expect(page.locator("iframe.oa-vframe")).toHaveCount(1);
});

test("a burst of versions: one chip with the newest number", async ({
  page,
}) => {
  await page.goto(`/a/${LANDING}`);
  await loaded(page);
  await dirtyFrameInput(page);
  await publish(page);
  await publish(page);
  const v = await publish(page);
  await expect(
    page.getByRole("button", { name: `View version ${v}` }),
  ).toBeVisible({
    timeout: LIVE_MS,
  });
  await expect(page.getByRole("button", { name: /View version/ })).toHaveCount(
    1,
  );
});

for (const width of [390, 1280]) {
  test(`flagged viewer auto-swaps after generic click and shows Updated note at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/a/${LANDING}?flags=viewer.top_nav_v2`);
    await loaded(page);
    await clickFrame(page);
    const frame = page.locator("iframe.oa-vframe");
    const before = await frame.getAttribute("src");
    const latest = page.getByRole("button", { name: "New version" });
    await expect(latest).toHaveCount(0);
    const v = await publish(page);
    await expect(
      page.locator(".oa-vlayer:not([inert]) iframe.oa-vframe"),
    ).not.toHaveAttribute("src", before ?? "", { timeout: LIVE_MS });
    const chip = page.locator(".oa-vlayer:not([inert]) [data-versions-chip]");
    await expect(chip).toHaveClass(/\bvchip\b.*\bupdated\b/, {
      timeout: LIVE_MS,
    });
    await expect(chip).toContainText(`Updated to v${v}`);
    await expect(latest).toHaveCount(0);
    await loaded(page);
    expect(await frame.getAttribute("src")).not.toBe(before);
  });

  test(`flagged viewer holds a dirty frame until New version is clicked at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/a/${LANDING}?flags=viewer.top_nav_v2`);
    await loaded(page);
    await dirtyFrameInput(page);
    const frame = page.locator("iframe.oa-vframe");
    const before = await frame.getAttribute("src");
    const latest = page.getByRole("button", { name: "New version" });
    await expect(latest).toHaveCount(0);
    const v = await publish(page);
    await expect(latest).toBeVisible({ timeout: LIVE_MS });
    await expect(
      page.locator('[role="status"][aria-live="polite"]'),
    ).toContainText(
      `Version ${v} is available. New version is in the title bar.`,
    );
    await expect(frame).toHaveCount(1);
    expect(await frame.getAttribute("src")).toBe(before);
    await latest.click();
    // The old frame remains mounted through the cross-fade.
    await expect(
      page.locator(".oa-vlayer:not([inert]) iframe.oa-vframe"),
    ).not.toHaveAttribute("src", before ?? "");
    await expect(latest).toHaveCount(0);
    await loaded(page);
    expect(await frame.getAttribute("src")).not.toBe(before);
  });
}

test("flagged viewer holds an active title rename without discarding the draft", async ({
  page,
}) => {
  await page.goto(`/a/${LANDING}?flags=viewer.top_nav_v2`);
  await loaded(page);
  const frame = page.locator("iframe.oa-vframe");
  const before = await frame.getAttribute("src");
  await page.locator("[data-rename-title]").click();
  const titleInput = page.getByRole("textbox", { name: "Title" });
  await expect(titleInput).toBeVisible();
  await titleInput.fill("Draft title in progress");
  await publish(page);
  await expect(page.getByRole("button", { name: "New version" })).toBeVisible({
    timeout: LIVE_MS,
  });
  await expect(titleInput).toHaveValue("Draft title in progress");
  expect(await frame.getAttribute("src")).toBe(before);
});

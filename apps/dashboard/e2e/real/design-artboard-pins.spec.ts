import { randomUUID } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { DesignCommitSchema, viewerPath } from "@oa/shared";
import type { Locator, Page } from "@playwright/test";
import { APP, expect, test } from "./fixtures";

// #4540: artboard-relative pins on HTML artboards (DoR 3nv1EXEswZHjRzgZ,
// Section 1). PINS_4540_SHOTS_DIR saves review shots.
const SHOTS = process.env.PINS_4540_SHOTS_DIR;

const board = (name: string) =>
  `<section data-artboard data-name="${name}" data-width="480" data-height="320">
<h1>${name}</h1>
</section>`;

async function connect(pat: string) {
  const client = new Client({ name: "Artboard pins", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${pat}` } },
    }),
  );
  return client;
}

/** Where a pin dot's centre sits, as fractions of its board's surface. */
async function fractionOn(dot: Locator, surface: Locator) {
  const d = await dot.boundingBox();
  const s = await surface.boundingBox();
  if (!d || !s) throw new Error("Geometry unavailable");
  return {
    x: (d.x + d.width / 2 - s.x) / s.width,
    y: (d.y + d.height / 2 - s.y) / s.height,
  };
}

/** Waits for theme and layout transitions to finish (a signal, not a sleep). */
async function settled(page: Page) {
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await settled(page);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test("a pin placed with the Pin tool stays on its board when the board moves", async ({
  page,
  member,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chrome pointer input");
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const client = await connect(member.pat);
  try {
    const create = await client.callTool({
      name: "design_create",
      arguments: {
        requestId: randomUUID(),
        title: "Artboard pins",
        html: `${board("Checkout")}\n${board("Mobile")}`,
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    // The wider Ctrl+J label Linux and Windows draw, on every runner, so the
    // pill fit below is checked against its widest Ask Agent.
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "platform", {
        get: () => "Linux x86_64",
      }),
    );
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const checkout = canvas.getByRole("region", { name: "Checkout" });
    await expect(checkout.locator("[data-html-shield]")).toBeVisible();

    // The Pin tool sits in the float pill after Hand.
    const pill = page.locator("[data-design-float-pill]");
    const pin = pill.getByRole("button", { name: "Pin", exact: true });
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    await pin.click();
    await expect(pin).toHaveAttribute("aria-pressed", "true");

    // A click on the board opens a draft in the rail, dimmed on the board.
    const target = checkout.getByRole("button", {
      name: "Place pin on Checkout",
    });
    const box = await target.boundingBox();
    if (!box) throw new Error("Board geometry unavailable");
    await target.click({
      position: { x: box.width * 0.72, y: box.height * 0.28 },
    });
    await expect(checkout.locator("[data-design-pin-draft]")).toBeVisible();
    const textbox = page.getByRole("textbox", { name: "Add a comment" });
    await expect(textbox).toBeVisible();
    await textbox.fill("Tighten the annual savings pill");
    await page.getByRole("button", { name: "Comment", exact: true }).click();

    // The posted pin is Pin #1, on the board and in the rail.
    const dot = checkout.getByRole("button", { name: "Pin #1" });
    await expect(dot).toHaveText("1");
    await expect(checkout.locator("[data-design-pin-draft]")).toHaveCount(0);
    const card = page.locator("[data-thread]").filter({
      has: page.locator("[data-artboard-pin]"),
    });
    await expect(card.locator("[data-artboard-pin]")).toHaveText("Pin #1");
    const placed = await fractionOn(dot, target);
    expect(placed.x).toBeCloseTo(0.72, 1);
    expect(placed.y).toBeCloseTo(0.28, 1);
    await shot(page, "pins-desktop-light");

    // Select leaves the Pin tool; the dot stays.
    await pill.getByRole("button", { name: "Select", exact: true }).click();
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    await expect(target).toHaveCount(0);
    await expect(dot).toBeVisible();

    // Drag the board by its header: the pin moves with it.
    const header = checkout.locator("[data-artboard-select]");
    const before = await checkout.boundingBox();
    const grip = await header.boundingBox();
    if (!before || !grip) throw new Error("Board geometry unavailable");
    await page.mouse.move(grip.x + 20, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 140, grip.y + grip.height / 2 + 90, {
      steps: 8,
    });
    await page.mouse.up();
    await expect
      .poll(async () => (await checkout.boundingBox())?.x ?? before.x)
      .toBeGreaterThan(before.x + 60);
    const surface = checkout.locator("[data-design-pins]");
    const moved = await fractionOn(dot, surface);
    expect(moved.x).toBeCloseTo(0.72, 1);
    expect(moved.y).toBeCloseTo(0.28, 1);

    // After a reload the dot opens its card, and the card finds the board.
    await page.reload();
    await expect(dot).toHaveText("1");
    await dot.click();
    await expect(card).toHaveAttribute("data-active", "");
    await card.getByRole("button", { name: "Show pin in page" }).click();
    await expect(dot).toBeInViewport();

    // Design review: with Properties and Comments both open, the float pill
    // (now one button wider) stays inside the canvas pane; Ask Agent is whole.
    await expect(
      page.getByRole("complementary", { name: "Properties" }),
    ).toBeVisible();
    await settled(page);
    const pane = await canvas.boundingBox();
    const pillBox = await pill.boundingBox();
    const ask = await pill.locator("[data-design-ask-trigger]").boundingBox();
    if (!pane || !pillBox || !ask) throw new Error("Pill geometry unavailable");
    expect(pillBox.x).toBeGreaterThanOrEqual(pane.x);
    expect(pillBox.x + pillBox.width).toBeLessThanOrEqual(pane.x + pane.width);
    expect(ask.x + ask.width).toBeLessThanOrEqual(pillBox.x + pillBox.width);
    await expect(pin).toHaveAccessibleName("Pin");

    if (SHOTS) {
      await page.emulateMedia({ colorScheme: "dark" });
      await shot(page, "pins-desktop-dark");
      // A fresh load at 390 so the Canvas fits the board itself.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await expect(dot).toBeVisible();
      await shot(page, "pins-390-dark");
      await page.emulateMedia({ colorScheme: "light" });
      await page.reload();
      await expect(dot).toBeVisible();
      await shot(page, "pins-390-light");
    }
  } finally {
    await client.close();
  }
});

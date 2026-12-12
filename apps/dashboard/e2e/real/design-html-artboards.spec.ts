import { randomUUID } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  DesignCommitSchema,
  DesignSnapshotSchema,
  designPath,
  viewerPath,
} from "@oa/shared";
import { APP, expect, test } from "./fixtures";

const board = (name: string) =>
  `<section data-artboard data-name="${name}" data-width="480" data-height="320">
<h1>${name}</h1>
</section>`;

async function connect(pat: string) {
  const client = new Client({ name: "HTML Artboards", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${pat}` } },
    }),
  );
  return client;
}

const SECTION = `<section data-artboard data-name="Landing" data-width="480" data-height="320">
<h1>Hello frame</h1>
<a id="go" href="#clicked">Go</a>
<p id="state">idle</p>
<script>
addEventListener("hashchange", () => {
  document.getElementById("state").textContent = "link worked";
});
</script>
</section>`;

test("HTML Artboards sit in a cross-origin frame the Canvas keeps until double click", async ({
  page,
  member,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Uses Chrome wheel input");
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const client = new Client({ name: "HTML Artboards", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  try {
    const create = await client.callTool({
      name: "design_create",
      arguments: {
        requestId: randomUUID(),
        title: "HTML Artboard example",
        html: SECTION,
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const board = canvas.getByRole("region", { name: "Landing" });
    const iframe = board.locator("iframe");
    await expect(iframe).toHaveAttribute(
      "sandbox",
      "allow-scripts allow-forms",
    );
    const src = await iframe.getAttribute("src");
    expect(new URL(src ?? "").origin).not.toBe(new URL(APP).origin);
    const shield = board.locator("[data-html-shield]");
    await expect(shield).toBeVisible();

    // A wheel over the shielded frame pans the Canvas.
    const before = await board.boundingBox();
    if (!before) throw new Error("Board geometry unavailable");
    await page.mouse.move(before.x + 100, before.y + 100);
    await page.mouse.wheel(0, 120);
    await expect
      .poll(async () => (await board.boundingBox())?.y ?? before.y)
      .toBeLessThan(before.y);

    // Double click hands the frame the pointer: its own link works.
    await shield.dblclick();
    await expect(shield).toHaveCount(0);
    const inner = page.frameLocator("iframe");
    await inner.locator("#go").click();
    await expect(inner.locator("#state")).toHaveText("link worked");

    // Escape inside the frame restores the shield.
    await inner.locator("body").press("Escape");
    await expect(shield).toBeVisible();
  } finally {
    await client.close();
  }
});

test("HTML artboard chrome at rest and active @smoke", async ({
  page,
  member,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Uses Chrome wheel input");
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const client = await connect(member.pat);
  try {
    const create = await client.callTool({
      name: "design_create",
      arguments: {
        requestId: randomUUID(),
        title: "HTML artboard chrome",
        html: `${board("Landing")}\n${board("Pricing")}`,
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const landing = canvas.getByRole("region", { name: "Landing" });
    const pricing = canvas.getByRole("region", { name: "Pricing" });
    const shield = landing.locator("[data-html-shield]");
    await expect(shield).toBeVisible();

    // At rest: shield chip and the HTML size badge.
    await expect(shield.locator("[data-html-shield-chip]")).toContainText(
      "Shield on",
    );
    await expect(landing.locator('[data-design-board-kind="html"]')).toHaveText(
      "HTML · 480×320",
    );

    // The float pill carries Select, Hand and the zoom control.
    const pill = page.locator("[data-design-float-pill]");
    await expect(pill).toBeVisible();
    await expect(
      pill.getByRole("button", { name: "Select", exact: true }),
    ).toBeVisible();
    await expect(
      pill.getByRole("button", { name: /Pan Canvas/ }),
    ).toBeVisible();
    await expect(
      pill.getByRole("button", { name: /^Canvas zoom/ }),
    ).toBeVisible();

    // Active: the hint shows and the sibling dims.
    const hint = page.locator('[data-design-canvas-hint="interactive"]');
    await expect(hint).toHaveCount(0);
    await shield.dblclick();
    await expect(hint).toBeVisible();
    await expect(pricing).toHaveAttribute("data-html-dimmed", /.*/);

    // Escape inside the frame returns to the shield and clears the cues.
    await page.frameLocator("iframe").first().locator("body").press("Escape");
    await expect(hint).toHaveCount(0);
    await expect(pricing).not.toHaveAttribute("data-html-dimmed", /.*/);
    await expect(shield).toBeVisible();
  } finally {
    await client.close();
  }
});

test("Virtualization caps live iframes and hydrates a clicked card", async ({
  page,
  member,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Uses Chrome wheel input");
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const client = await connect(member.pat);
  try {
    const count = 14;
    const create = await client.callTool({
      name: "design_create",
      arguments: {
        requestId: randomUUID(),
        title: "Many HTML artboards",
        html: Array.from({ length: count }, (_, i) =>
          board(`Board ${i + 1}`),
        ).join("\n"),
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const virtualized = canvas.locator("[data-html-virtualized]");
    await expect(canvas.locator("iframe")).toHaveCount(12);
    await expect(virtualized).toHaveCount(count - 12);
    await expect(
      page.locator('[data-design-canvas-hint="virtualized"]'),
    ).toContainText(`12 / ${count} live iframes mounted (cap = 12)`);

    // Clicking a virtualized card hydrates that board, still under the cap.
    const card = virtualized.first();
    const label = (await card.getAttribute("aria-label")) ?? "";
    const name = label.replace(/^Show /, "");
    const target = canvas.getByRole("region", { name, exact: true });
    await card.click();
    await expect.poll(async () => target.locator("iframe").count()).toBe(1);
    expect(await canvas.locator("iframe").count()).toBeLessThanOrEqual(12);
  } finally {
    await client.close();
  }
});

test("A stale Canvas save shows the full-width conflict bar until Reload latest", async ({
  page,
  member,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Uses Chrome input");
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const client = await connect(member.pat);
  try {
    const create = await client.callTool({
      name: "design_create",
      arguments: {
        requestId: randomUUID(),
        title: "Save conflict",
        template: "blank",
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    const path = designPath(id);
    const read = async () =>
      DesignSnapshotSchema.parse(await (await page.request.get(path)).json());
    const write = async (
      snapshot: Awaited<ReturnType<typeof read>>,
      value: unknown,
    ) =>
      page.request.post(path, {
        headers: { "X-OA-Request": "1" },
        data: {
          requestId: randomUUID(),
          baseVersion: snapshot.version,
          changes: [
            {
              field: "layout",
              revision: snapshot.native?.layout.revision,
              value,
            },
          ],
        },
      });
    const seeded = await write(await read(), [
      { id: randomUUID(), name: "Page A", boards: [] },
      { id: randomUUID(), name: "Page B", boards: [] },
    ]);
    expect(seeded.ok()).toBe(true);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(viewerPath(id));
    const pages = page.getByRole("navigation", { name: "Design pages" });
    await expect(pages.getByRole("button", { name: "Page A" })).toBeVisible();

    // Another writer publishes a layout change the open page has not seen.
    const snapshot = await read();
    const layout = snapshot.native?.layout;
    if (!layout) throw new Error("Missing native layout");
    // Keep the open page on the old version: hold its refetch of the new one.
    const stale = (url: URL) =>
      url.pathname === path &&
      url.searchParams.get("version") === String(snapshot.version + 1);
    await page.route(stale, () => {});
    const other = await write(
      snapshot,
      layout.value.map((p) => ({ ...p, name: `${p.name} elsewhere` })),
    );
    expect(other.ok()).toBe(true);

    await page.getByRole("button", { name: "Page management" }).click();
    await page.getByRole("menuitem", { name: "Rename page" }).click();
    const dialog = page.getByRole("dialog", { name: "Rename page" });
    await dialog.getByLabel("Page name").fill("Mine");
    await dialog.getByLabel("Page name").press("Enter");
    const bar = page.locator(
      '[data-design-save-error][data-error-kind="conflict"]',
    );
    await expect(bar).toBeVisible();
    // The rename dialog stays open on a failed save; close it first.
    await dialog.getByLabel("Page name").press("Escape");
    await expect(dialog).toBeHidden();
    await page.unroute(stale);
    await bar.locator("[data-design-reload-latest]").click();
    await expect(bar).toHaveCount(0);
  } finally {
    await client.close();
  }
});

const linked = (name: string) =>
  `<section data-artboard data-name="${name}" data-width="480" data-height="320">
<h1>${name}</h1>
<a id="go" href="#clicked">Go</a>
<p id="state">idle</p>
<script>
addEventListener("hashchange", () => {
  document.getElementById("state").textContent = "link worked";
});
</script>
</section>`;

test("Present shows one live board at a time and Escape returns to the canvas", async ({
  page,
  member,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Uses Chrome input");
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const client = await connect(member.pat);
  try {
    const create = await client.callTool({
      name: "design_create",
      arguments: {
        requestId: randomUUID(),
        title: "HTML artboard present",
        html: ["Landing", "Pricing", "Docs"].map(linked).join("\n"),
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    await expect(canvas.locator("iframe")).toHaveCount(3);

    await page
      .locator("[data-design-float-pill]")
      .getByRole("button", { name: "Present" })
      .click();
    const stage = page.locator("[data-design-present-stage]");
    await expect(stage).toBeVisible();
    // The canvas frees its frames: the stage owns the only iframe.
    await expect(page.locator("iframe")).toHaveCount(1);
    await expect(stage.locator("iframe")).toHaveCount(1);
    const position = stage.locator("[data-design-present-position]");
    await expect(position).toHaveText("1 / 3");

    // The board is live: its own link works.
    const inner = stage.frameLocator("iframe");
    await inner.locator("#go").click();
    await expect(inner.locator("#state")).toHaveText("link worked");

    await stage.locator("[data-design-present-next]").click();
    await expect(position).toHaveText("2 / 3");
    await expect(page.locator("iframe")).toHaveCount(1);

    await page.keyboard.press("Escape");
    await expect(stage).toHaveCount(0);
    await expect(canvas.locator("iframe")).toHaveCount(3);
  } finally {
    await client.close();
  }
});

test.describe("Phone 390", () => {
  test.use({ hasTouch: true });

  test("one board fits, the stepper moves, tap twice opens Done", async ({
    page,
    member,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "Uses Chrome touch input");
    test.setTimeout(90_000);
    page.setDefaultTimeout(10_000);
    const client = await connect(member.pat);
    try {
      const create = await client.callTool({
        name: "design_create",
        arguments: {
          requestId: randomUUID(),
          title: "HTML artboard phone",
          html: ["Landing", "Pricing"].map(linked).join("\n"),
        },
      });
      const { id } = DesignCommitSchema.parse(create.structuredContent);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(viewerPath(id));
      const canvas = page.getByRole("region", { name: "Canvas", exact: true });
      const shield = canvas
        .getByRole("region", { name: "Landing" })
        .locator("[data-html-shield]");
      await expect(shield).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
        .toBe(390);

      const stepper = page.locator("[data-design-stepper]");
      await expect(stepper).toHaveText("1 / 2");
      await page.locator("[data-design-step-next]").tap();
      await expect(stepper).toHaveText("2 / 2");
      await page.locator("[data-design-step-prev]").tap();
      await expect(stepper).toHaveText("1 / 2");

      const box = await shield.boundingBox();
      if (!box) throw new Error("Shield geometry unavailable");
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const done = page.locator("[data-design-done]");
      await page.touchscreen.tap(x, y);
      await page.touchscreen.tap(x, y);
      await expect(page.locator("[data-design-done-bar]")).toBeVisible();
      await expect(shield).toHaveCount(0);

      await done.tap();
      await expect(page.locator("[data-design-done-bar]")).toHaveCount(0);
      await expect(shield).toBeVisible();

      // The compact pill carries Present.
      await expect(
        page
          .locator("[data-design-float-pill]")
          .getByRole("button", { name: "Present" }),
      ).toBeVisible();
    } finally {
      await client.close();
    }
  });
});

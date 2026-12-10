import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  DESIGN_PREVIEW,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designAppearanceField,
  designElementField,
  R,
  viewerPath,
} from "@oa/shared";
import { APP, expect, test } from "./fixtures";

test("fixed Artboards clip while Canvas owns gestures, including at 390px", async ({
  page,
  member,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Uses Chrome touch input");
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const screenshots = process.env.OA_DESIGN_SCREENSHOTS;
  const capture = async (name: string) => {
    if (screenshots) await page.screenshot({ path: join(screenshots, name) });
  };
  const client = new Client({ name: "Artboard clipping", version: "1.0.0" });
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
        title: "Clipping example",
        template: "blank",
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: { id, ...args } });
    const inspect = async () =>
      DesignSnapshotSchema.parse(
        (await call("design_inspect")).structuredContent,
      );
    const initial = await inspect();
    if (!initial.native) throw new Error("Missing native Design");
    const layout = structuredClone(initial.native.layout.value);
    const boardId = randomUUID(),
      first = randomUUID(),
      block = randomUUID(),
      last = randomUUID();
    layout.push({
      id: randomUUID(),
      name: "Page 1",
      boards: [
        {
          id: boardId,
          name: "Overflow example",
          device: "mobile",
          mode: "authoring",
          size: { width: 390, height: 256 },
          elements: [
            { id: first, kind: "text" },
            { id: block, kind: "rectangle" },
            { id: last, kind: "text" },
          ],
        },
      ],
    });
    const applied = DesignCommitSchema.parse(
      (
        await call("design_apply", {
          requestId: randomUUID(),
          baseVersion: initial.version,
          changes: [
            {
              field: "layout",
              revision: initial.native.layout.revision,
              value: layout,
            },
            {
              field: designElementField(first),
              revision: null,
              value: "Visible heading",
            },
            {
              field: designElementField(block),
              revision: null,
              value: "Tall panel",
            },
            {
              field: designAppearanceField(block),
              revision: null,
              value: { width: 300, height: 380, fill: "#155eef" },
            },
            {
              field: designElementField(last),
              revision: null,
              value: "Clipped footer",
            },
          ],
        })
      ).structuredContent,
    );
    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const board = canvas.getByRole("region", { name: "Overflow example" });
    const frame = board.locator("[data-artboard-content]");
    const heading = frame.getByRole("button", { name: "Visible heading" });
    const footer = frame.getByRole("button", { name: "Clipped footer" });
    const offsets = () =>
      frame.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }));
    const box = async () => {
      const b = await frame.boundingBox();
      if (!b) throw new Error("Artboard geometry unavailable");
      return b;
    };
    const clipped = () =>
      footer.evaluate((el) => {
        const frame = el.closest("[data-artboard-content]");
        if (!frame) throw new Error("Missing Artboard frame");
        const bounds = frame.getBoundingClientRect();
        return el.getBoundingClientRect().top >= bounds.bottom;
      });
    await expect(frame).toHaveCSS("overflow", "clip");
    expect(await clipped()).toBe(true);
    await capture("desktop-clipped.png");
    await frame.evaluate((el) => el.scrollTo(100, 160));
    expect(await offsets()).toEqual({ left: 0, top: 0 });
    await expect(footer).toHaveAttribute("tabindex", "-1");
    await heading.focus();
    await page.keyboard.press("Tab");
    await expect(footer).not.toBeFocused();
    await page
      .getByRole("region", { name: "Overflow example layers" })
      .getByRole("button", { name: /^Clipped footer/ })
      .click();
    await expect(footer).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("Outside Artboard")).toBeVisible();
    await expect(page.getByLabel("Element text")).toHaveValue("Clipped footer");
    for (const [elementId, label] of [
      [first, "Visible heading"],
      [last, "Clipped footer"],
    ]) {
      const comment = await page.request.post(R.comments(id), {
        headers: { "X-OA-Request": "1" },
        data: {
          body: `Locate ${label}`,
          anchor: {
            kind: "text",
            version: applied.version,
            exact: label,
            prefix: "",
            suffix: "",
            elementId,
          },
        },
      });
      expect(comment.ok(), await comment.text()).toBe(true);
    }
    const comments = page.getByRole("button", { name: /^Comments(?:,|$)/ });
    await comments.click();
    await page
      .getByRole("button", { name: "Show in page: Visible heading" })
      .click();
    await expect(heading).toHaveAttribute("aria-pressed", "true");
    await page
      .getByRole("button", { name: "Show in page: Clipped footer" })
      .click();
    await expect(footer).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("Outside Artboard")).toBeVisible();
    expect(await offsets()).toEqual({ left: 0, top: 0 });
    await comments.click();
    const beforeWheel = await box();
    await heading.hover();
    await page.mouse.wheel(0, 45);
    await expect
      .poll(async () => (await box()).y)
      .toBeLessThan(beforeWheel.y - 30);
    expect(await offsets()).toEqual({ left: 0, top: 0 });
    const fitCanvas = async () => {
      await page.getByRole("button", { name: /^Canvas zoom/ }).click();
      const fit = page.getByRole("button", { name: "Fit all Artboards" });
      await fit.click();
      await expect(fit).toBeHidden();
    };
    await fitCanvas();
    const beforeZoom = await box();
    await heading.hover();
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -24);
    await page.keyboard.up("Control");
    await expect
      .poll(async () => (await box()).width)
      .toBeGreaterThan(beforeZoom.width);
    await fitCanvas();
    await page.getByRole("button", { name: "Pan Canvas" }).click();
    const beforeHand = await box();
    await page.mouse.move(beforeHand.x + 35, beforeHand.y + 45);
    await page.mouse.down();
    await page.mouse.move(beforeHand.x + 85, beforeHand.y + 80, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(async () => (await box()).x)
      .toBeGreaterThan(beforeHand.x + 30);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      page.getByRole("button", { name: "Select", exact: true }),
    ).toHaveCount(0);
    await expect
      .poll(async () => (await canvas.boundingBox())?.width ?? 0)
      .toBeLessThanOrEqual(390);
    await fitCanvas();
    await capture("phone-clipped.png");
    const touch = await page.context().newCDPSession(page);
    await touch.send("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 1,
    });
    try {
      const beforeTouch = await box();
      const x = Math.round(beforeTouch.x + 35),
        y = Math.round(beforeTouch.y + 70);
      // Supply explicit timestamps and a settled touchMove before release so
      // Chromium's touch-action:none gesture detector doesn't start a synthetic
      // high-velocity fling that swallows the following tap as fling-cancel.
      const touchBase = Date.now() / 1000;
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        timestamp: touchBase,
        touchPoints: [{ x, y }],
      });
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        timestamp: touchBase + 0.1,
        touchPoints: [{ x: x + 42, y: y - 40 }],
      });
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        timestamp: touchBase + 0.3,
        touchPoints: [{ x: x + 42, y: y - 40 }],
      });
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        timestamp: touchBase + 0.35,
        touchPoints: [],
      });
      await expect
        .poll(async () => (await box()).x)
        .toBeGreaterThan(beforeTouch.x + 25);
      expect(await offsets()).toEqual({ left: 0, top: 0 });
      await fitCanvas();
      const visible = await heading.boundingBox();
      if (!visible) throw new Error("Missing visible layer");
      const tap = {
        x: Math.round(visible.x + visible.width / 2),
        y: Math.round(visible.y + visible.height / 2),
      };
      const tapTime = Math.max(Date.now() / 1000, touchBase + 0.5);
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        timestamp: tapTime,
        touchPoints: [tap],
      });
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        timestamp: tapTime + 0.05,
        touchPoints: [],
      });
      await expect(heading).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.getByRole("button", { name: "Resize Overflow example" }),
      ).toHaveCount(0);
    } finally {
      try {
        await touch.send("Emulation.setTouchEmulationEnabled", {
          enabled: false,
        });
      } finally {
        await touch.detach();
      }
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(
      page.getByRole("button", { name: "Select", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Overflow example layers" }),
    ).toBeVisible();
    await expect
      .poll(async () => (await canvas.boundingBox())?.width ?? 0)
      .toBeGreaterThan(500);
    await fitCanvas();
    const boardHeader = board.getByRole("button", {
      name: /^Overflow example/,
    });
    await boardHeader.click();
    await expect(boardHeader).toHaveAttribute("aria-pressed", "true");
    const resize = page.getByRole("button", {
      name: "Resize Overflow example",
    });
    await expect(resize).toBeVisible();
    await expect(resize).toBeEnabled();
    await resize.focus();
    await expect(resize).toBeFocused();
    await resize.press("Shift+ArrowDown");
    await expect(board).toHaveAttribute("data-artboard-size", "390,288");
    await expect
      .poll(async () => (await inspect()).version)
      .toBe(applied.version + 1);
    const resized = await inspect();
    const undo = page.getByRole("button", {
      name: `Undo v${resized.version}`,
    });
    await expect(undo).toBeEnabled();
    await undo.press("Enter");
    await expect(board).toHaveAttribute("data-artboard-size", "390,256");
    await expect
      .poll(async () => (await inspect()).version)
      .toBe(resized.version + 1);
    await fitCanvas();
    const zoomButton = page.getByRole("button", { name: /^Canvas zoom/ });
    const zoomBefore = await zoomButton.getAttribute("aria-label");
    await zoomButton.click();
    const zoomOut = page.getByRole("button", { name: "Zoom out" });
    await zoomOut.click();
    await expect(zoomOut).toBeHidden();
    await expect(zoomButton).not.toHaveAttribute(
      "aria-label",
      zoomBefore ?? "",
    );
    await boardHeader.click();
    await expect(boardHeader).toHaveAttribute("aria-pressed", "true");
    await expect(resize).toBeVisible();
    await expect(resize).toBeEnabled();
    await resize.hover();
    const handle = await resize.boundingBox();
    if (!handle) throw new Error("Missing resize handle");
    const handleX = handle.x + handle.width / 2;
    const handleY = handle.y + handle.height / 2;
    await page.mouse.move(handleX, handleY);
    await page.mouse.down();
    await page.mouse.move(handleX, handleY + 190, { steps: 7 });
    await page.mouse.up();
    await expect(board).not.toHaveAttribute("data-artboard-size", "390,256");
    await fitCanvas();
    const fullyVisible = () =>
      footer.evaluate((el) => {
        const frame = el.closest("[data-artboard-content]");
        if (!frame) throw new Error("Missing Artboard frame");
        return (
          el.getBoundingClientRect().bottom <=
          frame.getBoundingClientRect().bottom
        );
      });
    await expect.poll(fullyVisible).toBe(true);
    await expect(footer).not.toHaveAttribute("tabindex", "-1");
    await capture("desktop-resized.png");
    await expect
      .poll(async () => (await inspect()).version)
      .toBe(resized.version + 2);
    const saved = await inspect();
    const height = saved.native?.layout.value[0].boards[0].size?.height;
    expect(height).toBeGreaterThan(450);
    await page.goto(viewerPath(id, saved.version));
    await expect(board).toHaveAttribute("data-artboard-size", `390,${height}`);
    await expect.poll(fullyVisible).toBe(true);
    await expect(footer).not.toHaveAttribute("tabindex", "-1");
    await expect(resize).toHaveCount(0);
    await page.goto(viewerPath(id, applied.version));
    await expect(frame).toHaveCSS("overflow", "clip");
    await expect.poll(clipped).toBe(true);
    await expect(resize).toHaveCount(0);
    const preview = await page.request.get(
      R.versionFile(id, applied.version, DESIGN_PREVIEW),
    );
    expect(preview.ok()).toBe(true);
    const previewPage = await page.context().newPage();
    await previewPage.setContent(await preview.text());
    const previewBoard = previewPage.locator(`#board-${boardId}`);
    await expect(previewBoard).toHaveCSS("overflow", "auto");
    await previewBoard.evaluate((el) => {
      el.scrollTop = 150;
    });
    expect(await previewBoard.evaluate((el) => el.scrollTop)).toBeGreaterThan(
      0,
    );
    await previewPage.close();
  } finally {
    await client.close();
  }
});

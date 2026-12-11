import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  designBoardMeasurement,
  initialDesign,
  renderDesign,
} from "@oa/render/design";
import {
  DESIGN_PREVIEW,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designBoardPath,
  designElementField,
  designPath,
  R,
  viewerPath,
} from "@oa/shared";
import type { Locator } from "@playwright/test";
import { APP, expect, test } from "./fixtures";

const boundsOf = (board: Locator, id: string, parent?: string) =>
  board.evaluate(
    (surface, { id, parent }) => {
      const shell = surface.querySelector<HTMLElement>(
        `[data-design-element="${id}"]`,
      );
      const origin = parent
        ? surface.querySelector<HTMLElement>(
            `[data-design-element="${parent}"]`,
          )
        : (surface as HTMLElement);
      if (!shell || !origin) throw new Error("Missing layer shell");
      const scale =
        surface.getBoundingClientRect().width /
        (surface as HTMLElement).offsetWidth;
      const child = shell.getBoundingClientRect();
      const frame = origin.getBoundingClientRect();
      const round = (value: number) => Math.round(value);
      return [
        round((child.left - frame.left) / scale - origin.clientLeft),
        round((child.top - frame.top) / scale - origin.clientTop),
        round(child.width / scale),
        round(child.height / scale),
      ];
    },
    { id, parent },
  );

test("MCP and Canvas share Free layer coordinates, guarded edits, and versioned HTML", async ({
  page,
  member,
  browserName,
}) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(12_000);
  await page.setViewportSize({ width: 1440, height: 960 });
  const mcp = new Client({ name: "Hybrid layer geometry", version: "1.0.0" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  try {
    const [
      pageId,
      boardId,
      card,
      label,
      button,
      badge,
      origin,
      after,
      negative,
      nestedOrigin,
    ] = Array.from({ length: 10 }, () => randomUUID());
    const created = DesignCommitSchema.parse(
      (
        await mcp.callTool({
          name: "design_create",
          arguments: {
            title: "Service card",
            requestId: randomUUID(),
            pages: [
              {
                id: pageId,
                name: "Services",
                boards: [
                  {
                    id: boardId,
                    name: "Review",
                    device: "mobile",
                    background: "#ffffff",
                    size: { width: 390, height: 424 },
                    elements: [
                      {
                        id: card,
                        kind: "container",
                        label: "Service card",
                        appearance: {
                          width: 240,
                          padding: 12,
                          gap: 8,
                          fill: "#eaf0fe",
                        },
                      },
                      {
                        id: label,
                        kind: "text",
                        parentId: card,
                        label: "Service label",
                      },
                      {
                        id: button,
                        kind: "button",
                        parentId: card,
                        label: "Book a visit",
                      },
                      {
                        id: badge,
                        kind: "text",
                        parentId: card,
                        label: "Available",
                        placement: { mode: "free", x: 216, y: 8 },
                        appearance: {
                          widthMode: "fixed",
                          width: 72,
                          heightMode: "hug",
                          fill: "#d2fae5",
                        },
                      },
                      {
                        id: origin,
                        kind: "rectangle",
                        label: "Origin",
                        placement: { mode: "free", x: 0, y: 0 },
                        appearance: { width: 8, height: 8 },
                      },
                      {
                        id: nestedOrigin,
                        parentId: card,
                        kind: "rectangle",
                        label: "Card origin",
                        placement: { mode: "free", x: 0, y: 0 },
                        appearance: { width: 8, height: 8 },
                      },
                      {
                        id: after,
                        kind: "rectangle",
                        label: "Below Artboard",
                        placement: { mode: "free", x: 15, y: 520 },
                      },
                      {
                        id: negative,
                        kind: "rectangle",
                        label: "Before Artboard",
                        placement: { mode: "free", x: -110, y: -110 },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        })
      ).structuredContent,
    );
    const { id } = created;
    const call = (name: string, args: Record<string, unknown> = {}) =>
      mcp.callTool({ name, arguments: { id, ...args } });
    const inspect = async (version?: number) => {
      const state = DesignSnapshotSchema.parse(
        (await call("design_inspect", { version })).structuredContent,
      );
      if (!state.native) throw new Error("Missing native Design");
      return { ...state, native: state.native };
    };
    const layer = async (layerId: string, version?: number) =>
      (await inspect(version)).native.layout.value[0].boards[0].elements.find(
        ({ id }) => layerId === id,
      );
    const first = await inspect();
    const layout = structuredClone(first.native.layout.value);
    const badgeLayer = layout[0].boards[0].elements.find(
      ({ id }) => id === badge,
    );
    if (!badgeLayer) throw new Error("Missing badge");
    badgeLayer.placement = { mode: "free", x: 210, y: 8 };
    const move = {
      requestId: randomUUID(),
      baseVersion: first.version,
      changes: [
        {
          field: "layout",
          revision: first.native.layout.revision,
          value: layout,
        },
      ],
    };
    const moved = DesignCommitSchema.parse(
      (await call("design_apply", move)).structuredContent,
    );
    expect(
      DesignCommitSchema.parse(
        (await call("design_apply", move)).structuredContent,
      ),
    ).toEqual(moved);
    const stale = await call("design_apply", {
      ...move,
      requestId: randomUUID(),
    });
    expect(stale.isError).toBeTruthy();
    const scoped = await call("design_inspect", {
      boardId,
      version: moved.version,
    });
    expect(scoped.structuredContent).toMatchObject({
      board: {
        elements: expect.arrayContaining([
          expect.objectContaining({
            id: badge,
            placement: { mode: "free", x: 210, y: 8 },
          }),
        ]),
      },
    });

    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const board = canvas.locator("[data-artboard-content]");
    const select = (id: string) =>
      canvas.locator(`[data-design-select="${id}"]`);
    const row = (id: string) =>
      page.locator(`[data-design-layer-row="${id}"]:visible`);
    const zoom = async (percent: number) => {
      await page.getByRole("button", { name: /^Canvas zoom/ }).click();
      const input = page.getByRole("textbox", { name: "Zoom percentage" });
      await input.fill(String(percent));
      await input.press("Enter");
      await expect(
        page.getByRole("button", { name: `Canvas zoom ${percent}%` }),
      ).toBeVisible();
    };
    await expect(board).toHaveCSS("overflow", "clip");
    expect(await boundsOf(board, origin)).toEqual([0, 0, 8, 8]);
    expect(await boundsOf(board, nestedOrigin, card)).toEqual([0, 0, 8, 8]);
    expect((await boundsOf(board, label, card)).slice(0, 2)).toEqual([12, 12]);
    expect(await boundsOf(board, badge, card)).toEqual([210, 8, 72, 24]);
    expect((await boundsOf(board, button, card))[1]).toBe(44);
    await expect(select(negative)).toHaveAttribute("tabindex", "-1");
    await expect(select(after)).toHaveAttribute("tabindex", "-1");

    // Read the authenticated, immutable standalone and index files, then lay
    // them out in the same browser engine for relative-rectangle comparisons.
    const html = await page.context().newPage();
    try {
      for (const path of [designBoardPath(boardId), DESIGN_PREVIEW]) {
        const response = await page.request.get(
          R.versionFile(id, moved.version, path),
        );
        expect(response.ok()).toBe(true);
        await html.setContent(await response.text());
        const rendered = html.locator(`article[id="board-${boardId}"]`);
        for (const [child, parent] of [
          [origin, undefined],
          [nestedOrigin, card],
          [label, card],
          [button, card],
          [badge, card],
        ] as const)
          expect(await boundsOf(rendered, child, parent)).toEqual(
            await boundsOf(board, child, parent),
          );
        await expect(rendered).toHaveCSS("overflow", "auto");
        expect(
          await rendered.evaluate((node) => {
            node.scrollTop = 300;
            return node.scrollTop;
          }),
        ).toBeGreaterThan(0);
        const diagnostic = await html.evaluate<{
          overflow: string[];
          scrollHeight: number;
        }>(designBoardMeasurement({ width: 390, height: 424 }));
        expect(diagnostic.overflow).toEqual(
          expect.arrayContaining([negative, after]),
        );
        expect(diagnostic.overflow).not.toContain(card);
        expect(diagnostic.overflow).not.toContain(badge);
        expect(diagnostic.scrollHeight).toBeGreaterThan(424);
        expect(await rendered.evaluate((node) => node.scrollTop)).toBe(0);
      }
    } finally {
      await html.close();
    }

    await row(badge).click();
    const x = page.getByLabel("X (px)", { exact: true });
    const y = page.getByLabel("Y (px)", { exact: true });
    const mode = page.getByLabel("Mode", { exact: true });
    const save = page.getByRole("button", {
      name: "Save properties",
      exact: true,
    });
    await expect(x).toHaveValue("210");
    const screenshots = process.env.OA_DESIGN_SCREENSHOTS;
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, `geometry-desktop-${browserName}.png`),
      });

    for (const percent of [50, 200]) {
      await zoom(percent);
      const handle = canvas.getByRole("button", {
        name: "Move Available",
        exact: true,
      });
      // Locate the same board again when the zoomed viewport needs panning.
      await expect(handle).toBeEnabled();
      await handle.hover();
      const hit = await handle.boundingBox();
      if (!hit) throw new Error("Move handle missing");
      const mouse = { x: hit.x + hit.width / 2, y: hit.y + hit.height / 2 };
      const before = (await layer(badge))?.placement;
      if (!before) throw new Error("Missing saved placement");
      // The raw coordinate path should give the same design delta at both zooms.
      await page.keyboard.down("Alt");
      await page.mouse.move(mouse.x, mouse.y);
      await page.mouse.down();
      await page.mouse.move(
        mouse.x + (20 * percent) / 100,
        mouse.y + (10 * percent) / 100,
      );
      await page.mouse.up();
      await page.keyboard.up("Alt");
      await expect
        .poll(async () => (await layer(badge))?.placement)
        .toEqual({
          mode: "free",
          x: before.x + 20,
          y: before.y + 10,
        });
    }
    await zoom(100);
    const resize = canvas.getByRole("button", {
      name: "Resize Available",
      exact: true,
    });
    await expect(resize).toBeEnabled();
    await resize.press("Shift+ArrowRight");
    await expect
      .poll(async () => (await inspect()).native.appearance?.[badge]?.value)
      .toMatchObject({
        width: 82,
        widthMode: "fixed",
        heightMode: "hug",
      });
    await expect(x).toHaveValue("250");
    await x.fill("0.5");
    await save.click();
    await expect(page.getByRole("alert")).toContainText("whole numbers");
    await x.fill("0");
    await y.fill("0");
    await save.click();
    await expect
      .poll(async () => (await layer(badge))?.placement)
      .toEqual({ mode: "free", x: 0, y: 0 });
    expect((await layer(badge, first.version))?.placement).toEqual({
      mode: "free",
      x: 216,
      y: 8,
    });

    const handle = canvas.getByRole("button", {
      name: "Move Available",
      exact: true,
    });
    await expect(handle).toBeEnabled();
    const beforeCancel = await inspect();
    for (const reason of [
      "Escape",
      "pointercancel",
      "lostpointercapture",
    ] as const) {
      await handle.hover();
      const hit = await handle.boundingBox();
      if (!hit) throw new Error("Move handle missing");
      await page.mouse.move(hit.x + hit.width / 2, hit.y + hit.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        hit.x + hit.width / 2 + 40,
        hit.y + hit.height / 2 + 24,
      );
      if (reason === "Escape") await page.keyboard.press("Escape");
      else
        await handle.dispatchEvent(reason, {
          pointerId: 1,
          pointerType: "mouse",
        });
      await page.mouse.up();
    }
    expect((await inspect()).version).toBe(beforeCancel.version);

    const parent = page.getByLabel("Parent layer", { exact: true });
    await parent.selectOption("");
    await expect
      .poll(async () => (await layer(badge))?.parentId)
      .toBeUndefined();
    expect(await boundsOf(board, badge)).toEqual([0, 0, 82, 24]);
    await parent.selectOption(card);
    await expect.poll(async () => (await layer(badge))?.parentId).toBe(card);

    for (const committed of [false, true]) {
      await expect(handle).toBeEnabled();
      const previous = await inspect();
      const endpoint = `**${designPath(id)}`;
      const matches = (request: { method(): string; url(): string }) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === designPath(id);
      const firstRequest = page.waitForRequest(matches);
      await page.route(
        endpoint,
        async (route) => {
          if (!matches(route.request())) return route.continue();
          if (committed) expect((await route.fetch()).ok()).toBeTruthy();
          await route.abort();
        },
        { times: 1 },
      );
      await handle.press("ArrowRight");
      const originalCommand = (await firstRequest).postDataJSON();
      const retry = page.getByRole("button", {
        name: "Retry position or size",
        exact: true,
      });
      await expect(retry).toBeVisible();
      await row(label).click();
      await expect(
        canvas.getByRole("button", { name: "Move Available", exact: true }),
      ).toHaveCount(0);
      const retryRequest = page.waitForRequest(matches);
      await retry.click();
      expect((await retryRequest).postDataJSON()).toEqual(originalCommand);
      await expect
        .poll(async () => (await inspect()).version)
        .toBe(previous.version + 1);
      await row(badge).click();
    }
    await expect(x).toHaveValue("2");
    await x.fill("0");
    await save.click();
    await expect(x).toHaveValue("0");
    await expect(save).toBeDisabled();

    await mode.selectOption("flow");
    await save.click();
    await expect
      .poll(async () => (await layer(badge))?.placement)
      .toBeUndefined();
    const flow = await inspect();
    const renamed = DesignCommitSchema.parse(
      (
        await call("design_apply", {
          requestId: randomUUID(),
          baseVersion: flow.version,
          changes: [
            {
              field: designElementField(label),
              revision: flow.native.elements[label].revision,
              value: "Support service",
            },
          ],
        })
      ).structuredContent,
    );
    const otherActor = await call("design_undo", {
      requestId: randomUUID(),
      version: flow.version,
    });
    expect(otherActor.isError).toBeTruthy();
    expect(JSON.stringify(otherActor.content)).toContain(
      "No Design change by this author",
    );
    await page.getByRole("button", { name: `Undo v${flow.version}` }).click();
    await expect
      .poll(async () => (await inspect()).version)
      .toBe(renamed.version + 1);
    const undone = await inspect();
    expect((await layer(badge))?.placement).toEqual({
      mode: "free",
      x: 0,
      y: 0,
    });
    expect((await inspect()).native.elements[label].value).toBe(
      "Support service",
    );

    await page.reload();
    await row(badge).click();
    await mode.selectOption("flow");
    await page.getByLabel("Width sizing", { exact: true }).selectOption("fill");
    await save.click();
    await expect(save).toBeDisabled();
    await expect
      .poll(
        async () =>
          (await inspect()).native.appearance?.[badge]?.value?.widthMode,
      )
      .toBe("fill");
    await expect(
      page.getByRole("button", { name: "Cancel", exact: true }),
    ).toHaveCount(0);
    const beforeConversion = await boundsOf(board, badge, card);
    await mode.selectOption("free");
    await expect(x).toHaveValue(String(beforeConversion[0]));
    await expect(y).toHaveValue(String(beforeConversion[1]));
    const savedConversion = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === designPath(id),
    );
    await save.click();
    expect((await savedConversion).postDataJSON().changes).toHaveLength(2);
    await expect
      .poll(async () => (await inspect()).native.appearance?.[badge]?.value)
      .toMatchObject({
        width: beforeConversion[2],
        widthMode: "fixed",
        heightMode: "hug",
      });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(viewerPath(id, undone.version));
    await expect(board).toBeVisible();
    const layers = page.getByRole("button", {
      name: "Pages and layers",
      exact: true,
    });
    await layers.click();
    await page
      .getByRole("dialog", { name: "Pages and layers" })
      .getByRole("button", { name: "Available Free", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await expect(
      canvas.getByRole("button", { name: "Move Available", exact: true }),
    ).toHaveCount(0);
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, `geometry-phone-viewport-${browserName}.png`),
      });
    await page
      .getByRole("button", { name: "Read-only properties", exact: true })
      .click();
    const readonly = page.getByRole("dialog", { name: "Read-only properties" });
    await expect(readonly).toContainText("X 0px · Y 0px");
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, `geometry-phone-inspect-${browserName}.png`),
      });
    const unavailableOrRendered = await call("design_inspect", {
      boardId,
      version: undone.version,
      preview: true,
    });
    // Local runs can exhaust browser admission or lack a managed renderer.
    // The real browser checks above exercise the same geometry measurement.
    if (!unavailableOrRendered.isError) {
      expect(unavailableOrRendered.structuredContent).toMatchObject({
        preview: { overflow: expect.arrayContaining([negative, after]) },
      });
      expect(unavailableOrRendered.content).toContainEqual(
        expect.objectContaining({
          type: "image",
          mimeType: "image/webp",
        }),
      );
    } else {
      const message = JSON.stringify(unavailableOrRendered.content);
      expect(message).toMatch(
        /rate_limited: The preview browser is busy|rate_limited: The Design preview limit has been reached|storage_unavailable: This instance does not offer server-rendered Design previews|storage_unavailable: The artboard preview could not be rendered/,
      );
      console.log(`Managed browser result for ${browserName}: ${message}`);
    }
    expect((await page.request.get(designPath(id))).ok()).toBe(true);
  } finally {
    await mcp.close();
  }
});

test("legacy renderer keeps Free origins and distinguishes Flow overflow from Free descendants", async ({
  page,
}) => {
  const [pageId, boardId, card, tiny, badge, nested, origin, flow, below] =
    Array.from({ length: 9 }, () => randomUUID());
  const source = initialDesign("blank");
  if (!source.native) throw new Error("Missing native Design");
  source.native.layout.value = [
    {
      id: pageId,
      name: "Services",
      boards: [
        {
          id: boardId,
          name: "Legacy board",
          device: "mobile",
          mode: "authoring",
          elements: [
            { id: card, kind: "container" },
            { id: flow, parentId: card, kind: "text" },
            {
              id: badge,
              parentId: card,
              kind: "rectangle",
              placement: { mode: "free", x: 24, y: 0 },
            },
            {
              id: nested,
              parentId: card,
              kind: "rectangle",
              placement: { mode: "free", x: 0, y: 0 },
            },
            { id: tiny, kind: "container" },
            {
              id: origin,
              kind: "rectangle",
              placement: { mode: "free", x: 0, y: 0 },
            },
            { id: below, parentId: tiny, kind: "rectangle" },
          ],
        },
      ],
    },
  ];
  source.native.elements = Object.fromEntries(
    [
      [card, "Service card"],
      [flow, "Service label"],
      [badge, "Wide badge"],
      [nested, "Nested origin"],
      [tiny, "Overflow card"],
      [origin, "Root origin"],
      [below, "Flow overflow"],
    ].map(([id, value]) => [id, { revision: randomUUID(), value }]),
  );
  source.native.appearance = {
    [card]: {
      revision: randomUUID(),
      value: { width: 100, padding: 20, wrap: false },
    },
    [badge]: {
      revision: randomUUID(),
      value: { width: 300, height: 22, widthMode: "fixed" },
    },
    [nested]: { revision: randomUUID(), value: { width: 20, height: 20 } },
    [origin]: { revision: randomUUID(), value: { width: 18, height: 18 } },
    [tiny]: {
      revision: randomUUID(),
      value: { width: 40, height: 28, padding: 0, wrap: false },
    },
    [below]: {
      revision: randomUUID(),
      value: { width: 20, height: 20, padding: 32 },
    },
  };
  const output = renderDesign(source);
  for (const path of [designBoardPath(boardId), DESIGN_PREVIEW]) {
    await page.setContent(output[path]);
    const board = page.locator("article[data-design-hybrid]");
    await expect(board).toHaveCSS("height", "532px");
    await expect(board).toHaveAttribute("tabindex", "0");
    expect(await boundsOf(board, origin)).toEqual([0, 0, 18, 18]);
    expect(await boundsOf(board, nested, card)).toEqual([0, 0, 20, 20]);
    expect((await boundsOf(board, flow, card)).slice(0, 2)).toEqual([20, 20]);
    expect(await boundsOf(board, badge, card)).toEqual([24, 0, 300, 22]);
    const diagnostic = await page.evaluate<{ overflow: string[] }>(
      designBoardMeasurement({ width: 390, height: 532 }),
    );
    expect(diagnostic.overflow).toContain(tiny);
    expect(diagnostic.overflow).not.toContain(card);
    expect(diagnostic.overflow).not.toContain(badge);
  }
});

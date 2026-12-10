import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  DesignCommitSchema,
  DesignSnapshotSchema,
  viewerPath,
} from "@oa/shared";
import { APP, expect, test } from "./fixtures";

test("reorders by pointer and keyboard, edits composed text, and aligns and groups Free roots", async ({
  page,
  member,
  browserName,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 960 });
  const mcp = new Client({ name: "Remaining editing", version: "1" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  try {
    const [pageId, board, first, second, third, one, two] = Array.from(
      { length: 7 },
      () => randomUUID(),
    );
    const created = DesignCommitSchema.parse(
      (
        await mcp.callTool({
          name: "design_create",
          arguments: {
            requestId: randomUUID(),
            title: "Editing exercise",
            pages: [
              {
                id: pageId,
                name: "Services",
                boards: [
                  {
                    id: board,
                    name: "Card",
                    device: "mobile",
                    size: { width: 390, height: 424 },
                    elements: [
                      { id: first, kind: "text", label: "First line" },
                      {
                        id: one,
                        kind: "rectangle",
                        label: "First badge",
                        placement: { mode: "free", x: 40, y: 160 },
                      },
                      { id: second, kind: "text", label: "Second line" },
                      { id: third, kind: "text", label: "Third line" },
                      {
                        id: two,
                        kind: "rectangle",
                        label: "Second badge",
                        placement: { mode: "free", x: 170, y: 280 },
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
    const inspect = async () => {
      const snapshot = DesignSnapshotSchema.parse(
        (
          await mcp.callTool({
            name: "design_inspect",
            arguments: { id: created.id },
          })
        ).structuredContent,
      );
      if (!snapshot.native) throw new Error("Missing Design");
      return { ...snapshot, native: snapshot.native };
    };
    const layerOrder = async () =>
      (await inspect()).native.layout.value[0].boards[0].elements.map(
        ({ id }) => id,
      );
    const row = (id: string) =>
      page.locator(`[data-design-layer-row="${id}"]:visible`);
    await page.goto(viewerPath(created.id));
    await row(first).click();
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const control = (id: string) =>
      canvas.locator(`[data-design-select="${id}"]`);
    const from = await control(first).boundingBox(),
      to = await control(third).boundingBox();
    if (!from || !to) throw new Error("Missing Flow controls");
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height - 1, {
      steps: 4,
    });
    await expect(page.locator("[data-design-flow-insertion]")).toBeVisible();
    expect((await inspect()).version).toBe(created.version);
    await page.mouse.up();
    await expect.poll(layerOrder).toEqual([second, one, third, first, two]);
    const handle = page.getByRole("button", {
      name: "Reorder First line",
      exact: true,
    });
    await handle.press("Space");
    await handle.press("Home");
    await handle.press("Enter");
    await expect.poll(layerOrder).toEqual([first, one, second, third, two]);
    const before = await inspect();
    await handle.press("Space");
    await handle.press("End");
    await handle.press("Escape");
    expect((await inspect()).version).toBe(before.version);

    const current = await control(first).boundingBox();
    if (!current) throw new Error("Missing reorder target");
    await page.mouse.move(
      current.x + current.width / 2,
      current.y + current.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(0, current.y + current.height / 2);
    await expect(page.locator("[data-design-flow-insertion]")).toHaveCount(0);
    await page.mouse.up();
    expect((await inspect()).version).toBe(before.version);

    await control(first).press("F2");
    const editor = page.getByRole("form", { name: "Edit First line" });
    const text = editor.getByRole("textbox", { name: "Inline layer text" });
    await expect(text).toBeFocused();
    await text.dispatchEvent("compositionstart");
    await text.press("Escape");
    await expect(editor).toBeVisible();
    await text.fill("繁體中文");
    await text.dispatchEvent("compositionend");
    await text.press("Enter");
    await expect(editor).toBeVisible();
    expect((await inspect()).version).toBe(before.version);
    await text.press("Enter");
    await expect
      .poll(async () => (await inspect()).native.elements[first].value)
      .toBe("繁體中文");
    await expect(editor).toHaveCount(0);

    await row(one).click();
    const move = canvas.getByRole("button", {
      name: "Move First badge",
      exact: true,
    });
    await expect(move).toBeEnabled();
    const handleBox = await move.boundingBox();
    const artboardBox = await canvas
      .locator("[data-artboard-content]")
      .boundingBox();
    if (!handleBox || !artboardBox) throw new Error("Missing snap geometry");
    const scale = artboardBox.width / 390;
    const startX = handleBox.x + handleBox.width / 2;
    const startY = handleBox.y + handleBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 32 * scale, startY);
    await expect(canvas.locator("[data-design-snap-guide]")).toHaveCount(1);
    await page.mouse.move(startX + 34 * scale + 7, startY);
    await expect(canvas.locator("[data-design-snap-guide]")).toHaveCount(1);
    await page.keyboard.down("Alt");
    await page.mouse.move(startX + 32 * scale, startY);
    await expect(canvas.locator("[data-design-snap-guide]")).toHaveCount(0);
    await page.keyboard.up("Alt");
    await page.mouse.move(startX + 33 * scale, startY);
    await page.mouse.move(startX + 32 * scale, startY);
    await expect(canvas.locator("[data-design-snap-guide]")).toHaveCount(1);
    const screenshots = process.env.OA_DESIGN_SCREENSHOTS;
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, `remaining-snap-${browserName}.png`),
        animations: "disabled",
      });
    await page.mouse.up();
    await expect
      .poll(
        async () =>
          (await inspect()).native.layout.value[0].boards[0].elements.find(
            ({ id }) => id === one,
          )?.placement?.x,
      )
      .toBe(74);
    const snapped = await inspect();
    await page
      .getByRole("button", { name: `Undo v${snapped.version}`, exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await inspect()).native.layout.value[0].boards[0].elements.find(
            ({ id }) => id === one,
          )?.placement?.x,
      )
      .toBe(40);
    await row(one).click();
    await row(two).click({ modifiers: ["Shift"] });
    await page
      .getByLabel("Align layers", { exact: true })
      .selectOption("x:start");
    const align = page.getByRole("dialog", { name: "Align layers" });
    await align.getByRole("button", { name: "Save", exact: true }).click();
    await expect(align).toHaveCount(0);
    await expect
      .poll(async () =>
        (await inspect()).native.layout.value[0].boards[0].elements
          .filter(({ id }) => id === one || id === two)
          .map(({ placement }) => placement?.x),
      )
      .toEqual([40, 40]);
    const alreadyAligned = (await inspect()).version;
    await page
      .getByLabel("Align layers", { exact: true })
      .selectOption("x:start");
    await expect(align.getByRole("alert")).toContainText("already aligned");
    await expect(
      align.getByRole("button", { name: "Save", exact: true }),
    ).toBeDisabled();
    await align.getByRole("button", { name: "Cancel", exact: true }).click();
    expect((await inspect()).version).toBe(alreadyAligned);
    await page.getByRole("button", { name: "Group", exact: true }).click();
    const group = page.getByRole("dialog", { name: "Group layers" });
    await group.getByRole("button", { name: "Save", exact: true }).click();
    await expect(group).toHaveCount(0);
    const grouped = await inspect();
    const wrapper = grouped.native.layout.value[0].boards[0].elements.find(
      ({ id }) => grouped.native.elements[id]?.value === "Group",
    );
    if (!wrapper) throw new Error("Missing wrapper");
    expect(
      grouped.native.layout.value[0].boards[0].elements
        .filter(({ parentId }) => parentId === wrapper.id)
        .map(({ id }) => id),
    ).toEqual([one, two]);
    await row(wrapper.id).click();
    await page.getByRole("button", { name: "Ungroup", exact: true }).click();
    const ungroup = page.getByRole("dialog", { name: "Ungroup layers" });
    await ungroup.getByRole("button", { name: "Save", exact: true }).click();
    await expect(ungroup).toHaveCount(0);
    const final = await inspect();
    expect(final.native.elements[wrapper.id].value).toBeNull();
    expect(
      final.native.layout.value[0].boards[0].elements
        .filter(({ id }) => id === one || id === two)
        .map(({ placement }) => placement),
    ).toEqual([
      { mode: "free", x: 40, y: 160 },
      { mode: "free", x: 40, y: 280 },
    ]);
  } finally {
    await mcp.close();
  }
});

test("stages cross-parent grouping at tablet width and leaves review read-only", async ({
  page,
  member,
  browserName,
}) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(12_000);
  await page.setViewportSize({ width: 768, height: 900 });
  const mcp = new Client({ name: "Measured tablet editing", version: "1" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  try {
    const [pageId, board, a, b, x, y] = Array.from({ length: 6 }, () =>
      randomUUID(),
    );
    const layout = [
      {
        id: a,
        kind: "container",
        label: "Left container",
        placement: { mode: "free", x: 18, y: 40 },
        appearance: { width: 145, height: 104, padding: 12 },
      },
      {
        id: x,
        kind: "text",
        parentId: a,
        label: "Local text",
        appearance: { widthMode: "fill" },
      },
      {
        id: b,
        kind: "container",
        label: "Right container",
        placement: { mode: "free", x: 204, y: 190 },
        appearance: { width: 141, height: 125, padding: 19 },
      },
      {
        id: y,
        kind: "rectangle",
        parentId: b,
        label: "Local badge",
        placement: { mode: "free", x: -5, y: 25 },
        appearance: { width: 77, height: 42 },
      },
    ];
    const created = DesignCommitSchema.parse(
      (
        await mcp.callTool({
          name: "design_create",
          arguments: {
            requestId: randomUUID(),
            title: "Tablet editing",
            pages: [
              {
                id: pageId,
                name: "Services",
                boards: [
                  {
                    id: board,
                    name: "Mixed roots",
                    device: "mobile",
                    background: "#ffffff",
                    size: { width: 390, height: 424 },
                    elements: layout,
                  },
                ],
              },
            ],
          },
        })
      ).structuredContent,
    );
    const inspect = async () =>
      DesignSnapshotSchema.parse(
        (
          await mcp.callTool({
            name: "design_inspect",
            arguments: { id: created.id },
          })
        ).structuredContent,
      );
    await page.goto(viewerPath(created.id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const widget = canvas.locator("[data-artboard-content]");
    const measure = () =>
      widget.evaluate(
        (frame, ids) => {
          const origin = frame.getBoundingClientRect();
          const zoom = origin.width / (frame as HTMLElement).offsetWidth;
          return ids.map((id) => {
            const box = frame
              .querySelector(`[data-design-element="${id}"]`)
              ?.getBoundingClientRect();
            if (!box) throw new Error("A selected layer shell is missing");
            return [
              box.x - origin.x,
              box.y - origin.y,
              box.width,
              box.height,
            ].map((value) => Math.round(value / zoom));
          });
        },
        [x, y],
      );
    const before = await measure();
    const toolbar = page.getByRole("button", {
      name: "Pages and layers",
      exact: true,
    });
    const drawer = page.getByRole("dialog", { name: "Pages and layers" });
    const row = (id: string) =>
      page.locator(`[data-design-layer-row="${id}"]:visible`);
    if (!(await row(x).isVisible())) await toolbar.click();
    await row(x).click();
    if (!(await row(y).isVisible())) await toolbar.click();
    await row(y).click({ modifiers: ["Shift"] });
    if (await drawer.isVisible()) await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Group", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "Group layers" });
    await expect(
      preview.getByRole("button", { name: "Save", exact: true }),
    ).toBeEnabled();
    expect((await inspect()).version).toBe(created.version);
    const screenshots = process.env.OA_DESIGN_SCREENSHOTS;
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, `remaining-tablet-group-${browserName}.png`),
        animations: "disabled",
      });
    await preview.getByRole("button", { name: "Save", exact: true }).click();
    await expect(preview).toHaveCount(0);
    await expect.poll(measure).toEqual(before);
    const grouped = await inspect();
    const native = grouped.native;
    if (!native) throw new Error("Missing measured layout");
    const selected = native.layout.value[0].boards[0].elements.filter(
      ({ id }) => id === x || id === y,
    );
    expect(selected[0].parentId).toBe(selected[1].parentId);
    expect(native.appearance?.[x]?.value?.widthMode).toBe("fixed");
    expect(native.appearance?.[x]?.value?.heightMode).toBeUndefined();
    expect(native.appearance?.[y]?.value?.widthMode).toBeUndefined();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      page
        .getByRole("button", { name: "Group", exact: true })
        .and(page.locator("button:not([data-design-select])")),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Ungroup", exact: true }),
    ).toHaveCount(0);
    expect((await inspect()).version).toBe(grouped.version);
  } finally {
    await mcp.close();
  }
});

test("preserves realized IDs through mixed grouping and measured Edit Main", async ({
  page,
  member,
  browserName,
}) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(12_000);
  await page.setViewportSize({ width: 1440, height: 960 });
  const mcp = new Client({ name: "Measured linked editing", version: "1" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  try {
    const [
      pageId,
      board,
      root,
      title,
      text,
      badge,
      definition,
      mainRoot,
      mainTitle,
      mainText,
    ] = Array.from({ length: 10 }, () => randomUUID());
    const created = DesignCommitSchema.parse(
      (
        await mcp.callTool({
          name: "design_create",
          arguments: {
            requestId: randomUUID(),
            title: "Linked editing scope",
            pages: [
              {
                id: pageId,
                name: "Linked",
                boards: [
                  {
                    id: board,
                    name: "Linked card",
                    device: "mobile",
                    background: "#ffffff",
                    elements: [
                      {
                        id: root,
                        kind: "container",
                        label: "Service card",
                        appearance: { width: 220, height: 168, padding: 14 },
                      },
                      {
                        id: title,
                        kind: "heading",
                        parentId: root,
                        label: "Services",
                      },
                      {
                        id: text,
                        kind: "text",
                        parentId: root,
                        label: "Service details",
                      },
                      {
                        id: badge,
                        kind: "rectangle",
                        label: "Badge",
                        placement: { mode: "free", x: 260, y: 160 },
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
    const inspect = async () => {
      const parsed = DesignSnapshotSchema.parse(
        (
          await mcp.callTool({
            name: "design_inspect",
            arguments: { id: created.id },
          })
        ).structuredContent,
      );
      if (!parsed.native) throw new Error("Missing native state");
      return { ...parsed, native: parsed.native };
    };
    const baseline = await inspect();
    const promotion = await mcp.callTool({
      name: "design_apply",
      arguments: {
        id: created.id,
        requestId: randomUUID(),
        baseVersion: baseline.version,
        componentOp: {
          kind: "createFromSelection",
          boardId: board,
          rootLayerId: root,
          definitionId: definition,
          name: "Service card Main",
          layoutRevision: baseline.native.layout.revision,
          componentsRevision: baseline.native.components?.revision ?? null,
          nodeIdsByLayerId: {
            [root]: mainRoot,
            [title]: mainTitle,
            [text]: mainText,
          },
        },
      },
    });
    expect(promotion.isError, JSON.stringify(promotion.content)).not.toBe(true);
    await page.goto(viewerPath(created.id));
    const row = (id: string) =>
      page.locator(`[data-design-layer-row="${id}"]:visible`);
    await row(title).click();
    const instance = page.getByRole("form", { name: "Instance properties" });
    await instance.getByLabel(/^Label/).fill("Local services");
    await page
      .getByRole("button", { name: "Edit text on Canvas", exact: true })
      .click();
    const inline = page.getByRole("form", { name: "Edit Services" });
    await expect(inline.getByRole("textbox")).toHaveValue("Local services");
    await inline.getByRole("textbox").fill("Local services revised");
    await expect(instance.getByLabel(/^Label/)).toHaveValue(
      "Local services revised",
    );
    await inline.getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await inspect()).native.components?.value?.instances[root].overrides[
            mainTitle
          ]?.label,
      )
      .toBe("Local services revised");
    await row(root).click();
    await row(badge).click({ modifiers: ["Shift"] });
    await page.getByRole("button", { name: "Group", exact: true }).click();
    const group = page.getByRole("dialog", { name: "Group layers" });
    await group.getByRole("button", { name: "Save", exact: true }).click();
    await expect(group).toHaveCount(0);
    const grouped = await inspect();
    expect(grouped.native.components?.value?.instances[root].layerIds).toEqual({
      [mainRoot]: root,
      [mainTitle]: title,
      [mainText]: text,
    });
    expect(
      grouped.native.layout.value[0].boards[0].elements.find(
        ({ id }) => id === root,
      )?.kind,
    ).toBe("instance");
    await row(root).click();
    await instance
      .getByRole("button", { name: "Edit Main", exact: true })
      .click();
    const main = page.getByRole("region", { name: "Edit Main", exact: true });
    await main.locator(`[data-design-layer-row="${mainText}"]:visible`).click();
    await main
      .locator(`[data-design-select="${mainText}"]:visible`)
      .press("F2");
    const mainEditor = main.getByRole("form", { name: "Edit Service details" });
    await mainEditor.getByRole("textbox").fill("All service details");
    await mainEditor.getByRole("textbox").press("Enter");
    await expect(mainEditor).toHaveCount(0);
    expect((await inspect()).version).toBe(grouped.version);
    await main.getByRole("button", { name: "Save Main", exact: true }).click();
    await expect(main).toHaveCount(0);
    expect(
      (await inspect()).native.components?.value?.definitions[
        definition
      ].nodes.find(({ id }) => id === mainText)?.label,
    ).toBe("All service details");
    await row(root).click();
    await instance
      .getByRole("button", { name: "Edit Main", exact: true })
      .click();
    await main
      .locator(`[data-design-layer-row="${mainTitle}"]:visible`)
      .click();
    await main
      .locator(`[data-design-layer-row="${mainText}"]:visible`)
      .click({ modifiers: ["Shift"] });
    await main.getByRole("button", { name: "Group", exact: true }).click();
    const mainGroup = page.getByRole("dialog", { name: "Group layers" });
    await expect(
      mainGroup.getByRole("button", { name: "Save", exact: true }),
    ).toBeEnabled();
    const screenshots = process.env.OA_DESIGN_SCREENSHOTS;
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, `remaining-main-group-${browserName}.png`),
        animations: "disabled",
      });
    await mainGroup.getByRole("button", { name: "Save", exact: true }).click();
    await expect(main).toHaveCount(0);
    const final = (await inspect()).native.components?.value;
    const wrapper = final?.definitions[definition].nodes.find(
      ({ label }) => label === "Group",
    );
    expect(wrapper).toBeDefined();
    if (!wrapper || !final) throw new Error("Missing measured Main wrapper");
    expect(
      final.definitions[definition].nodes
        .filter(({ parentId }) => parentId === wrapper.id)
        .map(({ id }) => id),
    ).toEqual([mainTitle, mainText]);
    expect(final.instances[root].layerIds).toMatchObject({
      [mainRoot]: root,
      [mainTitle]: title,
      [mainText]: text,
    });
    expect(final.instances[root].layerIds[wrapper.id]).toBeTruthy();
    expect(final.instances[root].overrides[mainTitle]?.label).toBe(
      "Local services revised",
    );
  } finally {
    await mcp.close();
  }
});

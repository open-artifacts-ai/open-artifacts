import { randomUUID } from "node:crypto";
import {
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designAppearanceField,
  designBoardPath,
  designElementField,
  designPath,
  R,
  viewerPath,
} from "@oa/shared";
import { controlTabKey, expect, test } from "./fixtures";

test("Design workspace supports canvas navigation, inspection and phone review", async ({
  browserName,
  page,
  member: _member,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const created = await page.request.post(DESIGN_CREATE_PATH, {
    headers: { "X-OA-Request": "1" },
    data: {
      title: "Release Canvas",
      requestId: randomUUID(),
      template: "blank",
    },
  });
  expect(created.status()).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const path = designPath(id);
  const inspect = async () =>
    DesignSnapshotSchema.parse(await (await page.request.get(path)).json());
  const start = await inspect();
  const a = randomUUID();
  const b = randomUUID();
  const first = randomUUID();
  const second = randomUUID();
  const group = randomUUID();
  const label = randomUUID();
  const duplicate = randomUUID();
  const secondary = randomUUID();
  const repeated = [randomUUID(), randomUUID()];
  const tall = randomUUID();
  const tallName =
    "Tall artboard with a descriptive label that reaches across the canvas";
  const applied = await page.request.post(path, {
    headers: { "X-OA-Request": "1" },
    data: {
      requestId: randomUUID(),
      baseVersion: start.version,
      changes: [
        {
          field: "layout",
          revision: start.native?.layout.revision,
          value: [
            {
              id: a,
              name: "Page 1",
              boards: [
                {
                  id: first,
                  name: "Release desktop",
                  background: "#ffffff",
                  device: "desktop",
                  mode: "authoring",
                  position: { x: 0, y: 90 },
                  size: { width: 310, height: 225 },
                  elements: [
                    { id: group, kind: "container" },
                    { id: label, kind: "heading", parentId: group },
                    { id: secondary, kind: "container" },
                    { id: repeated[0], kind: "heading", parentId: group },
                    { id: repeated[1], kind: "heading", parentId: secondary },
                  ],
                },
                {
                  id: second,
                  name: "Mobile Artboard 2",
                  device: "mobile",
                  mode: "authoring",
                  position: { x: 405, y: 35 },
                  size: { width: 390, height: 540 },
                  background: "#ffffff",
                  elements: [{ id: duplicate, kind: "heading" }],
                },
              ],
            },
            {
              id: b,
              name: "Page 2",
              boards: [
                {
                  id: tall,
                  name: tallName,
                  device: "desktop",
                  size: { width: 450, height: 1300 },
                  elements: [],
                },
              ],
            },
          ],
        },
        { field: designElementField(group), revision: null, value: "Content" },
        {
          field: designElementField(secondary),
          revision: null,
          value: "Secondary section",
        },
        ...repeated.map((id) => ({
          field: designElementField(id),
          revision: null,
          value: "Repeated heading",
        })),
        {
          field: designElementField(label),
          revision: null,
          value: "Release summary",
        },
        {
          field: designElementField(duplicate),
          revision: null,
          value: "Release summary",
        },
        {
          field: designAppearanceField(label),
          revision: null,
          value: { width: 210, fontSize: 23, color: "#21354a" },
        },
      ],
    },
  });
  expect(applied.ok(), await applied.text()).toBe(true);
  const v2 = await inspect();
  const comment = await page.request.post(R.comments(id), {
    headers: { "X-OA-Request": "1" },
    data: {
      body: "Review the release summary",
      anchor: {
        kind: "text",
        version: v2.version,
        exact: "Release summary",
        prefix: "",
        suffix: "",
        elementId: label,
      },
    },
  });
  expect(comment.ok()).toBe(true);

  const shot = async (name: string) => {
    const directory = process.env.OA_DESIGN_SCREENSHOTS;
    await page.screenshot({
      animations: "disabled",
      path: directory
        ? `${directory}/${name}.png`
        : testInfo.outputPath(`${name}.png`),
    });
  };
  await page.goto(viewerPath(id));
  const workspace = page.getByRole("region", { name: "Design workspace" });
  const canvas = workspace.getByRole("region", { name: "Canvas", exact: true });
  const desktop = canvas.getByRole("region", { name: "Release desktop" });
  const transform = () =>
    desktop.evaluate((node) => {
      if (!node.parentElement) throw new Error("Missing canvas transform");
      return getComputedStyle(node.parentElement).transform;
    });
  const sidebar = workspace.getByRole("button", { name: "Pages and layers" });
  const zoom = workspace.getByRole("button", { name: /^Canvas zoom/ });
  await expect(desktop).toBeVisible();
  await sidebar.click();
  await expect(
    workspace.getByRole("complementary", { name: "Properties" }),
  ).toHaveCount(0);
  await shot("desktop-empty");
  await sidebar.click();

  await zoom.click();
  const percentage = page.getByRole("textbox", { name: "Zoom percentage" });
  await expect(percentage).toBeFocused();
  await shot("desktop-zoom");
  await percentage.fill("201%");
  await percentage.press("Enter");
  await expect(page.getByRole("alert")).toContainText("8 to 200");
  await percentage.fill("70%");
  await percentage.press("Enter");
  await expect(zoom).toHaveAccessibleName("Canvas zoom 70%");
  await zoom.press("Enter");
  await percentage.press("Escape");
  await expect(zoom).toBeFocused();
  await zoom.press("ControlOrMeta+0");
  await expect(zoom).toHaveAccessibleName("Canvas zoom 100%");
  await zoom.click();
  await percentage.fill("70");
  await percentage.press("Enter");

  const pan = workspace.getByRole("button", { name: "Pan Canvas" });
  await pan.press("Enter");
  await pan.dispatchEvent("keydown", { key: "Escape", isComposing: true });
  await expect(pan).toHaveAttribute("aria-pressed", "true");
  await pan.press("Escape");
  await expect(pan).toBeFocused();
  await expect(pan).toHaveAttribute("aria-pressed", "false");

  const search = workspace.getByRole("textbox", { name: "Search layers" });
  await search.fill("Repeated heading");
  const initialCamera = await transform();
  for (const [index, parent] of ["Content", "Secondary section"].entries()) {
    const context = `Page 1 / Release desktop / ${parent}`;
    await workspace
      .getByRole("button", { name: `Repeated heading ${context}`, exact: true })
      .click();
    await expect(
      canvas.locator(`[data-design-select="${repeated[index]}"]`),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      workspace.getByRole("button", {
        name: `Locate Repeated heading in ${context}`,
        exact: true,
      }),
    ).toBeVisible();
    expect(await transform()).toBe(initialCamera);
  }
  await shot("same-board-search");
  await search.fill("Release summary");
  const before = await transform();
  const match = workspace.getByRole("button", {
    name: "Release summary Page 1 / Release desktop / Content",
  });
  await match.click();
  expect(await transform()).toBe(before);
  await shot("desktop-design");
  const inspectTab = workspace.getByRole("tab", { name: "Inspect" });
  await inspectTab.click();
  await expect(workspace.getByRole("tabpanel")).toContainText("width: 210px;");
  await expect(workspace.getByRole("tabpanel")).toContainText(
    "color: #21354a;",
  );
  if (page.context().browser()?.browserType().name() === "chromium") {
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    await workspace.getByRole("button", { name: "Copy CSS" }).click();
    await expect(workspace.getByRole("status")).toContainText("CSS copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      "color: #21354a;",
    );
  }
  await shot("desktop-inspect");
  await inspectTab.press("ArrowLeft");
  const designTab = workspace.getByRole("tab", { name: "Design" });
  await expect(designTab).toBeFocused();
  await expect(designTab).toHaveAttribute("aria-selected", "true");
  const draft = workspace.getByLabel("Element text", { exact: true });
  await draft.fill("Unsaved release summary");
  await sidebar.click();
  await sidebar.click();
  await expect(draft).toHaveValue("Unsaved release summary");
  await inspectTab.click();
  await workspace.getByRole("button", { name: "Locate selection" }).click();
  await expect.poll(transform).not.toBe(before);
  const located = await transform();
  const pages = workspace.getByRole("navigation", { name: "Design pages" });
  await pages.getByRole("button", { name: "Page 2" }).click();
  await pages.getByRole("button", { name: "Page 1" }).click();
  expect(await transform()).toBe(located);
  await match.click();
  await designTab.click();
  await expect(draft).toHaveValue("Unsaved release summary");
  await page.locator("[data-versions-chip]").click();
  await expect(draft).toHaveValue("Unsaved release summary");
  await page.getByRole("button", { name: "Close panel" }).click();
  await expect(draft).toHaveValue("Unsaved release summary");
  await draft.dispatchEvent("keydown", { key: "Escape", isComposing: true });
  await expect(draft).toHaveValue("Unsaved release summary");
  await draft.dispatchEvent("keydown", { key: "Escape", keyCode: 229 });
  await expect(draft).toHaveValue("Unsaved release summary");
  await draft.press("Escape");
  await expect(draft).toHaveValue("Release summary");
  await expect(draft).toBeFocused();
  await shot("property-escape");
  await draft.fill("Cancel with Shared styles closed");
  const form = workspace.getByRole("form", { name: "Design properties" });
  await expect(
    form.locator("details").filter({ hasText: "Shared styles" }),
  ).not.toHaveAttribute("open", "");
  const cancel = form.getByRole("button", { name: "Cancel", exact: true });
  for (let tabs = 0; tabs < 40; tabs++) {
    if (await cancel.evaluate((button) => button === document.activeElement))
      break;
    await page.keyboard.press(controlTabKey(browserName));
  }
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(draft).toHaveValue("Release summary");
  await expect(draft).toBeFocused();
  await shot("property-escape-cancel-focus");

  const width = form.getByLabel("Width (px)", { exact: true });
  await width.fill("240");
  await cancel.click();
  await expect(width).toHaveValue("210");
  await expect(width).toBeFocused();
  await shot("property-click-cancel-focus");
  await inspectTab.click();

  await search.fill("");
  await workspace
    .getByRole("button", { name: "Locate Mobile Artboard 2", exact: true })
    .click();
  await designTab.click();
  const preview = workspace
    .getByRole("complementary", { name: "Properties" })
    .getByRole("button", { name: "Preview Artboard" });
  await expect(preview).toBeVisible();
  await expect(
    workspace
      .getByRole("group", { name: "Canvas controls" })
      .getByRole("button", { name: "Preview Artboard" }),
  ).toHaveCount(0);
  const selectedBoard = canvas.getByRole("region", {
    name: "Mobile Artboard 2",
  });
  const resizeBoard = selectedBoard.getByRole("button", {
    name: "Resize Mobile Artboard 2",
  });
  await expect(selectedBoard.locator("[data-artboard-content]")).toHaveCSS(
    "outline-color",
    "rgb(35, 80, 208)",
  );
  await expect(resizeBoard.locator("span")).toHaveCSS(
    "background-color",
    "rgb(35, 80, 208)",
  );
  await resizeBoard.click({ trial: true });
  await shot("desktop-artboard-design");
  const boardWidth = form.getByLabel("Width", { exact: true });
  await boardWidth.fill("420");
  await preview.click();
  const boardPreview = page.getByRole("dialog", { name: "Mobile Artboard 2" });
  await expect(boardPreview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(boardPreview).toBeHidden();
  await expect(preview).toBeFocused();
  await expect(boardWidth).toHaveValue("420");
  await boardWidth.press("Escape");
  await expect(boardWidth).toHaveValue("390");
  await expect(boardWidth).toBeFocused();
  await inspectTab.click();
  await expect(
    workspace.getByRole("tabpanel", { name: "Inspect" }),
  ).toContainText("390px × 540px");
  await shot("desktop-artboard-inspect");
  await search.fill("Release summary");
  await match.click();

  await page.setViewportSize({ width: 1024, height: 720 });
  await expect(sidebar).toHaveAttribute("aria-expanded", "false");
  await sidebar.click();
  await match.click();
  await expect(sidebar).toHaveAttribute("aria-expanded", "true");
  await page.locator("[data-versions-chip]").click();
  await expect(sidebar).toHaveAttribute("aria-expanded", "false");
  const tools = workspace.getByRole("group", { name: "Canvas tools" });
  for (const name of [
    "Select",
    "Artboard and container",
    "Text",
    "Shapes and controls",
    "Pan Canvas",
  ]) {
    const tool = tools.getByRole("button", { name, exact: true });
    await expect(tool).toBeInViewport({ ratio: 1 });
    expect(
      await tool.evaluate((button) => {
        const box = button.getBoundingClientRect();
        return button.contains(
          document.elementFromPoint(
            box.left + box.width / 2,
            box.top + box.height / 2,
          ),
        );
      }),
    ).toBe(true);
  }
  await shot("1024-versions-dock");
  await sidebar.click();
  const narrowLayers = page.getByRole("dialog", { name: "Pages and layers" });
  const drawerSearch = narrowLayers.getByRole("textbox", {
    name: "Search layers",
  });
  await expect(drawerSearch).toHaveValue("Release summary");
  await expect(
    narrowLayers.getByRole("button", {
      name: "Release summary Page 1 / Release desktop / Content",
    }),
  ).toHaveAttribute("aria-pressed", "true");
  await drawerSearch.fill("Repeated heading");
  await expect(
    narrowLayers.getByRole("button", {
      name: "Repeated heading Page 1 / Release desktop / Secondary section",
      exact: true,
    }),
  ).toBeVisible();
  await shot("1024-versions-layers-drawer");
  await drawerSearch.press("Escape");
  await expect(narrowLayers).toBeHidden();
  await expect(sidebar).toBeFocused();
  await page.getByRole("button", { name: "Close panel" }).click();
  await expect(search).toHaveValue("Repeated heading");
  await expect(sidebar).toHaveAttribute("aria-expanded", "true");
  await sidebar.click();
  await expect(inspectTab).toBeVisible();
  await shot("narrow-inspect");

  await page.setViewportSize({ width: 768, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(inspectTab).toBeVisible();
  await expect(workspace).toHaveCSS("background-color", "rgb(19, 21, 24)");
  await sidebar.click();
  await search.fill("");
  await pages.getByRole("button", { name: "Page 2" }).click();
  await workspace
    .getByRole("button", { name: `Locate ${tallName}`, exact: true })
    .click();
  await sidebar.click();
  await zoom.click();
  await page.getByRole("button", { name: "Fit all Artboards" }).click();
  const tallTitle = canvas.getByRole("button", { name: tallName, exact: true });
  const zoomBounds = await zoom.boundingBox();
  const titleBounds = await tallTitle.boundingBox();
  if (!zoomBounds || !titleBounds)
    throw new Error("Missing workspace geometry");
  // The zoom sits top-right, or in the bottom pill when HTML artboard chrome
  // is on (#4246): either way the board title never collides with it.
  expect(
    zoomBounds.x >= titleBounds.x + titleBounds.width ||
      zoomBounds.x + zoomBounds.width <= titleBounds.x ||
      zoomBounds.y >= titleBounds.y + titleBounds.height ||
      zoomBounds.y + zoomBounds.height <= titleBounds.y,
  ).toBe(true);
  const locate = workspace.getByRole("button", { name: "Locate selection" });
  const locateBounds = await locate.boundingBox();
  if (!locateBounds) throw new Error("Missing Locate selection geometry");
  expect(
    locateBounds.x >= titleBounds.x + titleBounds.width ||
      locateBounds.x + locateBounds.width <= titleBounds.x ||
      locateBounds.y >= titleBounds.y + titleBounds.height ||
      locateBounds.y + locateBounds.height <= titleBounds.y,
  ).toBe(true);
  await tallTitle.click({ trial: true });
  await locate.click({ trial: true });
  await zoom.click({ trial: true });
  await shot("768-dark-fit-all");
  await page.mouse.move(
    titleBounds.x + 10,
    titleBounds.y + titleBounds.height + 30,
  );
  await page.mouse.wheel(0, 260);
  await expect
    .poll(() =>
      tallTitle.evaluate((button) => {
        const box = button.getBoundingClientRect();
        return !button.contains(
          document.elementFromPoint(box.left + 10, box.top + box.height / 2),
        );
      }),
    )
    .toBe(true);
  await shot("768-dark-pan-under-chrome");
  await sidebar.click();
  await pages.getByRole("button", { name: "Page 1" }).click();
  await search.fill("Release summary");
  await match.click();
  await sidebar.click();
  await shot("narrow-dark-768");
  await page.emulateMedia({ colorScheme: "light" });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    workspace.getByRole("button", { name: "Artboard and container" }),
  ).toHaveCount(0);
  await expect(
    workspace.getByRole("button", { name: "Save properties" }),
  ).toHaveCount(0);
  await sidebar.dispatchEvent("pointerdown", { pointerType: "touch" });
  await expect(
    workspace.getByText("Pages and layers", { exact: true }),
  ).toBeVisible();
  await sidebar.dispatchEvent("pointerup", { pointerType: "touch" });
  await sidebar.dispatchEvent("click", { detail: 1 });
  await expect(
    page.getByRole("dialog", { name: "Pages and layers" }),
  ).toHaveCount(0);
  await sidebar.click();
  const drawer = page.getByRole("dialog", { name: "Pages and layers" });
  await expect(drawer).toBeVisible();
  await drawer.getByRole("textbox", { name: "Search layers" }).fill("");
  await drawer
    .getByRole("button", { name: "Locate Mobile Artboard 2" })
    .click();
  await expect(drawer).toBeHidden();
  await expect(sidebar).toBeFocused();
  await shot("mobile-canvas");
  const readOnly = workspace.getByRole("button", {
    name: "Read-only properties",
  });
  await readOnly.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Read-only properties" }),
  ).toContainText("390px × 540px");
  await shot("mobile-properties");
  await page.keyboard.press("Escape");
  await expect(readOnly).toBeFocused();
  await workspace
    .getByRole("button", { name: "Comments", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Show in page: Release summary" })
    .click();
  await expect(
    canvas.locator(`[data-design-select="${label}"]`),
  ).toHaveAttribute("aria-pressed", "true");
  const comments = page.getByRole("complementary", {
    name: "Side panel",
    exact: true,
  });
  await expect(comments).toBeVisible();
  // Locating scrolls the card under the pointer. Main's participant hover
  // card owns its first Escape (#2247); close that hover before testing the sheet.
  await page.mouse.move(0, 0);
  await expect(page.locator("[data-person-card]")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(comments).toBeHidden();
  await expect(
    workspace.getByRole("button", { name: "Comments", exact: true }),
  ).toBeFocused();
  expect((await inspect()).version).toBe(v2.version);

  const next = await page.request.post(path, {
    headers: { "X-OA-Request": "1" },
    data: {
      requestId: randomUUID(),
      baseVersion: v2.version,
      changes: [
        {
          field: designElementField(label),
          revision: v2.native?.elements[label].revision,
          value: "Revised summary",
        },
      ],
    },
  });
  expect(next.ok()).toBe(true);
  await page.reload();
  // The native Canvas replaces the initial viewer shell after the source loads.
  await expect(
    canvas.getByRole("button", { name: "Revised summary", exact: true }),
  ).toBeVisible();
  const versionsChip = page.locator("[data-versions-chip]");
  await versionsChip.click();
  await expect(versionsChip).toHaveAttribute("aria-expanded", "true");
  const versions = page.getByRole("complementary", { name: "Side panel" });
  await versions.getByRole("button", { name: /^v2\s*·/ }).click();
  await expect(page).toHaveURL(new RegExp(`${viewerPath(id, 2)}`));
  await expect(
    canvas.getByRole("button", { name: "Release summary", exact: true }),
  ).toHaveCount(2);
  // On 390px phones, picking a version in the flat Versions sheet auto-closes it.
  await versionsChip.click();
  await expect(versionsChip).toHaveAttribute("aria-expanded", "true");
  await versions.getByRole("link", { name: "Compare with current" }).click();
  await expect(page).toHaveURL(/\/diff\/2\/3$/);
  await expect(
    page
      .frameLocator('iframe[title="Preview of v2"]')
      .getByRole("heading", { name: "Release summary" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "B · v3" }).click();
  await expect(
    page
      .frameLocator('iframe[title="Preview of v3"]')
      .getByRole("heading", { name: "Revised summary" }),
  ).toBeVisible();
  await shot("mobile-compare");

  await page.setViewportSize({ width: 768, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(viewerPath(id));
  await sidebar.click();
  await search.fill("");
  await pages.getByRole("button", { name: "Page 2" }).click();
  await workspace
    .getByRole("button", { name: `Locate ${tallName}`, exact: true })
    .click();
  await sidebar.click();
  await zoom.click();
  await page.getByRole("button", { name: "Fit all Artboards" }).click();
  const handle = canvas.getByRole("button", { name: `Resize ${tallName}` });
  const dock = workspace
    .getByRole("group", { name: "Canvas controls" })
    .locator("..");
  const handleBox = await handle.boundingBox();
  const dockBox = await dock.boundingBox();
  const actionsBox = await dock
    .getByRole("button", { name: "Artboard actions" })
    .boundingBox();
  if (!handleBox || !dockBox || !actionsBox)
    throw new Error("Missing resize, dock or Artboard actions bounds");
  expect(handleBox.width).toBeCloseTo(44, 0);
  expect(handleBox.height).toBeCloseTo(44, 0);
  expect(handleBox.y + handleBox.height).toBeLessThan(
    Math.min(dockBox.y, actionsBox.y),
  );
  // Start from the edge that previously sat underneath the dock.
  const startX = handleBox.x + 4;
  const startY = handleBox.y + handleBox.height / 2;
  expect(
    await handle.evaluate(
      (button, [x, y]) => button.contains(document.elementFromPoint(x, y)),
      [startX, startY],
    ),
  ).toBe(true);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 24, startY - 24, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const snapshot = await inspect();
      return snapshot.native?.layout.value
        .flatMap(({ boards }) => boards)
        .find(({ id }) => id === tall)?.size?.height;
    })
    .toBeLessThan(1300);
  await expect(
    workspace.getByRole("region", { name: "Canvas", exact: true }),
  ).not.toHaveAttribute("data-design-saving");
  await shot("768-dark-resize-persisted");
});

test("rectangle and ellipse use persisted shape properties and pinned HTML", async ({
  page,
  browserName,
  member: _member,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const created = await page.request.post(DESIGN_CREATE_PATH, {
    headers: { "X-OA-Request": "1" },
    data: {
      title: "Shape authoring",
      requestId: randomUUID(),
      template: "blank",
    },
  });
  expect(created.status()).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const inspect = async () =>
    DesignSnapshotSchema.parse(
      await (await page.request.get(designPath(id))).json(),
    );
  await page.goto(viewerPath(id));
  await page.getByRole("button", { name: "Artboard and container" }).click();
  await page.getByRole("menuitem", { name: "Desktop Artboard" }).click();
  const canvas = page.getByRole("region", { name: "Canvas", exact: true });
  await expect(
    canvas.getByRole("region", { name: "Desktop Artboard 1" }),
  ).toBeVisible();
  const saving = canvas;
  await expect(saving).not.toHaveAttribute("data-design-saving");
  const shapes = page.getByRole("button", { name: "Shapes and controls" });
  const saved: { id: string; version: number; color: string }[] = [];
  for (const [name, fill, color] of [
    ["Rectangle", "#123456", "rgb(18, 52, 86)"],
    ["Ellipse", "#345678", "rgb(52, 86, 120)"],
  ]) {
    await shapes.click();
    const shapeGroup = page.getByRole("group", { name: "Shapes", exact: true });
    await expect(shapeGroup.getByRole("menuitem")).toHaveCount(2);
    await expect(
      shapeGroup.getByRole("menuitem", { name: "Rectangle" }),
    ).toBeEnabled();
    await expect(
      shapeGroup.getByRole("menuitem", { name: "Ellipse" }),
    ).toBeEnabled();
    await expect(
      page
        .getByRole("group", { name: "Controls and media", exact: true })
        .getByRole("menuitem"),
    ).toHaveCount(3);
    await expect(
      page.getByRole("menuitem", { name: /^(Line|Arrow|Path)$/ }),
    ).toHaveCount(0);
    if (name === "Rectangle" && process.env.OA_DESIGN_SCREENSHOTS) {
      await page.screenshot({
        path: `${process.env.OA_DESIGN_SCREENSHOTS}/desktop-shapes-menu.png`,
        animations: "disabled",
      });
    }
    await shapeGroup.getByRole("menuitem", { name, exact: true }).click();
    const shape = canvas.getByRole("button", { name, exact: true });
    await expect(shape).toHaveAttribute("aria-pressed", "true");
    const surface = shape.locator("..");
    const layerId = await shape.getAttribute("data-design-select");
    if (!layerId) throw new Error("Expected the selected shape's layer ID");
    const properties = page.getByRole("tabpanel", { name: "Design" });
    const width = properties.getByLabel("Width (px)", { exact: true });
    await expect(
      properties.getByRole("heading", { name, exact: true }),
    ).toBeVisible();
    await expect(width).toBeEnabled();
    const height = properties.getByLabel("Height (px)", { exact: true });
    const picker = properties.getByLabel("Pick fill color", { exact: true });
    const hex = properties.getByLabel("Fill (hex)", { exact: true });
    await expect(height).toHaveAttribute("placeholder", "Auto · 64 px");
    await expect(height).toHaveValue("");
    await expect(picker).toHaveValue("#dbe5ff");
    await height.fill("72");
    await expect(height).toHaveValue("72");
    await picker.fill(fill);
    await expect(hex).toHaveValue(fill);
    await properties
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(surface).toHaveCSS("width", "96px");
    await expect(surface).toHaveCSS("height", "64px");
    await expect(height).toHaveAttribute("placeholder", "Auto · 64 px");
    await expect(picker).toHaveValue("#dbe5ff");
    await expect(hex).toHaveValue("");
    await width.fill("120");
    if (name === "Rectangle") await picker.fill(fill);
    else {
      await hex.fill(fill);
      await height.fill("72");
    }
    await expect(picker).toHaveValue(fill);
    if (name === "Rectangle")
      await properties
        .getByLabel("Corner radius (px)", { exact: true })
        .fill("8");
    await properties.getByRole("button", { name: "Save properties" }).click();
    await expect(surface).toHaveCSS("width", "120px");
    await expect(surface).toHaveCSS("background-color", color);
    await expect(saving).not.toHaveAttribute("data-design-saving");
    if (name === "Rectangle") {
      const locate = page.getByRole("button", {
        name: "Locate selection",
        exact: true,
      });
      const comment = page.getByRole("button", {
        name: "Comment on element",
        exact: true,
      });
      const zoom = page.getByRole("button", { name: /^Canvas zoom/ });
      const checkToolbar = async () => {
        await expect
          .poll(async () => {
            const [target, actions, viewport, zoomBox] = await Promise.all([
              surface.boundingBox(),
              locate.locator("..").boundingBox(),
              canvas.boundingBox(),
              zoom.boundingBox(),
            ]);
            if (!target || !actions || !viewport || !zoomBox) return false;
            const gap = (
              a: NonNullable<typeof target>,
              b: NonNullable<typeof target>,
            ) =>
              Math.hypot(
                Math.max(0, a.x - b.x - b.width, b.x - a.x - a.width),
                Math.max(0, a.y - b.y - b.height, b.y - a.y - a.height),
              );
            return (
              gap(target, actions) > 0 &&
              gap(target, actions) <= 34 &&
              gap(zoomBox, actions) > 0 &&
              actions.x >= viewport.x &&
              actions.x + actions.width <= viewport.x + viewport.width
            );
          })
          .toBe(true);
        await locate.click({ trial: true });
        await comment.click({ trial: true });
      };
      await checkToolbar();
      await expect(height).toHaveAttribute("placeholder", "Auto · 64 px");
      for (const label of [
        "Width (px)",
        "Height (px)",
        "Corner radius (px)",
        "Fill (hex)",
      ]) {
        const control = properties.getByLabel(label, { exact: true });
        await expect(control).toBeInViewport({ ratio: 1 });
        await control.click({ trial: true });
      }
      if (process.env.OA_DESIGN_SCREENSHOTS)
        await page.screenshot({
          path: `${process.env.OA_DESIGN_SCREENSHOTS}/desktop-rectangle-design-${browserName}.png`,
          animations: "disabled",
        });
      await page.setViewportSize({ width: 768, height: 820 });
      await page.emulateMedia({ colorScheme: "dark" });
      await checkToolbar();
      if (process.env.OA_DESIGN_SCREENSHOTS)
        await page.screenshot({
          path: `${process.env.OA_DESIGN_SCREENSHOTS}/narrow-dark-rectangle-${browserName}.png`,
          animations: "disabled",
        });
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.emulateMedia({ colorScheme: "light" });
    } else {
      await expect(height).toHaveValue("72");
      await expect(surface).toHaveCSS("height", "72px");
    }
    const snapshot = await inspect();
    const board = snapshot.native?.layout.value[0].boards[0];
    if (!board) throw new Error("Expected the shape's artboard");
    const html = await page.request.get(
      R.versionFile(id, snapshot.version, designBoardPath(board.id)),
    );
    expect(html.ok()).toBe(true);
    const preview = await page.context().newPage();
    try {
      await preview.setContent(await html.text());
      const rendered = preview.locator(`[data-design-element="${layerId}"]`);
      await expect(rendered).toHaveCSS("width", "120px");
      await expect(rendered).toHaveCSS("background-color", color);
      await expect(rendered).toHaveCSS(
        "border-radius",
        name === "Rectangle" ? "8px" : "50%",
      );
    } finally {
      await preview.close();
    }
    await properties
      .getByRole("button", { name: `Undo v${snapshot.version}` })
      .click();
    await expect(surface).toHaveCSS("width", "96px");
    saved.push({ id: layerId, version: snapshot.version, color });
  }
  const inspectTab = page.getByRole("tab", { name: "Inspect" });
  await inspectTab.click();
  const handoff = page.getByRole("tabpanel", { name: "Inspect" });
  await expect(handoff).toContainText("Size 96px × 64px");
  await page
    .getByRole("complementary", { name: "Pages and layers" })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Remove Ellipse?" })
    .getByRole("button", { name: "Remove layers" })
    .click();
  await expect(
    canvas.getByRole("button", { name: "Ellipse", exact: true }),
  ).toHaveCount(0);
  await expect(handoff).toContainText("Size 768px × 432px");
  for (const shape of saved) {
    await page.goto(viewerPath(id, shape.version));
    const pinned = canvas.locator(`[data-design-select="${shape.id}"]`);
    await expect(pinned.locator("..")).toHaveCSS(
      "background-color",
      shape.color,
    );
    await expect(pinned.locator("..")).toHaveCSS("width", "120px");
    await expect(shapes).toHaveCount(0);
  }
});

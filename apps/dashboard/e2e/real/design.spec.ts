import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { designBoardMeasurement } from "@oa/render/design";
import {
  ContentUrlSchema,
  DESIGN_ASSET,
  DESIGN_CREATE_PATH,
  DESIGN_PREVIEW,
  type DesignApplyChangesSchema,
  DesignApplySchema,
  DesignCommitSchema,
  type DesignFieldApply,
  DesignHandoffSchema,
  type DesignLayout,
  DesignSnapshotSchema,
  designAppearanceField,
  designBoardPath,
  designElementField,
  designPath,
  diffPath,
  LIMITS,
  R,
  UploadCreatedSchema,
  viewerPath,
} from "@oa/shared";
import type { APIResponse, Page } from "@playwright/test";
import type { z } from "zod";
import {
  APP,
  artifactFrame,
  controlTabKey,
  createToken,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
} from "./fixtures";

test("ordered layer selection saves one guarded appearance batch and supports actor Undo", async ({
  page,
  browser,
  member,
}) => {
  const created = await page.request.post(DESIGN_CREATE_PATH, {
    headers: { "X-OA-Request": "1" },
    data: {
      title: "Batch appearance",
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
  const first = randomUUID();
  const second = randomUUID();
  const boardId = randomUUID();
  const seeded = await page.request.post(designPath(id), {
    headers: { "X-OA-Request": "1" },
    data: {
      requestId: randomUUID(),
      baseVersion: 1,
      changes: [
        {
          field: "layout",
          revision: (await inspect()).native?.layout.revision,
          value: [
            {
              id: randomUUID(),
              name: "Batch page",
              boards: [
                {
                  id: boardId,
                  name: "Batch board",
                  device: "desktop",
                  mode: "authoring",
                  background: "#f1f5f9",
                  elements: [first, second].map((id) => ({
                    id,
                    kind: "rectangle",
                  })),
                },
              ],
            },
          ],
        },
        ...[first, second].flatMap((layer, index) => [
          {
            field: designElementField(layer),
            revision: null,
            value: `Shape ${index + 1}`,
          },
          {
            field: designAppearanceField(layer),
            revision: null,
            value: {
              fill: index ? "#00aa00" : "#aa0000",
              width: 160,
              height: 60,
            },
          },
        ]),
      ],
    },
  });
  expect(seeded.ok()).toBeTruthy();
  const source = await inspect();
  const peerContext = await browser.newContext();
  const mcp = new Client({ name: "Batch permission setup", version: "1.0.0" });
  try {
    const peer = await peerContext.newPage();
    const email = freshEmail("design-batch-peer");
    await loginAs(peer, email, "member");
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", APP), {
        requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
      }),
    );
    expect(
      (
        await mcp.callTool({
          name: "share_artifact",
          arguments: { id, email, role: "editor" },
        })
      ).isError,
    ).toBeFalsy();

    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const one = canvas.locator(`[data-design-select="${first}"]`);
    const two = canvas.locator(`[data-design-select="${second}"]`);
    await one.click();
    await two.click({ modifiers: ["Shift"] });
    await expect(one).toHaveAttribute("aria-pressed", "true");
    await expect(two).toHaveAttribute("aria-pressed", "true");
    const layers = page.getByRole("region", { name: "Batch board layers" });
    await expect(
      layers.getByRole("button", { name: /^Shape 1/ }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      layers.getByRole("button", { name: /^Shape 2/ }),
    ).toHaveAttribute("aria-pressed", "true");
    const batchAction = page.getByRole("button", {
      name: "Edit selected layers",
    });
    const batchHitArea = await batchAction.boundingBox();
    expect(batchHitArea?.width).toBeGreaterThanOrEqual(40);
    expect(batchHitArea?.height).toBeGreaterThanOrEqual(40);
    await batchAction.click();
    await expect(page.getByRole("tab", { name: "Design" })).toBeFocused();
    const fill = page.getByLabel("Fill (hex)", { exact: true });
    await expect(fill).toHaveAttribute("placeholder", "Mixed");
    await fill.fill("#112233");
    await fill.press("Delete");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const save = page.getByRole("button", { name: "Save properties" });
    const lostResponse = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === designPath(id),
    );
    await page.route(
      `**${designPath(id)}`,
      async (route) => {
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        await route.abort();
      },
      { times: 1 },
    );
    await save.click();
    const request = (await lostResponse).postDataJSON();
    expect(
      request.changes.map(({ field }: { field: string }) => field),
    ).toEqual([designAppearanceField(first), designAppearanceField(second)]);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(fill).toHaveValue("#112233");
    await one.press("Escape");
    await expect(page.getByRole("tab", { name: "Design" })).toHaveCount(0);
    await one.click();
    await two.click({ modifiers: ["Shift"] });
    await expect(fill).toHaveValue("#112233");
    const retry = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === designPath(id),
    );
    await save.click();
    expect((await retry).postDataJSON()).toEqual(request);
    const batchVersion = source.version + 1;
    await expect(
      page.getByRole("button", { name: `Undo v${batchVersion}` }),
    ).toBeVisible();
    const committed = await inspect();
    expect(committed.version).toBe(batchVersion);
    for (const layer of [first, second]) {
      expect(committed.native?.appearance?.[layer].value?.fill).toBe("#112233");
    }

    await expect(
      page.getByRole("button", { name: `Undo v${batchVersion}` }),
    ).toBeEnabled();
    await two.press("ControlOrMeta+z");
    await expect
      .poll(async () => (await inspect()).version)
      .toBe(batchVersion + 1);
    const undone = await inspect();
    expect(undone.native?.appearance?.[first].value?.fill).toBe("#aa0000");
    expect(undone.native?.appearance?.[second].value?.fill).toBe("#00aa00");

    await fill.fill("#334455");
    const peerEdit = await peer.request.post(designPath(id), {
      headers: { "X-OA-Request": "1" },
      data: {
        requestId: randomUUID(),
        baseVersion: undone.version,
        changes: [
          {
            field: designAppearanceField(second),
            revision: undone.native?.appearance?.[second].revision,
            value: {
              ...undone.native?.appearance?.[second].value,
              fill: "#445566",
            },
          },
        ],
      },
    });
    expect(peerEdit.ok()).toBeTruthy();
    await save.click();
    await expect(page.getByRole("alert")).toContainText("Another edit");
    await expect(fill).toHaveValue("#334455");
    const conflicted = await inspect();
    expect(conflicted.version).toBe(undone.version + 1);
    expect(conflicted.native?.appearance?.[first].value?.fill).toBe("#aa0000");
    expect(conflicted.native?.appearance?.[second].value?.fill).toBe("#445566");

    await page.getByRole("button", { name: "Cancel" }).click();
    await one.click();
    await expect(
      page.getByRole("button", { name: "Remove", exact: true }),
    ).toBeEnabled();
    await one.dispatchEvent("keydown", { key: "Delete", isComposing: true });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await one.press("Delete");
    const remove = page.getByRole("dialog", { name: "Remove Shape 1?" });
    await expect(remove).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(remove).toBeHidden();
    await expect(one).toBeFocused();
    expect((await inspect()).version).toBe(conflicted.version);

    await two.click({ modifiers: ["Shift"] });
    await fill.fill("#778899");
    const layout = conflicted.native?.layout;
    if (!layout) throw new Error("Missing Layout");
    const removedTarget = await peer.request.post(designPath(id), {
      headers: { "X-OA-Request": "1" },
      data: {
        requestId: randomUUID(),
        baseVersion: conflicted.version,
        changes: [
          {
            field: "layout",
            revision: layout.revision,
            value: layout.value.map((entry) => ({
              ...entry,
              boards: entry.boards.map((board) => ({
                ...board,
                elements: board.elements.filter(({ id }) => id !== second),
              })),
            })),
          },
          {
            field: designElementField(second),
            revision: conflicted.native?.elements[second].revision,
            value: null,
          },
          {
            field: designAppearanceField(second),
            revision: conflicted.native?.appearance?.[second].revision,
            value: null,
          },
        ],
      },
    });
    expect(removedTarget.ok()).toBeTruthy();
    await save.click();
    await expect(page.getByRole("alert")).toContainText("Another edit");
    await page
      .getByRole("button", { name: "Use current version as base" })
      .click();
    await expect(page.getByRole("alert")).toContainText(
      "A drafted item was removed",
    );
    await expect(save).toBeDisabled();
    expect((await inspect()).version).toBe(conflicted.version + 1);

    await page.goto(viewerPath(id, source.version));
    await one.click();
    await one.press("Delete");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Save properties" }),
    ).toHaveCount(0);
    expect((await inspect()).version).toBe(conflicted.version + 1);
  } finally {
    await mcp.close();
    await peerContext.close();
  }
});

test("authors and reopens desktop and mobile UI through Canvas and HTTP MCP", async ({
  browserName,
  page,
  member,
}) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(12_000);
  await page.goto("/");
  await page.getByRole("button", { name: "New Design" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Workspace settings");
  await page.getByRole("button", { name: "Create Design" }).click();
  await expect(page).toHaveURL(/\/a\/[A-Za-z0-9_-]+/);
  const id = new URL(page.url()).pathname.split("/")[2];
  const client = new Client({ name: "Design authoring", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: { id, ...args } });
  const inspect = async (version?: number) =>
    DesignSnapshotSchema.parse(
      (await call("design_inspect", { version })).structuredContent,
    );
  const canvas = page.getByRole("region", { name: "Canvas", exact: true });
  const desktop = canvas.getByRole("region", { name: "Desktop Artboard 1" });
  const mobile = canvas.getByRole("region", { name: "Mobile Artboard 2" });
  const add = page.getByRole("button", {
    name: "Artboard and container",
    exact: true,
  });
  const properties = page.getByRole("complementary", { name: "Properties" });
  const tools = page.getByRole("group", { name: "Canvas tools" });
  const screenshotDir = process.env.OA_DESIGN_SCREENSHOTS;
  const save = page.getByRole("button", {
    name: "Save properties",
    exact: true,
  });
  const field = (label: string) => page.getByLabel(label, { exact: true });
  const layer = (id: string) => canvas.locator(`[data-design-select="${id}"]`);
  const addLayer = async (
    kind: string,
    label?: string,
    style: Record<string, string> = {},
    probe?: { pending: () => Promise<void>; beforeSave: () => Promise<void> },
  ) => {
    const insert = tools.getByRole("button", {
      name:
        kind === "container"
          ? "Artboard and container"
          : kind === "text" || kind === "heading"
            ? "Text"
            : "Shapes and controls",
      exact: true,
    });
    await insert.click();
    const request = page.waitForRequest(
      (r) =>
        r.method() === "POST" && new URL(r.url()).pathname === designPath(id),
    );
    await page
      .getByRole("menuitem", {
        name: kind[0].toUpperCase() + kind.slice(1),
        exact: true,
      })
      .click();
    const command = DesignApplySchema.parse((await request).postDataJSON());
    if (!("changes" in command))
      throw new Error("Layer insertion must submit a field batch");
    const newField = command.changes.find(({ field }) =>
      field.startsWith("element."),
    );
    if (!newField || typeof newField.value !== "string")
      throw new Error("Missing inserted layer identity");
    const layerId = newField.field.slice("element.".length);
    await probe?.pending();
    await expect(layer(layerId)).toHaveAttribute("aria-pressed", "true");
    await expect(
      properties.getByRole("heading", { name: newField.value, exact: true }),
    ).toBeVisible();
    const form = properties.locator(
      `form[data-design-properties-target="${layerId}"]`,
    );
    await expect(form.locator(`[name="${newField.field}"]`)).toBeEnabled();
    const targetField = (name: string) =>
      form.getByLabel(name, { exact: true });

    if (label !== undefined) {
      const control =
        kind === "image"
          ? "Image description"
          : ["container", "ellipse", "rectangle"].includes(kind)
            ? "Layer name"
            : "Element text";
      await targetField(control).fill(label);
    }
    for (const [name, value] of Object.entries(style)) {
      const control = targetField(name);
      if (await control.evaluate((node) => node.tagName === "SELECT"))
        await control.selectOption(value);
      else await control.fill(value);
    }
    if (label !== undefined || Object.keys(style).length) {
      await probe?.beforeSave();
      await save.click();
      await expect(save).toBeDisabled();
      await expect(
        properties.getByRole("button", { name: "Cancel", exact: true }),
      ).toHaveCount(0);
    }
    return layerId;
  };
  const selectBoard = async (name: string) => {
    const drawer = page.getByRole("button", {
      name: "Pages and layers",
      exact: true,
    });
    if ((await page.viewportSize())?.width === 390) await drawer.click();
    await page
      .getByRole("button", { name: `Locate ${name}`, exact: true })
      .click();
  };
  try {
    await add.click();
    await page
      .getByRole("menuitem", { name: "Desktop Artboard", exact: true })
      .click();
    await expect(desktop.locator("[data-design-element]")).toHaveCount(0);
    await expect(properties).toBeVisible();
    const breadcrumb = await addLayer("text", "Settings / Workspace", {
      "Text color (hex)": "#475569",
    });
    const title = await addLayer("heading", "Workspace settings");
    const action = await addLayer("container", "Action bar", {
      "Layout direction": "row",
      "Gap (px)": "12",
      "Padding (px)": "10",
      "Fill (hex)": "#e9eff8",
      "Corner radius (px)": "8",
    });
    await addLayer("button", "Save settings", { "Fill (hex)": "#2547a9" });
    await addLayer("button", "Cancel", { "Fill (hex)": "#45556d" });
    const initial = await inspect();
    const initialNative = initial.native;
    if (!initialNative) throw new Error("Missing native source");
    expect(
      initialNative.layout.value[0].boards[0].elements.find(
        ({ id }) => id === action,
      )?.kind,
    ).toBe("container");
    expect(
      initialNative.layout.value[0].boards[0].elements.filter(
        ({ parentId }) => parentId === action,
      ),
    ).toHaveLength(2);
    await layer(title).click();
    await field("Element text").fill("Workspace preferences");
    const commit = (
      base: typeof initial,
      changes: DesignFieldApply["changes"],
    ) =>
      call("design_apply", {
        requestId: randomUUID(),
        baseVersion: base.version,
        changes,
      });
    const external = await commit(initial, [
      {
        field: designAppearanceField(breadcrumb),
        revision: initialNative.appearance?.[breadcrumb]?.revision ?? null,
        value: { color: "#2547a9", fontSize: 14 },
      },
    ]);
    expect(external.isError).toBeFalsy();
    await save.click();
    await expect(layer(title)).toHaveAccessibleName("Workspace preferences");
    const concurrent = await inspect();
    expect(concurrent.native?.appearance?.[breadcrumb]?.value).toEqual({
      color: "#2547a9",
      fontSize: 14,
    });
    expect(concurrent.native?.elements[breadcrumb]).toEqual(
      initialNative.elements[breadcrumb],
    );
    expect(concurrent.native?.layout).toEqual(initialNative.layout);

    await field("Element text").fill("Manage workspace");
    expect(
      (
        await commit(concurrent, [
          {
            field: designElementField(title),
            revision: concurrent.native?.elements[title]?.revision ?? null,
            value: "Workspace profile",
          },
        ])
      ).isError,
    ).toBeFalsy();
    await save.click();
    await expect(page.getByRole("alert")).toContainText(
      "Another edit changed a field in your draft",
    );
    await expect(field("Element text")).toHaveValue("Manage workspace");
    if (screenshotDir)
      await page.screenshot({
        path: `${screenshotDir}/authoring-conflict.png`,
      });
    await page
      .getByRole("button", { name: "Use current version as base" })
      .click();
    await save.click();
    await expect(layer(title)).toHaveAccessibleName("Manage workspace");
    const changed = await inspect();
    await page
      .getByRole("button", { name: `Undo v${changed.version}` })
      .click();
    await expect(layer(title)).toHaveAccessibleName("Workspace profile");

    await selectBoard("Desktop Artboard 1");
    const parent = await addLayer("container", "Workspace settings layout", {
      "Layout direction": "row",
      "Gap (px)": "16",
      "Padding (px)": "0",
    });
    const beforeInsert = await inspect();
    await field("Layer name").fill("Retained parent draft");
    let releaseCreate = () => {};
    const allowCreate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    await page.route(`**${designPath(id)}`, async (route) => {
      if (route.request().method() === "POST") await allowCreate;
      await route.continue();
    });
    let navigation: string;
    try {
      navigation = await addLayer(
        "container",
        "Settings navigation",
        {
          "Width (px)": "146",
          "Padding (px)": "12",
          "Fill (hex)": "#e9eff8",
          "Corner radius (px)": "10",
        },
        {
          pending: async () => {
            try {
              await expect(
                properties.getByText("Loading properties…", { exact: true }),
              ).toBeAttached();
              await expect(
                properties.getByLabel("Layer name", { exact: true }),
              ).toHaveCount(0);
              await expect(
                properties.getByLabel("Width (px)", { exact: true }),
              ).toHaveCount(0);
              if (screenshotDir)
                await page.screenshot({
                  path: `${screenshotDir}/nested-create-properties-loading.png`,
                });
            } finally {
              releaseCreate();
            }
          },
          beforeSave: async () => {
            const parentDraft = properties
              .getByRole("group", {
                name: "Draft for Workspace settings layout",
              })
              .getByLabel("Element text", { exact: true });
            await expect(parentDraft).toHaveValue("Retained parent draft");
            if (screenshotDir)
              await page.screenshot({
                path: `${screenshotDir}/nested-create-properties-ready.png`,
              });
            await parentDraft.fill("Workspace settings layout");
          },
        },
      );
    } finally {
      releaseCreate();
      await page.unroute(`**${designPath(id)}`);
    }
    const afterInsert = await inspect();
    expect(afterInsert.native?.elements[parent]).toEqual(
      beforeInsert.native?.elements[parent],
    );
    expect(afterInsert.native?.appearance?.[parent]).toEqual(
      beforeInsert.native?.appearance?.[parent],
    );
    expect(afterInsert.native?.elements[navigation].value).toBe(
      "Settings navigation",
    );
    expect(afterInsert.native?.appearance?.[navigation]?.value).toMatchObject({
      width: 146,
      padding: 12,
      fill: "#e9eff8",
      radius: 10,
    });
    if (screenshotDir)
      await page.screenshot({
        path: `${screenshotDir}/nested-create-properties-saved.png`,
      });
    await addLayer("text", "Workspace");
    await addLayer("text", "Members");
    await addLayer("text", "Notifications");
    await addLayer("text", "Billing");
    await addLayer("text", "Integrations");
    await addLayer("text", "Access");
    await page
      .getByRole("region", { name: "Desktop Artboard 1 layers" })
      .getByRole("button", { name: /^Workspace settings layout/ })
      .click();
    await addLayer("container", "Details card", {
      "Width (px)": "350",
      "Padding (px)": "16",
      "Gap (px)": "9",
      "Fill (hex)": "#f0f4f9",
      "Corner radius (px)": "12",
    });
    const mark = await addLayer("image", "Workspace mark", {
      "Image asset": "moon",
      "Width (px)": "180",
    });
    const fixtures = process.env.OA_DESIGN_REVIEW_IMAGES;
    const tiny = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==",
      "base64",
    );
    const photo = fixtures
      ? readFileSync(join(fixtures, "review-photo.png"))
      : tiny;
    const banner = fixtures
      ? readFileSync(join(fixtures, "review-banner.jpg"))
      : tiny;
    const imageWidth = photo.readUInt32BE(16);
    const bannerWidth = fixtures
      ? banner.readUInt16BE(banner.indexOf(Buffer.from([0xff, 0xc0])) + 7)
      : imageWidth;
    const photoPath = `design/assets/${createHash("sha256").update(photo).digest("hex")}.png`;
    const upload = field("Upload image");
    await upload.setInputFiles({
      name: "test.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("invalid"),
    });
    await expect(upload).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByRole("alert")).toContainText("25 MiB");
    await page.route(
      "**/api/v1/uploads/*?**",
      async (route) => {
        await route.abort("failed");
      },
      { times: 1 },
    );
    const uploadStarted = Date.now();
    await upload.setInputFiles({
      name: "workspace-photo.png",
      mimeType: "image/png",
      buffer: photo,
    });
    await page.getByRole("button", { name: "Retry upload" }).click();
    await expect(save).toBeEnabled();
    const pendingImage = await inspect();
    let failedSave: unknown;
    const saveRoute = `**${designPath(id)}`;
    await page.route(
      saveRoute,
      async (route) => {
        failedSave = route.request().postDataJSON();
        await route.fulfill({
          status: 500,
          json: {
            error: {
              code: "internal",
              message:
                "Design image validation could not finish. Try saving again with the same upload. If it still fails, choose another image.",
              details: {
                path: photoPath,
                reason: "design_image_validation_unavailable",
              },
            },
          },
        });
      },
      { times: 1 },
    );
    await save.click();
    const retrySave = page.getByRole("button", { name: "Retry save" });
    await expect(retrySave).toBeFocused();
    await expect(upload).toHaveAttribute("aria-invalid", "false");
    await expect(upload).toHaveAccessibleDescription(
      /If it still fails, choose another image/,
    );
    await expect(page.getByText("workspace-photo.png selected")).toBeVisible();
    expect(await inspect()).toEqual(pendingImage);
    const retriedSave = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === designPath(id),
    );
    await retrySave.press("Enter");
    expect((await retriedSave).postDataJSON()).toEqual(failedSave);
    const expectImage = async (
      layerId: string,
      suffix: string,
      width: number,
    ) => {
      const img = layer(layerId).locator("..").locator("img");
      await expect(img).toHaveAttribute("src", new RegExp(suffix));
      await expect
        .poll(() =>
          img.evaluate((image) => (image as HTMLImageElement).naturalWidth),
        )
        .toBe(width);
    };
    await expectImage(mark, photoPath, imageWidth);
    console.log(
      `Design PNG upload, forced failure + retry, save and decode: ${photo.length} bytes in ${Date.now() - uploadStarted} ms`,
    );
    const uploaded = await inspect();
    expect(uploaded.native?.appearance?.[mark]?.value?.image).toBe(photoPath);
    const truncated = photo.subarray(0, 33);
    await field("Image description").fill("Keep this draft");
    await upload.setInputFiles({
      name: "truncated.png",
      mimeType: "image/png",
      buffer: truncated,
    });
    await expect(upload).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByRole("alert")).toContainText("could not be decoded");
    await expect(field("Image description")).toHaveValue("Keep this draft");
    await expectImage(mark, photoPath, imageWidth);
    expect(await inspect()).toEqual(uploaded);
    // Complete JPEG framing with image data that Chrome cannot render.
    const invalidPixels = {
      name: "invalid-pixels.jpg",
      mimeType: "image/jpeg",
      buffer: Buffer.from(
        "ffd8ffc5000b080001000101011100ffda0008010100003f00ffd9",
        "hex",
      ),
    };
    await upload.setInputFiles(invalidPixels);
    await expect(page.getByRole("alert")).toContainText(
      "could not be decoded in your browser",
    );
    await expect(field("Image description")).toHaveValue("Keep this draft");
    expect(await inspect()).toEqual(uploaded);
    const pendingRecovery = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMo0okEAAILAPhvEyxMAAAAAElFTkSuQmCC",
      "base64",
    );
    await upload.setInputFiles({
      name: "pending-recovery.png",
      mimeType: "image/png",
      buffer: pendingRecovery,
    });
    await expect(page.getByText("pending-recovery.png selected")).toBeVisible();
    const invalidPath = `design/assets/${createHash("sha256").update(pendingRecovery).digest("hex")}.png`;
    const failedRequests: Array<z.infer<typeof DesignApplyChangesSchema>> = [];
    await page.route(
      saveRoute,
      (route) => {
        failedRequests.push(route.request().postDataJSON());
        return route.fulfill({
          status: 500,
          json: {
            error: {
              code: "internal",
              message:
                "Design image validation could not finish. Try saving again with the same upload. If it still fails, choose another image.",
              details: {
                path: invalidPath,
                reason: "design_image_validation_unavailable",
              },
            },
          },
        });
      },
      { times: 2 },
    );
    await save.click();
    await expect(retrySave).toBeFocused();
    const chooseAnother = page.getByRole("button", {
      name: "Choose another image",
    });
    const openPicker = async () => {
      await page.keyboard.press(controlTabKey(browserName));
      await expect(chooseAnother).toBeFocused();
      const opened = page.waitForEvent("filechooser");
      await page.keyboard.press("Enter");
      const chooser = await opened;
      expect(await chooser.element().getAttribute("id")).toBe(
        await upload.getAttribute("id"),
      );
      return chooser;
    };
    const cancelled = await openPicker();
    // Chromium's file chooser interception models dismissal with an empty selection.
    await cancelled.setFiles([]);
    await expect(chooseAnother).toBeFocused();
    await expect(page.getByText("pending-recovery.png selected")).toBeVisible();
    await expect(field("Image description")).toHaveValue("Keep this draft");
    await page.keyboard.press(`Shift+${controlTabKey(browserName)}`);
    await expect(retrySave).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(retrySave).toBeFocused();
    expect(failedRequests).toHaveLength(2);
    expect(failedRequests[1]).toEqual(failedRequests[0]);
    expect(await inspect()).toEqual(uploaded);
    if (screenshotDir)
      await page.screenshot({
        path: `${screenshotDir}/image-picker-recovery.png`,
      });
    const replacement = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGN4GSXyHwAF3gJXIBlWoAAAAABJRU5ErkJggg==",
      "base64",
    );
    const replacementPath = `design/assets/${createHash("sha256").update(replacement).digest("hex")}.png`;
    await (await openPicker()).setFiles({
      name: "another-image.png",
      mimeType: "image/png",
      buffer: replacement,
    });
    await expect(page.getByText("another-image.png selected")).toBeVisible();
    await expect(upload).toBeFocused();
    await expect(retrySave).toHaveCount(0);
    await expect(field("Image description")).toHaveValue("Keep this draft");
    expect(await inspect()).toEqual(uploaded);
    const replacementRequest = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === designPath(id),
    );
    await save.click();
    const newRequest = (await replacementRequest).postDataJSON() as z.infer<
      typeof DesignApplyChangesSchema
    >;
    expect(newRequest.requestId).not.toBe(failedRequests[0].requestId);
    expect(newRequest.uploads?.[replacementPath]).toBeTruthy();
    expect(newRequest.uploads?.[replacementPath]).not.toBe(
      failedRequests[0].uploads?.[invalidPath],
    );
    await expectImage(mark, replacementPath, 1);
    const recovered = await inspect();
    expect(recovered.version).toBe(uploaded.version + 1);
    expect(recovered.native?.elements[mark]?.value).toBe("Keep this draft");
    const originalImage = await page.request.get(
      R.versionFile(id, uploaded.version, photoPath),
    );
    expect(originalImage.ok()).toBe(true);
    expect(await originalImage.body()).toEqual(photo);
    await page
      .getByRole("button", { name: `Undo v${recovered.version}` })
      .click();
    await expectImage(mark, photoPath, imageWidth);
    const afterPickerUndo = await inspect();
    await field("Image description").fill("Keep this draft");
    await upload.setInputFiles(invalidPixels);
    await expect(page.getByRole("alert")).toContainText(
      "could not be decoded in your browser",
    );
    await expect(upload).toHaveAttribute("aria-invalid", "true");
    await expect(field("Image description")).toHaveValue("Keep this draft");
    await expectImage(mark, photoPath, imageWidth);
    expect(await inspect()).toEqual(afterPickerUndo);
    if (screenshotDir)
      await page.screenshot({ path: `${screenshotDir}/image-rejected.png` });
    await properties
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await addLayer("text", "General information", { "Text size (px)": "20" });
    await addLayer("input", "Workspace name", { "Width (px)": "312" });
    await addLayer("input", "Contact email", { "Width (px)": "312" });
    await addLayer("rectangle", "Section divider", {
      "Width (px)": "312",
      "Height (px)": "2",
      "Fill (hex)": "#c4d1e5",
    });

    await add.click();
    await page
      .getByRole("menuitem", { name: "Mobile Artboard", exact: true })
      .click();
    await expect(mobile.locator("[data-design-element]")).toHaveCount(0);
    const mobileHeader = await addLayer("heading", "Workspace");
    await addLayer("container", "Mobile settings", {
      "Layout direction": "column",
      "Gap (px)": "12",
      "Padding (px)": "16",
      "Fill (hex)": "#f0f4f9",
      "Corner radius (px)": "12",
    });
    await addLayer("ellipse", "Status marker", {
      "Width (px)": "14",
      "Height (px)": "14",
      "Fill (hex)": "#307458",
    });
    await addLayer("text", "General information");
    await addLayer("input", "Workspace name", { "Width (px)": "260" });
    await addLayer("input", "Contact email", { "Width (px)": "260" });
    const mobileAction = await addLayer("button", "Save settings", {
      "Fill (hex)": "#2547a9",
    });

    const mobilePhoto = await addLayer("image", "Mobile workspace photo", {
      "Width (px)": "96",
    });
    if (fixtures) {
      const started = Date.now();
      await expect(upload).toBeEnabled();
      await upload.setInputFiles({
        name: "mobile-banner.jpg",
        mimeType: "image/jpeg",
        buffer: banner,
      });
      await expect(save).toBeEnabled();
      await save.click();
      await expectImage(
        mobilePhoto,
        `design/assets/${createHash("sha256").update(banner).digest("hex")}.jpg`,
        bannerWidth,
      );
      console.log(
        `Design JPEG browser upload, save and decode: ${banner.length} bytes in ${Date.now() - started} ms`,
      );
    }
    await expect(upload).toBeEnabled();
    await upload.setInputFiles({
      name: "mobile-photo.png",
      mimeType: "image/png",
      buffer: photo,
    });
    await expect(save).toBeEnabled();
    await save.click();
    await expectImage(mobilePhoto, photoPath, imageWidth);
    await addLayer("text", "Settings apply to this workspace.");
    const beforeHandoff = await inspect();
    const imageType = fixtures ? "image/jpeg" : "image/png";
    const extension = fixtures ? "jpg" : "png";
    const uploadImage = async (
      bytes: Buffer,
      type: string,
      suffix: string,
      snapshot = beforeHandoff,
    ) => {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const path = `design/assets/${sha256}.${suffix}`;
      const slot = UploadCreatedSchema.parse(
        (
          await client.callTool({
            name: "create_upload",
            arguments: {
              artifactId: id,
              path,
              size: bytes.length,
              contentType: type,
              sha256,
            },
          })
        ).structuredContent,
      );
      expect(
        (
          await fetch(slot.url, {
            method: "PUT",
            body: new Uint8Array(bytes),
            headers: { "Content-Type": type },
          })
        ).ok,
      ).toBe(true);
      const look = snapshot.native?.appearance?.[mark];
      return {
        path,
        command: {
          requestId: randomUUID(),
          baseVersion: snapshot.version,
          changes: [
            {
              field: designAppearanceField(mark),
              revision: look?.revision,
              value: { ...look?.value, image: path },
            },
          ],
          uploads: { [path]: slot.uploadId },
        },
      };
    };
    const badDepth = Buffer.from(tiny);
    badDepth[24] = 0;
    badDepth.writeUInt32BE(crc32(badDepth.subarray(12, 29)), 29);
    const emptyScan = Buffer.from(
      "ffd8ffc0000b080001000101011100ffda0002ffd9",
      "hex",
    );
    await page
      .getByRole("region", { name: "Desktop Artboard 1 layers" })
      .getByRole("button", { name: "Workspace mark image", exact: true })
      .click();
    await field("Image description").fill("Draft survives MCP rejection");
    const badPrecision = fixtures
      ? Buffer.from(banner)
      : Buffer.from(
          "ffd8ffc0000b080001000101011100ffda0008010100003f00ffd9",
          "hex",
        );
    const baselineFrame = badPrecision.indexOf(Buffer.from([0xff, 0xc0]));
    expect(baselineFrame).toBeGreaterThan(0);
    expect(badPrecision[baselineFrame + 4]).toBe(8);
    badPrecision[baselineFrame + 4] = 0;
    const corruptUploads = [
      [truncated, "image/png", "png"],
      [badDepth, "image/png", "png"],
      [emptyScan, "image/jpeg", "jpg"],
      [badPrecision, "image/jpeg", "jpg"],
      [
        Buffer.from(
          "UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAAAdQolZVtf+BiOh/AAA=",
          "base64",
        ).subarray(0, 28),
        "image/webp",
        "webp",
      ],
      ...(fixtures
        ? [
            [
              banner.subarray(0, banner.length - 2),
              "image/jpeg",
              "jpg",
            ] as const,
          ]
        : []),
    ] as const;
    for (const [bytes, type, suffix] of corruptUploads) {
      const bad = await uploadImage(bytes, type, suffix);
      const rejected = await call("design_apply", {
        ...bad.command,
        changes: [
          ...bad.command.changes,
          {
            field: designElementField(mark),
            revision: beforeHandoff.native?.elements[mark]?.revision,
            value: "Must not publish",
          },
        ],
      });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected.content)).toContain(
        "structure is incomplete or invalid",
      );
      expect(await inspect()).toEqual(beforeHandoff);
      await expect(field("Image description")).toHaveValue(
        "Draft survives MCP rejection",
      );
    }
    await properties
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    const priorImage = await layer(mark)
      .locator("..")
      .locator("img")
      .getAttribute("src");
    if (!priorImage)
      throw new Error("Missing prior image URL after rejected uploads");
    expect(await (await page.request.get(priorImage)).body()).toEqual(photo);
    const mcpStart = Date.now();
    const { path: bannerPath, command: imageCommand } = await uploadImage(
      banner,
      imageType,
      extension,
    );
    const savedImage = await call("design_apply", imageCommand);
    expect(savedImage.isError).toBeFalsy();
    expect(
      (await call("design_apply", imageCommand)).structuredContent,
    ).toEqual(savedImage.structuredContent);
    await expectImage(mark, bannerPath, bannerWidth);
    const currentImage = await layer(mark)
      .locator("..")
      .locator("img")
      .getAttribute("src");
    if (!currentImage) throw new Error("Missing current image URL");
    const currentBytes = await page.request.get(currentImage);
    expect(currentBytes.ok()).toBe(true);
    expect(await currentBytes.body()).toEqual(banner);
    console.log(
      `Design MCP upload/replace/replay and decode: ${banner.length} bytes in ${Date.now() - mcpStart} ms`,
    );
    const beforeLabel = await inspect();
    const handoff = await commit(beforeLabel, [
      {
        field: designElementField(mobileAction),
        revision: beforeLabel.native?.elements[mobileAction]?.revision ?? null,
        value: "Save changes",
      },
    ]);
    expect(handoff.isError).toBeFalsy();
    const current = await inspect();
    expect(current.native?.elements[mobileHeader]?.value).toBe("Workspace");
    expect(current.native?.layout).toEqual(beforeLabel.native?.layout);
    expect(current.native?.appearance).toEqual(beforeLabel.native?.appearance);
    expect(current.native?.elements).toEqual({
      ...beforeLabel.native?.elements,
      [mobileAction]: { revision: expect.any(String), value: "Save changes" },
    });
    console.log(
      `Design layers per board: ${current.native?.layout.value[0].boards.map((board) => board.elements.length).join(", ")}`,
    );
    const reloadStarted = Date.now();
    await page.reload();
    await selectBoard("Desktop Artboard 1");
    await expectImage(mark, bannerPath, bannerWidth);
    console.log(
      `Design Chrome reload, select desktop and decode: ${Date.now() - reloadStarted} ms`,
    );
    await expect(layer(title)).toHaveAccessibleName("Workspace profile");
    await expect(
      desktop.getByRole("button", { name: "Contact email" }),
    ).toBeVisible();
    await selectBoard("Desktop Artboard 1");
    if (screenshotDir)
      await page.screenshot({ path: `${screenshotDir}/authoring-desktop.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await selectBoard("Mobile Artboard 2");
    await expect(layer(mobileHeader)).toBeVisible();
    await expect(
      mobile.getByRole("button", { name: "Save changes" }),
    ).toBeVisible();
    if (screenshotDir)
      await page.screenshot({ path: `${screenshotDir}/authoring-mobile.png` });
    await expectImage(mobilePhoto, photoPath, imageWidth);
    await page.goto(viewerPath(id, uploaded.version));
    await expectImage(mark, photoPath, imageWidth);
    const fixedImage = await layer(mark)
      .locator("..")
      .locator("img")
      .getAttribute("src");
    if (!fixedImage) throw new Error("Missing fixed image URL");
    expect(await (await page.request.get(fixedImage)).body()).toEqual(photo);
    const changedImage = DesignCommitSchema.parse(savedImage.structuredContent);
    expect(
      (
        await call("design_undo", {
          requestId: randomUUID(),
          version: changedImage.version,
        })
      ).isError,
    ).toBeFalsy();
    await page.goto(viewerPath(id));
    await expectImage(mark, photoPath, imageWidth);
    const restoredImage = await layer(mark)
      .locator("..")
      .locator("img")
      .getAttribute("src");
    if (!restoredImage) throw new Error("Missing image after Undo");
    expect(await (await page.request.get(restoredImage)).body()).toEqual(photo);
    await expect(
      mobile.getByRole("button", { name: "Save changes" }),
    ).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 900 });
    const brokenImages = [
      [
        Buffer.from(
          "ffd8ffc5000b080001000101011100ffda0008010100003f00ffd9",
          "hex",
        ),
        "image/jpeg",
        "jpg",
      ],
      [
        Buffer.from(
          "524946461a00000057454250565038200e0000000000009d012ad007d00700000000",
          "hex",
        ),
        "image/webp",
        "webp",
      ],
    ] as const;
    for (const [bytes, mime, suffix] of brokenImages) {
      await selectBoard("Desktop Artboard 1");
      const before = await inspect();
      const broken = await uploadImage(bytes, mime, suffix, before);
      const accepted = await call("design_apply", broken.command);
      expect(accepted.isError).toBeFalsy();
      expect(JSON.stringify(accepted.content)).toContain(
        "structure, not pixel decoding",
      );
      const committed = DesignCommitSchema.parse(accepted.structuredContent);
      expect(committed.version).toBe(before.version + 1);
      expect(
        (await call("design_apply", broken.command)).structuredContent,
      ).toEqual(accepted.structuredContent);
      await page.goto(viewerPath(id, committed.version));
      const diagnostic = desktop.getByText(
        new RegExp(
          `Image unavailable on Desktop Artboard 1, layer .+, version ${committed.version}`,
        ),
      );
      await expect(diagnostic).toBeVisible();
      const original = R.versionFile(id, committed.version, broken.path);
      expect(await (await page.request.get(original)).body()).toEqual(bytes);
      await expect(
        desktop.getByRole("button", { name: "Replace image", exact: true }),
      ).toHaveCount(0);
      await page.goto(viewerPath(id));
      await selectBoard("Desktop Artboard 1");
      const repair = desktop.getByRole("button", {
        name: "Replace image",
        exact: true,
      });
      await repair.focus();
      await page.keyboard.press("Enter");
      await expect(upload).toBeFocused();
      const fixtures = process.env.OA_DESIGN_COMPAT_IMAGES;
      const good = fixtures
        ? readFileSync(
            join(
              fixtures,
              suffix === "jpg" ? "healthy-12mp.jpg" : "healthy-cmyk.jpg",
            ),
          )
        : photo;
      const repairedType = fixtures ? "image/jpeg" : "image/png";
      const repairedPath = `design/assets/${createHash("sha256").update(good).digest("hex")}.${fixtures ? "jpg" : "png"}`;
      await upload.setInputFiles({
        name: "repair",
        mimeType: repairedType,
        buffer: good,
      });
      await expect(page.getByText("repair selected")).toBeVisible();
      await save.click();
      await expectImage(
        mark,
        repairedPath,
        fixtures ? (suffix === "jpg" ? 4000 : 24) : imageWidth,
      );
      expect((await inspect()).version).toBe(committed.version + 1);
      expect(await (await page.request.get(original)).body()).toEqual(bytes);
      console.log(
        `Design ${mime}: v${committed.version} pinned original ${bytes.length} bytes; keyboard repair v${committed.version + 1}, ${good.length} bytes`,
      );
      if (screenshotDir)
        await page.screenshot({
          path: `${screenshotDir}/image-repair-${suffix}.png`,
        });
    }
    await page.goto(viewerPath(id, initial.version));
    await expect(add).toHaveCount(0);
    await expect(layer(title)).toHaveAccessibleName("Workspace settings");
    expect(await inspect(initial.version)).toEqual(initial);
  } finally {
    await client.close();
  }
});

test("the Library filters native Design separately from a nested HTML artifact", async ({
  page,
  member,
}) => {
  const title = `Design ${randomUUID()}`;
  const created = await page.request.post(DESIGN_CREATE_PATH, {
    headers: { "X-OA-Request": "1" },
    data: { title, requestId: randomUUID() },
  });
  expect(created.status()).toBe(201);
  const htmlTitle = `HTML ${randomUUID()}`;
  const html = await publishViaApi(member.pat, {
    title: htmlTitle,
    entry: DESIGN_PREVIEW,
    files: {
      [DESIGN_PREVIEW]:
        '<p id="out">waiting</p><script>document.getElementById("out").textContent = "script ran";</script>',
    },
  });
  const link = (name: string) => page.getByRole("link", { name, exact: true });
  await page.goto("/");
  await expect(link(title)).toBeVisible();
  await expect(link(htmlTitle)).toBeVisible();
  // library.header_v2 is GA: Format lives in the header's Filter popover.
  await page.locator("[data-library-filter-trigger]").click();
  const pop = page.locator("[data-library-filter-popover]");
  await pop.locator("[data-filter-format='design']").click();
  await expect(page).toHaveURL(/format=design/);
  await page.keyboard.press("Escape");
  await expect(pop).toBeHidden();
  await expect(link(title)).toBeVisible();
  await expect(link(htmlTitle)).toHaveCount(0);
  await page.goto(viewerPath(html.id));
  await expect(artifactFrame(page).locator("#out")).toHaveText("script ran");
  await expect(page.getByRole("button", { name: "Properties" })).toHaveCount(0);
});

test("Canvas saves desktop and touch Artboard moves and sizes through MCP", async ({
  page,
  member,
  browserName,
}) => {
  await page.goto("/");
  const start = page.getByRole("button", { name: "New Design" });
  await expect(start.locator("svg.lucide-palette")).toBeVisible();
  const shot = process.env.OA_DESIGN_SCREENSHOTS;
  await start.click();
  await page.getByLabel("Name", { exact: true }).fill("Release Canvas");
  await page.getByRole("button", { name: "Create Design" }).click();
  await expect(page).toHaveURL(/\/a\/[A-Za-z0-9_-]+/);
  const id = new URL(page.url()).pathname.split("/")[2];
  const client = new Client({ name: "Canvas Playwright", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: { id, ...args } });
  const inspect = async (version?: number) =>
    DesignSnapshotSchema.parse(
      (await call("design_inspect", version === undefined ? {} : { version }))
        .structuredContent,
    );
  const canvas = page.getByRole("region", { name: "Canvas", exact: true });
  const add = page.getByRole("button", {
    name: "Artboard and container",
    exact: true,
  });
  const zoom = page.getByRole("button", { name: /^Canvas zoom/ });
  const fitCanvas = async () => {
    await zoom.click();
    await page.getByRole("button", { name: "Fit all Artboards" }).click();
  };
  const focusArtboard = async (name: string) => {
    const opener = page.getByRole("button", {
      name: "Pages and layers",
      exact: true,
    });
    if ((await page.viewportSize())?.width === 390) await opener.click();
    await page
      .getByRole("button", { name: `Locate ${name}`, exact: true })
      .click();
  };
  const desktop = canvas.getByRole("region", {
    name: "Desktop Artboard 1",
    exact: true,
  });
  const mobile = canvas.getByRole("region", {
    name: "Mobile Artboard 2",
    exact: true,
  });
  const resize = (name: string) =>
    page.getByRole("button", { name: `Resize ${name}`, exact: true });
  const ready = async () => {
    await expect(add).toBeEnabled();
    await expect(page.getByText("Saving Canvas…")).toHaveCount(0);
  };

  try {
    const insert = page
      .getByRole("group", { name: "Canvas tools" })
      .getByRole("button", {
        name: "Text",
        exact: true,
      });
    await add.click();
    await page
      .getByRole("menuitem", { name: "Desktop Artboard", exact: true })
      .click();
    await ready();
    await insert.click();
    await page.getByRole("menuitem", { name: "Heading", exact: true }).click();
    await ready();
    await add.click();
    await page
      .getByRole("menuitem", { name: "Mobile Artboard", exact: true })
      .click();
    await ready();
    await insert.click();
    await page.getByRole("menuitem", { name: "Heading", exact: true }).click();
    await ready();
    await expect(desktop).toBeInViewport();
    await expect(mobile).toBeInViewport();
    await page
      .getByRole("button", { name: "Page management", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "Add page", exact: true }).click();
    const recoveryPage = page.getByRole("dialog", {
      name: "Add page",
      exact: true,
    });
    await recoveryPage
      .getByLabel("Page name", { exact: true })
      .fill("Recovery detour");
    await recoveryPage.getByLabel("Page name", { exact: true }).press("Enter");
    await expect(recoveryPage).toBeHidden();
    await page
      .getByRole("navigation", { name: "Design pages" })
      .getByRole("button", { name: "Page 1", exact: true })
      .click();
    await ready();
    await fitCanvas();
    const original = await inspect();
    const base = original.native?.layout;
    if (!base) throw new Error("Missing Canvas source");
    const [layoutPage] = base.value;
    const [first, second] = layoutPage.boards;
    expect(first.position).toEqual({ x: 0, y: 0 });
    expect(second.position?.x).toBeGreaterThan(0);

    const handle = desktop
      .getByRole("button", { name: /^Desktop Artboard 1/ })
      .first();
    const handleBox = await handle.boundingBox();
    if (!handleBox) throw new Error("Missing Artboard handle");
    const x = handleBox.x + handleBox.width / 2;
    const y = handleBox.y + handleBox.height / 2;
    let failedGeometry: unknown;
    await page.route(`**${designPath(id)}`, async (route) => {
      if (route.request().method() === "POST") {
        failedGeometry = route.request().postDataJSON();
        await route.abort("failed");
      } else await route.continue();
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 52, y + 68, { steps: 6 });
    await page.mouse.up();
    const retryGeometry = page.getByRole("button", {
      name: "Retry position or size",
      exact: true,
    });
    await expect(retryGeometry).toBeVisible();
    await expect(desktop).not.toHaveCSS("left", "0px");
    const retainedPosition = await desktop.evaluate((element) => ({
      left: (element as HTMLElement).style.left,
      top: (element as HTMLElement).style.top,
    }));
    expect((await inspect()).version).toBe(original.version);
    await page.unroute(`**${designPath(id)}`);
    await page
      .getByRole("navigation", { name: "Design pages" })
      .getByRole("button", { name: "Recovery detour", exact: true })
      .click();
    await expect(
      page
        .getByRole("navigation", { name: "Design pages" })
        .getByRole("button", { name: "Recovery detour", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    const retriedGeometry = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === designPath(id),
    );
    await retryGeometry.click();
    expect((await retriedGeometry).postDataJSON()).toEqual(failedGeometry);
    await expect(retryGeometry).toHaveCount(0);
    await page
      .getByRole("navigation", { name: "Design pages" })
      .getByRole("button", { name: layoutPage.name, exact: true })
      .click();
    await expect(desktop).toHaveCSS("left", retainedPosition.left);
    await expect(desktop).toHaveCSS("top", retainedPosition.top);
    await ready();
    const afterDrag = await inspect();
    const moved = afterDrag.native?.layout.value[0].boards[0];
    expect(moved?.id).toBe(first.id);
    expect(moved?.position?.y).toBeGreaterThan(0);
    expect(
      (await inspect(original.version)).native?.layout.value[0].boards[0]
        .position,
    ).toEqual(first.position);

    await focusArtboard("Desktop Artboard 1");
    // Use an exact fractional zoom so both mouse deltas are whole CSS pixels.
    // WebKit rounds mouse coordinates; arbitrary Fit zoom can lose a pixel.
    await zoom.click();
    await page
      .getByRole("button", { name: "Zoom to 50%", exact: true })
      .click();
    await expect(zoom).toHaveAccessibleName("Canvas zoom 50%");
    const desktopResize = resize("Desktop Artboard 1");
    await expect(desktopResize).toBeInViewport();
    const input = await desktopResize.boundingBox();
    const widthAtZoom = (await desktop.boundingBox())?.width;
    if (!input || !widthAtZoom) throw new Error("Missing resize bounds");
    const scale = widthAtZoom / 768;
    const resizeX = Math.round(input.x + input.width / 2);
    const resizeY = Math.round(input.y + input.height / 2);
    const dx = Math.round(-280 * scale);
    const dy = Math.round(48 * scale);
    const resizedWidth = Math.round(768 + dx / scale);
    const resizedHeight = Math.round(432 + dy / scale);
    await page.mouse.move(resizeX, resizeY);
    await page.mouse.down();
    await page.mouse.move(resizeX + dx, resizeY + dy, {
      steps: 6,
    });
    await page.mouse.up();
    await expect(desktop).toHaveAttribute(
      "data-artboard-size",
      `${resizedWidth},${resizedHeight}`,
    );
    await ready();
    await expect(desktop.getByRole("heading")).toHaveCSS("font-size", "36px");

    const third = randomUUID();
    const heading = randomUUID();
    const afterResize = await inspect();
    const latest = afterResize.native?.layout;
    if (!latest) throw new Error("Missing updated Canvas source");
    const newLayout = latest.value.map((entry) =>
      entry.id !== layoutPage.id
        ? entry
        : {
            ...entry,
            boards: [
              ...entry.boards.map((artboard) =>
                artboard.id === second.id
                  ? {
                      ...artboard,
                      position: { x: 880, y: 130 },
                      size: { width: 530, height: 550 },
                    }
                  : artboard,
              ),
              {
                id: third,
                name: "Release alternative",
                device: "desktop",
                position: { x: 0, y: 580 },
                elements: [{ id: heading, kind: "heading" }],
              },
            ],
          },
    );
    const published = DesignCommitSchema.parse(
      (
        await call("design_apply", {
          requestId: randomUUID(),
          baseVersion: afterResize.version,
          changes: [
            { field: "layout", revision: latest.revision, value: newLayout },
            {
              field: designElementField(heading),
              revision: null,
              value: "Release alternative",
            },
          ],
        })
      ).structuredContent,
    );
    const alternative = canvas.getByRole("region", {
      name: "Release alternative",
      exact: true,
    });
    await expect(alternative).toBeAttached();
    await expect(mobile).toHaveAttribute("data-artboard-position", "880,130");
    await expect(mobile).toHaveAttribute("data-artboard-size", "530,550");
    await expect(mobile.getByRole("heading")).toHaveCSS("font-size", "36px");
    await fitCanvas();
    await expect(alternative).toBeInViewport();
    await expect(desktop).toBeInViewport();
    await expect(mobile).toBeInViewport();
    if (shot) await page.screenshot({ path: `${shot}/desktop.png` });

    await page.goto(viewerPath(id, original.version));
    await expect(add).toHaveCount(0);
    await expect(alternative).toHaveCount(0);
    await expect(desktop).toHaveAttribute("data-artboard-position", "0,0");
    await expect(desktop).toHaveAttribute("data-artboard-size", "768,432");
    await expect(resize("Desktop Artboard 1")).toHaveCount(0);
    await focusArtboard("Desktop Artboard 1");
    await expect(
      page
        .getByRole("group", { name: "Artboard", exact: true })
        .getByLabel("Width", { exact: true }),
    ).toBeDisabled();
    await expect(page.getByText("Fixed version · read only")).toBeVisible();
    await page.goto(viewerPath(id));
    await expect(mobile).toHaveAttribute("data-artboard-position", "880,130");

    await page.setViewportSize({ width: 390, height: 844 });
    await fitCanvas();
    await expect(desktop).toBeInViewport();
    await expect(mobile).toBeInViewport();
    await expect(alternative).toBeInViewport();
    if (shot) await page.screenshot({ path: `${shot}/mobile.png` });
    const comments = canvas.locator("..").getByRole("button", {
      name: "Comments",
      exact: true,
    });
    const commentBounds = await comments.boundingBox();
    expect(commentBounds?.x).toBeGreaterThanOrEqual(0);
    expect(
      commentBounds && commentBounds.x + commentBounds.width,
    ).toBeLessThanOrEqual(390);
    await comments.click();
    await expect(page.getByRole("dialog", { name: "Comments" })).toBeVisible();
    if (shot) await page.screenshot({ path: `${shot}/mobile-comments.png` });
    await page.keyboard.press("Escape");
    await expect(comments).toBeFocused();
    await page.locator("[data-versions-chip]").click();
    const panel = page.getByRole("complementary", { name: "Side panel" });
    await expect(
      panel.getByRole("tab", { name: "Versions", selected: true }),
    ).toBeVisible();
    await panel.getByRole("button", { name: "Close panel" }).click();

    await focusArtboard("Mobile Artboard 2");
    const propertiesButton = page.getByRole("button", {
      name: "Read-only properties",
      exact: true,
    });
    await propertiesButton.press("Enter");
    const mobileProperties = page.getByRole("dialog", {
      name: "Read-only properties",
    });
    await expect(mobileProperties).toContainText("Mobile Artboard 2");
    await expect(mobileProperties).toContainText("530px × 550px");
    await page.keyboard.press("Escape");
    await expect(propertiesButton).toBeFocused();
    await expect(resize("Mobile Artboard 2")).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 720 });
    await focusArtboard("Mobile Artboard 2");
    const initialZoom = await zoom.textContent();
    await zoom.click();
    await page.getByRole("button", { name: "Zoom in" }).click();
    await expect(zoom).not.toHaveText(initialZoom ?? "");
    const mobileHandle = mobile
      .getByRole("button", { name: /^Mobile Artboard 2/ })
      .first();
    if (browserName === "chromium") {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setTouchEmulationEnabled", {
        enabled: true,
        maxTouchPoints: 1,
      });
      const touchDrag = async (
        start: { x: number; y: number },
        dx: number,
        dy: number,
      ) => {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [start],
        });
        for (const step of [0.5, 1]) {
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: start.x + dx * step, y: start.y + dy * step }],
          });
        }
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
      };
      const pan = page.getByRole("button", { name: "Pan Canvas" });
      await pan.click();
      await expect(pan).toBeFocused();
      await expect(pan).toHaveAttribute("aria-pressed", "true");
      await pan.dispatchEvent("keydown", { key: "Escape", isComposing: true });
      await expect(pan).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("Escape");
      await expect(pan).toHaveAttribute("aria-pressed", "false");
      await expect(pan).toBeFocused();
      await pan.click();
      const beforePan = await mobile.boundingBox();
      const bounds = await canvas.boundingBox();
      if (!beforePan || !bounds) throw new Error("Missing Canvas bounds");
      await touchDrag(
        { x: bounds.x + 10, y: bounds.y + bounds.height / 2 },
        36,
        42,
      );
      await expect
        .poll(async () => (await mobile.boundingBox())?.x)
        .toBeGreaterThan(beforePan.x + 30);
      await page.getByRole("button", { name: "Select", exact: true }).click();
      await fitCanvas();
      const overviewZoom = await zoom.textContent();
      await focusArtboard("Mobile Artboard 2");
      await expect(zoom).not.toHaveText(overviewZoom ?? "");
      const touchHandle = await mobileHandle.boundingBox();
      if (!touchHandle) throw new Error("Missing touch Artboard handle");
      const touchCenter = {
        x: touchHandle.x + touchHandle.width / 2,
        y: touchHandle.y + touchHandle.height / 2,
      };
      expect(
        await mobileHandle.evaluate(
          (button, { x, y }) =>
            button.contains(document.elementFromPoint(x, y)),
          touchCenter,
        ),
      ).toBe(true);
      await touchDrag(touchCenter, -28, 56);
      await expect(mobile).not.toHaveAttribute(
        "data-artboard-position",
        "880,130",
      );
      await ready();
      await fitCanvas();
      const overview = await zoom.textContent();
      await focusArtboard("Mobile Artboard 2");
      await expect(zoom).not.toHaveText(overview ?? "");
      const touchResize = await resize("Mobile Artboard 2").boundingBox();
      const screenWidth = (await mobile.boundingBox())?.width;
      if (!touchResize || !screenWidth)
        throw new Error("Missing touch resize handle");
      const touchScale = screenWidth / 530;
      await touchDrag(
        {
          x: touchResize.x + touchResize.width / 2,
          y: touchResize.y + touchResize.height / 2,
        },
        -80 * touchScale,
        44 * touchScale,
      );
      await expect(mobile).toHaveAttribute("data-artboard-size", "450,594");
      await ready();
      const persisted = await inspect();
      expect(persisted.version).toBe(published.version + 2);
      const position = persisted.native?.layout.value[0].boards[1].position;
      expect(position?.y).toBeGreaterThan(130);
      if (shot) await page.screenshot({ path: `${shot}/mobile-resize.png` });
      await page.reload();
      await expect(mobile).toHaveAttribute(
        "data-artboard-position",
        `${position?.x},${position?.y}`,
      );
      await expect(mobile).toHaveAttribute("data-artboard-size", "450,594");
      await cdp.detach();
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await fitCanvas();
    await desktop
      .getByRole("button", { name: /^Desktop Artboard 1/ })
      .first()
      .click();
    const properties = page.getByRole("group", {
      name: "Artboard",
      exact: true,
    });
    await expect(properties.getByLabel("Width", { exact: true })).toHaveValue(
      String(resizedWidth),
    );
    await properties
      .getByLabel("Name", { exact: true })
      .fill("Release desktop");
    await properties.getByLabel("Width", { exact: true }).fill("512");

    await focusArtboard("Mobile Artboard 2");
    await expect(properties.getByLabel("Name", { exact: true })).toHaveValue(
      "Mobile Artboard 2",
    );
    await properties.getByLabel("X", { exact: true }).fill("920");
    const current = await inspect();
    const layout = current.native?.layout;
    if (!layout) throw new Error("Missing layout");
    const remoteY = 192;
    const result = await call("design_apply", {
      requestId: randomUUID(),
      baseVersion: current.version,
      changes: [
        {
          field: "layout",
          revision: layout.revision,
          value: layout.value.map((entry) => ({
            ...entry,
            boards: entry.boards.map((item) =>
              item.id === second.id
                ? {
                    ...item,
                    position: { x: item.position?.x ?? 880, y: remoteY },
                  }
                : item,
            ),
          })),
        },
      ],
    });
    expect(result.isError).toBeFalsy();
    const save = page.getByRole("button", {
      name: "Save properties",
      exact: true,
    });
    await save.click();
    await expect(page.getByRole("alert")).toContainText(
      "Canvas layout changed",
    );
    await expect(properties.getByLabel("X", { exact: true })).toHaveValue(
      "920",
    );
    await expect(
      page
        .getByRole("group", { name: "Draft for Desktop Artboard 1" })
        .getByLabel("Name", { exact: true }),
    ).toHaveValue("Release desktop");
    await page
      .getByRole("button", { name: "Use current version as base" })
      .click();
    await expect(properties.getByLabel("Y", { exact: true })).toHaveValue(
      String(remoteY),
    );
    await save.click();
    const renamed = canvas.getByRole("region", {
      name: "Release desktop",
      exact: true,
    });
    await expect(renamed).toHaveAttribute(
      "data-artboard-size",
      `512,${resizedHeight}`,
    );
    await expect(mobile).toHaveAttribute("data-artboard-position", "920,192");
    if (shot) await page.screenshot({ path: `${shot}/properties.png` });

    await page.goto("/");
    const hide = page.getByRole("button", { name: "Hide", exact: true });
    if (await hide.isVisible()) await hide.click();
    const tile = page.getByRole("article").filter({
      has: page.getByRole("link", { name: "Release Canvas", exact: true }),
    });
    await expect(
      tile.getByRole("img", { name: "Design", exact: true }),
    ).toHaveClass(/lucide-palette/);
    if (shot) await page.screenshot({ path: `${shot}/library.png` });
  } finally {
    await client.close();
  }
});

test("native MCP authoring and element handoff keep two open canvases in sync", async ({
  page,
  context,
  browser,
  member,
}) => {
  const connect = async (pat: string) => {
    const client = new Client({
      name: "Native Design Playwright",
      version: "1.0.0",
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", APP), {
        requestInit: { headers: { authorization: `Bearer ${pat}` } },
      }),
    );
    return client;
  };
  const client = await connect(member.pat);
  const guestContext = await browser.newContext();
  const guest = await guestContext.newPage();
  const otherEmail = freshEmail("design-viewer");
  await loginAs(guest, otherEmail, "member");
  const guestClient = await connect(await createToken(guest));
  try {
    const create = {
      requestId: randomUUID(),
      title: "Native release canvas",
      template: "blank",
    };
    const creation = await client.callTool({
      name: "design_create",
      arguments: create,
    });
    const { id } = DesignCommitSchema.parse(creation.structuredContent);
    expect(
      (await client.callTool({ name: "design_create", arguments: create }))
        .structuredContent,
    ).toEqual(creation.structuredContent);
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: { id, ...args } });
    const inspect = async () =>
      DesignSnapshotSchema.parse(
        (await call("design_inspect")).structuredContent,
      );
    const apply = (baseVersion: number, changes: DesignFieldApply["changes"]) =>
      call("design_apply", { baseVersion, changes, requestId: randomUUID() });
    const empty = await inspect();
    expect(empty.native?.layout.value).toEqual([]);
    await page.goto(viewerPath(id));
    await expect(page.getByText("No pages yet.")).toBeVisible();

    const desktop = randomUUID();
    const mobile = randomUUID();
    const heading = randomUUID();
    const action = randomUUID();
    const target = randomUUID();
    const remove = randomUUID();
    const archive = randomUUID();
    const temporary = randomUUID();
    const homePage = randomUUID();
    const reviewPage = randomUUID();
    const layout = [
      {
        id: homePage,
        name: "Home",
        boards: [
          {
            id: desktop,
            name: "Launch desktop",
            device: "desktop",
            elements: [
              { id: heading, kind: "heading" },
              { id: action, kind: "button", targetBoardId: mobile },
            ],
          },
          {
            id: archive,
            name: "Scratch desktop",
            device: "desktop",
            elements: [{ id: remove, kind: "text" }],
          },
          {
            id: mobile,
            name: "Launch mobile",
            device: "mobile",
            elements: [{ id: target, kind: "heading" }],
          },
        ],
      },
      { id: reviewPage, name: "Review", boards: [] },
      { id: temporary, name: "Temporary", boards: [] },
    ] satisfies [
      DesignLayout[number],
      DesignLayout[number],
      DesignLayout[number],
    ];
    const structure = {
      field: "layout" as const,
      revision: empty.native?.layout.revision ?? null,
      value: layout,
    };
    const firstChanges = [
      structure,
      ...(
        [
          [heading, "Release overview"],
          [action, "Review on mobile"],
          [target, "Mobile headline"],
          [remove, "Scratch note"],
        ] as const
      ).map(([element, value]) => ({
        field: designElementField(element),
        revision: null,
        value,
      })),
    ];
    expect((await apply(1, firstChanges.slice(0, -1))).isError).toBe(true);
    expect((await inspect()).version).toBe(1);
    expect((await apply(1, firstChanges)).isError).toBeFalsy();
    await expect(
      page.getByRole("button", { name: "Release overview", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Review on mobile", exact: true })
      .click();
    await page.getByRole("button", { name: "Open linked artboard" }).click();
    await expect(
      page.getByRole("button", { name: "Mobile headline", exact: true }),
    ).toBeInViewport();

    const other = await context.newPage();
    await other.goto(viewerPath(id));
    await other
      .getByRole("button", { name: "Mobile headline", exact: true })
      .click();
    const draft = other.getByRole("textbox", { name: "Element text" });
    await draft.fill("Observer draft");
    await expect(other.getByText("1 unsaved field")).toBeVisible();

    await page.getByRole("button", { name: /^Canvas zoom/ }).click();
    await page.getByRole("button", { name: "Fit all Artboards" }).click();
    const overview = page.getByRole("button", {
      name: "Release overview",
      exact: true,
    });
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const top = (await canvas.boundingBox())?.y;
    await overview.click();
    expect((await canvas.boundingBox())?.y).toBe(top);
    if (process.env.OA_DESIGN_SCREENSHOTS)
      await page.screenshot({
        path: `${process.env.OA_DESIGN_SCREENSHOTS}/desktop-selection.png`,
      });
    await page
      .getByRole("textbox", { name: "Element text" })
      .fill("Human release overview");
    await page.getByRole("button", { name: "Save properties" }).click();
    await expect(
      page.getByRole("button", { name: "Human release overview", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Mobile headline", exact: true })
      .click();
    await page.getByRole("button", { name: "Comment on element" }).click();
    await page
      .getByRole("textbox", { name: "Add a comment" })
      .fill("Please shorten the mobile headline.");
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(
      page.getByText("Please shorten the mobile headline.", { exact: true }),
    ).toBeVisible();
    const wrongTarget = await page.request.post(R.comments(id), {
      headers: { "X-OA-Request": "1" },
      data: {
        body: "Wrong target",
        anchor: {
          kind: "text",
          version: 3,
          exact: "Mobile headline",
          prefix: "",
          suffix: "",
          elementId: heading,
        },
      },
    });
    expect(wrongTarget.status()).toBe(422);
    await page.getByRole("button", { name: "Comment on element" }).click();
    const commentDraft = page.getByRole("textbox", { name: "Add a comment" });
    await commentDraft.fill("Unsent comment");

    const inspectAsGuest = (includeComments = false) =>
      guestClient.callTool({
        name: "design_inspect",
        arguments: { id, version: 2, includeComments },
      });
    expect((await inspectAsGuest(false)).isError).toBe(true);
    expect(
      (await call("share_artifact", { email: otherEmail, role: "viewer" }))
        .isError,
    ).toBeFalsy();
    // Under #4201, private Viewers can inspect the design but cannot read comments.
    expect((await inspectAsGuest(false)).isError).toBeFalsy();
    expect((await inspectAsGuest(true)).isError).toBe(true);
    await guest.goto(viewerPath(id));
    await guest
      .getByRole("button", { name: "Mobile headline", exact: true })
      .click();
    await expect(
      guest.getByRole("textbox", { name: "Element text" }),
    ).toBeDisabled();
    await expect(
      guest.getByRole("button", { name: "Save properties" }),
    ).toHaveCount(0);

    await guest
      .getByRole("button", { name: "Mobile headline", exact: true })
      .press("Delete");
    await expect(guest.getByRole("dialog")).toHaveCount(0);

    const handoff = (await call("design_inspect", { includeComments: true }))
      .structuredContent;
    expect(handoff).toMatchObject({
      version: 3,
      comments: [
        {
          version: 3,
          anchor: { elementId: target, exact: "Mobile headline" },
          comments: [{ body: "Please shorten the mobile headline." }],
        },
      ],
    });
    const latest = DesignHandoffSchema.parse(handoff);
    const anchor = latest.comments[0]?.anchor;
    if (anchor?.kind !== "text" || !anchor.elementId)
      throw new Error("Missing native element anchor");
    const handedOffElement = anchor.elementId;
    const [oldHome, oldReview] = layout;
    const [desktopBoard, , mobileBoard] = oldHome.boards;
    if (!desktopBoard || !mobileBoard)
      throw new Error("Missing initial artboards");
    const updateLayout: DesignLayout = [
      { ...oldReview, boards: [mobileBoard] },
      {
        ...oldHome,
        boards: [
          desktopBoard,
          {
            id: randomUUID(),
            name: "Checklist mobile",
            device: "mobile",
            elements: [],
          },
        ],
      },
    ];
    const request = {
      requestId: randomUUID(),
      baseVersion: latest.version,
      changes: [
        {
          field: "layout",
          revision: latest.native?.layout.revision,
          value: updateLayout,
        },
        {
          field: designElementField(handedOffElement),
          revision: latest.native?.elements[handedOffElement]?.revision,
          value: "Ship it",
        },
        {
          field: designElementField(remove),
          revision: latest.native?.elements[remove]?.revision,
          value: null,
        },
      ],
    };
    expect(
      (
        await guestClient.callTool({
          name: "design_apply",
          arguments: { id, ...request },
        })
      ).isError,
    ).toBe(true);
    const applied = await call("design_apply", request);
    expect(applied.isError).toBeFalsy();
    expect((await call("design_apply", request)).structuredContent).toEqual(
      applied.structuredContent,
    );
    await expect(
      other
        .getByRole("navigation", { name: "Design pages" })
        .getByRole("button"),
    ).toHaveText(["Review", "Home"]);
    await expect(
      other.getByRole("button", { name: "Ship it", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(draft).toHaveValue("Observer draft");
    await expect(other.getByText("1 unsaved field")).toBeVisible();
    await other.getByRole("button", { name: "Save properties" }).click();
    await expect(other.getByRole("alert")).toContainText("Ship it");
    await other
      .getByRole("button", { name: "Use current version as base" })
      .click();
    await expect(draft).toHaveValue("Observer draft");
    await expect(
      other.getByRole("button", { name: "Save properties" }),
    ).toBeEnabled();
    const comparison = await context.newPage();
    await comparison.setViewportSize({ width: 390, height: 844 });
    await comparison.goto(diffPath(id, 2, 4));
    await comparison
      .getByRole("combobox", { name: "Board", exact: true })
      .selectOption(mobile);
    const previewA = comparison.frameLocator('iframe[title="Preview of v2"]');
    const previewB = comparison.frameLocator('iframe[title="Preview of v4"]');
    await expect(
      previewA.getByRole("heading", { name: "Mobile headline" }),
    ).toBeVisible();
    await comparison.getByRole("button", { name: "B · v4" }).click();
    await expect(
      previewB.getByRole("heading", { name: "Ship it" }),
    ).toBeVisible();

    await other.getByRole("button", { name: "Save properties" }).click();
    await expect(
      other.getByRole("button", { name: "Observer draft", exact: true }),
    ).toBeVisible();
    await other.getByRole("button", { name: "Home", exact: true }).click();
    await expect(
      other.getByRole("region", { name: "Checklist mobile", exact: true }),
    ).toBeVisible();
    await expect(
      other.getByRole("region", { name: "Scratch desktop", exact: true }),
    ).toHaveCount(0);
    expect(
      (await call("design_undo", { version: 4, requestId: randomUUID() }))
        .isError,
    ).toBe(true);
    expect((await inspect()).version).toBe(5);

    await expect(commentDraft).toHaveValue("Unsent comment");
    await expect(
      page.getByText("You're commenting on version 3."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page
      .getByRole("button", { name: "Show in page: Mobile headline" })
      .click();
    await expect(
      page.getByRole("button", { name: "Observer draft", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await guest.goto(viewerPath(id, 2));
    await expect(
      guest.getByRole("button", { name: "Mobile headline", exact: true }),
    ).toBeVisible();
    await expect(
      guest.getByRole("button", { name: "Observer draft", exact: true }),
    ).toHaveCount(0);

    await expect(comparison).toHaveURL(/\/diff\/2\/4$/);
    await expect(
      previewB.getByRole("heading", { name: "Ship it" }),
    ).toBeVisible();
    await expect(
      previewB.getByRole("heading", { name: "Observer draft" }),
    ).toHaveCount(0);
    await comparison
      .getByRole("combobox", { name: "Board", exact: true })
      .selectOption(archive);
    await expect(
      comparison.getByText("This artboard is absent in v4."),
    ).toBeVisible();
    const current = await inspect();
    expect(
      (
        await apply(5, [
          {
            field: "layout",
            revision: current.native?.layout.revision ?? null,
            value: updateLayout.map((p) => ({
              ...p,
              boards: p.boards.map((board) => ({
                ...board,
                elements: board.elements.filter(({ id }) => id !== action),
              })),
            })),
          },
          {
            field: designElementField(action),
            revision: current.native?.elements[action]?.revision ?? null,
            value: null,
          },
        ])
      ).isError,
    ).toBeFalsy();
    await expect(
      other.getByRole("button", { name: "Review on mobile", exact: true }),
    ).toHaveCount(0);
    expect(
      (await call("design_undo", { version: 6, requestId: randomUUID() }))
        .isError,
    ).toBeFalsy();
    await expect(
      other.getByRole("button", { name: "Review on mobile", exact: true }),
    ).toBeVisible();
    expect((await inspect()).native?.elements[target]?.value).toBe(
      "Observer draft",
    );
    const later = randomUUID();
    const addedLayout: DesignLayout = updateLayout.map((p) => ({
      ...p,
      boards: p.boards.map((board) =>
        board.id !== desktop
          ? board
          : {
              ...board,
              elements: [...board.elements, { id: later, kind: "text" }],
            },
      ),
    }));
    const afterUndo = await inspect();
    expect(
      (
        await apply(7, [
          {
            field: "layout",
            revision: afterUndo.native?.layout.revision ?? null,
            value: addedLayout,
          },
          {
            field: designElementField(later),
            revision: null,
            value: "Later element",
          },
        ])
      ).isError,
    ).toBeFalsy();
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page
      .getByRole("button", { name: "Later element", exact: true })
      .click();
    await page.getByRole("button", { name: "Comment on element" }).click();
    await page
      .getByRole("textbox", { name: "Add a comment" })
      .fill("This is about the later element.");
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(
      page.getByText("This is about the later element.", { exact: true }),
    ).toBeVisible();
    expect((await call("restore_version", { version: 2 })).isError).toBeFalsy();
    const restored = await inspect();
    expect(restored.version).toBe(9);
    expect(restored.native?.elements[later]?.value).toBeNull();
    const attemptedReuse = await apply(9, [
      {
        field: "layout",
        revision: restored.native?.layout.revision ?? null,
        value: addedLayout,
      },
      {
        field: designElementField(later),
        revision: restored.native?.elements[later]?.revision ?? null,
        value: "Unrelated element",
      },
    ]);
    expect(attemptedReuse.isError).toBe(true);
    expect(JSON.stringify(attemptedReuse.content)).toContain("Use a fresh ID");
    const restoredHandoff = DesignHandoffSchema.parse(
      (await call("design_inspect", { includeComments: true }))
        .structuredContent,
    );
    expect(restoredHandoff.version).toBe(9);
    expect(restoredHandoff.comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          anchor: expect.objectContaining({ elementId: later }),
        }),
        expect.objectContaining({
          anchor: expect.objectContaining({ elementId: target }),
        }),
      ]),
    );
    await expect(
      other.getByRole("button", { name: "Later element", exact: true }),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: "Show in page: Mobile headline" })
      .click();
    await expect(
      page.getByRole("button", { name: "Mobile headline", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByText("Made on version 8.", { exact: false }),
    ).toBeVisible();
  } finally {
    await guestClient.close();
    await guestContext.close();
    await client.close();
  }
});

test("a maximally escaped native Design can be published over MCP and reopened pinned", async ({
  page,
  member,
}) => {
  const client = new Client({ name: "Native Design limits", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  try {
    const { id } = DesignCommitSchema.parse(
      (
        await client.callTool({
          name: "design_create",
          arguments: {
            requestId: randomUUID(),
            title: "Maximum Design",
            template: "blank",
          },
        })
      ).structuredContent,
    );
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: { id, ...args } });
    const base = DesignSnapshotSchema.parse(
      (await call("design_inspect")).structuredContent,
    );
    const label = '"'.repeat(160);
    const elementIds = Array.from({ length: 32 }, () => randomUUID());
    const boardIds = Array.from({ length: 12 }, () => randomUUID());
    const layout: DesignLayout = boardIds.map((board, i) => ({
      id: randomUUID(),
      name: label,
      boards: [
        {
          id: board,
          name: label,
          device: i % 2 ? "mobile" : "desktop",
          elements: elementIds
            .filter((_, index) => index % boardIds.length === i)
            .map((id) => ({ id, kind: "heading" })),
        },
      ],
    }));
    const applied = await call("design_apply", {
      requestId: randomUUID(),
      baseVersion: 1,
      changes: [
        {
          field: "layout",
          revision: base.native?.layout.revision,
          value: layout,
        },
        ...elementIds.map((id) => ({
          field: designElementField(id),
          revision: null,
          value: label,
        })),
      ],
    });
    expect(applied.isError, JSON.stringify(applied.content)).toBeFalsy();
    const info = (await call("get_artifact", { version: 2 }))
      .structuredContent as {
      version: { files: { size: number }[] };
    };
    expect(
      info.version.files.reduce((total, file) => total + file.size, 0),
    ).toBeGreaterThan(LIMITS.inlineBytes);
    expect((await call("restore_version", { version: 1 })).isError).toBeFalsy();
    await page.goto(viewerPath(id, 2));
    await expect(
      page
        .getByRole("navigation", { name: "Design pages" })
        .getByRole("button"),
    ).toHaveCount(12);
    await expect(
      page.locator(`[data-design-select="${elementIds[0]}"]`),
    ).toHaveAccessibleName(label);
    const pinnedBoard = await page.request.get(
      R.versionFile(id, 2, designBoardPath(boardIds[0] ?? "")),
    );
    expect(pinnedBoard.ok()).toBe(true);
    expect(await pinnedBoard.text()).toContain("&quot;".repeat(160));
    await page.reload();
    await expect(
      page.locator(`[data-design-select="${elementIds[0]}"]`),
    ).toHaveAccessibleName(label);
  } finally {
    await client.close();
  }
});

test("design collaboration through the Library, properties, MCP and mobile pinned comparison", async ({
  page,
  member,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New Design" }).press("Enter");
  await page.getByLabel("Name", { exact: true }).fill("Release Design");
  await page.getByLabel("Template").selectOption("sample");
  let createRequest: string | undefined;
  let committedId: string | undefined;
  await page.route("**/api/v1/design", async (route) => {
    const { requestId } = route.request().postDataJSON() as {
      requestId: string;
    };
    if (createRequest) {
      expect(requestId).toBe(createRequest);
      await route.continue();
      return;
    }
    createRequest = requestId;
    const committed = await route.fetch();
    expect(committed.status()).toBe(201);
    committedId = DesignCommitSchema.parse(await committed.json()).id;
    await route.abort();
  });
  const create = page.getByRole("button", { name: "Create Design" });
  await create.press("Enter");
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  await create.press("Enter");
  await expect(page).toHaveURL(/\/a\/[A-Za-z0-9_-]+/);
  const id = new URL(page.url()).pathname.split("/")[2] ?? "";
  expect(id).toBe(committedId);
  const welcome = artifactFrame(page).frameLocator(
    'iframe[title="welcome board"]',
  );
  const review = artifactFrame(page).frameLocator(
    'iframe[title="review board"]',
  );
  await expect(
    welcome.getByRole("button", { name: "Open checklist" }),
  ).toBeVisible();
  await expect(
    review.getByRole("button", { name: "Review checklist" }),
  ).toBeVisible();
  await expect
    .poll(() =>
      welcome
        .locator("img")
        .evaluate((image) => (image as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);

  const client = new Client({ name: "Design Playwright", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: { id, ...args } });
  const inspect = async (version?: number) =>
    DesignSnapshotSchema.parse(
      (await call("design_inspect", { version })).structuredContent,
    );
  const getAsset = async (version: number) =>
    (await page.request.get(R.versionFile(id, version, DESIGN_ASSET))).text();
  try {
    expect(
      (await call("get_artifact", { version: 1 })).structuredContent,
    ).toMatchObject({
      artifact: { format: "design" },
      version: { format: "design" },
    });
    const base = await inspect();
    const title = page
      .getByRole("group", { name: "Welcome board" })
      .getByRole("textbox", { name: "Title" });
    await title.fill("My release title");
    await page.getByRole("button", { name: "Save properties" }).press("Enter");
    await expect(page.getByRole("link", { name: "Saved v2" })).toBeVisible();

    const update = {
      requestId: randomUUID(),
      baseVersion: base.version,
      changes: [
        {
          field: "token.spacing",
          revision: base.fields["token.spacing"].revision,
          value: 32,
        },
        {
          field: "asset.mark",
          revision: base.fields["asset.mark"].revision,
          value: "moon",
        },
      ],
    };
    const agent = await call("design_apply", update);
    expect(agent.isError).toBeFalsy();
    expect((await call("design_apply", update)).structuredContent).toEqual(
      agent.structuredContent,
    );
    await page.getByRole("button", { name: "Undo v2" }).press("Enter");
    await expect(page.getByRole("link", { name: "Saved v4" })).toBeVisible();
    const afterUndo = await inspect();
    expect(afterUndo.fields["welcome.heading.title"].value).toBe(
      base.fields["welcome.heading.title"].value,
    );
    expect(afterUndo.fields["token.spacing"].value).toBe(32);
    expect(await getAsset(1)).not.toEqual(await getAsset(4));

    await title.fill("My unsaved title");
    const other = await call("design_apply", {
      requestId: randomUUID(),
      baseVersion: 4,
      changes: [
        {
          field: "welcome.heading.title",
          revision: afterUndo.fields["welcome.heading.title"].revision,
          value: "Agent title",
        },
      ],
    });
    expect(other.isError).toBeFalsy();
    await page.getByRole("button", { name: "Save properties" }).press("Enter");
    await expect(page.getByRole("alert")).toContainText("Agent title");
    await expect(title).toHaveValue("My unsaved title");
    await page
      .getByRole("button", { name: "Use current version as base" })
      .press("Enter");
    await expect(title).toHaveValue("My unsaved title");
    const save = page.getByRole("button", { name: "Save properties" });
    await expect(save).toBeEnabled();
    await save.press("Enter");
    await expect(page.getByRole("link", { name: "Saved v6" })).toBeVisible();

    await page.goto(viewerPath(id, 1));
    await expect(
      welcome.getByRole("heading", {
        name: base.fields["welcome.heading.title"].value,
      }),
    ).toBeVisible();
    const mark = await getAsset(1);
    expect(mark).toContain("<circle");
    expect(await getAsset(6)).toContain("<path");

    await page.clock.install();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(diffPath(id, 1, 6));
    const a = page.frameLocator('iframe[title="Preview of v1"]');
    const b = page.frameLocator('iframe[title="Preview of v6"]');
    await expect(
      a.getByRole("heading", {
        name: base.fields["welcome.heading.title"].value,
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: "B · v6" }).press("Enter");
    await expect(
      b.getByRole("heading", { name: "My unsaved title" }),
    ).toBeVisible();
    await expect
      .poll(() => b.locator("main").evaluate((el) => getComputedStyle(el).gap))
      .toBe("32px");
    const mint = (version: number) =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname.endsWith("/content-url") &&
          new URL(response.url()).searchParams.get("v") === String(version) &&
          response.ok(),
      );
    const frameB = page.locator('iframe[title="Preview of v6"]');
    const beforeRenewal = await frameB.getAttribute("src");
    const renewal = mint(6);
    await page.clock.fastForward(9 * 60_000);
    await renewal;
    expect(await frameB.getAttribute("src")).toBe(beforeRenewal);
    const switchMint = mint(6);
    await page
      .getByRole("combobox", { name: "Board", exact: true })
      .selectOption("review");
    const signed = (await (await switchMint).json()) as {
      url: string;
      version: number;
    };
    expect(signed.version).toBe(6);
    await expect
      .poll(async () => (await frameB.getAttribute("src"))?.split("#")[0])
      .toBe(new URL("design/review.html", signed.url).href);
    await expect(
      b.getByRole("heading", { name: "Review the release" }),
    ).toBeVisible();
    await expect
      .poll(() => b.locator("main").evaluate((el) => getComputedStyle(el).gap))
      .toBe("32px");

    await page.getByLabel("Version B").fill("4");
    await page.getByRole("button", { name: "Compare versions" }).press("Enter");
    await expect(page).toHaveURL(/\/diff\/1\/4$/);
    expect(await getAsset(1)).toBe(mark);
    expect(
      DesignSnapshotSchema.parse(
        await (await page.request.get(`${designPath(id)}?version=1`)).json(),
      ),
    ).toEqual(base);
  } finally {
    await client.close();
  }
});

test("an agent creates and revises the Portal catalog on desktop and mobile", async ({
  page,
  member,
  browserName,
}) => {
  const client = new Client({ name: "Portal designer", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  const details = randomUUID();
  const desktop = randomUUID();
  const mobile = randomUUID();
  const makeCatalog = (id: string, device: "desktop" | "mobile") => {
    const root = randomUUID();
    const infrastructure = randomUUID();
    return {
      id,
      name: device === "desktop" ? "桌面目錄" : "手機目錄",
      device,
      size:
        device === "desktop"
          ? { width: 1100, height: 680 }
          : { width: 390, height: 850 },
      elements: [
        {
          id: root,
          kind: "container",
          appearance: {
            width: device === "desktop" ? 1050 : 344,
            padding: 16,
            gap: 12,
            fill: "#19332E",
          },
        },
        {
          id: randomUUID(),
          parentId: root,
          kind: "heading",
          label: "服務目錄",
          appearance: { color: "#FFFFFF" },
        },
        { id: randomUUID(), parentId: root, kind: "input", label: "搜尋服務" },
        {
          id: infrastructure,
          parentId: root,
          kind: "container",
          label: "Infrastructure services",
          appearance: {
            direction: "row",
            widthMode: "fill",
            padding: 0,
            gap: 12,
          },
        },
        ...[
          "Imgify",
          "Monei",
          "Home Assistant",
          "WLED",
          "Synology",
          "Bitwarden",
          "Portainer",
          "AdGuard",
        ].map((label) => ({
          id: randomUUID(),
          parentId:
            label === "Portainer" || label === "AdGuard"
              ? infrastructure
              : root,
          kind: "button",
          label,
          appearance: {
            style: "service",
            ...(label === "Portainer"
              ? { widthMode: "hug" }
              : label === "AdGuard"
                ? { widthMode: "fill" }
                : {}),
          },
          ...(label === "Imgify" && { targetBoardId: details }),
        })),
      ],
    };
  };
  const desk = makeCatalog(desktop, "desktop");
  const phone = makeCatalog(mobile, "mobile");
  try {
    const { id } = DesignCommitSchema.parse(
      (
        await client.callTool({
          name: "design_create",
          arguments: {
            requestId: randomUUID(),
            title: "Portal 服務目錄",
            styles: { service: { fill: "#285749", radius: 8 } },
            pages: [
              {
                id: randomUUID(),
                name: "服務目錄",
                boards: [
                  desk,
                  phone,
                  {
                    id: details,
                    name: "服務詳情",
                    device: "desktop",
                    elements: [
                      {
                        id: randomUUID(),
                        kind: "heading",
                        label: "Imgify 詳情",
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
    const preview = await page.request.get(
      R.versionFile(id, 1, designBoardPath(mobile)),
    );
    expect(preview.ok()).toBe(true);
    const previewPage = await page.context().newPage();
    try {
      await previewPage.setViewportSize({ width: 422, height: 882 });
      await previewPage.setContent(await preview.text());
      const geometry = await previewPage.evaluate(
        designBoardMeasurement({ width: 390, height: 850 }),
      );
      expect(geometry).toEqual({
        x: 0,
        y: 0,
        width: 390,
        height: 850,
        overflow: [],
        scrollWidth: 390,
        scrollHeight: 850,
      });
      const [natural, remaining, row] = await previewPage
        .getByRole("button", { name: "Portainer" })
        .evaluate((element) => [
          element.getBoundingClientRect().width,
          element.nextElementSibling?.getBoundingClientRect().width ?? 0,
          element.parentElement?.getBoundingClientRect().width ?? 0,
        ]);
      expect(natural).toBeGreaterThan(0);
      expect(remaining).toBeGreaterThan(natural);
      expect(natural + remaining + 12).toBeCloseTo(row, 1);
      await previewPage
        .getByRole("button", { name: "AdGuard" })
        .evaluate((element) => {
          element.style.marginTop = "850px";
        });
      const overflowing = await previewPage.evaluate<{
        overflow: string[];
        scrollHeight: number;
      }>(designBoardMeasurement({ width: 390, height: 850 }));
      expect(overflowing.overflow).toContain(phone.elements.at(-1)?.id);
      expect(overflowing.scrollHeight).toBeGreaterThan(850);
      if (browserName === "chromium") {
        const session = await previewPage.context().newCDPSession(previewPage);
        const { data } = await session.send("Page.captureScreenshot", {
          format: "webp",
          clip: { x: 0, y: 0, width: 390, height: 850, scale: 1 },
        });
        expect(Buffer.from(data, "base64").subarray(8, 12).toString()).toBe(
          "WEBP",
        );
      }
    } finally {
      await previewPage.close();
    }
    await page.goto(viewerPath(id));
    const board = (name: string) =>
      page.getByRole("region", { name, exact: true });
    for (const name of ["桌面目錄", "手機目錄"]) {
      const catalog = board(name);
      const last = catalog.getByRole("button", {
        name: "AdGuard",
        exact: true,
      });
      await expect(last).toBeVisible();
      const bounds = await catalog.boundingBox();
      const control = await last.boundingBox();
      assert(bounds && control);
      expect(control.y + control.height).toBeLessThanOrEqual(
        bounds.y + bounds.height + 1,
      );
    }
    await expect(
      board("服務詳情").getByRole("heading", { name: "Imgify 詳情" }),
    ).toBeVisible();
    const desktopBounds = await board("桌面目錄").boundingBox();
    const mobileBounds = await board("手機目錄").boundingBox();
    assert(desktopBounds && mobileBounds);
    expect(mobileBounds.x).toBeGreaterThanOrEqual(
      desktopBounds.x + desktopBounds.width,
    );
    const scoped = (
      await client.callTool({
        name: "design_inspect",
        arguments: { id, boardId: desktop },
      })
    ).structuredContent as {
      version: number;
      elements: Record<string, { value: string; revision: string }>;
      appearance: Record<string, { revision: string }>;
      styles: { revision: string };
    };
    const edit = Object.entries(scoped.elements).find(
      ([, { value }]) => value === "Imgify",
    );
    assert(edit);
    const [elementId, { revision }] = edit;
    const updated = await client.callTool({
      name: "design_apply",
      arguments: {
        id,
        requestId: randomUUID(),
        baseVersion: scoped.version,
        changes: [
          {
            field: designElementField(elementId),
            revision,
            value: "Imgify · 詳情",
          },
          {
            field: designAppearanceField(elementId),
            revision: scoped.appearance[elementId]?.revision,
            merge: true,
            value: { radius: 16 },
          },
          {
            field: "styles",
            revision: scoped.styles.revision,
            value: { service: { fill: "#376954", radius: 8 } },
          },
        ],
      },
    });
    expect(updated.isError, JSON.stringify(updated.content)).toBeFalsy();
    const changed = board("桌面目錄").getByRole("button", {
      name: "Imgify · 詳情",
      exact: true,
    });
    const inherited = board("手機目錄").getByRole("button", {
      name: "Imgify",
      exact: true,
    });
    await expect(changed).toBeVisible();
    await expect(changed.locator("..")).toHaveCSS("border-radius", "16px");
    await expect(inherited.locator("..")).toHaveCSS("border-radius", "8px");
    await expect(changed.locator("..")).toHaveCSS(
      "background-color",
      "rgb(55, 105, 84)",
    );
    await expect(inherited.locator("..")).toHaveCSS(
      "background-color",
      "rgb(55, 105, 84)",
    );
    await board("桌面目錄").locator("[data-artboard-select]").click();
    await page
      .getByRole("button", { name: "Artboard actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Duplicate Artboard", exact: true })
      .click();
    const duplicate = board("桌面目錄 copy");
    await expect(
      duplicate.getByRole("button", { name: "AdGuard" }),
    ).toBeVisible();
    await page.getByLabel("Width", { exact: true }).fill("390");
    await page
      .getByRole("button", { name: "Save properties", exact: true })
      .click();
    await expect(duplicate.locator("[data-design-surface]")).toHaveCSS(
      "width",
      "390px",
    );
    const copiedEntry = duplicate.getByRole("button", {
      name: "Imgify · 詳情",
      exact: true,
    });
    await copiedEntry.press("Enter");
    const prototypeLink = page.getByRole("combobox", {
      name: "Prototype link",
      exact: true,
    });
    await expect(prototypeLink).toHaveValue(details);
    const saveLink = page.getByRole("button", {
      name: "Save properties",
      exact: true,
    });
    await prototypeLink.selectOption("");
    await saveLink.click();
    await expect(
      page.getByRole("button", { name: "Open linked artboard", exact: true }),
    ).toHaveCount(0);
    await prototypeLink.selectOption({ label: "服務詳情" });
    await saveLink.click();
    await expect(
      page.getByRole("button", { name: "Open linked artboard", exact: true }),
    ).toBeVisible();
    await duplicate.locator("[data-artboard-select]").press("Enter");
    const previewButton = page.getByRole("button", {
      name: "Preview Artboard",
      exact: true,
    });
    await previewButton.click();
    const dialog = page.getByRole("dialog", { name: "桌面目錄 copy" });
    const frame = dialog.frameLocator("iframe");
    await expect(
      frame.getByRole("heading", { name: "服務目錄" }),
    ).toBeVisible();
    await frame.getByRole("link", { name: "Imgify · 詳情" }).click();
    await expect(
      frame.getByRole("heading", { name: "Imgify 詳情" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(previewButton).toBeFocused();
    await expect(duplicate.locator("[data-artboard-select]")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await duplicate.getByRole("button", { name: "AdGuard" }).press("Enter");
    await expect(
      page.getByRole("combobox", { name: "Shared style", exact: true }),
    ).toHaveValue("service");
    await page.locator("summary").filter({ hasText: "Shared styles" }).click();
    const shared = page
      .locator("details")
      .filter({ has: page.getByText("Shared styles", { exact: true }) });
    await shared.getByLabel("Fill (hex)", { exact: true }).fill("#705437");
    await page
      .getByRole("button", { name: "Save properties", exact: true })
      .click();
    await expect(
      duplicate.getByRole("button", { name: "AdGuard" }).locator(".."),
    ).toHaveCSS("background-color", "rgb(112, 84, 55)");
    await expect(inherited.locator("..")).toHaveCSS(
      "background-color",
      "rgb(112, 84, 55)",
    );
    await shared.getByLabel("New style name").fill("highlighted-service");
    await shared
      .getByRole("button", { name: "Add style", exact: true })
      .click();
    await shared.getByLabel("Fill (hex)", { exact: true }).fill("#865533");
    await page
      .getByRole("combobox", { name: "Shared style", exact: true })
      .selectOption("highlighted-service");
    await page
      .getByRole("button", { name: "Save properties", exact: true })
      .click();
    await expect(
      duplicate.getByRole("button", { name: "AdGuard" }).locator(".."),
    ).toHaveCSS("background-color", "rgb(134, 85, 51)");
    await expect(inherited.locator("..")).toHaveCSS(
      "background-color",
      "rgb(112, 84, 55)",
    );
    const container = duplicate.getByRole("button", {
      name: "container",
      exact: true,
    });
    await shared.locator("summary").click();
    await container.press("Enter");
    await page
      .getByRole("combobox", { name: "Width sizing", exact: true })
      .selectOption("fill");
    await page
      .getByRole("combobox", { name: "Wrap layers", exact: true })
      .selectOption("true");
    await page
      .getByRole("button", { name: "Save properties", exact: true })
      .click();
    await expect(container.locator("..")).toHaveCSS("flex-wrap", "wrap");
    await expect(container.locator("..")).toHaveCSS("width", "390px");
    const head = DesignSnapshotSchema.parse(
      (
        await client.callTool({
          name: "design_inspect",
          arguments: { id },
        })
      ).structuredContent,
    );
    const copied = head.native?.layout.value[0]?.boards.find(
      ({ name }) => name === "桌面目錄 copy",
    );
    assert(copied);
    const savedBoard = await page.request.get(
      R.versionFile(id, head.version, designBoardPath(copied.id)),
    );
    expect(await savedBoard.text()).toContain("width:100%");
    await board("服務詳情").locator("[data-artboard-select]").press("Enter");
    const remove = page.getByRole("menuitem", {
      name: "Delete Artboard",
      exact: true,
    });
    const confirmDelete = page.getByRole("dialog", {
      name: "Delete 服務詳情?",
    });
    await page
      .getByRole("button", { name: "Artboard actions", exact: true })
      .click();
    await remove.click();
    await confirmDelete.getByRole("button", { name: "Cancel" }).click();
    await expect(board("服務詳情")).toBeVisible();
    await page
      .getByRole("button", { name: "Artboard actions", exact: true })
      .click();
    await remove.click();
    const deletedCommit = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === designPath(id),
    );
    await confirmDelete
      .getByRole("button", { name: "Delete Artboard" })
      .click();
    await expect(board("服務詳情")).toHaveCount(0);
    const deleteResponse = await deletedCommit;
    expect(deleteResponse.status()).toBe(200);
    const deletedVersion = DesignCommitSchema.parse(
      await deleteResponse.json(),
    ).version;
    const afterDelete = DesignSnapshotSchema.parse(
      (
        await client.callTool({
          name: "design_inspect",
          arguments: { id, version: deletedVersion },
        })
      ).structuredContent,
    );
    expect(
      afterDelete.native?.layout.value
        .flatMap(({ boards }) => boards)
        .flatMap(({ elements }) => elements)
        .some(
          (layer) => layer.kind === "button" && layer.targetBoardId === details,
        ),
    ).toBe(false);
    const undoneCommit = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `${designPath(id)}/undo`,
    );
    await page
      .getByRole("button", { name: `Undo v${afterDelete.version}` })
      .click();
    await expect(
      board("服務詳情").getByRole("heading", { name: "Imgify 詳情" }),
    ).toBeVisible();
    const undoResponse = await undoneCommit;
    expect(undoResponse.status()).toBe(200);
    const undoneVersion = DesignCommitSchema.parse(
      await undoResponse.json(),
    ).version;
    const afterUndo = DesignSnapshotSchema.parse(
      (
        await client.callTool({
          name: "design_inspect",
          arguments: { id, version: undoneVersion },
        })
      ).structuredContent,
    );
    expect(
      afterUndo.native?.layout.value
        .flatMap(({ boards }) => boards)
        .flatMap(({ elements }) => elements)
        .some(
          (layer) => layer.kind === "button" && layer.targetBoardId === details,
        ),
    ).toBe(true);
    const reviewNote = "手機版請把 AdGuard 改成 AdGuard DNS。";
    await board("手機目錄")
      .getByRole("button", { name: "AdGuard", exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "Comment on element" }).click();
    await page.getByRole("textbox", { name: "Add a comment" }).fill(reviewNote);
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(page.getByText(reviewNote, { exact: true })).toBeVisible();
    const handoff = (
      await client.callTool({
        name: "design_inspect",
        arguments: { id, boardId: mobile, includeComments: true },
      })
    ).structuredContent as {
      version: number;
      elements: Record<string, { revision: string; value: string }>;
      comments: { anchor: { elementId?: string } }[];
    };
    expect(handoff.comments).toHaveLength(1);
    const reviewedElement = handoff.comments[0]?.anchor.elementId;
    assert(reviewedElement);
    expect(handoff.elements[reviewedElement]?.value).toBe("AdGuard");
    const revised = DesignCommitSchema.parse(
      (
        await client.callTool({
          name: "design_apply",
          arguments: {
            id,
            requestId: randomUUID(),
            baseVersion: handoff.version,
            changes: [
              {
                field: designElementField(reviewedElement),
                revision: handoff.elements[reviewedElement]?.revision,
                value: "AdGuard DNS",
              },
            ],
          },
        })
      ).structuredContent,
    );
    await expect(
      board("手機目錄").getByRole("button", {
        name: "AdGuard DNS",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      board("桌面目錄").getByRole("button", { name: "AdGuard", exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(diffPath(id, handoff.version, revised.version));
    await page
      .getByRole("combobox", { name: "Board", exact: true })
      .selectOption(mobile);
    const before = page.frameLocator(
      `iframe[title="Preview of v${handoff.version}"]`,
    );
    const after = page.frameLocator(
      `iframe[title="Preview of v${revised.version}"]`,
    );
    await expect(
      before.getByRole("button", { name: "AdGuard", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: `B · v${revised.version}` })
      .press("Enter");
    await expect(
      after.getByRole("button", { name: "AdGuard DNS", exact: true }),
    ).toBeVisible();
    const comparisonFrame = page.locator(
      `iframe[title="Preview of v${revised.version}"]`,
    );
    const figure = comparisonFrame.locator("xpath=ancestor::figure");
    const fits = () =>
      comparisonFrame.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const host = element.parentElement?.getBoundingClientRect();
        return (
          !!host &&
          bounds.width <= host.width + 1 &&
          bounds.height <= host.height + 1
        );
      });
    await expect.poll(fits).toBe(true);
    await figure
      .getByRole("button", { name: "Actual size", exact: true })
      .click();
    await expect(comparisonFrame).toHaveCSS("transform", "none");
    await figure
      .getByRole("button", { name: "Fit artboard", exact: true })
      .click();
    await expect.poll(fits).toBe(true);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(390);
    const screenshots = process.env.OA_DESIGN_SCREENSHOTS;
    if (screenshots)
      await page.screenshot({
        path: `${screenshots}/portal-comparison-fit.png`,
      });
  } finally {
    await client.close();
  }
});

test("keyboard users create, resize, and preview a Design at desktop width", async ({
  browser,
  browserName,
  page,
  member: _member,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto("/");
  const tabTo = async (target: ReturnType<typeof page.getByRole>) => {
    await expect(target).toBeVisible();
    await expect(target).toBeEnabled();
    for (let index = 0; index < 80; index++) {
      if (
        await target.evaluate((element) => element === document.activeElement)
      ) {
        await expect(target).toBeFocused();
        return;
      }
      await page.keyboard.press(controlTabKey(browserName));
    }
    await expect(target).toBeFocused();
  };
  const activate = async (target: ReturnType<typeof page.getByRole>) => {
    await tabTo(target);
    await page.keyboard.press("Enter");
  };

  await activate(page.getByRole("button", { name: "New Design", exact: true }));
  await tabTo(page.getByLabel("Name", { exact: true }));
  await page.keyboard.type("Keyboard catalog");
  await activate(
    page.getByRole("button", { name: "Create Design", exact: true }),
  );
  await expect(page).toHaveURL(/\/a\/[A-Za-z0-9_-]+/);
  await activate(
    page.getByRole("button", { name: "Artboard and container", exact: true }),
  );
  await expect(
    page.getByRole("menuitem", { name: "Desktop Artboard", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("menuitem", { name: "Mobile Artboard", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  const board = page.getByRole("region", {
    name: "Mobile Artboard 1",
    exact: true,
  });
  await expect(board).toBeVisible();
  await expect(page.getByText("Saving Canvas…", { exact: true })).toHaveCount(
    0,
  );
  await activate(
    page
      .getByRole("group", { name: "Canvas tools" })
      .getByRole("button", { name: "Text", exact: true }),
  );
  await expect(
    page.getByRole("menuitem", { name: "Heading", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(board.getByRole("heading", { name: "Heading" })).toBeVisible();

  await activate(
    page.getByRole("button", { name: "Artboard actions", exact: true }),
  );
  await expect(
    page.getByRole("menuitem", { name: "Duplicate Artboard", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  const copy = page.getByRole("region", {
    name: "Mobile Artboard 1 copy",
    exact: true,
  });
  await expect(copy.getByRole("heading", { name: "Heading" })).toBeVisible();
  await activate(
    page.getByRole("button", { name: "Artboard actions", exact: true }),
  );
  await page
    .getByRole("menuitem", { name: "Delete Artboard", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", {
      name: "Delete Mobile Artboard 1 copy?",
      exact: true,
    }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Artboard actions", exact: true }),
  ).toBeFocused();
  await expect(page.locator("[data-versions-chip]")).toContainText("v4");
  await expect(
    page.getByRole("tab", { name: "Design", selected: true }),
  ).toBeVisible();
  const id = new URL(page.url()).pathname.split("/")[2];
  const inspectGeometry = async (version?: number) => {
    const response = await page.request.get(designPath(id), {
      params: version === undefined ? {} : { version: String(version) },
    });
    expect(response.ok()).toBe(true);
    return DesignSnapshotSchema.parse(await response.json());
  };
  const beforeGeometry = await inspectGeometry();
  const originalPosition = await copy.getAttribute("data-artboard-position");
  const width = page.getByLabel("Width", { exact: true });
  const originalWidth = await width.inputValue();
  const originalHeight = await page
    .getByLabel("Height", { exact: true })
    .inputValue();
  for (const [name, value] of [
    ["Width", "360"],
    ["Height", "820"],
    ["X", "120"],
    ["Y", "72"],
  ]) {
    await tabTo(page.getByLabel(name, { exact: true }));
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(value);
  }
  await activate(
    page.getByRole("button", { name: "Save properties", exact: true }),
  );
  await expect(copy.locator("[data-design-surface]")).toHaveCSS(
    "width",
    "360px",
  );
  await expect(copy.locator("[data-design-surface]")).toHaveCSS(
    "height",
    "820px",
  );
  await expect(copy).toHaveAttribute("data-artboard-position", "120,72");
  const afterGeometry = await inspectGeometry();
  const movedBoard = afterGeometry.native?.layout.value
    .flatMap((entry) => entry.boards)
    .find((entry) => entry.name === "Mobile Artboard 1 copy");
  expect(movedBoard?.position).toEqual({ x: 120, y: 72 });
  expect(movedBoard?.size).toEqual({ width: 360, height: 820 });
  await activate(
    page.getByRole("button", {
      name: `Undo v${afterGeometry.version}`,
      exact: true,
    }),
  );
  await expect(copy).toHaveAttribute(
    "data-artboard-position",
    originalPosition ?? "",
  );
  await expect(copy.locator("[data-design-surface]")).toHaveCSS(
    "width",
    `${originalWidth}px`,
  );
  await expect(copy.locator("[data-design-surface]")).toHaveCSS(
    "height",
    `${originalHeight}px`,
  );
  const undoneGeometry = await inspectGeometry();
  expect(undoneGeometry.version).toBe(afterGeometry.version + 1);
  expect(undoneGeometry.native?.layout.value).toEqual(
    beforeGeometry.native?.layout.value,
  );
  expect(
    (await inspectGeometry(beforeGeometry.version)).native?.layout.value,
  ).toEqual(beforeGeometry.native?.layout.value);

  const preview = page.getByRole("button", {
    name: "Preview Artboard",
    exact: true,
  });
  await activate(preview);
  const dialog = page.getByRole("dialog", { name: "Mobile Artboard 1 copy" });
  await expect(
    dialog.frameLocator("iframe").getByRole("heading", { name: "Heading" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(preview).toBeFocused();
  await expect(copy.locator("[data-artboard-select]")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    1280,
  );
  const removeSelectedBoard = async () => {
    await page
      .getByRole("button", { name: "Artboard actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Delete Artboard", exact: true })
      .click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Delete Artboard", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Artboard and container", exact: true }),
    ).toBeFocused();
  };
  await removeSelectedBoard();
  await board.locator("[data-artboard-select]").click();
  await removeSelectedBoard();
  await expect(
    page.getByRole("region", { name: "Mobile Artboard 1", exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page
    .getByRole("button", { name: "Artboard and container", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Desktop Artboard", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Desktop Artboard 1", exact: true }),
  ).toBeVisible();
  await removeSelectedBoard();
  const touchContext = await browser.newContext({
    hasTouch: true,
    viewport: { width: 1280, height: 844 },
    storageState: await page.context().storageState(),
  });
  try {
    const touchPage = await touchContext.newPage();
    await touchPage.clock.install();
    await touchPage.goto(page.url());
    const close = touchPage.getByRole("button", {
      name: "Close panel",
      exact: true,
    });
    if (await close.isVisible()) await close.tap();
    const insert = touchPage.getByRole("button", {
      name: "Artboard and container",
      exact: true,
    });
    await expect(insert).toBeEnabled();
    await insert.tap();
    await touchPage
      .getByRole("menuitem", { name: "Mobile Artboard", exact: true })
      .tap();
    const touchBoard = touchPage.getByRole("region", {
      name: "Mobile Artboard 1",
      exact: true,
    });
    await expect(touchBoard).toBeVisible();
    await expect(insert).toBeEnabled();
    const updatedNote = touchPage.locator(".oa-lchip-done");
    await expect(updatedNote).toBeVisible();
    await touchPage
      .getByRole("group", { name: "Canvas tools" })
      .getByRole("button", { name: "Text", exact: true })
      .tap();
    const headingBeforeExpiry = await touchPage
      .getByRole("menuitem", { name: "Heading", exact: true })
      .boundingBox();
    // The real live-version note normally expires after three seconds. Its
    // removal must not reflow the title bar under an open touch menu.
    await touchPage.clock.fastForward(5_000);
    await expect(updatedNote).toBeVisible();
    expect(
      await touchPage
        .getByRole("menuitem", { name: "Heading", exact: true })
        .boundingBox(),
    ).toEqual(headingBeforeExpiry);
    const hitTargets = await touchPage.getByRole("menu").evaluate((menu) => {
      // Hold the opening frame, as a fast touch can arrive before it finishes.
      const animations = menu.getAnimations();
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = 0;
      }
      const heading = [
        ...menu.querySelectorAll<HTMLElement>("[role=menuitem]"),
      ].find((item) => item.textContent?.trim() === "Heading");
      if (!heading) throw new Error("Heading menu item missing");
      const box = heading.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + 1;
      const before = document
        .elementFromPoint(x, y)
        ?.closest("[role=menuitem]")
        ?.textContent?.trim();
      for (const animation of animations) animation.finish();
      const after = document
        .elementFromPoint(x, y)
        ?.closest("[role=menuitem]")
        ?.textContent?.trim();
      return { before, after, x, y: box.top + box.height / 2 };
    });
    expect(hitTargets).toMatchObject({ before: "Heading", after: "Heading" });
    // Tap the original coordinates without locator stability auto-waits.
    await touchPage.touchscreen.tap(hitTargets.x, hitTargets.y);
    await expect(
      touchBoard.getByRole("heading", { name: "Heading", exact: true }),
    ).toBeVisible();
  } finally {
    await touchContext.close();
  }
});

test("duplicating a container preserves descendants and appearance after reopening", async ({
  page,
  member,
}) => {
  const client = new Client({ name: "Layer duplication", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  const container = randomUUID();
  const button = randomUUID();
  const board = randomUUID();
  try {
    const created = DesignCommitSchema.parse(
      (
        await client.callTool({
          name: "design_create",
          arguments: {
            requestId: randomUUID(),
            title: "Reusable service card",
            pages: [
              {
                id: randomUUID(),
                name: "Catalog",
                boards: [
                  {
                    id: board,
                    name: "Services",
                    device: "desktop",
                    elements: [
                      {
                        id: container,
                        kind: "container",
                        label: "Service card",
                        appearance: { fill: "#123456", radius: 12 },
                      },
                      {
                        id: button,
                        kind: "button",
                        parentId: container,
                        label: "Open service",
                        targetBoardId: board,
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
    await page.goto(viewerPath(created.id));
    await page
      .getByRole("button", { name: "Service card container", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Duplicate layer", exact: true })
      .click();
    const inspect = async () =>
      DesignSnapshotSchema.parse(
        (
          await client.callTool({
            name: "design_inspect",
            arguments: { id: created.id },
          })
        ).structuredContent,
      );
    await expect
      .poll(
        async () =>
          (await inspect()).native?.layout.value[0].boards[0].elements.length,
      )
      .toBe(4);
    const snapshot = await inspect();
    assert(snapshot.native);
    const layers = snapshot.native.layout.value[0].boards[0].elements;
    const copy = layers.find(
      (layer) => layer.kind === "container" && layer.id !== container,
    );
    assert(copy);
    const child = layers.find((layer) => layer.parentId === copy?.id);
    assert(child);
    expect(child.id).not.toBe(button);
    expect(child).toMatchObject({ kind: "button", targetBoardId: board });
    expect(snapshot.native.elements[child.id].value).toBe("Open service");
    expect(snapshot.native.appearance?.[copy.id].value).toMatchObject({
      fill: "#123456",
      radius: 12,
    });
    await page.getByRole("button", { name: /^Undo v/ }).click();
    await expect
      .poll(
        async () =>
          (await inspect()).native?.layout.value[0].boards[0].elements.length,
      )
      .toBe(2);
    const restored = await inspect();
    expect(
      restored.native?.layout.value[0].boards[0].elements.map(({ id }) => id),
    ).toEqual([container, button]);
    expect(restored.native?.elements[copy.id]?.value).toBeNull();
    expect(restored.native?.appearance?.[copy.id]?.value).toBeNull();
    await expect(
      page.locator(`[data-design-element="${copy.id}"]`),
    ).toHaveCount(0);
    const originalRow = page
      .getByRole("region", { name: "Services layers" })
      .getByRole("button", { name: "Service card container", exact: true });
    await expect(originalRow).toHaveCount(1);
    await originalRow.click();
    await page
      .getByRole("button", { name: "Duplicate layer", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await inspect()).native?.layout.value[0].boards[0].elements.length,
      )
      .toBe(4);
    await page.reload();
    await expect(
      page
        .getByRole("region", { name: "Services", exact: true })
        .getByRole("button", { name: "Open service", exact: true }),
    ).toHaveCount(2);
    await page
      .getByRole("button", { name: "Service card container", exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    const removal = page.getByRole("dialog", {
      name: "Remove Service card?",
      exact: true,
    });
    await expect(removal.getByText(/1 child layers/)).toBeVisible();
    await expect(removal.getByRole("heading")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(removal).toBeHidden();
    expect(
      (await inspect()).native?.layout.value[0].boards[0].elements,
    ).toHaveLength(4);
    await expect(
      page
        .getByRole("button", { name: "Service card container", exact: true })
        .first(),
    ).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await removal
      .getByRole("button", { name: "Remove layers", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await inspect()).native?.layout.value[0].boards[0].elements.length,
      )
      .toBe(2);
    await page.getByRole("button", { name: /^Undo v/ }).click();
    await expect
      .poll(
        async () =>
          (await inspect()).native?.layout.value[0].boards[0].elements.length,
      )
      .toBe(4);
    await page.reload();
    await expect(
      page
        .getByRole("region", { name: "Services", exact: true })
        .getByRole("button", { name: "Open service", exact: true }),
    ).toHaveCount(2);
  } finally {
    await client.close();
  }
});

test("page rename recovery stays bound to the original page ID", async ({
  page,
  member: _member,
}) => {
  const created = await page.request.post(DESIGN_CREATE_PATH, {
    headers: { "X-OA-Request": "1" },
    data: {
      title: "Rename recovery",
      requestId: randomUUID(),
      template: "blank",
    },
  });
  expect(created.status()).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const path = designPath(id);
  const inspect = async () =>
    DesignSnapshotSchema.parse(await (await page.request.get(path)).json());
  const version = await inspect();
  const a = randomUUID();
  const b = randomUUID();
  const seed = await page.request.post(path, {
    headers: { "X-OA-Request": "1" },
    data: {
      requestId: randomUUID(),
      baseVersion: version.version,
      changes: [
        {
          field: "layout",
          revision: version.native?.layout.revision,
          value: [
            { id: a, name: "Page A", boards: [] },
            { id: b, name: "Page B", boards: [] },
          ],
        },
      ],
    },
  });
  expect(seed.ok()).toBe(true);
  await page.goto(viewerPath(id));
  const pages = page.getByRole("navigation", { name: "Design pages" });
  const pageButton = (name: string) =>
    pages.getByRole("button", { name, exact: true });
  const manage = page.getByRole("button", { name: "Page management" });
  const rename = page.getByRole("menuitem", { name: "Rename page" });
  const dialog = page.getByRole("dialog", { name: "Rename page" });
  const name = dialog.getByLabel("Page name");
  const posted = () =>
    page.waitForRequest(
      (r) => r.method() === "POST" && new URL(r.url()).pathname === path,
    );
  const expectPages = async (version: number, aName: string, bName: string) => {
    const snapshot = await inspect();
    expect(snapshot.version).toBe(version);
    expect(
      snapshot.native?.layout.value.map(({ id, name }) => [id, name]),
    ).toEqual([
      [a, aName],
      [b, bName],
    ]);
  };
  const openRename = async (oldName: string) => {
    await manage.click();
    await rename.click();
    await expect(name).toHaveValue(oldName);
  };

  await openRename("Page A");
  await page.route(`**${path}`, (route) => route.abort(), { times: 1 });
  await name.fill("A draft");
  const failed = posted();
  await name.press("Enter");
  const first = (await failed).postDataJSON();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await name.press("Escape");
  await expect(dialog).toBeHidden();

  await pageButton("Page B").click();
  await manage.click();
  await expect(rename).toBeDisabled();
  await page.keyboard.press("Escape");
  await expectPages(2, "Page A", "Page B");

  await pageButton("Page A").click();
  await openRename("Page A");
  await name.fill("A changed");
  const changed = posted();
  await name.press("Enter");
  const next = (await changed).postDataJSON();
  expect(next.requestId).not.toBe(first.requestId);
  expect(next.baseVersion).toBe(first.baseVersion);
  await expect(dialog).toBeHidden();
  await expectPages(3, "A changed", "Page B");

  await openRename("A changed");
  await page.route(
    `**${path}`,
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort();
    },
    { times: 1 },
  );
  await name.fill("A committed");
  const lost = posted();
  await name.press("Enter");
  const committed = (await lost).postDataJSON();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await name.press("Escape");
  await expect(dialog).toBeHidden();
  await pageButton("Page B").click();
  const retry = posted();
  await page.getByRole("button", { name: "Retry page rename" }).click();
  expect((await retry).postDataJSON()).toEqual(committed);
  await expect(
    page.getByRole("button", { name: "Retry page rename" }),
  ).toHaveCount(0);
  await expect(pageButton("Page B")).toHaveAttribute("aria-current", "page");
  await expectPages(4, "A committed", "Page B");

  await openRename("Page B");
  await name.fill("B changed");
  await name.press("Enter");
  await expect(dialog).toBeHidden();
  await expectPages(5, "A committed", "B changed");
});

test("authors add and rename pages while recovering a failed save on desktop", async ({
  page,
  member: _member,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "New Design", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Page organization");
  await page
    .getByRole("button", { name: "Create Design", exact: true })
    .click();
  await expect(page).toHaveURL(/\/a\/[A-Za-z0-9_-]+/);
  const id = new URL(page.url()).pathname.split("/")[2];
  const navigation = page.getByRole("navigation", { name: "Design pages" });
  await page
    .getByRole("button", { name: "Page management", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Add page", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add page", exact: true });
  await add.getByLabel("Page name", { exact: true }).fill("Service details");
  await page.route(`**${designPath(id)}`, async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: '{"error":"Temporary failure"}',
      });
      return;
    }
    await route.continue();
  });
  await add.getByLabel("Page name", { exact: true }).press("Enter");
  await expect(add.getByRole("alert")).toBeVisible();
  await expect(add.getByLabel("Page name", { exact: true })).toHaveValue(
    "Service details",
  );
  await page.unroute(`**${designPath(id)}`);
  await add.getByLabel("Page name", { exact: true }).press("Enter");
  await expect(add).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Page management", exact: true }),
  ).toBeFocused();
  await expect(
    navigation.getByRole("button", { name: "Service details", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await page
    .getByRole("button", { name: "Page management", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Rename page", exact: true })
    .click();
  const rename = page.getByRole("dialog", { name: "Rename page", exact: true });
  await rename.getByLabel("Page name", { exact: true }).fill("服務詳情");
  await rename.getByLabel("Page name", { exact: true }).press("Enter");
  await expect(rename).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Page management", exact: true }),
  ).toBeFocused();
  await page
    .getByRole("button", { name: "Artboard and container", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Mobile Artboard", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Mobile Artboard 1", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Page management", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Add page", exact: true }).click();
  await add.getByLabel("Page name", { exact: true }).fill("Overview");
  await add.getByLabel("Page name", { exact: true }).press("Enter");
  await expect(add).toBeHidden();
  await expect(
    page.getByRole("region", { name: "Mobile Artboard 1", exact: true }),
  ).toHaveCount(0);
  await page.reload();
  await navigation
    .getByRole("button", { name: "服務詳情", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Mobile Artboard 1", exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    1280,
  );
});

async function holdDesignResponse(page: Page, path: string) {
  let release = () => {};
  let response: APIResponse | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${path}`, async (route) => {
    const fetched = await route.fetch();
    response = fetched;
    await gate;
    await route.fulfill({ response: fetched });
  });
  return {
    release,
    get response() {
      return response;
    },
  };
}

test("Canvas mints image URLs for the confirmed source while the viewer version lags", async ({
  page,
  member: _member,
}) => {
  const headers = { "X-OA-Request": "1" };
  const create = await page.request.post(DESIGN_CREATE_PATH, {
    headers,
    data: {
      title: "Image version pairing",
      requestId: randomUUID(),
      template: "blank",
    },
  });
  const { id } = DesignCommitSchema.parse(await create.json());
  const source = DesignSnapshotSchema.parse(
    await (await page.request.get(designPath(id))).json(),
  );
  const imageId = randomUUID();
  const seed = await page.request.post(designPath(id), {
    headers,
    data: {
      requestId: randomUUID(),
      baseVersion: source.version,
      changes: [
        {
          field: "layout",
          revision: source.native?.layout.revision,
          value: [
            {
              id: randomUUID(),
              name: "Images",
              boards: [
                {
                  id: randomUUID(),
                  name: "Image board",
                  device: "desktop",
                  mode: "authoring",
                  elements: [{ id: imageId, kind: "image" }],
                },
              ],
            },
          ],
        },
        {
          field: designElementField(imageId),
          revision: null,
          value: "Image layer",
        },
      ],
    },
  });
  expect(DesignCommitSchema.parse(await seed.json()).version).toBe(2);

  // Suppress live announcements and keep the viewer's artifact summary at v2.
  // The real save receipt is the only way for the open viewer to learn of v3.
  const summary = await (await page.request.get(R.artifact(id))).json();
  await page.route(`**${R.artifact(id)}`, (route) =>
    route.fulfill({ json: summary }),
  );
  await page.routeWebSocket(`**${R.events(id)}`, () => {});
  await page.goto(viewerPath(id));
  const layer = page.locator(`[data-design-select="${imageId}"]`);
  await layer.click();
  const image = layer.locator("..").locator("img");
  const original = await image.getAttribute("src");
  expect(original).toMatch(/^data:image/);
  const nextSource = await holdDesignResponse(
    page,
    `${designPath(id)}?version=3`,
  );
  const nextContent = await holdDesignResponse(page, R.contentUrl(id, 3));

  const photo = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==",
    "base64",
  );
  await page.getByLabel("Upload image").setInputFiles({
    name: "paired.png",
    mimeType: "image/png",
    buffer: photo,
  });
  const save = page.getByRole("button", { name: "Save properties" });
  try {
    await save.click();
    await expect.poll(() => nextSource.response?.status()).toBe(200);
    expect(
      DesignSnapshotSchema.parse(
        await (await page.request.get(designPath(id))).json(),
      ).version,
    ).toBe(3);
    expect(nextContent.response).toBeUndefined();
    nextSource.release();
    await expect.poll(() => nextContent.response?.status()).toBe(200);
    await expect(image).not.toHaveAttribute("src", /design\/assets\//);
  } finally {
    nextSource.release();
    nextContent.release();
  }
  const signed = ContentUrlSchema.parse(await nextContent.response?.json());
  expect(signed.version).toBe(3);
  const hash = createHash("sha256").update(photo).digest("hex");
  const path = `design/assets/${hash}.png`;
  const expectedImage = R.versionFile(id, 3, path);
  await expect(image).toHaveAttribute("src", expectedImage);
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(1);
  const file = await page.request.get(expectedImage);
  expect(file.status()).toBe(200);
  expect(await file.body()).toEqual(photo);
  expect((await page.request.get(R.versionFile(id, 2, path))).status()).toBe(
    404,
  );

  // The image already on screen stays paired with v3 until the real v4 URL
  // arrives, even though the independent source read already reports v4.
  const retainedContent = await holdDesignResponse(page, R.contentUrl(id, 4));
  try {
    await page.getByLabel("Image description").fill("Edited image");
    await save.click();
    await expect.poll(() => retainedContent.response?.status()).toBe(200);
    await expect(image).toHaveAttribute("src", expectedImage);
    await expect(layer).toHaveAccessibleName("Image layer");
    await page.getByLabel("Width (px)", { exact: true }).fill("160");
    await expect(save).toBeDisabled();
  } finally {
    retainedContent.release();
  }
  const next = ContentUrlSchema.parse(await retainedContent.response?.json());
  expect(next.version).toBe(4);
  await expect(image).toHaveAttribute("src", R.versionFile(id, 4, path));
  await expect(layer).toHaveAccessibleName("Edited image");
  expect(await (await page.request.get(expectedImage)).body()).toEqual(photo);

  await expect(save).toBeEnabled();
  await save.click();
  await expect
    .poll(async () => {
      const snapshot = DesignSnapshotSchema.parse(
        await (await page.request.get(designPath(id))).json(),
      );
      return {
        version: snapshot.version,
        label: snapshot.native?.elements[imageId]?.value,
        width: snapshot.native?.appearance?.[imageId]?.value?.width,
      };
    })
    .toEqual({ version: 5, label: "Edited image", width: 160 });
});

test("sample properties wait for the saved source before submitting a next edit", async ({
  page,
  member: _member,
}) => {
  const create = await page.request.post(DESIGN_CREATE_PATH, {
    headers: { "X-OA-Request": "1" },
    data: {
      title: "Sample source readiness",
      requestId: randomUUID(),
      template: "sample",
    },
  });
  const { id } = DesignCommitSchema.parse(await create.json());
  await page.goto(`${viewerPath(id)}?panel=open&tab=properties`);
  const title = page
    .getByRole("group", { name: "Welcome board" })
    .getByRole("textbox", { name: "Title" });
  const save = page.getByRole("button", { name: "Save properties" });
  await title.fill("First sample edit");
  await expect(save).toBeEnabled();

  const nextSource = await holdDesignResponse(
    page,
    `${designPath(id)}?version=2`,
  );
  try {
    await save.click();
    await expect.poll(() => nextSource.response?.status()).toBe(200);
    await expect(page.getByRole("link", { name: "Saved v2" })).toBeVisible();
    await expect(title).not.toBeEditable();
    await expect(save).toBeDisabled();
  } finally {
    nextSource.release();
  }
  await expect(title).toHaveValue("First sample edit");
  await title.fill("Second sample edit");
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByRole("link", { name: "Saved v3" })).toBeVisible();
  await page.goto(`${viewerPath(id, 1)}?panel=open&tab=properties`);
  await expect(title).toBeVisible();
  await expect(title).not.toBeEditable();
  await expect(save).toHaveCount(0);
});

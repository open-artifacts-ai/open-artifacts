import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  DESIGN_PREVIEW,
  DesignCommitSchema,
  type DesignLayout,
  DesignSnapshotSchema,
  DesignSourceSchema,
  designAppearanceField,
  designElementField,
  diffPath,
  R,
  viewerPath,
} from "@oa/shared";
import type { Locator } from "@playwright/test";
import {
  APP,
  artifactFrame,
  createToken,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
} from "./fixtures";

const layerGeometry = (frame: Locator) =>
  frame.evaluate((board) => {
    const bounds = board.getBoundingClientRect();
    const scale = bounds.width / board.clientWidth;
    return [...board.querySelectorAll("[data-surface-layer]")].map((layer) => {
      const rect = layer.getBoundingClientRect();
      return [
        (rect.x - bounds.x) / scale,
        (rect.y - bounds.y) / scale,
        rect.width / scale,
        rect.height / scale,
        // Undo the Canvas transform before comparing at CSS layout precision.
      ].map((value) => Math.round(value * 64) / 64);
    });
  });

test("Artboard surfaces persist through Properties, HTTP MCP, and version previews", async ({
  page,
  member,
}) => {
  test.setTimeout(120_000);
  const mcp = async (pat: string) => {
    const client = new Client({ name: "Artboard surfaces", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", APP), {
        requestInit: { headers: { authorization: `Bearer ${pat}` } },
      }),
    );
    return client;
  };
  const client = await mcp(member.pat);
  const guest = await page.context().browser()?.newContext();
  try {
    const copyPath = process.env.OA_ARTBOARD_SURFACE_SOURCE;
    const copy =
      copyPath &&
      DesignSourceSchema.parse(JSON.parse(readFileSync(copyPath, "utf8")))
        .native;
    const create = await client.callTool({
      name: "design_create",
      arguments: {
        requestId: randomUUID(),
        title: "Northstar 支援工作台",
        template: "blank",
      },
    });
    const { id } = DesignCommitSchema.parse(create.structuredContent);
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: { id, ...args } });
    const inspect = async (version?: number) =>
      DesignSnapshotSchema.parse(
        (await call("design_inspect", { version })).structuredContent,
      );
    const initial = await inspect();
    const first = randomUUID();
    const tall = randomUUID();
    const last = randomUUID();
    const layout: DesignLayout = copy
      ? structuredClone(copy.layout.value)
      : [
          {
            id: randomUUID(),
            name: "Support desk",
            boards: [
              {
                id: randomUUID(),
                name: "Desktop support desk",
                device: "desktop",
                size: { width: 768, height: 432 },
                elements: [{ id: first, kind: "heading" }],
              },
              {
                id: randomUUID(),
                name: "Mobile support desk",
                device: "mobile",
                size: { width: 390, height: 844 },
                elements: [
                  { id: tall, kind: "rectangle" },
                  { id: last, kind: "text" },
                ],
              },
            ],
          },
        ];
    const [desktop, mobile] = layout[0].boards;
    desktop.background = "#101827";
    const labels = copy
      ? Object.fromEntries(
          Object.entries(copy.elements).map(([id, state]) => [id, state.value]),
        )
      : {
          [first]: "Northstar tickets",
          [tall]: "Ticket list",
          [last]: "Clipped footer",
        };
    const appearance = copy
      ? Object.fromEntries(
          Object.entries(copy.appearance ?? {}).map(([id, state]) => [
            id,
            state.value,
          ]),
        )
      : {
          [first]: { color: "#ffffff" },
          [tall]: { width: 390, height: 900, fill: "#263449" },
        };
    const command = (
      baseVersion: number,
      revision: string | null,
      value: DesignLayout,
    ) => ({
      requestId: randomUUID(),
      baseVersion,
      changes: [{ field: "layout", revision, value }],
    });
    const add = command(
      initial.version,
      initial.native?.layout.revision ?? null,
      layout,
    );
    const seeded = await call("design_apply", {
      ...add,
      changes: [
        ...add.changes,
        ...Object.entries(labels).map(([id, value]) => ({
          field: designElementField(id),
          revision: null,
          value,
        })),
        ...Object.entries(appearance).map(([id, value]) => ({
          field: designAppearanceField(id),
          revision: null,
          value,
        })),
      ],
    });
    const fixed = DesignCommitSchema.parse(seeded.structuredContent).version;
    const original = (await inspect(fixed)).native?.layout;
    expect(
      original?.value[0].boards.map(({ background }) => background),
    ).toEqual(["#101827", "transparent"]);
    if (!original) throw new Error("Missing Artboards");
    const darken = structuredClone(original.value);
    darken[0].boards[1].background = "#101827";
    const dark = DesignCommitSchema.parse(
      (await call("design_apply", command(fixed, original.revision, darken)))
        .structuredContent,
    ).version;

    const compare = await page.context().newPage();
    await compare.goto(diffPath(id, fixed, dark));
    await compare
      .getByRole("combobox", { name: "Board", exact: true })
      .selectOption(mobile.id);
    const before = compare
      .frameLocator(`iframe[title="Preview of v${fixed}"]`)
      .locator("[data-design-surface]");
    const after = compare
      .frameLocator(`iframe[title="Preview of v${dark}"]`)
      .locator("[data-design-surface]");
    await expect(before).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(after).toHaveCSS("background-color", "rgb(16, 24, 39)");
    await expect(after).toHaveCSS("width", "390px");
    await expect(after).toHaveCSS("padding", "0px");
    await expect(
      compare.locator(`iframe[title="Preview of v${dark}"]`),
    ).toHaveCSS("border-width", "0px");
    expect(await after.evaluate((el) => el.getBoundingClientRect().x)).toBe(0);
    const previewGeometry = await layerGeometry(after);
    await expect(after).toHaveCSS("overflow", "auto");
    if (!copy) {
      await after.evaluate((el) => {
        el.scrollTop = 150;
      });
      await expect
        .poll(() => after.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(0);
    }
    await compare.close();

    await page.goto(viewerPath(id));
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const desktopFrame = canvas
      .getByRole("region", { name: desktop.name })
      .locator("[data-artboard-content]");
    const board = canvas.getByRole("region", { name: mobile.name });
    const frame = board.locator("[data-artboard-content]");
    await expect(desktopFrame).toHaveCSS("background-color", "rgb(16, 24, 39)");
    if (copyPath)
      console.log(`Northstar local copy: ${APP}${viewerPath(id, dark)}`);
    await page.setViewportSize({ width: 390, height: 844 });
    const fitCanvas = async () => {
      await page.getByRole("button", { name: /^Canvas zoom/ }).click();
      await page.getByRole("button", { name: "Fit all Artboards" }).click();
    };
    await fitCanvas();
    await expect(frame).toHaveCSS("background-color", "rgb(16, 24, 39)");
    await expect(frame).toHaveCSS("width", "390px");
    await expect(frame).toHaveCSS("padding", "0px");
    await expect(frame).toHaveCSS("border-radius", "0px");
    await expect(frame).toHaveCSS("border-width", "0px");
    await expect(frame).toHaveCSS("overflow", "clip");
    expect(await layerGeometry(frame)).toEqual(previewGeometry);
    if (!copy)
      await expect(
        frame.getByRole("button", { name: "Clipped footer" }),
      ).toHaveAttribute("tabindex", "-1");
    await expect(
      board.getByRole("button", { name: `Resize ${mobile.name}` }),
    ).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 720 });
    await fitCanvas();
    await board.locator("[data-artboard-select]").click();
    await expect(frame).toHaveCSS("outline-style", "solid");
    await expect(
      board.getByRole("button", { name: `Resize ${mobile.name}` }),
    ).toBeVisible();
    const background = page.getByLabel("Background (transparent or hex)", {
      exact: true,
    });
    const save = page.getByRole("button", { name: "Save properties" });
    await expect(background).toHaveValue("#101827");
    await background.fill("#ffffff");

    const current = (await inspect()).native?.layout;
    if (!current) throw new Error("Missing updated layout");
    const transparent = structuredClone(current.value);
    transparent[0].boards[1].background = "transparent";
    const update = command(dark, current.revision, transparent);
    if (!guest) throw new Error("Missing browser");
    const guestPage = await guest.newPage();
    await loginAs(guestPage, freshEmail("artboard-viewer"), "member");
    const outsider = await mcp(await createToken(guestPage));
    try {
      expect(
        (
          await outsider.callTool({
            name: "design_apply",
            arguments: { id, ...update },
          })
        ).isError,
      ).toBe(true);
    } finally {
      await outsider.close();
    }
    const concurrent = DesignCommitSchema.parse(
      (await call("design_apply", update)).structuredContent,
    ).version;
    await expect(frame).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await save.click();
    await expect(
      page.getByRole("button", { name: "Use current version as base" }),
    ).toBeVisible();
    await expect(background).toHaveValue("#ffffff");
    await page
      .getByRole("button", { name: "Use current version as base" })
      .click();
    await save.click();
    await expect(frame).toHaveCSS("background-color", "rgb(255, 255, 255)");
    const white = await inspect();
    expect(white.version).toBe(concurrent + 1);
    expect(white.native?.layout.value[0].boards[1].background).toBe("#ffffff");
    const preview = await page.request.get(
      R.versionFile(id, white.version, DESIGN_PREVIEW),
    );
    expect(preview.ok()).toBe(true);
    const html = await page.context().newPage();
    await html.setContent(await preview.text());
    await expect(html.locator(`#board-${mobile.id}`)).toHaveCSS(
      "background-color",
      "rgb(255, 255, 255)",
    );
    await html.close();
    const undo = page.getByRole("button", { name: `Undo v${white.version}` });
    await expect(undo).toBeEnabled();
    await undo.press("Enter");
    await expect(frame).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await page.goto(viewerPath(id, dark));
    await expect(frame).toHaveCSS("background-color", "rgb(16, 24, 39)");
    await expect(
      board.getByRole("button", { name: `Resize ${mobile.name}` }),
    ).toHaveCount(0);
    expect((await inspect(fixed)).native?.layout).toEqual(original);

    const ordinary = await publishViaApi(member.pat, {
      title: "Ordinary HTML",
      format: "html",
      content:
        '<body style="margin:27px;background:#fff"><h1>Ordinary HTML</h1></body>',
    });
    await page.goto(viewerPath(ordinary.id, ordinary.version));
    await expect(artifactFrame(page).locator("body")).toHaveCSS(
      "margin",
      "27px",
    );
    await expect(artifactFrame(page).locator("body")).toHaveCSS(
      "background-color",
      "rgb(255, 255, 255)",
    );
  } finally {
    await guest?.close();
    await client.close();
  }
});

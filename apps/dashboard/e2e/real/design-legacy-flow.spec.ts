import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { renderDesign } from "@oa/render/design";
import {
  DESIGN_PREVIEW,
  DESIGN_SOURCE,
  DesignCommitSchema,
  DesignSnapshotSchema,
  type DesignSource,
  designBoardPath,
  R,
  viewerPath,
} from "@oa/shared";
import { APP, expect, runLocalWrangler, test, withLocalD1 } from "./fixtures";

function dimensionsOf(node: Element) {
  if (!(node instanceof HTMLElement)) throw new Error("Missing HTML layer");
  return [node.offsetWidth, node.offsetHeight];
}

function seedLegacyVersion(
  id: string,
  version: number,
  source: DesignSource,
  boardId: string,
) {
  if (!/^[A-Za-z0-9_-]+$/.test(id) || !Number.isSafeInteger(version))
    throw new Error("Invalid local fixture ID");
  const row = withLocalD1((db) =>
    db
      .prepare(
        "select manifest from versions where artifact_id = ? and version = ?",
      )
      .get(id, version),
  ) as { manifest?: unknown } | undefined;
  if (typeof row?.manifest !== "string")
    throw new Error(`Missing version manifest for ${id} v${version}`);
  const manifest = JSON.parse(row.manifest) as {
    path: string;
    key: string;
    size: number;
    contentType: string;
  }[];
  const rendered = renderDesign(source);
  const scratch = mkdtempSync(join(tmpdir(), "legacy-flow-seed-"));
  try {
    for (const path of [
      DESIGN_SOURCE,
      DESIGN_PREVIEW,
      designBoardPath(boardId),
    ]) {
      const entry = manifest.find((entry) => entry.path === path);
      if (!entry) throw new Error(`Missing fixture path ${path}`);
      const file = join(scratch, "asset");
      writeFileSync(file, rendered[path]);
      entry.size = Buffer.byteLength(rendered[path]);
      runLocalWrangler(
        "r2",
        "object",
        "put",
        `oa-e2e/${entry.key}`,
        "--file",
        file,
        "--content-type",
        entry.contentType,
      );
    }
    withLocalD1((db) => {
      db.prepare(
        "update versions set manifest = ? where artifact_id = ? and version = ?",
      ).run(JSON.stringify(manifest), id, version);
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("legacy Flow retains its shell and control through the first and last Free sibling", async ({
  page,
  member,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 960 });
  const mcp = new Client({ name: "Legacy Flow geometry", version: "1.0.0" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  try {
    const [pageId, boardId, input, sibling] = Array.from({ length: 4 }, () =>
      randomUUID(),
    );
    const created = DesignCommitSchema.parse(
      (
        await mcp.callTool({
          name: "design_create",
          arguments: {
            title: "Archived legacy Flow",
            requestId: randomUUID(),
            pages: [
              {
                id: pageId,
                name: "Legacy",
                boards: [
                  {
                    id: boardId,
                    name: "Details",
                    device: "mobile",
                    size: { width: 390, height: 532 },
                    elements: [
                      { id: input, kind: "input", label: "Name" },
                      { id: sibling, kind: "rectangle", label: "Badge" },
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
      mcp.callTool({ name, arguments: { ...args, id } });
    const inspect = async () => {
      const result = DesignSnapshotSchema.parse(
        (await call("design_inspect")).structuredContent,
      );
      if (!result.native) throw new Error("Missing native design snapshot");
      return { ...result, native: result.native };
    };
    const { version, native, ...source } = await inspect();
    delete native.layout.value[0].boards[0].background;
    // Emulate a saved legacy version before any browser or MCP reader loads it.
    seedLegacyVersion(id, version, { ...source, native }, boardId);
    expect(
      (
        await page.request.patch(R.artifact(id), {
          headers: { "X-OA-Request": "1" },
          data: { archived: true },
        })
      ).ok(),
    ).toBe(true);
    const savePlacement = async (free: boolean) => {
      const head = await inspect();
      const layout = structuredClone(head.native.layout.value);
      const board = layout[0].boards[0];
      expect(board.background).toBeUndefined();
      const layer = board.elements.find(({ id }) => id === sibling);
      if (!layer) throw new Error("Missing sibling");
      if (free) layer.placement = { mode: "free", x: 200, y: 100 };
      else delete layer.placement;
      return DesignCommitSchema.parse(
        (
          await call("design_apply", {
            requestId: randomUUID(),
            baseVersion: head.version,
            changes: [
              {
                field: "layout",
                revision: head.native.layout.revision,
                value: layout,
              },
            ],
          })
        ).structuredContent,
      ).version;
    };
    const shellSelector = `[data-design-element="${input}"]`;
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const readCanvas = async (pin?: number, hybrid = false) => {
      await page.goto(viewerPath(id, pin));
      const board = canvas.locator(
        `[data-artboard-content]:not([data-design-surface])${hybrid ? "[data-design-hybrid]" : ":not([data-design-hybrid])"}`,
      );
      const shell = board.locator(shellSelector);
      const button = shell.getByRole("button", { name: "Name", exact: true });
      await expect(button).toBeVisible();
      await expect(button).toHaveAttribute("data-design-select", input);
      await expect(shell.locator("input")).toHaveCount(0);
      return {
        shell: await shell.evaluate(dimensionsOf),
        control: await button.evaluate(dimensionsOf),
      };
    };
    const readSaved = async (pin: number) => {
      const preview = await page.context().newPage();
      try {
        const dimensions = [];
        for (const path of [designBoardPath(boardId), DESIGN_PREVIEW]) {
          const response = await page.request.get(R.versionFile(id, pin, path));
          expect(response.ok()).toBe(true);
          await preview.setContent(await response.text());
          const input = preview.locator(shellSelector);
          await expect(input).toHaveCount(1);
          await expect(input).toHaveJSProperty("tagName", "INPUT");
          await expect(input).toHaveAttribute("placeholder", "Name");
          dimensions.push(await input.evaluate(dimensionsOf));
        }
        return dimensions;
      } finally {
        await preview.close();
      }
    };
    const baseline = await readCanvas();
    const baselineHtml = await readSaved(version);
    const hybrid = await savePlacement(true);
    expect(await readCanvas(undefined, true)).toEqual(baseline);
    expect(await readCanvas(version)).toEqual(baseline);
    expect(await readSaved(hybrid)).toEqual(baselineHtml);
    const flow = await savePlacement(false);
    expect(await readCanvas()).toEqual(baseline);
    expect(await readCanvas(hybrid, true)).toEqual(baseline);
    expect(await readSaved(flow)).toEqual(baselineHtml);
    expect(await readSaved(version)).toEqual(baselineHtml);
  } finally {
    await mcp.close();
  }
});

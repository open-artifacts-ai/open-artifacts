import { randomUUID as uuid } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  DESIGN_PREVIEW,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designBoardPath,
  designPath,
  R,
  viewerPath,
} from "@oa/shared";
import type { Locator, Page } from "@playwright/test";
import { APP, expect, test } from "./fixtures";

async function fixture(
  pat: string,
  elements: unknown[],
  title = "Authoring regression",
) {
  const client = new Client({ name: "Authoring regression", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${pat}` } },
    }),
  );
  const board = uuid();
  const created = DesignCommitSchema.parse(
    (
      await client.callTool({
        name: "design_create",
        arguments: {
          requestId: uuid(),
          title,
          pages: [
            {
              id: uuid(),
              name: "Services",
              boards: [
                {
                  id: board,
                  device: "mobile",
                  name: "Portal",
                  size: { width: 390, height: 424 },
                  elements,
                },
              ],
            },
          ],
        },
      })
    ).structuredContent,
  );
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: { id: created.id, ...args } });
  const inspect = async (version?: number) => {
    const value = DesignSnapshotSchema.parse(
      (await call("design_inspect", { version })).structuredContent,
    );
    if (!value.native) throw new Error("Missing native source");
    return { ...value, native: value.native };
  };
  return { client, board, created, call, inspect };
}

const row = (page: Page, id: string) =>
  page.locator(`[data-design-layer-row="${id}"]:visible`);
const post = (page: Page, id: string) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === designPath(id),
  );

async function holdVersion(page: Page, id: string, version: number) {
  let release = () => {};
  let markRequested = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    markRequested = resolve;
  });
  await page.route(
    (url) =>
      url.pathname === designPath(id) &&
      url.searchParams.get("version") === String(version),
    async (route) => {
      if (route.request().method() === "GET") {
        markRequested();
        await ready;
      }
      await route.continue();
    },
  );
  return { release, requested };
}

test("Free resize waits for the accepted snapshot before immediate reparent", async ({
  page,
  member,
}) => {
  const parent = uuid();
  const badge = uuid();
  const f = await fixture(member.pat, [
    {
      id: parent,
      kind: "container",
      label: "Destination",
      appearance: { width: 220, height: 180, padding: 14 },
    },
    {
      id: badge,
      kind: "rectangle",
      label: "Free badge",
      placement: { mode: "free", x: 100, y: 130 },
      appearance: { width: 60, height: 40 },
    },
  ]);
  const held = await holdVersion(page, f.created.id, f.created.version + 1);
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(viewerPath(f.created.id));
    await row(page, badge).click();
    const parentInput = page.getByLabel("Parent layer", { exact: true });
    await expect(parentInput).toBeEnabled();
    const resize = page.getByRole("button", {
      name: "Resize Free badge",
      exact: true,
    });
    await expect(resize).toBeEnabled();
    const resizedResponse = post(page, f.created.id);
    await resize.press("Shift+ArrowRight");
    expect((await resizedResponse).status()).toBe(200);
    await held.requested;
    await expect(parentInput).toBeDisabled();
    const resized = await f.inspect();
    expect(resized.version).toBe(f.created.version + 1);
    expect(resized.native.appearance?.[badge]?.value?.width).toBe(70);
    held.release();
    const reparentResponse = post(page, f.created.id);
    await parentInput.selectOption(parent);
    const response = await reparentResponse;
    expect(response.status(), await response.text()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      baseVersion: resized.version,
      changes: [{ field: "layout", revision: resized.native.layout.revision }],
    });
    const result = await f.inspect();
    expect(result.version).toBe(resized.version + 1);
    expect(
      result.native.layout.value[0].boards[0].elements.find(
        ({ id }) => id === badge,
      )?.parentId,
    ).toBe(parent);
    expect(result.native.appearance?.[badge]?.value?.width).toBe(70);

    const next = await holdVersion(page, f.created.id, result.version + 1);
    try {
      const undo = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            `${designPath(f.created.id)}/undo`,
      );
      await page
        .getByRole("button", { name: `Undo v${result.version}`, exact: true })
        .click();
      expect((await undo).status()).toBe(200);
      await next.requested;
      const duplicate = page.getByRole("button", {
        name: "Duplicate layer",
        exact: true,
      });
      await expect(duplicate).toBeDisabled();
      const restored = await f.inspect();
      next.release();
      const copied = post(page, f.created.id);
      await duplicate.click();
      const copy = await copied;
      expect(copy.status(), await copy.text()).toBe(200);
      expect(copy.request().postDataJSON()).toMatchObject({
        baseVersion: restored.version,
        changes: expect.arrayContaining([
          {
            field: "layout",
            revision: restored.native.layout.revision,
            value: expect.any(Array),
          },
        ]),
      });
    } finally {
      next.release();
    }

    const latest = await f.inspect();
    const versionControl = page.getByRole("button", {
      name: new RegExp(
        `^(Updated to )?v${latest.version}, the latest version$`,
      ),
    });
    await versionControl.click();
    await page
      .getByRole("list", { name: "Versions", exact: true })
      .locator(`button[data-version="${f.created.version}"]`)
      .click();
    await expect(parentInput).toHaveCount(0);
    await page
      .getByRole("list", { name: "Versions", exact: true })
      .locator(`button[data-version="${latest.version}"]`)
      .click();
    await expect(versionControl).toBeVisible();
    await row(page, badge).click();
    await expect(parentInput).toBeEnabled();

    const otherTitle = `Independent Design ${uuid().slice(0, 8)}`;
    const otherBadge = uuid();
    const other = await fixture(
      member.pat,
      [
        {
          id: otherBadge,
          kind: "rectangle",
          label: "Other badge",
          placement: { mode: "free", x: 60, y: 100 },
        },
      ],
      otherTitle,
    );
    try {
      await page.getByRole("link", { name: "Library", exact: true }).click();
      await page.getByRole("link", { name: otherTitle, exact: true }).click();
      await row(page, otherBadge).click();
      const otherResize = page.getByRole("button", {
        name: "Resize Other badge",
        exact: true,
      });
      const updated = post(page, other.created.id);
      await otherResize.press("Shift+ArrowRight");
      expect((await updated).status()).toBe(200);
      expect((await other.inspect()).version).toBe(other.created.version + 1);
    } finally {
      await other.client.close();
    }
  } finally {
    held.release();
    await f.client.close();
  }
});

test("measured conflict cancellation cannot reopen against stale source", async ({
  page,
  member,
}) => {
  const [one, two, sibling] = Array.from({ length: 3 }, uuid);
  const f = await fixture(member.pat, [
    {
      id: one,
      kind: "rectangle",
      label: "First badge",
      placement: { mode: "free", x: 45, y: 130 },
    },
    {
      id: two,
      kind: "rectangle",
      label: "Second badge",
      placement: { mode: "free", x: 135, y: 210 },
    },
    { id: sibling, kind: "text", label: "Intrinsic sibling" },
  ]);
  const held = await holdVersion(page, f.created.id, f.created.version + 1);
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(viewerPath(f.created.id));
    await row(page, one).click();
    await row(page, two).click({ modifiers: ["Shift"] });
    const group = page.getByRole("button", { name: "Group", exact: true });
    await group.click();
    const preview = page.getByRole("dialog", { name: "Group layers" });
    const save = preview.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeEnabled();
    const base = await f.inspect();
    const rename = await f.call("design_apply", {
      requestId: uuid(),
      baseVersion: base.version,
      changes: [
        {
          field: `element.${sibling}`,
          revision: base.native.elements[sibling].revision,
          value: "Expanded intrinsic sibling",
        },
      ],
    });
    expect(rename.isError, JSON.stringify(rename.content)).not.toBe(true);
    const stale = post(page, f.created.id);
    await save.click();
    expect((await stale).status()).toBe(409);
    await expect(preview.getByRole("alert")).toBeVisible();
    await held.requested;
    await preview.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(group).toHaveCount(0);
    expect((await f.inspect()).version).toBe(base.version + 1);
    held.release();
    await group.click();
    const retried = post(page, f.created.id);
    await save.click();
    const response = await retried;
    expect(response.status(), await response.text()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      baseVersion: base.version + 1,
    });
    expect((await f.inspect()).version).toBe(base.version + 2);
  } finally {
    held.release();
    await f.client.close();
  }
});

test("Ungroup preserves overlap, geometry and identities in pinned Canvas and HTML", async ({
  page,
  member,
}) => {
  const [wrapper, free, flow] = Array.from({ length: 3 }, uuid);
  const f = await fixture(member.pat, [
    {
      id: wrapper,
      kind: "container",
      label: "Mixed overlap wrapper",
      placement: { mode: "free", x: 100, y: 100 },
      appearance: { width: 100, height: 80, padding: 0, gap: 0 },
    },
    {
      id: free,
      kind: "rectangle",
      parentId: wrapper,
      label: "Red top",
      placement: { mode: "free", x: 0, y: 0 },
      appearance: { width: 40, height: 40, fill: "#ff0000" },
    },
    {
      id: flow,
      kind: "rectangle",
      parentId: wrapper,
      label: "Blue bottom",
      appearance: { width: 40, height: 40, fill: "#0000ff" },
    },
  ]);
  const top = (shell: Locator) =>
    shell.evaluate(
      (node, ids) => {
        const rect = node.getBoundingClientRect();
        return document
          .elementsFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          )
          .map(
            (element) =>
              element.closest<HTMLElement>("[data-design-element]")?.dataset
                .designElement,
          )
          .find((id) => id && ids.some((member) => member === id));
      },
      [free, flow],
    );
  const area = (surface: Page) =>
    surface.locator(`[data-design-element="${free}"]:visible`).first();
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(viewerPath(f.created.id));
    await expect.poll(() => top(area(page))).toBe(free);
    await row(page, wrapper).click();
    await page.getByRole("button", { name: "Ungroup", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "Ungroup layers" });
    await preview.getByRole("button", { name: "Save", exact: true }).click();
    await expect(preview).toHaveCount(0);
    const saved = await f.inspect();
    const layers = saved.native.layout.value[0].boards[0].elements;
    expect(layers.map(({ id }) => id)).toEqual([flow, free]);
    expect(layers.map(({ placement }) => placement)).toEqual([
      { mode: "free", x: 100, y: 100 },
      { mode: "free", x: 100, y: 100 },
    ]);
    expect(saved.native.elements[wrapper].value).toBeNull();
    const pinned = await page.context().newPage();
    await pinned.goto(viewerPath(f.created.id, saved.version));
    await expect.poll(() => top(area(pinned))).toBe(free);
    for (const path of [designBoardPath(f.board), DESIGN_PREVIEW]) {
      const html = await page.request.get(
        R.versionFile(f.created.id, saved.version, path),
      );
      expect(html.ok()).toBe(true);
      await pinned.setContent(await html.text());
      await expect.poll(() => top(area(pinned))).toBe(free);
    }
    await pinned.close();
    await page
      .getByRole("button", { name: `Undo v${saved.version}`, exact: true })
      .click();
    await expect
      .poll(async () => (await f.inspect()).native.elements[wrapper]?.value)
      .toBe("Mixed overlap wrapper");
    expect(
      (await f.inspect()).native.layout.value[0].boards[0].elements.map(
        ({ id }) => id,
      ),
    ).toEqual([wrapper, free, flow]);
    expect(
      (await f.inspect(f.created.version)).native.elements[wrapper].value,
    ).toBe("Mixed overlap wrapper");
  } finally {
    await f.client.close();
  }
});

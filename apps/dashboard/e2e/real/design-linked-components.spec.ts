import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  DesignCommitSchema,
  DesignSnapshotSchema,
  designBoardPath,
  designPath,
  projectDesignComponents,
  R,
  viewerPath,
} from "@oa/shared";
import type { Locator } from "@playwright/test";
import {
  APP,
  createToken,
  expect,
  freshEmail,
  loginAs,
  test,
} from "./fixtures";

test("edits a three-card Portal Main and preserves instance geometry, content and review anchors", async ({
  page,
  member,
  browser,
  browserName,
}) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(12_000);
  await page.setViewportSize({ width: 1440, height: 960 });
  const mcp = new Client({
    name: "Portal linked component acceptance",
    version: "1.0.0",
  });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", APP), {
      requestInit: { headers: { authorization: `Bearer ${member.pat}` } },
    }),
  );
  const shot = async (name: string) => {
    const output = process.env.OA_DESIGN_SCREENSHOTS;
    if (output)
      await page.screenshot({
        path: join(output, `linked-${browserName}-${name}.png`),
      });
  };
  try {
    const [desk, phone, column, card, title, cta, badge] = Array.from(
      { length: 7 },
      randomUUID,
    );
    const created = DesignCommitSchema.parse(
      (
        await mcp.callTool({
          name: "design_create",
          arguments: {
            title: "Portal service directory",
            requestId: randomUUID(),
            styles: {
              "portal-card": {
                widthMode: "fill",
                heightMode: "fixed",
                height: 180,
                padding: 14,
                radius: 12,
                fill: "#edf0ff",
              },
            },
            pages: [
              {
                id: randomUUID(),
                name: "Directory",
                boards: [
                  {
                    id: desk,
                    name: "Portal desktop",
                    device: "desktop",
                    elements: [
                      {
                        id: column,
                        kind: "container",
                        label: "Service column",
                        appearance: { width: 400 },
                      },
                      {
                        id: card,
                        kind: "container",
                        parentId: column,
                        label: "Service card",
                        appearance: { style: "portal-card" },
                      },
                      {
                        id: title,
                        kind: "heading",
                        parentId: card,
                        label: "Account services",
                      },
                      {
                        id: cta,
                        kind: "button",
                        parentId: card,
                        label: "Open mobile catalog",
                        targetBoardId: phone,
                      },
                      {
                        id: badge,
                        kind: "text",
                        parentId: card,
                        label: "Available",
                        appearance: { width: 86, height: 24 },
                        placement: { mode: "free", x: 204, y: 150 },
                      },
                    ],
                  },
                ],
              },
              {
                id: randomUUID(),
                name: "Mobile",
                boards: [
                  {
                    id: phone,
                    name: "Portal phone",
                    device: "mobile",
                    elements: [],
                  },
                ],
              },
            ],
          },
        })
      ).structuredContent,
    );
    const inspect = async (version?: number) => {
      const result = await mcp.callTool({
        name: "design_inspect",
        arguments: { id: created.id, version },
      });
      const snapshot = DesignSnapshotSchema.parse(result.structuredContent);
      if (!snapshot.native) throw new Error("Missing native Portal source");
      return { ...snapshot, native: snapshot.native };
    };
    const changed = async (action: () => Promise<unknown>) => {
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          new URL(r.url()).pathname === designPath(created.id),
      );
      await action();
      const saved = await response;
      expect(saved.status(), await saved.text()).toBe(200);
      return DesignCommitSchema.parse(await saved.json());
    };
    await page.goto(viewerPath(created.id));
    const workspace = page.getByRole("region", {
      name: "Design workspace",
      exact: true,
    });
    const componentPanel = workspace.getByRole("region", {
      name: "Components",
      exact: true,
    });
    const select = (id: string, surface: Locator = workspace) =>
      surface.locator(`[data-design-layer-row="${id}"]:visible`).click();
    const cardForm = workspace.getByRole("form", {
      name: "Instance properties",
    });
    const selectPage = (name: string) =>
      workspace
        .getByRole("navigation", { name: "Design pages" })
        .getByRole("button", { name, exact: true })
        .click();
    const locateBoard = (name: string) =>
      workspace
        .getByRole("button", { name: `Locate ${name}`, exact: true })
        .click();

    await select(card);
    await componentPanel
      .getByRole("button", { name: "Create component" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Create component" });
    await dialog.getByLabel("Component name").fill("Portal service card");
    const promoted = await changed(() =>
      dialog.getByRole("button", { name: "Create component" }).click(),
    );
    const atPromotion = await inspect(promoted.version);
    const component = Object.values(
      atPromotion.native.components?.value?.definitions ?? {},
    )[0];
    const primary = atPromotion.native.components?.value?.instances[card];
    expect(primary).toBeDefined();
    if (!primary || !component)
      throw new Error("Missing component after promotion");
    const titleMember = Object.entries(primary.layerIds).find(
      ([, id]) => id === title,
    )?.[0];
    const ctaMember = Object.entries(primary.layerIds).find(
      ([, id]) => id === cta,
    )?.[0];
    const badgeMember = Object.entries(primary.layerIds).find(
      ([, id]) => id === badge,
    )?.[0];
    if (!titleMember || !ctaMember || !badgeMember)
      throw new Error("Missing promoted member");
    await expect(
      cardForm.getByText("Portal service card", { exact: true }),
    ).toBeVisible();
    await shot("desktop-promoted");

    await selectPage("Mobile");
    await locateBoard("Portal phone");
    const inserted = await changed(() =>
      componentPanel.getByRole("button", { name: "Insert instance" }).click(),
    );
    const atInsert = await inspect(inserted.version);
    const phoneMarker =
      atInsert.native.layout.value[1].boards[0].elements[0].id;
    const phoneInstance =
      atInsert.native.components?.value?.instances[phoneMarker];
    if (!phoneInstance) throw new Error("Missing phone instance");
    const phoneTitle = phoneInstance.layerIds[titleMember];
    await expect(cardForm.getByLabel("Width sizing")).toBeEnabled();
    await cardForm.getByLabel("Width sizing").selectOption("fixed");
    await cardForm.getByLabel("Width (px)").fill("270");
    await changed(() =>
      cardForm.getByRole("button", { name: "Save", exact: true }).click(),
    );
    await select(phoneTitle);
    await cardForm.getByLabel(/^Label/).fill("Mobile account services");
    await cardForm.getByLabel(/^Text color/).fill("#063c52");
    const overridden = await changed(() =>
      cardForm.getByRole("button", { name: "Save", exact: true }).click(),
    );
    await expect(
      workspace.getByRole("button", {
        name: "Mobile account services",
        exact: true,
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Comment on element" }).click();
    const reviewNote = "Keep this wording short on phones.";
    await page.getByRole("textbox", { name: "Add a comment" }).fill(reviewNote);
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(page.getByText(reviewNote, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Comments, 1 open/ }).click();

    await selectPage("Directory");
    await locateBoard("Portal desktop");
    const placed = await changed(() =>
      componentPanel.getByRole("button", { name: "Insert instance" }).click(),
    );
    const beforeFree = await inspect(placed.version);
    const freeMarker = Object.keys(
      beforeFree.native.components?.value?.instances ?? {},
    ).find((id) => id !== card && id !== phoneMarker);
    if (!freeMarker) throw new Error("Missing second desktop instance");
    await cardForm
      .getByRole("combobox", { name: "Position", exact: true })
      .selectOption("free");
    await cardForm.getByLabel("X (px)", { exact: true }).fill("421");
    await cardForm.getByLabel("Y (px)", { exact: true }).fill("54");
    await cardForm.getByLabel("Width (px)", { exact: true }).fill("296");
    const free = await changed(() =>
      cardForm.getByRole("button", { name: "Save", exact: true }).click(),
    );
    await expect(cardForm.getByLabel("Width (px)")).toHaveValue("296");

    await cardForm.getByRole("button", { name: "Edit Main" }).click();
    const main = page.getByRole("region", { name: "Edit Main", exact: true });
    await expect(main).toBeVisible();
    const mainWorkspace = main.getByRole("region", {
      name: "Design workspace",
    });
    const mainProperties = main.getByRole("form", {
      name: "Design properties",
    });
    await mainProperties.getByLabel("Padding (px)", { exact: true }).fill("24");
    await mainProperties
      .getByLabel("Fill (hex)", { exact: true })
      .fill("#d0f4e2");
    await mainProperties
      .getByRole("button", { name: "Save properties" })
      .click();
    await mainWorkspace
      .getByRole("button", { name: "Insert container", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Container", exact: true })
      .click();
    await mainProperties
      .getByLabel("Layer name", { exact: true })
      .fill("Link group");
    await mainProperties
      .getByRole("button", { name: "Save properties" })
      .click();
    await expect(
      mainWorkspace.getByRole("button", { name: /Link group/ }).first(),
    ).toBeVisible();
    await mainWorkspace
      .getByRole("button", { name: "Shapes and controls", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "Image", exact: true }).click();
    await mainProperties
      .getByLabel("Image description", { exact: true })
      .fill("Service icon");
    await mainProperties.getByLabel("Width (px)", { exact: true }).fill("20");
    await mainProperties.getByLabel("Height (px)", { exact: true }).fill("20");
    await mainProperties.locator("input[type=file]").setInputFiles({
      name: "service-icon.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
    await expect(
      mainProperties.getByText("service-icon.png selected"),
    ).toBeVisible();
    await mainProperties
      .getByRole("button", { name: "Save properties" })
      .click();
    await expect(
      mainWorkspace
        .getByRole("button", { name: "Service icon", exact: true })
        .locator("..")
        .locator("img"),
    ).toHaveAttribute("src", /^blob:/);
    await select(ctaMember, mainWorkspace);
    await mainWorkspace
      .getByLabel("Parent layer")
      .selectOption({ label: "Link group" });
    await mainProperties
      .getByRole("combobox", { name: "Prototype link", exact: true })
      .selectOption(desk);
    await mainProperties
      .getByRole("button", { name: "Save properties" })
      .click();
    await select(badgeMember, mainWorkspace);
    await mainWorkspace
      .getByRole("button", { name: "Move Available", exact: true })
      .press("ArrowDown");
    await expect(
      mainProperties.getByLabel("Y (px)", { exact: true }),
    ).toHaveValue("151");
    expect((await inspect()).version).toBe(free.version);
    await shot("edit-main");
    const saved = await changed(() =>
      main.getByRole("button", { name: "Save Main" }).click(),
    );
    expect(saved.version).toBe(free.version + 1);
    await expect(main).toHaveCount(0);
    await expect(cardForm.getByLabel("Width (px)")).toHaveValue("296");
    const head = await inspect(saved.version);
    const projection = projectDesignComponents(head.native);
    expect(projection.layer(card)?.appearance).toMatchObject({
      widthMode: "fill",
      padding: 24,
      fill: "#d0f4e2",
    });
    expect(projection.layer(phoneMarker)?.appearance).toMatchObject({
      width: 270,
      padding: 24,
    });
    expect(projection.layer(freeMarker)?.appearance).toMatchObject({
      width: 296,
      padding: 24,
    });
    expect(projection.layer(freeMarker)?.layer.placement).toEqual({
      mode: "free",
      x: 421,
      y: 54,
    });
    expect(projection.layer(phoneTitle)).toMatchObject({
      label: "Mobile account services",
      appearance: { color: "#063c52" },
    });
    expect(projection.layer(cta)?.layer.parentId).not.toBe(card);
    expect(projection.layer(cta)?.layer.targetBoardId).toBe(desk);
    expect(projection.layer(badge)?.layer.placement?.y).toBe(151);
    const html = await page.request.get(
      R.versionFile(created.id, saved.version, designBoardPath(phone)),
    );
    expect(html.ok()).toBe(true);
    expect(await html.text()).toContain(`data-design-element="${phoneTitle}"`);
    await expect(
      workspace.locator(`[data-design-element="${freeMarker}"]`),
    ).toHaveCSS("background-color", "rgb(208, 244, 226)");
    await expect(
      cardForm.getByRole("button", { name: "Detach instance" }),
    ).toBeEnabled();
    await shot("desktop-three-card-update");

    const viewport = workspace
      .locator('[style*="translate("][style*="scale("]')
      .first();
    const initialCamera = await viewport.getAttribute("style");
    const panSurface = await workspace
      .locator("[data-canvas-pan-surface]")
      .boundingBox();
    if (!panSurface) throw new Error("Canvas pan surface unavailable");
    const x = panSurface.x + panSurface.width - 30;
    const y = panSurface.y + panSurface.height - 38;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 55, y - 35, { steps: 5 });
    await page.mouse.up();
    await expect(viewport).not.toHaveAttribute("style", initialCamera ?? "");
    const pannedCamera = await viewport.getAttribute("style");
    if (!pannedCamera) throw new Error("Panned camera unavailable");
    const mainTrigger = cardForm.getByRole("button", { name: "Edit Main" });
    const saveMain = main.getByRole("button", { name: "Save Main" });
    const cancelMain = main.getByRole("button", {
      name: "Cancel",
      exact: true,
    });
    await mainTrigger.click();
    await main.getByLabel("Component name").fill("Discard this name");
    await cancelMain.click();
    await expect(viewport).toHaveAttribute("style", pannedCamera);
    await expect(mainTrigger).toBeFocused();

    const peerContext = await browser.newContext();
    const peer = new Client({ name: "Portal collaborator", version: "1.0.0" });
    try {
      const peerPage = await peerContext.newPage();
      const email = freshEmail("linked-peer");
      await loginAs(peerPage, email, "member");
      expect(
        (
          await mcp.callTool({
            name: "share_artifact",
            arguments: { id: created.id, email, role: "editor" },
          })
        ).isError,
      ).toBeFalsy();
      const pat = await createToken(peerPage);
      await peer.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", APP), {
          requestInit: { headers: { authorization: `Bearer ${pat}` } },
        }),
      );
      const editRemote = async (field: "cta" | "padding") => {
        const current = await inspect();
        const components = current.native.components;
        const definition = components?.value?.definitions[primary.definitionId];
        if (!definition || !components) throw new Error("Main unavailable");
        const result = await peer.callTool({
          name: "design_apply",
          arguments: {
            id: created.id,
            requestId: randomUUID(),
            baseVersion: current.version,
            componentOp: {
              kind: "updateDefinition",
              componentsRevision: components.revision,
              definitionId: primary.definitionId,
              name: definition.name,
              nodes: definition.nodes.map((node, index) =>
                field === "cta" && node.id === ctaMember
                  ? { ...node, label: "Collaborator CTA" }
                  : field === "padding" && index === 0
                    ? {
                        ...node,
                        appearance: { ...node.appearance, padding: 37 },
                      }
                    : node,
              ),
              addedLayerIdsByInstance: {},
            },
          },
        });
        return DesignCommitSchema.parse(result.structuredContent);
      };
      const stagePadding = async (value: string) => {
        await mainTrigger.click();
        await mainProperties
          .getByLabel("Padding (px)", { exact: true })
          .fill(value);
        await mainProperties
          .getByRole("button", { name: "Save properties" })
          .click();
        await expect(saveMain).toBeEnabled();
      };
      const rebase = main.getByRole("button", {
        name: "Use current version as base",
      });
      await stagePadding("31");
      const remote = await editRemote("cta");
      await saveMain.click();
      await expect(rebase).toBeEnabled();
      expect((await inspect()).version).toBe(remote.version);
      await rebase.click();
      await expect(saveMain).toBeEnabled();
      const requests: unknown[] = [];
      let responseLost = false;
      const applyRoute = `**${designPath(created.id)}`;
      await page.route(applyRoute, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        requests.push(route.request().postDataJSON());
        if (responseLost) return route.continue();
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        responseLost = true;
        return route.abort("failed");
      });
      await saveMain.click();
      await expect
        .poll(async () => (await inspect()).version)
        .toBe(remote.version + 1);
      await expect(saveMain).toBeEnabled();
      const rebased = await changed(() => saveMain.click());
      await page.unroute(applyRoute);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
      expect(rebased.version).toBe(remote.version + 1);
      const nextMain = (await inspect(rebased.version)).native.components?.value
        ?.definitions[primary.definitionId];
      expect(nextMain?.nodes[0].appearance?.padding).toBe(31);
      expect(nextMain?.nodes.find(({ id }) => id === ctaMember)?.label).toBe(
        "Collaborator CTA",
      );
      await expect(viewport).toHaveAttribute("style", pannedCamera);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const active = document.activeElement;
            return (
              active?.textContent?.trim() === "Edit Main" ||
              active?.hasAttribute("data-design-layer-row")
            );
          }),
        )
        .toBe(true);

      await stagePadding("35");
      const overlapping = await editRemote("padding");
      await saveMain.click();
      await rebase.click();
      await expect(
        main.getByText(/Review overlapping changes.*padding/),
      ).toBeVisible();
      await expect(saveMain).toBeDisabled();
      expect((await inspect()).version).toBe(overlapping.version);
      await cancelMain.click();
      await expect(viewport).toHaveAttribute("style", pannedCamera);
      await expect(mainTrigger).toBeEnabled();
    } finally {
      await peer.close();
      await peerContext.close();
    }

    await cardForm.getByRole("button", { name: "Detach instance" }).click();
    await expect
      .poll(async () => (await inspect()).native.elements[freeMarker]?.value)
      .toBe("Service card");
    const latest = await inspect();
    expect(
      projectDesignComponents(latest.native).layer(freeMarker)?.lineage,
    ).toBeUndefined();

    for (const width of [320, 390]) {
      const context = await browser.newContext({
        baseURL: APP,
        viewport: { width, height: 844 },
        hasTouch: true,
        storageState: await page.context().storageState(),
      });
      try {
        const review = await context.newPage();
        review.setDefaultTimeout(12_000);
        await review.goto(viewerPath(created.id));
        await review
          .getByRole("button", {
            name: `v${latest.version}, the latest version`,
            exact: true,
          })
          .tap();
        await review
          .locator(
            `[aria-label="Versions"] button[data-version="${overridden.version}"]`,
          )
          .tap();
        await expect(
          review.getByRole("button", { name: "Close panel", exact: true }),
        ).toHaveCount(0);
        const phoneWorkspace = review.getByRole("region", {
          name: "Design workspace",
          exact: true,
        });
        await phoneWorkspace
          .getByRole("button", { name: "Pages and layers", exact: true })
          .tap();
        await review
          .getByRole("navigation", { name: "Design pages" })
          .getByRole("button", { name: "Mobile", exact: true })
          .tap();
        await review
          .getByRole("button", { name: "Locate Portal phone", exact: true })
          .tap();
        await expect(
          phoneWorkspace.locator(`[data-design-element="${phoneTitle}"]`),
        ).toContainText("Mobile account services");
        await expect(
          review.getByRole("button", { name: "Edit Main" }),
        ).toHaveCount(0);
        await phoneWorkspace
          .getByRole("button", { name: "Comments", exact: true })
          .tap();
        await expect(
          review.getByText(reviewNote, { exact: true }),
        ).toBeVisible();
        await review
          .getByRole("button", {
            name: "Show in page: Mobile account services",
            exact: true,
          })
          .tap();
        await expect(
          phoneWorkspace.locator(`[data-design-select="${phoneTitle}"]`),
        ).toHaveAttribute("aria-pressed", "true");
        const output = process.env.OA_DESIGN_SCREENSHOTS;
        if (output)
          await review.screenshot({
            path: join(output, `linked-${browserName}-pinned-${width}.png`),
          });
        const closePanel = review.getByRole("button", {
          name: "Close panel",
          exact: true,
        });
        if (await closePanel.isVisible()) await closePanel.tap();
        const versionsChip = review.locator("[data-versions-chip]");
        if (await versionsChip.isVisible()) {
          await versionsChip.tap();
        } else {
          await review
            .getByRole("button", { name: "More actions", exact: true })
            .tap();
          await review
            .getByRole("menuitem", { name: "Version history", exact: true })
            .tap();
        }
        await review
          .locator(
            `[aria-label="Versions"] button[data-version="${latest.version}"]`,
          )
          .tap();
        await expect(
          review.getByRole("button", {
            name: `v${latest.version}, the latest version`,
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          review.getByRole("button", { name: "Edit Main" }),
        ).toHaveCount(0);
      } finally {
        await context.close();
      }
    }
  } finally {
    await mcp.close();
  }
});

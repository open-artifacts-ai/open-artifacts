import { randomUUID } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  DESIGN_ASSET,
  DESIGN_CREATE_PATH,
  DESIGN_PREVIEW,
  type DesignApplySchema,
  DesignCommitSchema,
  DesignHandoffSchema,
  type DesignLayout,
  DesignSnapshotSchema,
  designBoardPath,
  designElementField,
  designPath,
  diffPath,
  LIMITS,
  R,
  viewerPath,
} from "@oa/shared";
import type { z } from "zod";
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
  await page
    .getByRole("radiogroup", { name: "Format" })
    .getByRole("radio", { name: "Design" })
    .click();
  await expect(page).toHaveURL(/format=design/);
  await expect(link(title)).toBeVisible();
  await expect(link(htmlTitle)).toHaveCount(0);
  await page.goto(viewerPath(html.id));
  await expect(artifactFrame(page).locator("#out")).toHaveText("script ran");
  await expect(page.getByRole("button", { name: "Properties" })).toHaveCount(0);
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
    const apply = (
      baseVersion: number,
      changes: z.infer<typeof DesignApplySchema>["changes"],
    ) =>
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
    await other.getByRole("button", { name: "Edit element" }).click();
    const draft = other.getByRole("textbox", { name: "Element text" });
    await draft.fill("Observer draft");
    await expect(other.getByText("Editing from v2")).toBeVisible();

    await page
      .getByRole("button", { name: "Release overview", exact: true })
      .click();
    await page.getByRole("button", { name: "Edit element" }).click();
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

    const denied = () =>
      guestClient.callTool({
        name: "design_inspect",
        arguments: { id, version: 2, includeComments: true },
      });
    expect((await denied()).isError).toBe(true);
    expect(
      (await call("share_artifact", { email: otherEmail, role: "viewer" }))
        .isError,
    ).toBeFalsy();
    expect((await denied()).isError).toBeFalsy();
    await guest.goto(viewerPath(id));
    await guest
      .getByRole("button", { name: "Mobile headline", exact: true })
      .click();
    await expect(
      guest.getByRole("button", { name: "Edit element" }),
    ).toHaveCount(0);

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
    await expect(other.getByText("Editing from v2")).toBeVisible();
    await other.getByRole("button", { name: "Save properties" }).click();
    await expect(other.getByRole("alert")).toContainText("Ship it");
    await other
      .getByRole("button", { name: "Use current version as base" })
      .click();
    await expect(other.getByText("Editing from v4")).toBeVisible();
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
      other.getByText("Checklist mobile", { exact: true }),
    ).toBeVisible();
    await expect(
      other.getByText("Scratch desktop", { exact: true }),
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
      page.locator(`[data-design-element="${elementIds[0]}"]`),
    ).toHaveText(label);
    const pinnedBoard = await page.request.get(
      R.versionFile(id, 2, designBoardPath(boardIds[0] ?? "")),
    );
    expect(pinnedBoard.ok()).toBe(true);
    expect(await pinnedBoard.text()).toContain("&quot;".repeat(160));
    await page.reload();
    await expect(
      page.locator(`[data-design-element="${elementIds[0]}"]`),
    ).toHaveText(label);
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

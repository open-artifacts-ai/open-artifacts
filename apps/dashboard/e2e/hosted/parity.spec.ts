import { R } from "@oa/shared";
import {
  APP,
  createToken,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
} from "../real/fixtures";
import { mcpWithToken } from "../real/mcp-client";

test.describe("hosted Team with no shared spaces", { tag: "@smoke" }, () => {
  test.beforeEach(async ({ page }) => {
    // An admin would see the retired setup prompts and Settings link.
    await loginAs(page, freshEmail("hosted"), "admin");
    const me = await page.request.get(R.me);
    await expect(me).toBeOK();
    expect(await me.json()).toMatchObject({
      user: { role: "admin" },
      instance: {
        hosted: true,
        plan: "paid",
        features: expect.arrayContaining(["spaces"]),
        billing: { tier: "team" },
      },
      personalSpaceId: expect.any(String),
      spaces: [],
    });
  });

  test("Workers Paid applies and MCP omits disabled GitHub tools", async ({
    page,
  }) => {
    // /healthz exposes the effective plan. The hosted bit lives on /me.
    const health = await page.request.get("/healthz");
    await expect(health).toBeOK();
    expect(await health.json()).toMatchObject({ ok: true, plan: "paid" });

    const agent = await mcpWithToken(await createToken(page));
    try {
      const { tools } = await agent.client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("publish_artifact");
      expect(names.filter((name) => name.startsWith("github_"))).toEqual([]);
    } finally {
      await agent.close();
    }
  });

  test("Library shows the personal folder tree without duplicate space or plan labels", async ({
    page,
  }) => {
    const folder = await page.request.post(R.folders, {
      headers: { "X-OA-Request": "1" },
      data: { name: "Project notes" },
    });
    await expect(folder).toBeOK();
    const { id } = await publishViaApi(await createToken(page), {
      title: "Draft",
      format: "html",
      content: "<p>Draft</p>",
    });
    await page.goto("/");
    const mine = page.getByRole("navigation", { name: "My Artifacts" });
    await expect(
      mine
        .locator('[data-folder-tree="personal"]')
        .getByRole("link", { name: "Project notes" }),
    ).toBeVisible();
    await expect(
      page.getByRole("navigation", {
        name: /^(Spaces|Team folders|Shared folders)$/,
      }),
    ).toHaveCount(0);
    await expect(page.getByText(/No spaces yet|Set up spaces/i)).toHaveCount(0);
    const header = page.getByRole("banner");
    await expect(header).toBeVisible();
    await expect(header.getByText(/^(Team|Solo)( trial.*)?$/)).toHaveCount(0);

    for (const [view, layout] of [
      ["Grid view", ".lib-card"],
      ["List view", ".lib-row"],
    ] as const) {
      await page.getByRole("button", { name: view }).click();
      const item = page.locator(`${layout}[data-artifact-id="${id}"]`);
      await expect(item.getByRole("link", { name: "Draft" })).toBeVisible();
      await expect(item.locator("[data-space-marker]")).toHaveCount(0);
      await expect(item.getByText("Personal", { exact: true })).toHaveCount(0);
    }
  });

  test("Upload, Info and Copy omit controls for other spaces", async ({
    page,
  }) => {
    const { id } = await publishViaApi(await createToken(page), {
      title: "Report",
      format: "html",
      content: "<p>Report</p>",
    });
    await page.goto("/");
    await page.getByTestId("upload-files").setInputFiles({
      name: "draft.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# Draft"),
    });
    const upload = page.getByRole("dialog", { name: "Create artifact" });
    await expect(
      upload.getByRole("combobox", { name: "Folder", exact: true }),
    ).toBeVisible();
    await expect(
      upload.getByRole("combobox", { name: /Top-level folder|Space/ }),
    ).toHaveCount(0);

    await page.goto(`/a/${id}?panel=open&tab=details`);
    const panel = page.getByRole("complementary", { name: "Side panel" });
    await expect(panel.getByRole("tab", { name: "Info" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(panel.getByText("Owner", { exact: true })).toBeVisible();
    await expect(
      panel.locator("dt").filter({ hasText: /^(Space|Folder)$/ }),
    ).toHaveCount(0);
    await expect(
      panel.getByRole("button", { name: "Move", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Make a copy" }).click();
    const copy = page.getByRole("dialog", { name: "Make a copy" });
    await expect(copy.getByRole("textbox", { name: "Name" })).toBeVisible();
    await expect(copy.getByRole("combobox")).toHaveCount(0);
  });

  test("Settings omits Spaces and redirects stale links to Library", async ({
    page,
  }) => {
    const settings = page.getByRole("navigation", {
      name: "Settings sections",
    });
    // Account and Workspace render different sets of tabs.
    for (const section of ["Profile", "Members"]) {
      await page.goto(`/settings/${section.toLowerCase()}`);
      await expect(settings.getByRole("link", { name: section })).toBeVisible();
      await expect(settings.getByText("Spaces", { exact: true })).toHaveCount(
        0,
      );
      await expect(page.locator('a[href^="/settings/spaces"]')).toHaveCount(0);
    }
    await page.goto("/settings/spaces?space=SpEngNpQrSt2uVwX");
    await expect(page).toHaveURL(`${APP}/`);
    await expect(
      page.getByRole("heading", { name: "Library", level: 1 }),
    ).toBeVisible();
  });
});

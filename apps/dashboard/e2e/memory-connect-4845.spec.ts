import {
  DEFAULT_RUNTIME_FLAGS,
  type FolderDetail,
  MEMORY_MCP_PATH,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

const root: FolderDetail = {
  id: "FldMemRoot000001",
  spaceId: fixtures.me.user.id,
  parentId: null,
  name: "Memory",
  kind: "sealed",
  depth: 1,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-09T10:00:00.000Z",
  deletedAt: null,
  access: "owner",
  breadcrumb: [{ id: "FldMemRoot000001", name: "Memory", parentId: null }],
  can: {
    rename: false,
    move: false,
    share: false,
    trash: false,
    createFolder: false,
    createPage: false,
  },
};
const project: FolderDetail = {
  ...root,
  id: "FldMemProj000001",
  name: "open-artifacts / launch readiness and onboarding",
  parentId: root.id,
  depth: 2,
  breadcrumb: [
    ...root.breadcrumb,
    { id: "FldMemProj000001", name: "open-artifacts", parentId: root.id },
  ],
};
const url = fixtures.me.instance.appUrl + MEMORY_MCP_PATH;

async function install(page: Page, hosted: boolean, enabled: boolean) {
  const handlers = createHandlers({
    hosted,
    flags: {
      ...DEFAULT_RUNTIME_FLAGS,
      "memory.enabled": enabled,
      "folders.enabled": true,
    },
  });
  const grant = fixtures.oauthClients[0];
  const routes = new Map<string, unknown>([
    [R.folders, { items: [root], nextCursor: null }],
    [R.folder(root.id), root],
    [R.folder(project.id), project],
    ...[root, project].map(
      (folder) =>
        [
          R.folderChildren(folder.id),
          {
            folders: folder === root ? [project] : [],
            items: [
              {
                ...fixtures.artifacts[0],
                title: "Writing style",
                folderSealed: true,
                visibility: "private",
              },
            ],
            nextCursor: null,
          },
        ] as const,
    ),
    [
      R.oauthClients,
      [
        { ...grant, resource: "/mcp" },
        { ...grant, grantId: "memory-grant", resource: MEMORY_MCP_PATH },
      ],
    ],
  ]);
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const address = new URL(req.url());
    if (routes.has(address.pathname))
      return route.fulfill({ json: routes.get(address.pathname) });
    const res = await getResponse(
      handlers,
      new Request(address, {
        method: req.method(),
        headers: { ...req.headers(), Authorization: "Bearer mock" },
        body: req.postData() ?? undefined,
      }),
    );
    return route.fulfill({
      status: res?.status ?? 404,
      contentType: res?.headers.get("content-type") ?? "application/json",
      body: (await res?.text()) ?? "",
    });
  });
}

for (const hosted of [false, true]) {
  const mode = hosted ? "hosted" : "self-hosted";
  test(`${mode} connects from both folders and keeps grant filtering independent`, async ({
    page,
    context,
  }) => {
    await install(page, hosted, true);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/memory?mock=off");
    await expect(page.getByText("Writing style")).toBeVisible();
    const launch = page.getByRole("button", { name: "Connect agent" });
    await launch.click();
    const dialog = page.getByRole("dialog", {
      name: "Connect an agent to Memory",
    });
    await expect(dialog.getByRole("textbox")).toHaveValue(url);
    await dialog.getByRole("button", { name: "Copy URL" }).click();
    await expect(dialog.getByText("Copied", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
    await dialog.getByRole("tab", { name: "Codex CLI" }).click();
    await dialog.getByRole("button", { name: "Copy setup" }).click();
    await expect(dialog.getByText("Copied", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `codex mcp add open-artifacts-memory --url ${url}`,
    );
    await page.keyboard.press("Escape");
    await expect(launch).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator("[data-memory-projects] a").click();
    await expect(page.locator('[data-memory-folder="project"]')).toBeVisible();
    await expect(launch).toBeInViewport({ ratio: 1 });
    await launch.click();
    await expect(dialog.getByText(url, { exact: true })).toBeVisible();
    await dialog.getByRole("tab", { name: "Generic" }).click();
    await expect(dialog.getByText("load_memory")).toBeVisible();
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await dialog.getByRole("link", { name: /Manage connections/ }).click();
    const card = page.getByRole("region", { name: "MCP server", exact: true });
    const memory = card.getByRole("radio", { name: "Memory (/memory/mcp)" });
    await expect(memory).toBeChecked();
    await expect(memory).toBeInViewport();
    await expect(page.getByRole("button", { name: "All (2)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.getByRole("button", { name: "Main (1)" }).click();
    await expect(page.locator('[data-conn-scope="memory"]')).toHaveCount(0);
    await expect(memory).toBeChecked();
    await card.getByRole("radio", { name: "Main (/mcp)" }).click();
    await expect(
      card.getByText(fixtures.me.instance.mcpUrl, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Main (1)" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });

  test(`${mode} hides Memory setup and cached grants when disabled`, async ({
    page,
  }) => {
    await install(page, hosted, false);
    await page.goto("/memory?mock=off");
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Connect agent" }),
    ).toHaveCount(0);
    await page.goto("/settings/connections?mock=off#memory-mcp");
    await expect(page.getByLabel("MCP server URL")).toHaveValue(
      fixtures.me.instance.mcpUrl,
    );
    await expect(
      page.getByText("Example MCP client", { exact: false }).first(),
    ).toBeVisible();
    await expect(
      page.getByRole("radiogroup", { name: "MCP server" }),
    ).toHaveCount(0);
    await expect(page.locator("[data-conn-filter-group]")).toHaveCount(0);
    await expect(
      page.getByText(/\/memory\/mcp|load_memory|open-artifacts-memory/),
    ).toHaveCount(0);
  });
}

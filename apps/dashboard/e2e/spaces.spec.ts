import { createRequire } from "node:module";
import { DEFAULT_RUNTIME_FLAGS, type Me, R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});
const axeRun = async (page: Page): Promise<string[]> => {
  await page.addScriptTag({ path: AXE });
  return page.evaluate(async () => {
    // @ts-expect-error injected
    const r = await axe.run(document, { resultTypes: ["violations"] });
    return r.violations
      .filter(
        (x: { impact: string }) =>
          x.impact === "serious" || x.impact === "critical",
      )
      .map(
        (x: { id: string; impact: string; nodes: { target: string[] }[] }) =>
          `${x.impact} ${x.id}: ${x.nodes
            .map((n) => n.target.join(" "))
            .slice(0, 4)
            .join(" | ")}`,
      );
  });
};
const noOverflow = async (page: Page) => {
  const over = await page.evaluate(
    () => (document.scrollingElement?.scrollWidth ?? 0) - innerWidth,
  );
  expect(over, "horizontal overflow px").toBeLessThanOrEqual(0);
};
const longRoot = "Public".padStart(80, "W");
const otherRoot = "Internal".padStart(80, "W");
const longFolder = "Public".padStart(80, "M");
const otherFolder = "Internal".padStart(80, "M");
const eng = "SpEngNpQrSt2uVwX";
const exec = "SpExcNpQrSt3uVwX";
const shared = (page: Page) =>
  page.getByRole("navigation", { name: "Shared folders" });

async function paid(
  page: Page,
  scene: "empty" | "twin" | "viewer" | "retry" | "long" | "normal" = "normal",
) {
  const handlers = createHandlers({
    hosted: true,
    flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
  });
  let fail = scene === "retry";
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (
      fail &&
      url.pathname === R.folders &&
      url.searchParams.get("spaceId") === eng
    ) {
      return route.fulfill({
        status: 404,
        json: { error: { code: "not_found", message: "Not found" } },
      });
    }
    const response = await getResponse(
      handlers,
      new Request(url, {
        method: req.method(),
        headers: { ...req.headers(), Authorization: "Bearer mock" },
        body: req.postData() ?? undefined,
      }),
    );
    if (response?.ok && url.pathname === R.me) {
      const me = (await response.json()) as Me;
      me.instance.hosted = true;
      me.instance.plan = "paid";
      me.instance.features = ["spaces"];
      if (scene === "long")
        me.spaces = me.spaces?.map((s) =>
          s.id === eng
            ? { ...s, name: longRoot, publicLinks: false }
            : s.id === exec
              ? { ...s, name: otherRoot, myRole: "editor" }
              : s,
        );
      if (scene === "empty") me.spaces = [];
      if (scene === "twin")
        me.spaces = me.spaces?.map((s) => ({ ...s, name: "Research Notes" }));
      if (scene === "viewer")
        me.spaces = me.spaces?.map((s) => ({ ...s, myRole: "viewer" }));
      return route.fulfill({ json: me });
    }
    if (
      scene === "long" &&
      response?.ok &&
      url.pathname === R.folders &&
      req.method() === "GET"
    ) {
      const folders = await response.json();
      for (const f of folders.items) {
        if (f.id === "FldQ4Launch00001") f.name = longFolder;
        if (f.id === "FldResearch00003") f.name = otherFolder;
      }
      return route.fulfill({ json: folders });
    }
    return route.fulfill({
      status: response?.status ?? 404,
      contentType: response?.headers.get("content-type") ?? "application/json",
      body: (await response?.text()) ?? "",
    });
  });
  return () => {
    fail = false;
  };
}

test("paid empty workspace has only the personal tree and no setup prompt", async ({
  page,
}) => {
  await paid(page, "empty");
  await page.goto("/?mock=off");
  await expect(
    page
      .getByRole("navigation", { name: "My Artifacts" })
      .getByRole("link", { name: "Q4 Launch" }),
  ).toBeVisible();
  await expect(shared(page)).toHaveCount(0);
  await expect(
    page.getByText(/Set up spaces|No spaces yet|Team folders/i),
  ).toHaveCount(0);
});

for (const scene of ["normal", "empty"] as const) {
  test(`Upload groups writable shared folders only (${scene})`, async ({
    page,
  }) => {
    await paid(page, scene);
    await page.goto("/?mock=off");
    await page.getByTestId("upload-files").setInputFiles({
      name: "draft.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# Draft"),
    });
    const dialog = page.getByRole("dialog", { name: "Create artifact" });
    await expect(
      dialog.getByRole("combobox", { name: "Folder", exact: true }),
    ).toBeVisible();
    const root = dialog.getByRole("combobox", { name: "Top-level folder" });
    if (scene === "empty") {
      await expect(root).toHaveCount(0);
      return;
    }
    await root.click();
    const list = page.getByRole("listbox");
    const group = list.getByRole("group", { name: "Shared folders" });
    await expect(group.getByText("Shared folders")).toBeVisible();
    await expect(group.getByRole("option")).toHaveText(["Engineering"]);
    await expect(list.getByRole("option")).toHaveText([
      "Personal",
      "Engineering",
    ]);
  });
}

test("Library marks shared roots only in both layouts", async ({ page }) => {
  await paid(page);
  await page.goto("/?mock=off");
  for (const name of ["Grid view", "List view"]) {
    await page.getByRole("button", { name }).click();
    await expect(
      page.getByRole("link", { name: "Q4 report" }).first(),
    ).toBeVisible();
    const markers = page.locator("[data-space-marker]");
    await expect(
      markers.filter({ hasText: "Engineering" }).first(),
    ).toBeVisible();
    await expect(markers.filter({ hasText: "Personal" })).toHaveCount(0);
  }
});

for (const scene of ["empty", "viewer", "normal"] as const) {
  test(`paid search and trash respect visible and managed folders (${scene})`, async ({
    page,
  }) => {
    await paid(page, scene);
    await page.goto("/search?q=notes&mock=off");
    await expect(page.getByRole("button", { name: "Updated" })).toBeVisible();
    const folder = page.getByRole("button", { name: "Folder", exact: true });
    if (scene === "empty") await expect(folder).toHaveCount(0);
    else {
      await folder.click();
      await expect(
        page.getByRole("radio", { name: "Engineering" }),
      ).toBeVisible();
    }
    await page.goto("/trash?mock=off");
    await expect(page.getByRole("heading", { name: "Trash" })).toBeVisible();
    const filter = page.getByRole("combobox", { name: "Folder" });
    if (scene === "normal") await expect(filter).toBeVisible();
    else await expect(filter).toHaveCount(0);
  });
}

test("paid personal-only viewer omits the legacy Details row, Move and Copy picker", async ({
  page,
}) => {
  await paid(page, "empty");
  await page.goto("/?mock=off");
  await page.getByRole("link", { name: "Q4 report" }).first().click();
  await page.getByRole("button", { name: /^(Version: |v\d+, )/ }).click();
  await page.getByRole("tab", { name: "Details" }).click();
  await expect(page.locator("dt").filter({ hasText: /^Owner$/ })).toBeVisible();
  await expect(page.locator("dt").filter({ hasText: /^Folder$/ })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Move", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Make a copy" }).click();
  const dialog = page.getByRole("dialog", { name: "Make a copy" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Folder" })).toHaveCount(0);
});

async function fits(el: Locator) {
  await expect(el).toBeVisible();
  expect(
    await el.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return Math.max(
        0,
        -rect.left,
        rect.right - innerWidth,
        node.scrollWidth - node.clientWidth,
      );
    }),
    el.toString(),
  ).toBe(0);
}

// A touch user must be able to read each distinguishing suffix without hovering.
async function expectWrappedNames(rows: Locator, names: string[]) {
  for (const name of names) {
    const text = rows.getByText(name, { exact: true });
    await fits(text);
    expect(
      await text.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return (
          range.getClientRects().length > 1 &&
          el.scrollHeight <= el.clientHeight
        );
      }),
      name,
    ).toBe(true);
  }
}

async function selectLongName(
  page: Page,
  field: string,
  name: string,
  other: string,
) {
  const trigger = page.getByRole("combobox", { name: field, exact: true });
  await trigger.click();
  const list = page.getByRole("listbox");
  const option = list.getByRole("option", { name, exact: true });
  await expect(option).toBeVisible();
  await fits(list);
  await fits(option);
  await expectWrappedNames(list, [name, other]);
  await option.click();
  const selected = trigger.getByText(name, { exact: true });
  await expect(selected).toHaveCSS("text-overflow", "ellipsis");
  await expect(selected).toHaveCSS("white-space", "nowrap");
  await fits(trigger);
}

for (const width of [390, 1280]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`80-character folders at ${width}px in ${colorScheme}`, () => {
      test.use({
        viewport: { width, height: 844 },
        hasTouch: width === 390,
        colorScheme,
        reducedMotion: "reduce",
      });
      test.beforeEach(async ({ page }) => {
        await paid(page, "long");
        await page.goto("/?mock=off");
      });

      test("Upload keeps both pickers and help inside the dialog", async ({
        page,
      }) => {
        await page.getByTestId("upload-files").setInputFiles({
          name: "draft.md",
          mimeType: "text/markdown",
          buffer: Buffer.from("# Draft"),
        });
        const dialog = page.getByRole("dialog", { name: "Create artifact" });
        await selectLongName(page, "Folder", longFolder, otherFolder);
        await fits(dialog.getByText(`Inherits access from ${longFolder}.`));
        await selectLongName(page, "Top-level folder", longRoot, otherRoot);
        await fits(
          dialog.getByText(`People in ${longRoot} get access by their role.`),
        );
        await fits(
          dialog.getByRole("combobox", { name: "Folder", exact: true }),
        );
        await fits(dialog);
        await fits(dialog.getByRole("button", { name: "Create", exact: true }));
      });

      test("Copy keeps the selected root and submit button inside the dialog", async ({
        page,
      }) => {
        await page.getByRole("link", { name: "Q4 report" }).first().click();
        await page.getByRole("button", { name: "More actions" }).click();
        await page.getByRole("menuitem", { name: "Make a copy" }).click();
        await selectLongName(page, "Folder", longRoot, otherRoot);
        const dialog = page.getByRole("dialog", { name: "Make a copy" });
        await fits(dialog);
        await fits(dialog.getByRole("button", { name: "Make a copy" }));
      });

      test("Move keeps the role, impact and actions inside the dialog", async ({
        page,
      }) => {
        await page.getByRole("link", { name: "Q4 report" }).first().click();
        if (width > 600)
          await page
            .getByRole("button", { name: /^(Version: |v\d+, )/ })
            .click();
        else {
          await page.getByRole("button", { name: "More actions" }).click();
          await page.getByRole("menuitem", { name: "Versions" }).click();
        }
        await page.getByRole("tab", { name: "Details" }).click();
        await page.getByRole("button", { name: "Move", exact: true }).click();
        const dialog = page.getByRole("dialog", {
          name: 'Move "Q4 report" to',
        });
        await fits(dialog);
        await fits(dialog.getByText("Manager", { exact: true }));
        await expectWrappedNames(dialog, [longRoot, otherRoot]);
        await dialog.getByRole("radio", { name: longRoot }).check();
        await fits(dialog.getByText(/get access by their role/));
        await fits(dialog);
        const move = dialog.getByRole("button", { name: "Move", exact: true });
        await fits(move);
        await move.click();
        const confirm = page.getByRole("alertdialog");
        await fits(confirm);
        await fits(
          confirm.getByRole("button", { name: "Move and turn off link" }),
        );
      });
    });
  }
}

test("saved settings link drops stale selection and opens Library", async ({
  page,
  baseURL,
}) => {
  await paid(page);
  await page.goto(`/settings/spaces?mock=off&space=${eng}`);
  await expect(page).toHaveURL(`${baseURL}/`);
  await expect(
    page.getByRole("heading", { level: 1, name: "Library" }),
  ).toBeVisible();
});

test("shared root links, expansion, deep links and loose files", async ({
  page,
}) => {
  await paid(page);
  await page.goto("/?mock=off");
  const nav = shared(page);
  await nav.getByRole("button", { name: "Expand Engineering" }).click();
  await expect(page).toHaveURL(/\?mock=off$/);
  await expect(nav.getByRole("button", { name: "Expand Exec" })).toHaveCount(0);
  const root = nav.getByRole("link", { name: "Engineering" });
  await root.click();
  await expect(root).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("link", { name: "Meeting notes" }).first(),
  ).toBeVisible();
  await nav.getByRole("link", { name: "RFCs" }).click();
  await expect(page).toHaveURL(/\/f\/FldSpaceRfcs0005$/);
  await page.goto("/f/FldSpaceRfcs0005?mock=off");
  await expect(nav.getByRole("link", { name: "RFCs" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(
    page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: "Engineering" }),
  ).toHaveAttribute("href", `/?space=${eng}`);
  const violations = await axeRun(page);
  expect(violations).toEqual([]);
  await noOverflow(page);
});

test("same names on a phone keep distinct destinations and navigation closes the drawer", async ({
  page,
}) => {
  await paid(page, "twin");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?mock=off");
  await page.locator("[data-slot=sidebar-trigger]").first().click();
  const roots = shared(page).getByRole("link", { name: "Research Notes" });
  await expect(roots).toHaveCount(2);
  await expect(roots.nth(1)).toHaveAttribute("href", `/?space=${exec}`);
  await expect(
    page
      .getByRole("navigation", { name: "My Artifacts" })
      .getByRole("link", { name: "Research Notes" }),
  ).toHaveAttribute("href", "/f/FldResearch00003");
  await roots.first().click();
  await expect(page).toHaveURL(new RegExp(`space=${eng}`));
  await expect(shared(page)).toBeHidden();
  await expect(
    page.getByRole("heading", { name: "Research Notes" }),
  ).toBeVisible();
  await noOverflow(page);
});

test("a viewer can open a root without creation controls", async ({ page }) => {
  await paid(page, "viewer");
  await page.goto(`/?mock=off&space=${exec}`);
  await expect(page.getByText("View only", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: /New folder|Upload files|Create artifact/,
    }),
  ).toHaveCount(0);
  await expect(
    shared(page).getByRole("button", { name: "Expand Exec" }),
  ).toHaveCount(0);
});

test("a failed subtree retries without navigating", async ({ page }) => {
  const recover = await paid(page, "retry");
  await page.goto("/?mock=off");
  const retry = shared(page).getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  recover();
  await retry.click();
  await expect(
    shared(page).getByRole("button", { name: "Expand Engineering" }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\?mock=off$/);
});

test("the open root can load without blocking its sibling or showing a speculative chevron", async ({
  page,
}) => {
  await paid(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/folders?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("spaceId") === eng)
      await gate;
    await route.fallback();
  });
  await page.goto(`/?mock=off&space=${eng}`);
  const nav = shared(page);
  try {
    await expect(
      nav.getByRole("status", { name: "Loading folders" }),
    ).toHaveCount(1);
    await expect(
      nav.getByRole("button", { name: "Expand Engineering" }),
    ).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Exec" })).toHaveAttribute(
      "href",
      `/?space=${exec}`,
    );
  } finally {
    release();
  }
  await expect(
    nav.getByRole("button", { name: "Expand Engineering" }),
  ).toBeVisible();
  await expect(
    nav.getByRole("status", { name: "Loading folders" }),
  ).toHaveCount(0);
});

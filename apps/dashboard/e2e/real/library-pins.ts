// #3929, #5110. Run both real configurations with library.pins on/off,
// repeating with library.header_v2=false. Never mock the list or writes.
import { R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import { expect, publishViaApi, test } from "./fixtures";
import { mcpWithToken } from "./mcp-client";

const overrides = process.env.OA_E2E_FLAG_OVERRIDES?.split(",") ?? [];
const enabled = overrides.includes("library.pins=true");
const headerV2 = !overrides.includes("library.header_v2=false");
const row = (page: Page, id: string) =>
  page.locator(`article[data-artifact-id="${id}"]`);

async function checkToolbar(page: Page) {
  // The legacy pill was a sibling of the header. Check the whole page.
  await expect(
    page.getByRole("button", { name: /^(Pinned|Needs my answer)\b/ }),
  ).toHaveCount(0);
  const toolbar = page.locator("[data-library-toolbar-v2]");
  if (!headerV2) return expect(toolbar).toHaveCount(0);
  const buttons = toolbar.getByRole("button");
  await expect(buttons).toHaveText(["Select", /^Filter/, /Updated/, "", ""]);
  await expect(buttons.nth(3)).toHaveAccessibleName("Grid view");
  await expect(buttons.nth(4)).toHaveAccessibleName("List view");
  // The scope tabs can wrap on phones. The controls must stay on one line.
  const centers = await buttons.evaluateAll((nodes) =>
    nodes.map((node) => {
      const { y, height } = node.getBoundingClientRect();
      return y + height / 2;
    }),
  );
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2);
}

async function checkAsks(
  page: Page,
  endpoint: string,
  match: string,
  other: string,
  phone: boolean,
) {
  const search = endpoint === R.search;
  const trigger = search
    ? page.getByRole("button", {
        name: phone ? "Filters" : "Filter",
        exact: true,
      })
    : page.locator("[data-library-filter-trigger]");
  await expect(row(page, match)).toBeVisible();
  await expect(row(page, other)).toBeVisible();
  await trigger.click();
  const panel = page.locator(
    search
      ? phone
        ? ".sf-sheet"
        : ".sf-asksmenu"
      : "[data-library-filter-popover]",
  );
  const toggle = panel.getByRole(search && phone ? "switch" : "button", {
    name: /^Needs my answer/,
  });
  const response = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === endpoint && url.searchParams.get("asks") === "for_me"
    );
  });
  await toggle.click();
  expect((await response).ok()).toBe(true);
  await expect(page).toHaveURL(/[?&]asks=for_me\b/);
  await expect(toggle).toHaveAttribute(
    search && phone ? "aria-checked" : "aria-pressed",
    "true",
  );
  await expect(row(page, other)).toHaveCount(0);
  await expect(row(page, match)).toBeVisible();
  await expect(page.locator(".pin-sec-label")).toHaveCount(0);
  await toggle.click();
  await expect(page).not.toHaveURL(/[?&]asks=/);
  await expect(row(page, other)).toBeVisible();
  if (phone) await panel.getByRole("button", { name: /^Show / }).click();
  else await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  if (!search) await checkToolbar(page);
}

for (const width of [1280, 1024, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`Library pins · ${width}px · ${colorScheme}`, () => {
      test.use({
        viewport: { width, height: width === 390 ? 844 : 940 },
        colorScheme,
        reducedMotion: "reduce",
      });
      test("personal pins across the Library, folder and viewer", async ({
        page,
        member,
      }) => {
        const hosted = process.env.OA_E2E_HOSTED === "1";
        // Interactive cookie required. PATs may publish but cannot change pins.
        const login = await page.request.get(
          freshSignInUrl(member.email, "/"),
          { maxRedirects: 0 },
        );
        expect(login.status()).toBe(302);
        const me = await (await page.request.get(R.me)).json();
        expect(Boolean(me.instance.hosted)).toBe(hosted);
        expect(me.flags["library.pins"]).toBe(enabled);
        expect(me.flags["library.header_v2"]).toBe(headerV2);
        const folder = await page.request.post(R.folders, {
          headers: { "X-OA-Request": "1" },
          data: { name: "Design Reviews" },
        });
        await expect(folder).toBeOK();
        const folderId = (await folder.json()).id;
        const publish = (title: string, folderId?: string) =>
          publishViaApi(member.pat, {
            title,
            folderId,
            format: "html",
            comments: true,
            content: `<h1>${title}</h1>`,
          });
        const filed = await publish("Design review", folderId);
        const root = await publish("Release notes");
        const folderAsk = await publish("Design decision", folderId);
        const rootAsk = await publish("Release decision");
        const agent = await mcpWithToken(member.pat, "Planner");
        try {
          for (const { id } of [rootAsk, folderAsk]) {
            const ask = await agent.call("add_comment", {
              id,
              body: "Please review the timing.",
              ask: {
                question: "Which day works?",
                options: [
                  { id: "mon", label: "Monday" },
                  { id: "tue", label: "Tuesday" },
                ],
                to: [{ key: "me" }],
              },
            });
            expect(ask.ok, ask.text).toBe(true);
          }
        } finally {
          await agent.close();
        }
        const requests: string[] = [];
        page.on("request", (req) => {
          const url = new URL(req.url());
          if (
            url.pathname.endsWith("/pin") ||
            (url.pathname === R.artifacts && url.searchParams.has("pinned"))
          )
            requests.push(req.url());
        });
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        const anchored = async (id: string) => {
          const articles = page.locator("article[data-artifact-id]");
          await expect(articles).toHaveCount(2);
          await expect(articles.first()).toHaveAttribute(
            "data-artifact-id",
            id,
          );
          await expect(page.getByText("1 / 10", { exact: true })).toBeVisible();
          await expect(
            row(page, id).getByRole("button", { name: "Unpin", exact: true }),
          ).toBeEnabled();
        };
        const noPins = async () => {
          await expect(
            page.locator(
              ".pin-btn, .pin-sec-label, .pin-viewer-badge, .pin-menu-action, [data-ctx-action=pin]",
            ),
          ).toHaveCount(0);
          expect(requests).toEqual([]);
        };
        const fits = async () =>
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
          ).toBe(true);
        await page.goto("/?view=grid");
        await expect(row(page, root.id)).toBeVisible();
        await checkToolbar(page);
        await fits();
        if (enabled) {
          const pin = row(page, root.id).getByRole("button", {
            name: "Pin to top",
            exact: true,
          });
          await pin.click();
          if (headerV2 && width === 390) {
            await expect(button("Undo")).toBeVisible();
            await page.locator("[data-library-filter-trigger]").click();
            const sheet = page.locator("[data-library-filter-popover]");
            await expect(sheet).toBeVisible();
            // Radix disables outside clicks. Check paint order too, since an
            // inert toast can still obscure the sheet's primary action.
            const layer = (node: Element) =>
              Number(getComputedStyle(node).zIndex);
            expect(
              await page.locator("[data-sonner-toaster]").evaluate(layer),
            ).toBeLessThan(await sheet.evaluate(layer));
            await button("Show matching artifacts").click();
            await expect(sheet).toBeHidden();
            await button("Undo").click();
            await expect(pin).toBeEnabled();
            await pin.click();
          }
          await anchored(root.id);
          if (headerV2) await button("List view").click();
          else
            await page
              .getByRole("radio", { name: "List", exact: true })
              .click();
          await expect(page.locator(".lib-row")).toHaveCount(2);
          await anchored(root.id);
        } else await noPins();
        if (headerV2)
          await checkAsks(
            page,
            R.artifacts,
            rootAsk.id,
            root.id,
            width === 390,
          );
        await page.goto(`/f/${folderId}?view=list`);
        await expect(row(page, filed.id)).toBeVisible();
        await checkToolbar(page);
        await fits();
        if (width === 390)
          await row(page, filed.id)
            .getByRole("button", { name: /^Actions for/ })
            .click();
        else await row(page, filed.id).click({ button: "right" });
        await expect(page.locator('[data-ctx-action="open"]')).toBeVisible();
        if (enabled) {
          const first = page.locator("[data-ctx-action]").first();
          await expect(first).toHaveAttribute("data-ctx-action", "pin");
          await first.click();
          await anchored(filed.id);
          await button("Grid view").click();
          await expect(page.locator(".lib-card")).toHaveCount(2);
          await anchored(filed.id);
          await fits();
        } else {
          await noPins();
          await page.keyboard.press("Escape");
        }
        if (headerV2)
          await checkAsks(
            page,
            R.folderChildren(folderId),
            folderAsk.id,
            filed.id,
            width === 390,
          );
        await page.goto("/search?q=Design");
        await checkAsks(page, R.search, folderAsk.id, filed.id, width === 390);
        await expect(page).toHaveURL(/[?&]q=Design\b/);
        if (enabled) {
          await page.goto("/?pinned=true");
          await anchored(root.id);
          await expect(row(page, filed.id)).toHaveCount(0);
          await checkToolbar(page);
        }
        await page.goto(`/a/${filed.id}`);
        await button("More actions").click();
        const menu = page.getByRole("menu");
        await expect(menu).toBeVisible();
        if (!enabled) return noPins();
        const action = menu.getByRole("menuitem").first();
        await expect(action).toContainText("Unpin from Design Reviews");
        await action.click();
        await expect(page.getByText(/Unpinned “Design review”/)).toBeVisible();
        await button("Undo").click();
        await expect(
          page.getByText("Pinned to top of Design Reviews."),
        ).toBeVisible();
        await page.reload();
        await button("More actions").click();
        await expect(action).toContainText("Unpin from Design Reviews");
        await fits();
      });
    });
  }
}

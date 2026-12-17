// #3929. Run in both real configurations, once with the default gates and once
// with OA_E2E_FLAG_OVERRIDES=library.pins=true. Never mock the list or writes.
import { R } from "@oa/shared";
import { freshSignInUrl } from "./bus-confirm";
import { expect, publishViaApi, test } from "./fixtures";

for (const width of [1280, 390]) {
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
        const enabled =
          process.env.OA_E2E_FLAG_OVERRIDES?.split(",").includes(
            "library.pins=true",
          ) ?? false;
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
            content: `<h1>${title}</h1>`,
          });
        const filed = await publish("Design review", folderId);
        const root = await publish("Release notes");
        const requests: string[] = [];
        page.on("request", (req) => {
          const url = new URL(req.url());
          if (
            url.pathname.endsWith("/pin") ||
            (url.pathname === R.artifacts && url.searchParams.has("pinned"))
          )
            requests.push(req.url());
        });
        const row = (id: string) =>
          page.locator(`article[data-artifact-id="${id}"]`);
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        const noPins = async () => {
          await expect(
            page.locator(
              ".pin-btn, .pin-pill, .pin-sec-label, .pin-viewer-badge, .pin-menu-action, [data-ctx-action=pin]",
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
        await expect(row(root.id)).toBeVisible();
        await fits();
        if (enabled) {
          await button("Pinned 0").click();
          await expect(
            page.getByRole("heading", { name: "No pinned artifacts yet" }),
          ).toBeVisible();
          await button("Show all artifacts").click();
          const pin = row(root.id).getByRole("button", {
            name: "Pin to top",
            exact: true,
          });
          await pin.click();
          if (width === 390) {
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
          await expect(page.getByText("1 / 10", { exact: true })).toBeVisible();
          await expect(
            row(root.id).getByRole("button", { name: "Unpin", exact: true }),
          ).toBeEnabled();
          await button("List view").click();
          await expect(page.locator(".lib-row")).toHaveCount(1);
        } else await noPins();
        await page.goto(`/f/${folderId}?view=list`);
        await expect(row(filed.id)).toBeVisible();
        await fits();
        if (width === 390)
          await row(filed.id)
            .getByRole("button", { name: /^Actions for/ })
            .click();
        else await row(filed.id).click({ button: "right" });
        await expect(page.locator('[data-ctx-action="open"]')).toBeVisible();
        if (enabled) {
          const first = page.locator("[data-ctx-action]").first();
          await expect(first).toHaveAttribute("data-ctx-action", "pin");
          await first.click();
          await expect(
            row(filed.id).getByRole("button", { name: "Unpin", exact: true }),
          ).toBeEnabled();
          await button("Grid view").click();
          await expect(page.locator(".lib-card")).toHaveCount(1);
          await page.goto("/");
          await expect(row(root.id)).toBeVisible();
          await button("Pinned 2").click();
          await expect(row(filed.id).getByText("Design Reviews")).toBeVisible();
          await expect(row(root.id).getByText("Library")).toBeVisible();
          await fits();
        } else await noPins();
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

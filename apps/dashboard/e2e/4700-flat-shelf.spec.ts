import { expect, test } from "@playwright/test";

const owner = "Cd5fGhJkLm6nPqRs";
const viewer = "HjAmNpQrSt2uVwXy";
const hosted = process.env.HOSTED === "1" ? "&hosted=1" : "";

for (const width of [390, 1280]) {
  test(`legacy Share keeps one gap before People with and without a notice at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 810 });
    await page.goto(
      `/a/${owner}?mock=foryou&panel=open&tab=share&flags=viewer.top_nav_v2=false,share.panel_v2=false${hosted}`,
    );
    const people = page.getByRole("heading", { name: "People", exact: true });
    const gap = () =>
      people.evaluate((el) => {
        const section = el.closest("section");
        const prev = section?.previousElementSibling;
        if (!section || !prev?.clientHeight)
          throw Error("Empty section above People");
        return (
          section.getBoundingClientRect().top -
          prev.getBoundingClientRect().bottom
        );
      });
    await expect(people).toBeVisible();
    expect(await gap()).toBe(16);
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill("eve@example.com");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText("Shared with eve@example.com")).toBeVisible();
    expect(await gap()).toBe(16);
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    expect(await gap()).toBe(16);
  });

  for (const id of [owner, viewer]) {
    test(`flat shelf, Share and More for ${id === owner ? "owner" : "viewer"} at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 810 });
      // WebKit sends the request through the mock service worker before
      // Playwright routing. Supply the same Files fixture in both engines.
      await page.addInitScript((id) => {
        const fetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const path = new URL(
            input instanceof Request ? input.url : String(input),
            location.href,
          ).pathname;
          if (path !== `/api/v1/artifacts/${id}/attachments`)
            return fetch(input, init);
          return Promise.resolve(
            Response.json({
              items: [
                {
                  accessible: true,
                  artifactId: "De6gHjKmNp7qRsTu",
                  title: "Meeting notes",
                  format: "markdown",
                  label: null,
                  position: 0,
                  attachedAt: "2026-12-01T10:00:00.000Z",
                  visibility: "private",
                  attachmentOnly: false,
                },
              ],
            }),
          );
        };
      }, id);
      await page.goto(
        `/a/${id}?mock=foryou&asks=1&flags=viewer.top_nav_v2,artifacts.attachments,share.panel_v2=${width === 390}${hosted}`,
      );
      const files = page.getByRole("button", { name: "Files, 1 attached" });
      await files.click();
      const shelf = page.getByRole("complementary", { name: "Side panel" });
      await expect(page.locator("[data-sheet-handle]")).toHaveCount(0);
      await expect(shelf.getByRole("tab")).toHaveText([
        /Comments/,
        /Files/,
        "Info",
      ]);
      await expect(shelf.getByText("Meeting notes")).toBeVisible();
      await expect(
        shelf.getByRole("button", { name: "Attach", exact: true }),
      ).toHaveCount(id === owner ? 1 : 0);
      await page.getByRole("button", { name: "Share", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Share artifact" });
      await expect(dialog.getByRole("tab")).toHaveCount(0);
      await expect(
        dialog.getByRole("button", { name: "Copy link" }),
      ).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: "Invite", exact: true }),
      ).toHaveCount(id === owner ? 1 : 0);
      if (id === owner) {
        const invite = dialog.getByRole("button", {
          name: "Invite",
          exact: true,
        });
        await expect(invite).toHaveCSS("background-color", "rgb(35, 80, 208)");
        const copy = dialog.getByRole("button", { name: "Copy link" });
        const access = dialog.getByRole("button", { name: /Manage access/ });
        // Measure in one frame, even while the dialog is sliding into view.
        const [copyX, accessX] = await copy
          .or(access)
          .evaluateAll((buttons) =>
            buttons.map((el) => el.getBoundingClientRect().x),
          );
        expect(copyX).toBeCloseTo(accessX, 0);
        await access.click();
        await expect(
          dialog.getByText("General access", { exact: true }),
        ).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(shelf.getByRole("tab", { name: /Files/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await shelf.getByRole("tab", { name: /Comments/ }).click();
      await expect(shelf.getByRole("tablist")).toHaveCount(1);
      await expect(shelf.getByRole("button", { name: /^Asks/ })).toBeVisible();
      if (id === owner) {
        const note = shelf.getByRole("textbox", {
          name: "Comment on the whole page",
        });
        const post = shelf.getByRole("button", {
          name: "Comment",
          exact: true,
        });
        await expect(note).toBeInViewport({ ratio: 1 });
        await expect(post).toHaveCount(0);
        await note.focus();
        await expect(post).toBeInViewport({ ratio: 1 });
        await expect(shelf.locator("[data-thread]").nth(3)).toBeAttached();
        await shelf.locator("[data-thread]").last().scrollIntoViewIfNeeded();
        await expect(post).not.toBeInViewport();
        await expect(note).not.toBeInViewport();
        await note.scrollIntoViewIfNeeded();
        await note.fill("Keep my draft");
        await expect(post).toBeEnabled();
        await shelf.getByRole("button", { name: /^Resolved/ }).click();
        await expect(shelf.locator("[data-resolved-line]")).toHaveCount(1);
        // The dimmed phone backdrop covers the viewer's navigation.
        if (width === 390)
          await shelf.getByRole("button", { name: "Close panel" }).click();
        await page.locator("[data-asks-for-you]").click();
        await expect(
          shelf.getByRole("button", { name: /^Asks/ }),
        ).toHaveAttribute("aria-pressed", "true");
        await expect(note).toHaveValue("Keep my draft");
        if (width === 390)
          await expect(shelf.locator("[data-thread]").first()).toBeInViewport();
        else await expect(post).toBeInViewport({ ratio: 1 });
        await expect(shelf.locator("[data-resolved-line]")).toHaveCount(0);
        await expect(shelf.locator("[data-thread]").first()).toBeVisible();
      }
      if (width === 390)
        await shelf.getByRole("button", { name: "Close panel" }).click();
      await page.getByRole("button", { name: "More actions" }).click();
      const menu = page.getByRole("menu");
      for (const name of ["Make a copy", "Delete"])
        await expect(menu.getByRole("menuitem", { name })).toHaveCount(
          id === owner ? 1 : 0,
        );
      await menu.getByRole("menuitem", { name: "Version history" }).click();
      await expect(shelf.getByRole("tablist")).toHaveCount(0);
      await expect(shelf.getByRole("list", { name: "Versions" })).toBeVisible();
      if (id === owner) {
        await shelf.locator('[data-version="1"]').click();
        await expect(page).toHaveURL(/\/v\/1/);
        await page.getByRole("button", { name: "New version" }).click();
        await expect(page).not.toHaveURL(/\/v\/1/);
      }
    });
  }
}

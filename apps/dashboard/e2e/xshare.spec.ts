import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, test } from "@playwright/test";
import { getResponse } from "msw";

test("the current home rechecks /me on return from signup before offering a move", async ({
  page,
  baseURL,
}) => {
  const signup = "https://signup.open-artifacts-staging.app/sharing";
  const profile = "/settings/profile?mock=off";
  const move = {
    installId: "iaaaaaaaaaaa",
    appHost: "acme.open-artifacts-staging.app",
    generation: 1,
  };
  const hash = new URLSearchParams({
    ...move,
    generation: String(move.generation),
  });
  let active = true;
  const posts: unknown[] = [];
  const handlers = createHandlers({ hosted: true });
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const res = await getResponse(
      handlers,
      new Request(req.url(), {
        method: req.method(),
        headers: { ...req.headers(), authorization: "Bearer mock" },
        body: req.postData() ?? undefined,
      }),
    );
    return route.fulfill({
      status: res?.status ?? 404,
      contentType: "application/json",
      body: await res?.text(),
    });
  });
  await page.route("**/api/v1/me", (route) =>
    route.fulfill({
      json: {
        ...fixtures.me,
        flags: { ...fixtures.me.flags, "sharing.cross_instance": true },
        instance: {
          ...fixtures.me.instance,
          hosted: true,
          outsideSharing: true,
          sharingHomeUrl: active ? signup : undefined,
        },
      },
    }),
  );
  await page.route("**/api/v1/xshare/network", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/v1/xshare/home/confirm", (route) => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.route(signup, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<a href="${baseURL}${profile}#${hash}">Open current home</a>`,
    }),
  );
  await page.goto(profile);
  const manage = page.getByRole("link", { name: "Manage sharing home" });
  await expect(manage).toHaveAttribute("href", signup);
  await manage.click();
  await expect(page).toHaveURL(signup);
  active = false;
  const profileLoaded = page.waitForResponse("**/api/v1/me");
  await page.getByRole("link", { name: "Open current home" }).click();
  await profileLoaded;
  await expect(page.getByText(/No remote sharers/)).toBeVisible();
  const confirm = page.getByRole("button", { name: "Confirm move" });
  await expect(manage).toHaveCount(0);
  await expect(confirm).toHaveCount(0);
  active = true;
  await page.reload();
  await expect(confirm).toBeVisible();
  expect(posts).toEqual([]);
  await confirm.click();
  await expect(
    page.getByRole("link", { name: "Return to signup" }),
  ).toHaveAttribute("href", `${signup}#finish`);
  expect(posts).toEqual([move]);
  await expect(page).toHaveURL(`${baseURL}${profile}`);
});

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`sharing badges and revoked viewer at ${width}px, ${colorScheme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.addInitScript(() => {
        const real = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const path = new URL(
            input instanceof Request ? input.url : String(input),
            location.href,
          ).pathname;
          const inbox = "/api/v1/xshare/inbox";
          if (path === inbox) {
            const row = {
              issuer: "https://alice.example.org",
              sender: "alice@example.org",
              updatedAt: "2026-12-01T10:00:00Z",
              role: "viewer",
              network: false,
            };
            return Response.json({
              cursor: null,
              items: [
                {
                  ...row,
                  id: "RSTUVWXYZ2345678",
                  state: "accepted",
                  title: "Remote research",
                },
                {
                  ...row,
                  id: "123456789ABCDEFG",
                  state: "pending",
                  title: "Review pending",
                },
              ],
            });
          }
          if (path === `${inbox}/RSTUVWXYZ2345678/open`)
            return Response.json(
              { error: { code: "not_found", message: "Not found" } },
              { status: 404 },
            );
          return real(input, init);
        };
      });
      await page.goto("/shared?flags=sharing.cross_instance=true&view=grid");
      await expect(page.getByText("1 pending", { exact: true })).toBeVisible();
      const badge = page.getByTitle("1 pending cross-instance shares");
      if (width === 1280) await expect(badge).toBeVisible();
      else await expect(badge).not.toBeVisible();
      const card = page.locator(".xshare .art-card");
      await expect(
        card.getByText("Remote research", { exact: true }),
      ).toHaveCount(1);
      await card.getByRole("button", { name: "Open" }).click();
      const revoked = page
        .getByRole("dialog", { name: "Remote research" })
        .getByRole("alert");
      await expect(revoked).toBeVisible();
      await expect(revoked).toHaveCSS("max-width", "460px");
      const box = await revoked.boundingBox();
      expect(box?.width).toBe(width === 1280 ? 460 : 366);
      const title = revoked.getByRole("heading");
      await expect(title).toHaveCSS("font-size", "18px");
      await expect(title).toHaveCSS("font-weight", "700");
      await expect(revoked.locator("p")).toHaveCSS("font-size", "13px");
      await expect(revoked.locator("p")).toHaveCSS(
        "color",
        colorScheme === "light" ? "rgb(95, 102, 112)" : "rgb(143, 152, 168)",
      );
    });
  }
}

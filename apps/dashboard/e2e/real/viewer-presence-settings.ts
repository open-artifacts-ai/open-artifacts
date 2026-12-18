import {
  type AgentProfile,
  type Me,
  newId,
  R,
  VIEWER_PRESENCE_FLAG,
} from "@oa/shared";
import { freshSignInUrl } from "./bus-confirm";
import { APP, expect, test } from "./fixtures";

// The profile link opens a section below the sticky Settings navigation.
// A heading behind that navigation still passes Playwright's visibility check.
for (const width of [1280, 390]) {
  test(`owner profile lands on the uncovered agent request setting at ${width}px`, {
    tag: "@smoke",
  }, async ({ page, member }) => {
    await page.setViewportSize({ width, height: 844 });
    const signIn = await page.request.get(freshSignInUrl(member.email, "/"), {
      maxRedirects: 0,
    });
    expect(signIn.status()).toBe(302);

    // Keep Settings and the signed-in account real. Provide one linked owner
    // profile even on the smoke Worker without a connected machine.
    await page.route(R.me, async (route) => {
      const response = await route.fetch();
      const me: Me = await response.json();
      me.flags[VIEWER_PRESENCE_FLAG] = true;
      await route.fulfill({
        response,
        json: { ...me, busOn: true, canConnect: true },
      });
    });
    const id = newId();
    const profile: AgentProfile = {
      name: "Atlas",
      owner: "Mira",
      animal: { id: "fox", color: 4 },
      mine: { app: "Codex" },
    };
    await page.route(
      (url) => url.pathname === R.agentProfile(id),
      (route) => route.fulfill({ json: profile }),
    );
    await page.goto(`/agents/profile/${id}?viewer=${newId()}`);
    const loaded = page.waitForResponse(R.agentRequests);
    await page.getByRole("link", { name: "Who can ask my agents" }).click();
    await expect(page).toHaveURL(`${APP}/settings/connections#oa-ask-h`);
    expect((await loaded).status()).toBe(200);
    await expect(
      page.getByRole("switch", { name: "Teammates can ask my agents" }),
    ).toBeEnabled();

    const heading = page.getByRole("heading", {
      name: "Who can ask my agents",
    });
    await expect(heading).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        heading.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(x + width / 2, y + height / 2),
          );
        }),
      )
      .toBe(true);
  });
}

import { expect, test } from "@playwright/test";

const FORBIDDEN_SETUP_COPY =
  /\bof [3456]\b|no agent connected yet|no agent reply yet|nothing published yet|agent not named yet|no comment yet|ask not answered yet|Reminded /i;

for (const mode of [
  { name: "hosted", url: "/settings/members?hosted=1" },
  { name: "self-hosted", url: "/settings/members?mock=members-setup" },
]) {
  test(`${mode.name}: activity-only Members hides Setup column and amber warnings`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(mode.url);
    const card = page.locator('section[aria-labelledby="oa-members-h"]');
    await expect(card).toBeVisible();
    await expect(card.locator("li").first()).toBeVisible();

    await expect(card.locator("[data-setup]")).toHaveCount(0);
    await expect(card).not.toContainText(FORBIDDEN_SETUP_COPY);
    await expect(card.getByText("Person", { exact: true })).toBeVisible();
    await expect(card.getByText("Role", { exact: true })).toBeVisible();
    await expect(card.getByText("Activity", { exact: true })).toBeVisible();
    await expect(card.locator('[data-activity="invited"]')).toHaveCount(1);
    await expect(card.locator('[data-activity="invited"]')).toHaveText(
      /Invited/,
    );
  });

  test(`${mode.name}: 390px hides desktop column headers and keeps rows inside card width`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(mode.url);
    const card = page.locator('section[aria-labelledby="oa-members-h"]');
    await expect(card.locator("li").first()).toBeVisible();

    await expect(card.getByText("Person", { exact: true })).toBeHidden();
    await expect(card.locator("[data-setup]")).toHaveCount(0);
    const overflows = await card.evaluate(
      (el) => el.scrollWidth > el.clientWidth + 1,
    );
    expect(overflows).toBe(false);
  });
}

test("Invited switches to recent activity after first sign-in, and long names truncate cleanly", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const origFetch = window.fetch.bind(window);
    const getSignedIn = () =>
      sessionStorage.getItem("oa-test-signed-in") === "1";
    window.fetch = async (input, init) => {
      const urlStr =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const u = new URL(urlStr, location.origin);
      if (u.pathname === "/api/v1/members") {
        if (u.searchParams.get("status") === "removed") {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const now = Date.now();
        const signedIn = getSignedIn();
        const data = [
          {
            id: "u_ada",
            email: "ada@example.com",
            name: "Ada Lovelace",
            role: "owner",
            billingContact: true,
            lastSeenAt: new Date(now - 48 * 60_000).toISOString(),
            setup: { state: "set", done: 5, total: 5 },
          },
          {
            id: "u_long",
            email: "alexandra.montgomery-williams@example.com",
            name: "Alexandra Montgomery-Williams",
            role: "member",
            lastSeenAt: new Date(now - 2 * 3600_000).toISOString(),
            setup: {
              state: "partial",
              done: 2,
              total: 6,
              stalled: "artifact",
            },
          },
          {
            id: "u_mira",
            email: "mira@example.com",
            name: "Mira Kim",
            role: "member",
            lastSeenAt: signedIn
              ? new Date(now - 5 * 60_000).toISOString()
              : null,
            setup: signedIn
              ? { state: "partial", done: 0, total: 4, stalled: "agent" }
              : { state: "invited", done: 0, total: 4, stalled: "agent" },
          },
        ];
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return origFetch(input, init);
    };
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/members?hosted=1");
  const card = page.locator('section[aria-labelledby="oa-members-h"]');
  const mira = card.locator("li", { hasText: "Mira Kim" });
  await expect(mira.locator('[data-activity="invited"]')).toHaveText("Invited");
  await expect(card).not.toContainText(FORBIDDEN_SETUP_COPY);

  // No horizontal overflow even with a very long name/email at 390px.
  const overflows = await card.evaluate(
    (el) => el.scrollWidth > el.clientWidth + 1,
  );
  expect(overflows).toBe(false);

  // Simulate first sign-in and reload.
  await page.evaluate(() => sessionStorage.setItem("oa-test-signed-in", "1"));
  await page.reload();
  const miraAfter = card.locator("li", { hasText: "Mira Kim" });
  await expect(miraAfter.locator('[data-activity="invited"]')).toHaveCount(0);
  await expect(miraAfter.locator('[data-activity="activity"]')).toContainText(
    /^Active /,
  );
  await expect(card).not.toContainText(FORBIDDEN_SETUP_COPY);
});

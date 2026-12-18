// #5050. Run in real and hosted, also with
// OA_E2E_FLAG_OVERRIDES=onboarding.inspiration_v1=true OA_E2E_FEATURES=bus.
import { type Me, newId, ONBOARDING_INSPIRATION_FLAG, R } from "@oa/shared";
import { freshSignInUrl } from "./bus-confirm";
import { APP, expect, publishViaApi, test, withLocalD1 } from "./fixtures";
import { mcpWithToken } from "./mcp-client";

test("Quick start on first sign-in and with a legacy Welcome", {
  tag: "@smoke",
}, async ({ page, member }) => {
  const login = await page.request.get(freshSignInUrl(member.email, "/"), {
    maxRedirects: 0,
  });
  expect(login.status()).toBe(302);
  const me: Me = await (await page.request.get(R.me)).json();
  // Dev login omits the sign-in audit event. Supply it in this run's local
  // database so the real first GET performs the same Welcome check as login.
  withLocalD1((db) =>
    db
      .prepare(
        "insert into audit_events (id, at, actor_kind, action, target_type, target_id) values (?, ?, 'user', 'auth.signin', 'user', ?)",
      )
      .run(newId(), Date.now(), me.user.id),
  );
  const onboarding = async () => (await page.request.get(R.onboarding)).json();
  const quest = page.getByTestId("first-run-quest");
  const checklist = page.getByRole("region", { name: "Get started" });
  const setup = page.getByRole("link", { name: "Set up connection" });
  const outage = page.getByText(/Live status isn't available/);
  // The smoke suite shares one Worker. Other specs publish public pages,
  // so ask the Worker for just this fresh account's real artifacts.
  await page.route(
    (url) =>
      url.pathname === R.artifacts && url.searchParams.get("scope") === "all",
    (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set("owner", "me");
      return route.continue({ url: url.href });
    },
  );
  await page.goto("/");
  if (me.flags[ONBOARDING_INSPIRATION_FLAG]) {
    await expect(quest).toBeInViewport();
    expect(await onboarding()).toMatchObject({
      welcomeId: null,
      hasArtifacts: false,
    });
  } else {
    await expect(page).toHaveURL(/\/a\//);
    const { welcomeId } = await onboarding();
    expect(page.url()).toContain(`/a/${welcomeId}`);
    // Simulate rollout to an existing account. Keep the actual seeded page,
    // connection, artifact list and onboarding responses from the Worker.
    await page.route(R.me, async (route) => {
      const response = await route.fetch();
      const data: Me = await response.json();
      data.flags[ONBOARDING_INSPIRATION_FLAG] = true;
      await route.fulfill({ response, json: data });
    });
    await page.goto("/");
    await expect(
      page.locator(`article[data-artifact-id="${welcomeId}"]`),
    ).toBeVisible();
  }
  await expect(quest).toBeInViewport();
  await expect(page).toHaveURL(`${APP}/`);
  await expect(checklist).toContainText("0 of 4");
  await expect(checklist).not.toContainText("Your first page has a question");
  await expect(quest).toContainText("0 of 3");
  await setup.click();
  await expect(page).toHaveURL(`${APP}/settings/connections`);
  await expect(page.getByLabel("Setup prompt", { exact: true })).toHaveValue(
    `Set up Open Artifacts for me: follow ${APP}/llms.txt`,
  );
  await expect(page.getByLabel("Web and mobile connector address")).toHaveValue(
    `${APP}/mcp`,
  );
  await expect(outage).toHaveCount(0);

  if (me.busOn) {
    await page.goto("/settings/agents");
    await expect(setup).toHaveAttribute("href", "/settings/connections");
    await expect(outage).toHaveCount(0);
    // Only the roles read fails. An empty agent list alone cannot rule out an outage.
    await page.route(R.busRoles, (route) =>
      route.fulfill({ json: { live: false, roles: [], proposals: [] } }),
    );
    await page.reload();
    await expect(outage).toBeVisible();
    await expect(setup).toHaveCount(0);
    await page.unroute(R.busRoles);
  }
  const agent = await mcpWithToken(member.pat);
  await agent.close();
  await page.clock.install();
  await page.goto("/");
  await expect(checklist).toContainText("1 of 4");
  await expect(quest).toContainText("1 of 3");
  await expect(setup).toHaveCount(0);
  const mine = await publishViaApi(member.pat, {
    title: "Welcome",
    format: "html",
    content: "<h1>My own page</h1>",
  });
  // The checklist's next poll should bring in the first page without a reload.
  await page.clock.fastForward(10_000);
  await expect(
    page.locator(`article[data-artifact-id="${mine.id}"]`),
  ).toBeVisible();
  await expect(page.getByTestId("inspiration-shelf")).toHaveCount(0);
});

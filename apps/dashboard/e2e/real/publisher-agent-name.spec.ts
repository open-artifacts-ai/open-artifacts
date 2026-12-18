/// <reference types="node" />
// #3527: real full-stack proof (wrangler dev + built dashboard + OAuth + BusHub
// link proof + Chromium) that a linked agent's session/role name — never the
// raw OAuth client string like "Claude Code (open-artifacts-mit-ai)" — appears
// in TitleBar / PublisherLine, desktop card, Versions panel, and Library, while
// guests and signed-out visitors still see the person only.
import { approveMachine, spendDeviceCodes } from "./bus-confirm";
import { APP, expect, loginAs, test, uniq } from "./fixtures";
import { LINK_PROOF_HEADER, openLinkedAgent } from "./linked-agent";
import { mcpWithToken, oauthSession } from "./mcp-client";

const RAW_OAUTH_CLIENT = "Claude Code (open-artifacts-mit-ai)";

test.afterEach(async () => {
  await spendDeviceCodes();
});

// OAuth consent uses a `__Host-; Secure` cookie, which WebKit drops over http localhost.
test.skip(
  ({ browserName }) => browserName === "webkit",
  "WebKit drops the provider's Secure consent cookie over http; chromium covers the linked OAuth publish",
);

test("linked OAuth publish shows agent name (not raw OAuth client string) in TitleBar, card, Versions, and Library; outsiders see person only (#3527)", async ({
  browser,
}) => {
  const ownerEmail = `pub3527-owner-${uniq()}@e2e.test`;
  const mateEmail = `pub3527-mate-${uniq()}@e2e.test`;
  const guestEmail = `pub3527-guest-${uniq()}@e2e.test`;
  const initialName = `InitBot${uniq()}`;
  const kerberos = `Kerberos${uniq()}`;
  const title = `Kerberos Report ${uniq()}`;

  const ownerCtx = await browser.newContext({ baseURL: APP });
  let agentClose: (() => void) | undefined;
  let mcpClose: (() => Promise<void>) | undefined;

  try {
    // 1. OAuth client registers with raw string "Claude Code (open-artifacts-mit-ai)".
    // Run OAuth consent in a disposable tab because its 302 targets an intentionally
    // dead callback port that would otherwise race the next navigation in Chromium.
    const consentPage = await ownerCtx.newPage();
    const oauth = await oauthSession(consentPage, ownerEmail, RAW_OAUTH_CLIENT);
    await consentPage.close();

    // 2. Approve a bus machine in a clean tab and connect a linked Claude Code agent.
    const ownerPage = await ownerCtx.newPage();
    const machineToken = await approveMachine(ownerPage);
    const linked = await openLinkedAgent(
      machineToken,
      `ns/pub-${uniq()}`,
      initialName,
    );
    agentClose = linked.close;

    // 3. Publish a public page over real /mcp with both the OAuth token and link proof,
    // then rename the session on the bus before opening the UI so we prove both live
    // rename display and Library Agent filter matching in Chromium.
    const mcp = await mcpWithToken(oauth.token, RAW_OAUTH_CLIENT, undefined, {
      [LINK_PROOF_HEADER]: linked.proof,
    });
    mcpClose = mcp.close;
    const pub = await mcp.call("publish_artifact", {
      title,
      format: "html",
      content: "<h1>Live Kerberos Proof</h1>",
      visibility: "public",
    });
    expect(pub.ok, pub.text).toBe(true);
    const artifactId = String(pub.data?.id ?? "");
    expect(artifactId).toBeTruthy();

    const shownName = await linked.rename(kerberos);
    expect(shownName).toBe(kerberos);

    // 4. Owner view: TitleBar / PublisherLine, desktop card, Versions panel, and Library + Agent filter.
    await ownerPage.setViewportSize({ width: 1280, height: 900 });
    await ownerPage.goto(`/a/${artifactId}`);
    const bar = ownerPage.locator("[data-publisher]");
    await expect(bar).toContainText(shownName);
    // At 1280px the publisher can reach stage 2 (name only). Check the
    // full accessible label there, then the visible wording with room.
    await expect(bar.locator("button")).toHaveAccessibleName(/your agent/);
    await ownerPage.setViewportSize({ width: 1600, height: 900 });
    await expect(bar).toContainText("your agent");
    await expect(bar).not.toContainText(RAW_OAUTH_CLIENT);
    await expect(bar).not.toContainText(initialName);
    await expect(
      bar.locator('[data-avatar="agent"][data-linked="true"]'),
    ).toBeVisible();

    await bar.locator("button").click();
    const card = ownerPage.locator("[data-publisher-sheet]");
    await expect(card.locator("[data-published-by]")).toHaveText(shownName);
    await expect(card).toContainText("Your agent · Claude Code");
    await expect(card).not.toContainText(RAW_OAUTH_CLIENT);

    await card.getByRole("button", { name: "See all versions" }).click();
    const versionsList = ownerPage.getByRole("list", { name: "Versions" });
    await expect(versionsList).toContainText(shownName);
    await expect(versionsList).not.toContainText(RAW_OAUTH_CLIENT);

    await ownerPage.goto("/");
    const libCard = ownerPage.locator("article", { hasText: title });
    await expect(libCard).toBeVisible();
    await expect(libCard).toContainText(shownName);
    await expect(libCard).not.toContainText(RAW_OAUTH_CLIENT);

    // Selecting the displayed renamed agent in Library Agent filter must keep the page visible.
    // library.header_v2 is GA: the Agent picker lives in the header's Filter popover.
    await ownerPage.locator("[data-library-filter-trigger]").click();
    const [filteredOwnerRes] = await Promise.all([
      ownerPage.waitForResponse(
        (r) =>
          r.url().includes("/api/v1/artifacts") &&
          new URL(r.url()).searchParams.get("agent") === shownName &&
          r.status() === 200,
      ),
      ownerPage
        .locator("[data-library-filter-popover] [data-agent-option]", {
          hasText: shownName,
        })
        .first()
        .click(),
    ]);
    expect(filteredOwnerRes.status()).toBe(200);
    await expect(libCard).toBeVisible();

    // 5. Teammate view: sees Kerberos + "<owner>'s agent", never raw OAuth client string,
    // and selecting that agent in Library filter keeps the page visible.
    const mateCtx = await browser.newContext({ baseURL: APP });
    try {
      const matePage = await mateCtx.newPage();
      await matePage.setViewportSize({ width: 1280, height: 900 });
      await loginAs(matePage, mateEmail, "member");
      await matePage.goto(`/a/${artifactId}`);
      const mateBar = matePage.locator("[data-publisher]");
      await expect(mateBar).toContainText(shownName);
      await expect(mateBar.locator("button")).toHaveAccessibleName(/'s agent/);
      await matePage.setViewportSize({ width: 1600, height: 900 });
      await expect(mateBar).toContainText("'s agent");
      await expect(mateBar).not.toContainText(RAW_OAUTH_CLIENT);

      await matePage.goto("/");
      const mateCard = matePage.locator("article", { hasText: title });
      await expect(mateCard).toBeVisible();
      await expect(mateCard).toContainText(shownName);
      await matePage.locator("[data-library-filter-trigger]").click();
      const [filteredMateRes] = await Promise.all([
        matePage.waitForResponse(
          (r) =>
            r.url().includes("/api/v1/artifacts") &&
            new URL(r.url()).searchParams.get("agent") === shownName &&
            r.status() === 200,
        ),
        matePage
          .locator("[data-library-filter-popover] [data-agent-option]", {
            hasText: shownName,
          })
          .first()
          .click(),
      ]);
      expect(filteredMateRes.status()).toBe(200);
      await expect(mateCard).toBeVisible();
    } finally {
      await mateCtx.close();
    }

    // 6. Outsiders (guest role + signed-out): never see agent name, product, or agent avatar.
    const guestCtx = await browser.newContext({ baseURL: APP });
    try {
      const guestPage = await guestCtx.newPage();
      await guestPage.setViewportSize({ width: 1280, height: 900 });
      await loginAs(guestPage, guestEmail, "guest");
      await guestPage.goto(`/a/${artifactId}`);
      const guestBar = guestPage.locator("[data-publisher]");
      await expect(guestBar).toBeVisible();
      await expect(guestBar).not.toContainText(shownName);
      await expect(guestBar).not.toContainText("Claude Code");
      await expect(guestBar.locator('[data-avatar="agent"]')).toHaveCount(0);
    } finally {
      await guestCtx.close();
    }

    const anonCtx = await browser.newContext({ baseURL: APP });
    try {
      const anonPage = await anonCtx.newPage();
      await anonPage.setViewportSize({ width: 1280, height: 900 });
      await anonPage.goto(`/a/${artifactId}`);
      await expect(anonPage.locator("h1", { hasText: title })).toBeVisible();
      await expect(anonPage.locator("body")).not.toContainText(shownName);
      await expect(anonPage.locator("body")).not.toContainText("Claude Code");
      await expect(
        anonPage.locator('[data-publisher] [data-avatar="agent"]'),
      ).toHaveCount(0);
    } finally {
      await anonCtx.close();
    }
  } finally {
    await mcpClose?.();
    agentClose?.();
    await ownerCtx.close();
  }
});

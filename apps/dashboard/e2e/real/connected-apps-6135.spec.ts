import { MCP_PATH, R } from "@oa/shared";
import { APP, expect, signInAsPerson, test, uniq } from "./fixtures";
import { mcpWithToken, oauthSession } from "./mcp-client";

async function mcpToolsListStatus(token: string): Promise<number> {
  const res = await fetch(`${APP}${MCP_PATH}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await res.text();
  return res.status;
}

// OAuth consent uses a `__Host-; Secure` cookie, which WebKit drops over http localhost.
test.skip(
  ({ browserName }) => browserName === "webkit",
  "WebKit drops the provider's Secure consent cookie over http; chromium covers the OAuth connected apps journey",
);

test("#6135: unified Private Memory on /mcp, single ON/OFF switch, reload persistence, error rollback, and visual capture", async ({
  page,
}, testInfo) => {
  const email = `e2e-6135-${uniq()}@example.com`;

  // Connect three distinct AI apps + one legacy generic Memory client via real OAuth.
  const claude = await oauthSession(page, email, "Claude Code");
  const agy = await oauthSession(page, email, "Google Antigravity 0.1.0");
  const chatgpt = await oauthSession(page, email, "ChatGPT");
  await oauthSession(page, email, "Open Artifacts Memory 0.1.0");
  // Establish an interactive browser session (oauthSession used dev-login).
  await signInAsPerson(page, email);

  // Confirm live mode (self-hosted vs hosted) via /api/v1/me.
  const meRes = await page.request.get(`${APP}${R.me}`);
  expect(meRes.status()).toBe(200);
  const me = (await meRes.json()) as { instance: { hosted?: boolean } };
  const expectedHosted = process.env.OA_E2E_HOSTED === "1";
  expect(Boolean(me.instance.hosted)).toBe(expectedHosted);

  // 1. Verify unified Private Memory works directly over /mcp with the Claude Code OAuth grant.
  const agent = await mcpWithToken(claude.token, "Claude Code");
  try {
    const listed = (await agent.client.listTools()).tools.map((t) => t.name);
    for (const name of [
      "load_memory",
      "save_memory",
      "forget_memory",
      "memory_search",
      "memory_read",
    ]) {
      expect(listed).toContain(name);
    }
    const saved = await agent.call("save_memory", {
      title: `E2E 6135 ${uniq()}`,
      summary: "Unified /mcp Private Memory check",
      body: "# E2E 6135\n\nSaved directly over /mcp.",
    });
    expect(saved.ok, saved.text).toBe(true);
    const noteId = String(saved.data?.id ?? "");
    const version = Number(saved.data?.version ?? 1);
    expect(noteId).toBeTruthy();

    const loaded = await agent.call("load_memory", {});
    expect(loaded.ok, loaded.text).toBe(true);

    const forgot = await agent.call("forget_memory", {
      id: noteId,
      expectedVersion: version,
      reason: "e2e cleanup",
    });
    expect(forgot.ok, forgot.text).toBe(true);
  } finally {
    await agent.close();
  }
  expect(await mcpToolsListStatus(agy.token)).toBe(200);
  expect(await mcpToolsListStatus(chatgpt.token)).toBe(200);

  // 2. Open Settings > AI Apps & Tokens and verify DoR v4 Connected apps UI.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/settings/connections");
  const card = page.getByRole("region", { name: "Connected apps" });
  await expect(card).toBeVisible();
  await expect(card.getByText("Claude Code")).toBeVisible();
  await expect(card.getByText("Google Antigravity 0.1.0")).toBeVisible();
  await expect(card.getByText("ChatGPT")).toBeVisible();

  // Internal/generic bridge row excluded; zero filter bar, zero Revoke button, zero separate Memory toggle.
  await expect(card.getByRole("listitem")).toHaveCount(3);
  await expect(card.getByText(/Open Artifacts Memory/)).toHaveCount(0);
  await expect(card.getByRole("button", { name: /^All/ })).toHaveCount(0);
  await expect(card.getByRole("button", { name: /Revoke/i })).toHaveCount(0);
  await expect(
    card.getByText(
      "Each switch controls both artifacts and memory access for that app.",
    ),
  ).toBeVisible();

  // Hosted vs self-hosted GitHub repo reads parity.
  const ghSwitch = card.getByRole("switch", {
    name: /GitHub repo reads for Claude Code/,
  });
  if (expectedHosted) {
    await expect(ghSwitch).toHaveCount(0);
  } else {
    await expect(ghSwitch).toBeVisible();
  }

  // 3. Toggle ChatGPT OFF -> immediate optimistic paused state + Undo toast + immediate 401 on /mcp.
  const chatgptSwitch = card.getByRole("switch", {
    name: "Enable ChatGPT (artifacts and memory)",
  });
  await expect(chatgptSwitch).toHaveAttribute("aria-checked", "true");
  const patchOff = page.waitForResponse(
    (r) =>
      r.request().method() === "PATCH" &&
      new URL(r.url()).pathname === R.oauthClients,
  );
  await chatgptSwitch.click();
  await expect(chatgptSwitch).toHaveAttribute("aria-checked", "false");
  await expect(
    card.getByText("Disconnected · artifacts and memory paused"),
  ).toBeVisible();
  await expect(card.getByRole("status")).toContainText(
    "ChatGPT disconnected (artifacts + memory).",
  );
  expect((await patchOff).status()).toBe(200);
  expect(await mcpToolsListStatus(chatgpt.token)).toBe(401);

  // Capture Connected apps card at 1280px light (with ON rows + paused ChatGPT + Undo toast).
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: testInfo.outputPath("desktop-light.png") });

  // Capture 1280px dark mode.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.classList.add("dark");
  });
  await card.screenshot({ path: testInfo.outputPath("desktop-dark.png") });

  // Capture 390px dark & light modes.
  await page.setViewportSize({ width: 390, height: 844 });
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: testInfo.outputPath("mobile-dark.png") });

  await page.emulateMedia({ colorScheme: "light" });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
    document.documentElement.classList.remove("dark");
  });
  await card.screenshot({ path: testInfo.outputPath("mobile-light.png") });
  await page.setViewportSize({ width: 1280, height: 900 });

  // 4. Reload and verify paused state persists from D1.
  await page.reload();
  const cardAfterReload = page.getByRole("region", { name: "Connected apps" });
  const chatgptAfterReload = cardAfterReload.getByRole("switch", {
    name: "Enable ChatGPT (artifacts and memory)",
  });
  await expect(chatgptAfterReload).toHaveAttribute("aria-checked", "false");
  await expect(
    cardAfterReload.getByText("Disconnected · artifacts and memory paused"),
  ).toBeVisible();
  expect(await mcpToolsListStatus(chatgpt.token)).toBe(401);

  // 5. Verify clean error rollback when server refuses a toggle.
  await page.route("**/api/v1/oauth-clients", async (route) => {
    if (route.request().method() === "PATCH") {
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "forbidden", message: "Switch refused by server" },
        }),
      });
      await page.unroute("**/api/v1/oauth-clients");
      return;
    }
    await route.continue();
  });
  await chatgptAfterReload.click();
  await expect(cardAfterReload.getByRole("alert")).toContainText(
    "Switch refused by server",
  );
  await expect(chatgptAfterReload).toHaveAttribute("aria-checked", "false");

  // 6. Toggle ChatGPT back ON -> immediately succeeds with 200 on /mcp without re-OAuth!
  const patchOn = page.waitForResponse(
    (r) =>
      r.request().method() === "PATCH" &&
      new URL(r.url()).pathname === R.oauthClients,
  );
  await chatgptAfterReload.click();
  await expect(chatgptAfterReload).toHaveAttribute("aria-checked", "true");
  expect((await patchOn).status()).toBe(200);
  expect(await mcpToolsListStatus(chatgpt.token)).toBe(200);
});

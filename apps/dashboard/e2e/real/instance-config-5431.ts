// #5431. Run both installs with defaults, then with OA_E2E_FLAG_OVERRIDES=
// mcp.instance_config=true,agents.hosted_ai=true,ai.connectors=true.
import { MCP_INSTANCE_CONFIG_FLAG, type Me, R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import {
  APP,
  createToken,
  expect,
  freshEmail,
  loginAs,
  test,
  uniq,
  withLocalD1,
} from "./fixtures";
import { type Agent, mcpWithToken } from "./mcp-client";

const enabled =
  process.env.OA_E2E_FLAG_OVERRIDES?.split(",").includes(
    `${MCP_INSTANCE_CONFIG_FLAG}=true`,
  ) ?? false;
const TOOLS = [
  "inspect_instance_config",
  "manage_connectors",
  "propose_instance_change",
];
const CSRF = { "X-OA-Request": "1" };
const meOf = async (page: Page): Promise<Me> =>
  (await page.request.get(R.me)).json();

// Read from the store: a role change ends that member's own sessions.
const roleOf = (id: string) =>
  withLocalD1(
    (db) =>
      (
        db.prepare("select role from users where id = ?").get(id) as {
          role: string;
        }
      ).role,
  );

/** Adds a real passkey on a virtual authenticator, already past its 24 hours. */
async function addPasskey(page: Page, userId: string) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const status = await page.evaluate(
    async ([begin, finish]) => {
      const post = (url: string, body: unknown) =>
        fetch(url, {
          method: "POST",
          headers: { "X-OA-Request": "1", "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const { options } = await (await post(begin, {})).json();
      const credential = await navigator.credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
      });
      const res = await post(finish, {
        credential: (credential as PublicKeyCredential).toJSON(),
      });
      return res.status;
    },
    [R.passkeyRegisterBegin, R.passkeyRegisterFinish] as const,
  );
  expect(status).toBe(201);
  withLocalD1((db) =>
    db
      .prepare("update passkeys set created_at = ? where user_id = ?")
      .run(Date.now() - 48 * 60 * 60_000, userId),
  );
}

async function owner(page: Page) {
  const email = freshEmail("config");
  await loginAs(page, email, "owner");
  const agent = await mcpWithToken(await createToken(page));
  // Approvals and handoffs refuse a plain dev session.
  await page.goto(freshSignInUrl(email, "/", "owner"));
  return { me: await meOf(page), agent };
}
const propose = (agent: Agent, targetId: string) =>
  agent.call("propose_instance_change", {
    section: "members",
    operation: "members.set_role",
    targetId,
    patch: { role: "admin" },
    reason: "Let them manage workspace membership.",
    requestId: `req_${uniq()}${uniq()}`,
  });

test("instance config is off by default, and needs a passkey when on", {
  tag: "@smoke",
}, async ({ page, browser, browserName }) => {
  const { me, agent } = await owner(page);
  expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
  expect(!!me.flags[MCP_INSTANCE_CONFIG_FLAG]).toBe(enabled);
  const listed = (await agent.client.listTools()).tools.map((t) => t.name);
  const handoff = R.aiConnectorHandoff("x".repeat(32));

  if (!enabled) {
    expect(listed.filter((name) => TOOLS.includes(name))).toEqual([]);
    expect((await page.request.get(handoff)).status()).toBe(404);
    await agent.close();
    return;
  }
  expect(listed).toEqual(expect.arrayContaining(TOOLS));

  const other = await browser.newContext({ baseURL: APP });
  const target = await other.newPage();
  const email = freshEmail("config-target");
  await loginAs(target, email, "member");
  const { user } = await meOf(target);

  const first = await propose(agent, user.id);
  expect(first.ok, first.text).toBe(true);
  expect(first.data).toMatchObject({
    status: "confirmation_required",
    confirm: "passkey",
  });
  const id = String(first.data?.systemAskId);

  // A signed-in click with no passkey is refused, and nothing changes.
  const plain = await page.request.post(R.systemAskAnswer(id), {
    headers: CSRF,
    data: { optionId: "approve" },
  });
  expect(plain.status()).toBe(403);
  expect(roleOf(user.id)).toBe("member");

  await page.goto("/inbox");
  const card = page.locator("[data-instance-config-ask]").first();
  await expect(card).toContainText("Change a member’s role?");
  await expect(card).toContainText(email);
  await expect(card).toContainText("Workspace role");
  await expect(card).not.toContainText(user.id);

  // The virtual authenticator is a Chromium one.
  if (browserName === "chromium") {
    await addPasskey(page, me.user.id);
    await card.getByRole("button", { name: "Approve with passkey" }).click();
    await expect(
      page.getByText("Change applied. Verified with passkey."),
    ).toBeVisible();
    expect(roleOf(user.id)).toBe("admin");
  } else {
    await card.getByRole("button", { name: "Reject" }).click();
    await expect(card.getByText(/^Declined/)).toBeVisible();
    expect(roleOf(user.id)).toBe("member");
  }
  await agent.close();
  await other.close();
});

test("a connector secret is asked for in the browser only", async ({
  page,
}) => {
  test.skip(!enabled, "The default run covers the flag off.");
  const { agent } = await owner(page);
  for (const auth of [
    { authType: "bearer", label: "Bearer token" },
    {
      authType: "header",
      headerName: "X-API-Key",
      label: "API key · X-API-Key",
    },
  ]) {
    const { label, ...input } = auth;
    const staged = await agent.call("manage_connectors", {
      action: "stage_custom",
      name: "Research tools",
      serverUrl: "https://tools.example.com/mcp",
      writePolicy: "read_only",
      ...input,
    });
    expect(staged.ok, staged.text).toBe(true);
    const url = new URL(String(staged.data?.handoffUrl));
    const token = url.searchParams.get("handoff") ?? "";
    await page.goto(url.pathname + url.search);
    const field = page.getByLabel(label, { exact: true });
    await expect(field).toHaveAttribute("type", "password");
    // The one-time token leaves the address bar at once.
    expect(page.url()).not.toContain(token);
    await field.fill("sample-credential");
    await page.getByRole("button", { name: "Review connection" }).click();
    await expect(page.getByText("Connect Research tools?")).toBeVisible();
    await expect(page.getByText(`${label} · Read only`)).toBeVisible();
    // Every step fits a phone, in the built CSS.
    await page.setViewportSize({ width: 390, height: 844 });
    const dialog = page.locator("[data-connector-handoff]");
    await expect
      .poll(async () => {
        const box = await dialog.boundingBox();
        return box && [Math.round(box.x), Math.round(box.width)];
      })
      .toEqual([14, 362]);

    const gone = await page.request.delete(R.aiConnectorHandoff(token), {
      headers: CSRF,
    });
    expect(gone.status()).toBe(200);
    expect((await page.request.get(R.aiConnectorHandoff(token))).status()).toBe(
      409,
    );
  }
  await agent.close();
});

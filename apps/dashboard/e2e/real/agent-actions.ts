// #5034. Run both installs with defaults, then OA_E2E_FEATURES=bus and
// OA_E2E_FLAG_OVERRIDES=artifacts.agent_actions=true. No simulated agent API.
import { AGENT_ACTIONS_FLAG, type Me, R, viewerPath } from "@oa/shared";
import type { Page } from "@playwright/test";
import {
  approveMachine,
  freshSignInUrl,
  spendDeviceCodes,
} from "./bus-confirm";
import {
  APP,
  artifactFrame,
  expect,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";
import { LINK_PROOF_HEADER, openLinkedAgent } from "./linked-agent";
import { mcpWithToken } from "./mcp-client";

const calculator = `<!doctype html>
<button disabled>Add annual savings</button>
<output></output>
<script>
(async () => {
  const { agent, ready } = window.openArtifacts;
  await ready;
  const button = document.querySelector("button");
  const output = document.querySelector("output");
  const status = await agent.status();
  output.textContent = status.state;
  agent.onStatus(s => { if (!window.run) output.textContent = s.state; });
  button.onclick = async () => {
    try {
      const run = await agent.request({
        label: "Add annual savings", prompt: "Calculate\\u202e annual savings",
        data: { teamSize: 25, hoursPerMonth: 6, hourlyRate: 75 }, expect: "version"
      });
      window.run = run;
      output.textContent = run.snapshot.state;
      run.onUpdate(r => output.textContent = r.state);
      const final = await run.done;
      output.textContent = final.state + " " + final.newVersion;
    } catch (e) { output.textContent = e.code; }
  };
  button.disabled = false;
})();
</script>`;

const enabled =
  process.env.OA_E2E_FLAG_OVERRIDES?.split(",").includes(
    `${AGENT_ACTIONS_FLAG}=true`,
  ) ?? false;

async function permissions(page: Page, me: Me) {
  await page.getByRole("button", { name: "Share", exact: true }).click();
  if (me.flags["viewer.top_nav_v2"])
    await page.getByRole("button", { name: /Manage access/ }).click();
  if (me.flags["share.panel_v2"])
    await page
      .getByRole("button", { name: /Interactive page permissions/ })
      .click();
  await expect(
    page.getByText(
      me.flags["share.panel_v2"] ? "Shared page data" : "Database",
      { exact: true },
    ),
  ).toBeVisible();
}

test.afterEach(spendDeviceCodes);

test("calculator agent actions require trusted host Send and follow a real agent publish", {
  tag: "@smoke",
}, async ({ page, member }) => {
  const me: Me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
  expect(me.flags[AGENT_ACTIONS_FLAG]).toBe(enabled);
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/agent-actions"))
      posts.push(r.url());
  });
  const frame = artifactFrame(page);
  const output = frame.locator("output");
  const button = frame.getByRole("button", { name: "Add annual savings" });
  const review = page.getByRole("dialog", { name: "Review request" });
  const pill = page.locator(".oa-action-pill");

  if (!enabled) {
    const { id } = await publishViaApi(member.pat, {
      title: "Calculator",
      format: "html",
      content: calculator,
    });
    expect((await page.request.get(R.agentActions(id))).status()).toBe(404);
    await page.goto(viewerPath(id));
    await expect(output).toHaveText("unavailable");
    await button.click();
    await expect(output).toHaveText("capability_denied");
    await expect(review).toHaveCount(0);
    await expect(pill).toHaveCount(0);
    await permissions(page, me);
    await expect(page.getByText("Agent actions", { exact: true })).toHaveCount(
      0,
    );
    expect(posts).toEqual([]);
    return;
  }
  expect(me.busOn).toBe(true);
  await page.request.get(freshSignInUrl(member.email, "/"), {
    maxRedirects: 0,
  });
  const agent = await openLinkedAgent(
    await approveMachine(page),
    `ns/actions-${uniq()}`,
    "Forecaster",
    { kind: "codex", actions: true },
  );
  const mcp = await mcpWithToken(member.pat, "Codex", undefined, {
    [LINK_PROOF_HEADER]: agent.proof,
  });
  try {
    const first = await mcp.call("publish_artifact", {
      title: "Time savings calculator",
      format: "html",
      content: calculator,
      capabilities: { agent: true },
    });
    expect(first.ok, first.text).toBe(true);
    const id = String(first.data?.id);
    const events: string[] = [];
    let connected = false;
    page.on("websocket", (socket) => {
      if (!socket.url().includes(R.events(id))) return;
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string" || !payload.startsWith("{")) return;
        const frame = JSON.parse(payload);
        if (frame.type === "hello") connected = true;
        if (frame.type === "agent_run") events.push(frame.run.state);
      });
    });
    await page.goto(viewerPath(id));
    await expect(output).toHaveText("ready");
    await button.click();
    await expect(review).toBeVisible();
    await expect.poll(() => connected).toBe(true);
    await expect(review.getByLabel("Prompt")).toHaveValue(
      "Calculate annual savings",
    );
    await review.locator("summary").click();
    await expect(review).toContainText('"teamSize": 25');
    const send = review.getByRole("button", { name: "Send", exact: true });
    // A real nonce and valid message already opened this sheet. Even a
    // synthetic click in the parent and an iframe forgery cannot approve it.
    await button.evaluate(() =>
      parent.postMessage({ oa: 1, type: "agent.send", confirmed: true }, "*"),
    );
    await send.evaluate((el) => (el as HTMLButtonElement).click());
    await expect(review).toBeVisible();
    const before = await page.request.get(R.agentActions(id));
    expect((await before.json()).runs).toEqual([]);
    expect(posts).toEqual([]);

    await review.getByLabel("Prompt").fill("Add the yearly total");
    const posted = page.waitForResponse(
      (r) =>
        r.url() === APP + R.agentActions(id) && r.request().method() === "POST",
    );
    await send.click();
    const response = await posted;
    expect(response.status(), await response.text()).toBe(201);
    expect(response.request().postDataJSON()).toMatchObject({
      prompt: "Add the yearly total",
      expectedVersion: 1,
      agentKey: expect.any(String),
      data: { teamSize: 25, hoursPerMonth: 6, hourlyRate: 75 },
    });
    await expect(review).toHaveCount(0);
    const notice = await agent.nextAction(id);
    expect(notice.body).toContain("artifact_confirmed");
    expect(notice.body).toContain("Add the yearly total");
    expect(notice.body).not.toContain("Calculate");
    await expect(pill).toContainText("Delivered");
    await expect(output).toHaveText("delivered");
    agent.working();
    // The presence change can race an in-flight 10s receipt refresh.
    await expect(pill).toContainText("Working", { timeout: 30_000 });
    await pill.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Keep running" }).click();
    const pub = await mcp.call("publish_artifact", {
      id,
      format: "html",
      content: "<h1>Annual savings added</h1>",
    });
    expect(pub.ok, pub.text).toBe(true);
    await expect(pill).toContainText("Published v2");
    await expect(output).toHaveText("completed 2");
    expect(events).toEqual(
      expect.arrayContaining(["delivered", "working", "completed"]),
    );
    expect(posts).toEqual([APP + R.agentActions(id)]);
    await pill.getByRole("button", { name: "View v2" }).click();
    await expect(page).toHaveURL(APP + viewerPath(id, 2));
    await expect(
      frame.getByRole("heading", { name: "Annual savings added" }),
    ).toBeVisible();
    await expect(pill).toHaveCount(0);
  } finally {
    await mcp.close();
    agent.close();
  }
});

if (enabled)
  test("the owner can switch once, retain edits on send failure and confirm cancellation", async ({
    page,
    member,
  }) => {
    await page.request.get(freshSignInUrl(member.email, "/"), {
      maxRedirects: 0,
    });
    const agent = await openLinkedAgent(
      await approveMachine(page),
      `ns/from-${uniq()}`,
      "Forecaster",
      { kind: "codex", actions: true },
    );
    const alternate = await openLinkedAgent(
      await approveMachine(page),
      `ns/to-${uniq()}`,
      "Design",
      { kind: "codex", actions: true },
    );
    const mcp = await mcpWithToken(member.pat, "Codex", undefined, {
      [LINK_PROOF_HEADER]: agent.proof,
    });
    try {
      const first = await mcp.call("publish_artifact", {
        title: "Calculator",
        format: "html",
        content: calculator,
      });
      expect(first.ok, first.text).toBe(true);
      const id = String(first.data?.id);
      const frame = artifactFrame(page);
      const output = frame.locator("output");
      await page.goto(viewerPath(id));
      const me: Me = await (await page.request.get(R.me)).json();
      const button = frame.getByRole("button", { name: "Add annual savings" });
      const review = page.getByRole("dialog", { name: "Review request" });
      await expect(output).toHaveText("unavailable");
      await button.click();
      await expect(output).toHaveText("capability_denied");
      await expect(review).toHaveCount(0);

      await permissions(page, me);
      const toggle = page.getByRole(
        me.flags["share.panel_v2"] ? "switch" : "checkbox",
        { name: "Agent actions" },
      );
      await expect(toggle).not.toBeChecked();
      await expect(
        page.getByText(/You review each request before you send it/),
      ).toBeVisible();
      const saved = page.waitForResponse(
        (r) =>
          r.request().method() === "PATCH" && r.url() === APP + R.artifact(id),
      );
      await toggle.click();
      expect((await saved).ok()).toBe(true);
      await expect(toggle).toBeChecked();
      await page.keyboard.press("Escape");
      // A confirmed change must reach the already loaded v16 frame.
      await expect(output).toHaveText("ready");
      await button.click();
      await expect(review).toContainText("@Forecaster");
      const picker = review.getByRole("combobox", { name: "Choose agent" });
      const original = await picker.inputValue();
      await picker.selectOption({ label: "@Design" });
      await review.getByLabel("Prompt").fill("Yearly savings please");
      const send = review.getByRole("button", { name: "Send", exact: true });
      const url = APP + R.agentActions(id);
      // Drop exactly one attempt before it reaches the Worker.
      await page.route(url, (r) => r.abort(), { times: 1 });
      await send.click();
      await expect(review).toContainText("Your edits are here");
      await expect(review.getByLabel("Prompt")).toHaveValue(
        "Yearly savings please",
      );
      const sent = page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url() === url,
      );
      await send.click();
      const res = await sent;
      expect(res.status(), await res.text()).toBe(201);
      expect(res.request().postDataJSON()).toMatchObject({
        agentKey: original,
        selectedAgent: {
          key: expect.any(String),
          startedAt: expect.any(String),
        },
      });
      const run = await res.json();
      expect((await alternate.nextAction(id)).body).toContain(
        "Yearly savings please",
      );
      const pill = page.locator(".oa-action-pill");
      await expect(pill).toContainText("Design");
      await expect(output).toHaveText("delivered");
      // An iframe cancel can only ask. It cannot approve its own cancellation.
      await output.evaluate(() => {
        void (
          window as unknown as { run: { cancel: () => Promise<unknown> } }
        ).run.cancel();
      });
      const confirm = page.getByRole("button", {
        name: "Request cancellation",
      });
      await expect(confirm).toBeVisible();
      await confirm.evaluate((el) => (el as HTMLButtonElement).click());
      expect((await (await page.request.get(url)).json()).runs[0].state).toBe(
        "delivered",
      );
      const cancelled = page.waitForResponse(
        (r) =>
          r.url() === APP + R.agentActionCancel(id, run.runId) &&
          r.request().method() === "POST",
      );
      await confirm.click();
      expect((await cancelled).ok()).toBe(true);
      await expect(pill).toContainText("Cancelled");
      await expect(output).toHaveText(/cancelled/);
      const artifact = await (await page.request.get(R.artifact(id))).json();
      expect((artifact.linkedAgent ?? artifact.pageAgent).key).toBe(original);
    } finally {
      await mcp.close();
      alternate.close();
      agent.close();
    }
  });

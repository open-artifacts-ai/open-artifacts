/// <reference types="node" />
// #3822: the happy path, then an agent that gets the notice and never reads chat.
// chat-harness.ts is not in this branch yet, so the helpers below are local to this spec.
import { createHash, randomBytes } from "node:crypto";
import { R } from "@oa/shared";
import type { Browser, Page } from "@playwright/test";
import {
  approveMachine,
  freshSignInUrl,
  spendDeviceCodes,
} from "./bus-confirm";
import { APP, createToken, expect, freshEmail, test, uniq } from "./fixtures";
import { takeFrame } from "./frame-wait";
import { type Agent, MCP_URL, mcpWithToken } from "./mcp-client";

const LINK_PROOF_HEADER = "X-OA-Agent-Proof-Token";
type Frame = Record<string, unknown>;

/** A member signed in INTERACTIVELY (?fresh=1): chat POST refuses anything else. */
async function openMember(
  browser: Browser,
  tag: string,
  role: "member" | "guest" = "member",
): Promise<{ page: Page; email: string }> {
  const email = freshEmail(tag);
  const ctx = await browser.newContext({ baseURL: APP });
  const page = await ctx.newPage();
  const res = await page.request.get(freshSignInUrl(email, "/", role), {
    maxRedirects: 0,
  });
  expect(res.status(), await res.text()).toBe(302);
  // The fresh sign-in resets the dev display name; set it again.
  const me = await page.request.patch(`${APP}${R.me}`, {
    headers: { "X-OA-Request": "1" },
    data: { displayName: `E2E ${tag}` },
  });
  expect(me.ok(), await me.text()).toBe(true);
  return { page, email };
}

type ChatAgent = {
  /** The bus name the page header and the picker show. */
  name: string;
  /** An MCP client linked to this agent (proof header): list_chat, post_chat, publish_artifact. */
  mcp: Agent;
  /** Next chat delivery, bounded; its meta.artifact_id and the message id from the notice body. */
  nextChatNotice: () => Promise<{
    artifactId: string;
    messageId: string;
    body: string;
  }>;
  /** Every frame seen, for assertions ("no deliver arrived"). */
  frames: Frame[];
  /** Agent goes away: agent_down, the page then reads answering:false (#3823). */
  goDown: () => void;
  close: () => Promise<void>;
};

/**
 * A running, linked agent for `owner`: approved machine, daemon socket with one
 * open agent bound to a link proof, and an MCP client carrying that proof.
 * Publishing through `mcp` makes this agent the page's publisher, so
 * chatAgentOf() answers for it with no chatAgent picked.
 */
async function startChatAgent(
  owner: Page,
  label = `Coach${uniq()}`,
): Promise<ChatAgent> {
  const pat = await createToken(owner);
  const machineToken = await approveMachine(owner);
  const ws = new (
    WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> },
    ) => WebSocket
  )(`${APP.replace("http", "ws")}/bus/connect`, {
    headers: { authorization: `Bearer ${machineToken}` },
  });
  const frames: Frame[] = [];
  const waiters: ((f: Frame) => void)[] = [];
  ws.addEventListener("message", (ev) => {
    const text = String(ev.data);
    if (!text.startsWith("{")) return;
    const f = JSON.parse(text) as Frame;
    // Ack every delivery so the hub does not redeliver it.
    if (f.type === "deliver")
      ws.send(JSON.stringify({ v: 1, type: "ack", msg_id: f.msg_id }));
    const w = waiters.shift();
    if (w) w(f);
    else frames.push(f);
  });
  const next = (pred: (f: Frame) => boolean, what: string) =>
    takeFrame(frames, waiters, pred, what);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("socket error")));
  });
  ws.send(
    JSON.stringify({
      v: 1,
      id: "h",
      type: "hello",
      machine_label: "E2E laptop",
      client_version: "0.0.0",
      // notice_meta is what puts {kind:"chat", artifact_id} on the deliver frame.
      caps: ["link", "roles", "rename", "follow", "notice_ack", "notice_meta"],
    }),
  );
  await next((f) => f.type === "hello_ok", "hello_ok");
  ws.send(
    JSON.stringify({
      v: 1,
      id: "u1",
      type: "agent_up",
      agent_ref: "r1",
      kind: "claude-code",
      proposed_name: label,
      name_chosen: true,
      namespace: `e2e.local/${uniq()}`,
      global: false,
    }),
  );
  const up = await next((f) => f.type === "agent_ok", "agent_ok");
  const proof = `${"p".repeat(11)}${randomBytes(16).toString("hex")}`;
  ws.send(
    JSON.stringify({
      v: 1,
      id: "b1",
      type: "link_bind",
      agent_ref: "r1",
      hash: createHash("sha256").update(proof).digest("hex"),
    }),
  );
  await next((f) => f.type === "link_bound", "link_bound");
  const mcp = await mcpWithToken(pat, "chat-agent", MCP_URL, {
    [LINK_PROOF_HEADER]: proof,
  });
  return {
    name: String(up.bus_name),
    mcp,
    frames,
    nextChatNotice: async () => {
      const f = await next(
        (x) =>
          x.type === "deliver" &&
          (x.meta as { kind?: string } | undefined)?.kind === "chat",
        "a chat deliver frame",
      );
      const body = String(f.body);
      // The notice body names the message: list_chat({"id":"..","messageId":".."}).
      const messageId = /"messageId":"([^"]+)"/.exec(body)?.[1];
      if (!messageId) throw new Error(`No messageId in notice: ${body}`);
      return {
        artifactId: String((f.meta as { artifact_id: string }).artifact_id),
        messageId,
        body,
      };
    },
    goDown: () =>
      ws.send(
        JSON.stringify({ v: 1, type: "agent_down", id: "dn", agent_ref: "r1" }),
      ),
    close: async () => {
      await mcp.close();
      ws.close();
    },
  };
}

/** Open the page's Chat tab the way a person does (selectors from chat-tab.spec.ts). */
async function openChatTab(page: Page, artifactId: string) {
  await page.goto(`/a/${artifactId}`);
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
}

test.afterEach(async () => {
  await spendDeviceCodes();
});

test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

test("chat answered by the agent, then one the agent never reads", {
  tag: "@smoke",
}, async ({ browser }) => {
  // The server stamps messages with the real clock and has no test knob for it,
  // so the 60 s wait is real time, polled by the panel (no sleeps).
  test.setTimeout(240_000);
  const { page } = await openMember(browser, "chat3822");
  const agent = await startChatAgent(page);
  try {
    const pub = await agent.mcp.call("publish_artifact", {
      title: `Chat ${Date.now()}`,
      format: "markdown",
      content: "# hi",
      comments: true,
    });
    expect(pub.ok, pub.text).toBe(true);
    const id = String(pub.data?.id);
    await openChatTab(page, id);
    const box = page.getByRole("textbox", { name: "Message" });
    const log = page.getByRole("log");
    const line = page.getByText(
      `${agent.name} has not read your message. Its session may be older than page chat. Restart it, or pick another agent.`,
    );

    // Happy path: the agent reads, answers, and the reply shows with no notice.
    await box.fill("Are you there?");
    await box.press("Enter");
    await expect(
      log.getByText("Are you there?", { exact: true }),
    ).toBeVisible();
    const first = await agent.nextChatNotice();
    expect(first.artifactId).toBe(id);
    expect(first.body).toContain("If you have no list_chat tool");
    const read = await agent.mcp.call("list_chat", {
      id,
      messageId: first.messageId,
    });
    expect(read.ok, read.text).toBe(true);
    const sent = await agent.mcp.call("post_chat", {
      id,
      inReplyTo: first.messageId,
      text: "Yes, I am here.",
      done: true,
    });
    expect(sent.ok, sent.text).toBe(true);
    await expect(
      log.getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // The failure: the notice arrives, the agent never calls list_chat.
    await box.fill("Anyone reading this?");
    await box.press("Enter");
    await expect(
      log.getByText("Anyone reading this?", { exact: true }),
    ).toBeVisible();
    const second = await agent.nextChatNotice();
    await expect(line).toHaveCount(0);
    await expect(line).toBeVisible({ timeout: 120_000 });
    await expect(
      page.locator(".stop").getByRole("button", { name: "Pick an agent" }),
    ).toBeVisible();

    // Reading it clears the line.
    const late = await agent.mcp.call("list_chat", {
      id,
      messageId: second.messageId,
    });
    expect(late.ok, late.text).toBe(true);
    await expect(line).toHaveCount(0);
  } finally {
    await agent.close();
    await page.context().close();
  }
});

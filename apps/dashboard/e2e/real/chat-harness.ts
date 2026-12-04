/// <reference types="node" />
// Shared harness for the page-chat end-to-end specs (#3810). Many later PRs
// import this file and must not edit it: if you need something it lacks, add a
// local helper in your own spec and say so in the PR.
//
// What it gives you, in the order a spec uses it:
//   openMember(browser, tag, role?)      a person signed in INTERACTIVELY (the chat POST refuses anything else)
//   startChatAgent(owner, label?)        a linked agent of `owner`: approved machine, daemon socket, link proof, MCP client
//   agent.publish(...)                   publish as that agent, so it is the page's chat agent with nothing picked
//   agent.nextChatNotice()               resolves on the next chat notice the agent is sent
//   agent.answer(...)                    list_chat then post_chat, the way an agent reads and replies
//   agent.reply(...)                     post_chat only (an agent that never calls list_chat)
//   agent.goDown() / agent.close()
//   openChatTab(page, id)                the page's Chat tab, opened the way a person does
//   sendChat(page, text)                 type in the box and press Enter
//   chatLog(page)                        the message log (role=log)
//   sharePage / patchPage / pickChatAgent / publishVersion   API helpers for the owner's page
//
// Why e2e/real: it is the only suite where a browser owner types AND an agent
// answers. It runs against a local `wrangler dev` (bus on, dev-login, real
// BusHub). The staging happy-path suite is PAT-only: POST /chat needs an
// interactive session and a bus machine needs a person at /bus/approve.
import { createHash, randomBytes } from "node:crypto";
import { R } from "@oa/shared";
import type { Browser, Locator, Page } from "@playwright/test";
import { approveMachine, freshSignInUrl } from "./bus-confirm";
import { APP, createToken, expect, freshEmail, uniq } from "./fixtures";
import { takeFrame } from "./frame-wait";
import { type Agent, MCP_URL, mcpWithToken } from "./mcp-client";

const LINK_PROOF_HEADER = "X-OA-Agent-Proof-Token";
const H = { "X-OA-Request": "1" };
type Frame = Record<string, unknown>;

/**
 * A member signed in INTERACTIVELY (?fresh=1) in its own browser context.
 * `role: "guest"` makes a guest (can read chat, never write).
 */
export async function openMember(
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
    headers: H,
    data: { displayName: `E2E ${tag}` },
  });
  expect(me.ok(), await me.text()).toBe(true);
  return { page, email };
}

export type ChatAgent = {
  /** The bus name the page shows for this agent. */
  name: string;
  /** An MCP client linked to this agent (carries the link proof): any tool. */
  mcp: Agent;
  /** Every frame the daemon socket saw and no wait consumed, for "no deliver arrived" checks. */
  frames: Frame[];
  /** Publish a page as this agent (comments on, so chat is on). Returns the page id. */
  publish: (input?: {
    title?: string;
    content?: string;
    format?: "markdown" | "html";
  }) => Promise<string>;
  /** The next chat notice delivered to this agent (bounded, no sleeps). */
  nextChatNotice: () => Promise<{ artifactId: string; messageId: string }>;
  /** Read the message with list_chat({id, messageId}), then post_chat in reply. */
  answer: (n: ChatNotice, text: string) => Promise<void>;
  /** post_chat only: an agent that never calls list_chat. */
  reply: (n: ChatNotice, text: string) => Promise<void>;
  /** The agent goes away (agent_down): the page then reads answering:false. */
  goDown: () => void;
  close: () => Promise<void>;
};
export type ChatNotice = { artifactId: string; messageId: string };

/**
 * A running, linked agent for `owner`. Publishing through `agent.mcp` makes it
 * the page's publisher, so the page's chat is answered by it with no agent
 * picked. The daemon socket acks every delivery.
 */
export async function startChatAgent(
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
      // notice_meta puts {kind:"chat", artifact_id} on the deliver frame.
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
  const must = async (what: string, p: ReturnType<Agent["call"]>) => {
    const r = await p;
    expect(r.ok, `${what}: ${r.text}`).toBe(true);
    return r;
  };
  return {
    name: String(up.bus_name),
    mcp,
    frames,
    publish: async (input = {}) => {
      const r = await must(
        "publish_artifact",
        mcp.call("publish_artifact", {
          title: input.title ?? `Chat ${uniq()}`,
          format: input.format ?? "markdown",
          content: input.content ?? "# hi",
          comments: true,
        }),
      );
      return String(r.data?.id);
    },
    nextChatNotice: async () => {
      const f = await next(
        (x) =>
          x.type === "deliver" &&
          (x.meta as { kind?: string } | undefined)?.kind === "chat",
        "a chat deliver frame",
      );
      const body = String(f.body);
      // The notice names the message: list_chat({"id":"..","messageId":".."}).
      const messageId = /"messageId":"([^"]+)"/.exec(body)?.[1];
      if (!messageId) throw new Error(`No messageId in notice: ${body}`);
      return {
        artifactId: String((f.meta as { artifact_id: string }).artifact_id),
        messageId,
      };
    },
    answer: async (n, text) => {
      await must(
        "list_chat",
        mcp.call("list_chat", { id: n.artifactId, messageId: n.messageId }),
      );
      await must(
        "post_chat",
        mcp.call("post_chat", {
          id: n.artifactId,
          inReplyTo: n.messageId,
          text,
          done: true,
        }),
      );
    },
    reply: async (n, text) => {
      await must(
        "post_chat",
        mcp.call("post_chat", {
          id: n.artifactId,
          inReplyTo: n.messageId,
          text,
          done: true,
        }),
      );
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

/**
 * Open the page and its Chat tab the way a person does. Tolerates the tab
 * label being "Chat" or "Chat with <agent>".
 */
export async function openChatTab(page: Page, artifactId: string) {
  await page.goto(`/a/${artifactId}`);
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("tab", { name: /^Chat( with .+)?$/ }).click();
}

/** The message log of the open Chat tab. */
export const chatLog = (page: Page): Locator => page.getByRole("log");

/** Type `text` in the Chat box and press Enter; waits until the log shows it. */
export async function sendChat(page: Page, text: string) {
  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill(text);
  await box.press("Enter");
  await expect(chatLog(page).getByText(text, { exact: true })).toBeVisible();
}

/** Share a page with `email` (owner's `page`); role "viewer" can read chat but not write. */
export async function sharePage(
  owner: Page,
  id: string,
  email: string,
  role: "viewer" | "commenter" | "editor" = "viewer",
) {
  const r = await owner.request.put(`${APP}${R.shares(id)}`, {
    headers: H,
    data: { email, role },
  });
  expect(r.ok(), await r.text()).toBe(true);
}

/** PATCH the page's settings as its owner, e.g. { chat: false } or { chatAgent: null }. */
export async function patchPage(
  owner: Page,
  id: string,
  patch: Record<string, unknown>,
) {
  const r = await owner.request.patch(`${APP}${R.artifact(id)}`, {
    headers: H,
    data: patch,
  });
  expect(r.ok(), await r.text()).toBe(true);
}

/** Pick the page's chat agent by bus name through the API (what the picker saves). */
export async function pickChatAgent(owner: Page, id: string, busName: string) {
  const r = await owner.request.get(`${APP}${R.busAgents}`);
  expect(r.ok(), await r.text()).toBe(true);
  const list = (await r.json()) as {
    agents: { id: string; name: string }[];
  };
  const hit = list.agents.find((a) => a.name === busName);
  expect(hit, `agent ${busName} on the owner's roster`).toBeTruthy();
  await patchPage(owner, id, { chatAgent: hit?.id });
}

/** Publish a new version of page `id` as the agent. */
export async function publishVersion(
  agent: ChatAgent,
  id: string,
  content = `# v${uniq()}`,
) {
  const r = await agent.mcp.call("publish_artifact", {
    id,
    title: "Chat page",
    format: "markdown",
    content,
  });
  expect(r.ok, r.text).toBe(true);
}

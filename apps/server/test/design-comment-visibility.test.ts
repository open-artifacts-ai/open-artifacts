import { env as baseEnv } from "cloudflare:workers";
import { type CommentThread, DesignCommitSchema, R } from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { checkAnchor } from "../src/services/comments.js";
import { api as baseApi, login } from "./helpers.js";
import {
  connect as baseConnect,
  callWorker,
  close,
  MCP_URL,
  tool,
} from "./mcp-helpers.js";

const env = { ...baseEnv, FLAG_OVERRIDES: "design.enabled=true" } as Env;
const api: typeof baseApi = (a, path, auth, init = {}, e = env) =>
  baseApi(a, path, auth, init, e);
const connect: typeof baseConnect = (token, opts = {}) =>
  baseConnect(token, { env, ...opts });
const app = createApp();

it("Design inspect shares list_comments masking and ask-answer agent visibility", async () => {
  const owner = await login(`design-comments-${crypto.randomUUID()}@x.com`);
  const asker = await createPat(env, owner.userId, "Asking agent");
  const other = await createPat(env, owner.userId, "Other agent");
  const clients = await Promise.all([
    connect(asker.token),
    connect(other.token),
  ]);
  try {
    const created = await tool(clients[0], "design_create", {
      title: "Comment privacy",
      requestId: crypto.randomUUID(),
    });
    expect(created.isError, JSON.stringify(created)).toBeFalsy();
    const { id } = DesignCommitSchema.parse(created.structuredContent);
    // HTML protocol-9 anchors must not treat native Design storage as HTML.
    await expect(
      checkAnchor(
        env,
        { id, format: "html", currentVersion: 1 },
        {
          kind: "element",
          version: 1,
          path: "#heading",
          label: "Heading",
          x: 0.5,
          y: 0.5,
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_anchor" });
    expect(
      (
        await api(app, R.artifact(id), owner.cookie, {
          method: "PATCH",
          body: { visibility: "public" },
        })
      ).status,
    ).toBe(200);
    const posted = await tool(clients[0], "add_comment", {
      id,
      body: "Choose",
      verbose: true,
      ask: {
        question: "Proceed?",
        options: [
          { id: "go", label: "Proceed" },
          { id: "stop", label: "Wait" },
        ],
        recommended: { optionId: "go", why: "Ready" },
        to: [{ key: owner.userId }],
      },
    });
    expect(posted.isError).toBeFalsy();
    const thread = (posted.structuredContent as { thread: CommentThread })
      .thread;
    const root = thread.comments[0];
    if (!root) throw new Error("Missing ask");
    const answered = await api(
      app,
      R.commentAnswer(id, thread.id, root.id),
      owner.cookie,
      { method: "POST", body: { optionId: "go" } },
    );
    expect(answered.status, await answered.clone().text()).toBe(200);
    for (const [index, client] of clients.entries()) {
      const canonical = await tool(client, "list_comments", {
        id,
        status: "open",
        verbose: true,
      });
      const inspected = await tool(client, "design_inspect", {
        id,
        includeComments: true,
      });
      expect(inspected.isError).toBeFalsy();
      const expected = (
        canonical.structuredContent as { threads: CommentThread[] }
      ).threads;
      const actual = (
        inspected.structuredContent as { comments: CommentThread[] }
      ).comments;
      expect(actual).toEqual(expected);
      expect(actual[0]?.comments[0]?.ask?.answer?.yes).toBe(index === 0);
    }
    // Guests and anonymous callers cannot establish an MCP session. Prove
    // the actual transport gate rather than inventing another viewer policy.
    const guest = await login(
      `design-guest-${crypto.randomUUID()}@x.com`,
      "guest",
    );
    const guestPat = await createPat(env, guest.userId, "Guest");
    for (const auth of [undefined, `Bearer ${guestPat.token}`]) {
      const response = await callWorker(
        new Request(MCP_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(auth ? { authorization: auth } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "design_inspect",
              arguments: { id, includeComments: true },
            },
          }),
        }),
      );
      expect(response.status).toBe(401);
    }
    for (const auth of [owner.cookie, guest.cookie, null]) {
      const response = await api(app, R.comments(id), auth);
      expect(response.status).toBe(200);
      const body = await response.text();
      if (auth !== owner.cookie) {
        expect(body).not.toContain(asker.id);
        expect(body).not.toContain("Asking agent");
      }
    }
  } finally {
    await Promise.all(clients.map(close));
  }
});

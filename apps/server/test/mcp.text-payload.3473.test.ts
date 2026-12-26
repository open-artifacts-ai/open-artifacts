import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { MCP_OFFLOAD_CLIFF_BYTES, utf8Bytes } from "../src/mcp/size-budget.js";
import { DIFF_MAX_BYTES } from "../src/services/page-text.js";
import { FIND_PAGE_CHARS } from "../src/services/text-window.js";
import { sha256Hex } from "../src/util/crypto.js";
import {
  daemon,
  hello,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./bus/helpers.js";
import { api, login, runIndex } from "./helpers.js";
import {
  APP,
  callWorker,
  close,
  connect,
  E,
  MCP_URL,
  oauthToken,
  type ToolResult,
  textOf,
  tool,
} from "./mcp-helpers.js";

// #3473, #4985: MCP clients that do not consume structuredContent (Antigravity,
// claude.ai, or pre-2025-06-18 clients) receive the JSON payload in
// content[0].text while keeping existing size caps. Clients that consume
// structuredContent (Claude Code, Codex, generic 2025-06-18+ clients) keep the
// lean one-line summary in content[0].text without duplication.

const tag = newId().slice(0, 6).toLowerCase();

const uuid = () => crypto.randomUUID();

/** Raw Streamable HTTP POST /mcp `tools/call` matching real client wire shapes. */
async function rawToolCall(
  token: string,
  name: string,
  args: Record<string, unknown>,
  opts: {
    headers?: Record<string, string>;
    meta?: Record<string, unknown>;
    env?: unknown;
  } = {},
): Promise<ToolResult> {
  const params: Record<string, unknown> = { name, arguments: args };
  if (opts.meta !== undefined) params._meta = opts.meta;
  const res = await callWorker(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...opts.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params,
      }),
    }),
    opts.env,
  );
  expect(res.status, `POST /mcp ${name}`).toBe(200);
  const body = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  let line = body;
  if (ct.includes("text/event-stream")) {
    const found = body
      .split("\n")
      .find((l) => l.startsWith("data: ") && l.includes('"result"'));
    if (!found) throw new Error(`no SSE result in: ${body.slice(0, 400)}`);
    line = found.slice("data: ".length);
  }
  const rpc = JSON.parse(line) as {
    result?: ToolResult;
    error?: { message?: string };
  };
  if (rpc.error) throw new Error(`JSON-RPC error: ${rpc.error.message}`);
  return rpc.result as ToolResult;
}

/** Exact agy 1.5.20 wire headers & _meta from #3473#issuecomment-7259596712. */
const agyWire = (conv = uuid(), root = conv) => ({
  headers: {
    "user-agent": "Go-http-client/1.1",
    "mcp-protocol-version": "2025-11-25",
  },
  meta: {
    "antigravity.google/artifacts_dir": "/tmp/agy-artifacts",
    "antigravity.google/conversation_id": conv,
    "antigravity.google/root_conversation_id": root,
    progressToken: "1",
  },
});

const codexWire = (thread = uuid()) => ({
  headers: {
    "mcp-protocol-version": "2025-11-25",
  },
  meta: {
    threadId: thread,
    "x-codex-turn-metadata": {
      session_id: thread,
      thread_id: thread,
      turn_id: uuid(),
      thread_source: "user",
    },
  },
});

/** Splits `content[0].text` into its summary line and parsed JSON payload. */
function parseContentPayload<T = Record<string, unknown>>(
  r: ToolResult,
): {
  summary: string;
  payload: T;
} {
  expect(r.isError, textOf(r)).toBeFalsy();
  const text = r.content[0]?.text ?? "";
  const nl = text.indexOf("\n");
  expect(
    nl,
    `expected summary\\nJSON in content[0].text, got: ${text}`,
  ).toBeGreaterThan(0);
  const summary = text.slice(0, nl);
  const jsonText = text.slice(nl + 1);
  expect(jsonText).toBe(JSON.stringify(r.structuredContent));
  const payload = JSON.parse(jsonText) as T;
  return { summary, payload };
}

/** Asserts content[0].text is a single terse summary line (no JSON bloat). */
function expectLeanText(r: ToolResult): string {
  expect(r.isError, textOf(r)).toBeFalsy();
  expect(r.content).toHaveLength(1);
  const text = r.content[0]?.text ?? "";
  expect(text).not.toContain("\n");
  expect(r.structuredContent).toBeDefined();
  return text;
}

let owner: { userId: string; cookie: string };
let setupClient: Client;
let patToken: string;
let antigravityLabeledPat: string;
let agyOAuthToken: string;
let claudeOAuthToken: string;
let codexOAuthToken: string;

let pageId: string;
let queueArtifactId: string;
let threadId: string;
let bigArtifactId: string;

beforeAll(async () => {
  owner = await login(`mcp-3473-${tag}@x.com`);
  patToken = (await createPat(env, owner.userId, "plain-pat")).token;
  antigravityLabeledPat = (
    await createPat(env, owner.userId, "Google Antigravity")
  ).token;

  agyOAuthToken = (
    await oauthToken(`mcp-3473-${tag}@x.com`, "Google Antigravity", owner)
  ).accessToken;
  claudeOAuthToken = (
    await oauthToken(`mcp-3473-${tag}@x.com`, "Claude Code", owner)
  ).accessToken;
  codexOAuthToken = (await oauthToken(`mcp-3473-${tag}@x.com`, "Codex", owner))
    .accessToken;

  setupClient = await connect(patToken);

  // 1. HTML artifact with v1 + v2 for get_artifact (raw, view: text, find, sinceVersion)
  const makeHtml = (status: string, extraRows = "") => `<!doctype html>
<html>
<head><style>body { color: #111; } .noise { display: none; }</style></head>
<body>
  <h1>Release Board</h1>
  <p>Queue status: ${status}.</p>
  <p>Unique marker: zephyr-signal-${status}.</p>
  ${extraRows}
</body>
</html>`;

  const pub1 = (
    await tool(setupClient, "publish_artifact", {
      title: `Board ${tag}`,
      format: "html",
      content: makeHtml("pending"),
    })
  ).structuredContent as { id: string };
  pageId = pub1.id;

  const manyBlocks = Array.from(
    { length: 80 },
    (_, i) =>
      `<p>Item ${i}: zephyr-match-token ${"x".repeat(90)} row-${i} changed-v2.</p>`,
  ).join("\n");
  await tool(setupClient, "publish_artifact", {
    id: pageId,
    format: "html",
    content: makeHtml("ready", manyBlocks),
  });

  // 2. Artifact with db capability + seeded Queue rows for artifact_data_*
  const qPub = (
    await tool(setupClient, "publish_artifact", {
      title: `Queue ${tag}`,
      format: "html",
      content: "<h1>Manager Queue</h1>",
      capabilities: { db: true },
    })
  ).structuredContent as { id: string };
  queueArtifactId = qPub.id;

  for (let i = 1; i <= 5; i++) {
    await tool(setupClient, "artifact_data_set", {
      id: queueArtifactId,
      collection: "queue",
      docId: `item-${i}`,
      data: {
        title: `Task ${i}`,
        status: i <= 3 ? "open" : "done",
        owner: `worker-${i}`,
      },
    });
  }

  // 3. Comment thread + reply on pageId for list_comments
  const started = (
    await tool(setupClient, "add_comment", {
      id: pageId,
      body: "First review note on the board.",
    })
  ).structuredContent as { threadId: string };
  threadId = started.threadId;

  await tool(setupClient, "add_comment", {
    id: pageId,
    threadId,
    body: "Follow-up reply with concrete decision.",
  });

  // 4. Over-1-MB text artifact to verify INLINE_TEXT_BYTES cap stays enforced
  const big = "b".repeat(1024 * 1024 + 16);
  const up = (
    await tool(setupClient, "create_upload", {
      path: "large.txt",
      size: big.length,
    })
  ).structuredContent as { uploadId: string; artifactId: string; url: string };
  const u = new URL(up.url);
  const put = await callWorker(
    new Request(`${APP}${u.pathname}${u.search}`, {
      method: "PUT",
      body: big,
      headers: { "content-length": String(big.length) },
    }),
  );
  expect(put.status).toBe(204);
  const bigPub = (
    await tool(setupClient, "publish_artifact", {
      id: up.artifactId,
      title: `Large ${tag}`,
      files: { "large.txt": { uploadId: up.uploadId } },
    })
  ).structuredContent as { id: string };
  bigArtifactId = bigPub.id;
});

afterAll(async () => {
  await close(setupClient);
});

const installs = [
  { mode: "self-hosted", bindings: {} },
  { mode: "hosted", bindings: { HOSTED: "1", PLAN: undefined } },
];

describe.each(installs)(
  "claude.ai connector on $mode (#4985)",
  ({ bindings }) => {
    it("uses the OAuth client name on 2025 requests but keeps relayed Code reads lean", async () => {
      const e = E(bindings);
      // The connector's OAuth registration survives a stateless 2025 tools/call
      // even if the request has no clientInfo or identifying User-Agent.
      const { accessToken } = await oauthToken(
        `mcp-3473-${tag}@x.com`,
        "Claude",
        owner,
        e,
      );
      const id = pageId;
      const versions = await rawToolCall(
        accessToken,
        "list_versions",
        { id },
        {
          env: e,
          headers: { "mcp-protocol-version": "2025-06-18" },
        },
      );
      expect(parseContentPayload(versions).payload).toMatchObject({
        items: [{ version: 2 }, { version: 1 }],
        nextCursor: null,
      });

      // Code can use the very same OAuth grant and User-Agent via the relay.
      const code = await rawToolCall(
        accessToken,
        "get_artifact",
        { id },
        {
          env: e,
          headers: {
            "mcp-protocol-version": "2025-11-25",
            "user-agent": "Claude-User",
            "x-anthropic-client": "ClaudeCode",
          },
        },
      );
      expect(expectLeanText(code)).not.toContain("zephyr-signal-ready");
      expect(code.structuredContent?.content).toContain("zephyr-signal-ready");
    });

    it("delivers an answered ask and search results on the 2026 per-request protocol", async () => {
      const e = E(bindings);
      const c = await connect(patToken, {
        env: e,
        modern: true,
        clientInfo: { name: "Anthropic/ClaudeAI", version: "1.0.0" },
      });
      try {
        expect(c.getNegotiatedProtocolVersion()).toBe("2026-07-28");
        const q = `orchard${newId().toLowerCase()}`;
        const pub = await tool(c, "publish_artifact", {
          title: q,
          format: "html",
          content: "<p>Choose the first crop.</p>",
        });
        const { id } = parseContentPayload<{ id: string }>(pub).payload;
        await runIndex(id, e);
        const ask = await tool(c, "add_comment", {
          id,
          body: "First crop",
          ask: {
            question: "Which fruit?",
            options: [
              { id: "pear", label: "Pear" },
              { id: "apple", label: "Apple" },
            ],
            to: [{ key: "me" }],
          },
        });
        const { threadId, commentId } = parseContentPayload<{
          threadId: string;
          commentId: string;
        }>(ask).payload;
        const answer = await api(
          createApp(),
          R.commentAnswer(id, threadId, commentId),
          owner.cookie,
          { method: "POST", body: { optionId: "pear" } },
          e,
        );
        expect(answer.status).toBe(200);
        const read = await tool(c, "list_comments", { id, threadId });
        const { payload } = parseContentPayload(read);
        expect(payload).toMatchObject({
          threads: [
            {
              id: threadId,
              comments: [{ ask: { answer: { optionId: "pear", yes: true } } }],
            },
          ],
        });
        const decisions = await tool(c, "list_user_decisions", {
          artifactId: id,
        });
        expect(parseContentPayload(decisions).payload).toMatchObject({
          entries: [{ commentId, threadId, optionId: "pear", yes: true }],
        });
        const found = await tool(c, "search_artifacts", { q });
        expect(utf8Bytes(textOf(found))).toBeLessThanOrEqual(
          MCP_OFFLOAD_CLIFF_BYTES,
        );
        const result = parseContentPayload<{ items: { id: string }[] }>(found);
        expect(result.summary).toMatch(/^1 match:/);
        expect(result.payload.items.map((a) => a.id)).toEqual([id]);
        const empty = await tool(c, "search_artifacts", { q: `${q}absent` });
        expect(parseContentPayload(empty).summary).toMatch(/^0 matches:/);
      } finally {
        await close(c);
      }
    });

    it("recognizes the web relay and User-Agent independently of the token label", async () => {
      const variants: Record<string, string>[] = [
        { "user-agent": "claude.ai/1.0" },
        { "user-agent": "Claude-User" },
        { "x-anthropic-client": "ClaudeAI" },
      ];
      for (const headers of variants) {
        const r = await rawToolCall(
          patToken,
          "get_artifact",
          { id: pageId },
          {
            env: E(bindings),
            headers: { "mcp-protocol-version": "2025-11-25", ...headers },
          },
        );
        const { payload } = parseContentPayload(r);
        expect(payload.content).toContain("zephyr-signal-ready");
      }
    });

    it.each([
      ["claude.ai", undefined],
      // Some web chats use Cowork with a Claude Code clientInfo name.
      ["claude-code", "Cowork"],
    ] as const)(
      "reads via 2026 clientInfo %s and relay %s",
      async (name, product) => {
        const client = await connect(patToken, {
          env: E(bindings),
          modern: true,
          clientInfo: { name, version: "1.0" },
          headers: product ? { "x-anthropic-client": product } : undefined,
        });
        try {
          const r = await tool(client, "get_artifact", { id: pageId });
          expect(parseContentPayload(r).payload.content).toContain(
            "zephyr-signal-ready",
          );
        } finally {
          await close(client);
        }
      },
    );
  },
);

const UNLINKED_NOTE_RE = /isn't linked to its bus session/;
let busSeq = 0;

/** A member with a connected bus machine and one bound session (#3290). */
async function memberWithMachine() {
  const m = await member();
  const mach = await machine("Laptop", m.userId);
  const d = await daemon(mach.token);
  const proof = `${"p".repeat(11)}${uuid().replaceAll("-", "")}`;
  d.send({
    ...hello(`h${++busSeq}`),
    caps: [BUS_CAPS.link],
  } as ClientFrame);
  await waitFor(d, "hello_ok");
  const ref = `ref${++busSeq}`;
  d.send(up(`u${++busSeq}`, ref, `Lead${busSeq}`, ns("p1")));
  await waitFor(d, "agent_ok");
  d.send({
    v: 1,
    id: `b${++busSeq}`,
    type: "link_bind",
    agent_ref: ref,
    hash: await sha256Hex(proof),
  } as never);
  await waitFor(d, "link_bound");
  return { userId: m.userId, d };
}

/**
 * `initialize` on one request, as SDK 1.12.1 does, returning the headers its
 * default transport sends afterwards: the session id if one was issued, and
 * never MCP-Protocol-Version.
 */
async function negotiate(
  protocolVersion: string,
  e: unknown,
  token = patToken,
) {
  const res = await callWorker(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "march-client", version: "1.0.0" },
        },
      }),
    }),
    e,
  );
  expect(res.status).toBe(200);
  expect(await res.text()).toContain(`"protocolVersion":"${protocolVersion}"`);
  const session = res.headers.get("mcp-session-id");
  const headers: Record<string, string> = session
    ? { "mcp-session-id": session }
    : {};
  return headers;
}

describe.each(installs)(
  "negotiated protocol on $mode (#3521)",
  ({ bindings }) => {
    // Presence on makes the server issue the session id a client echoes back.
    const e = () =>
      E({ ...bindings, FLAG_OVERRIDES: "artifacts.viewer_presence=1" });

    it("returns records to a March client that omits the version header", async () => {
      const headers = await negotiate("2025-03-26", e());
      expect(headers["mcp-session-id"]).toBeDefined();
      const opts = { env: e(), headers };

      const listed = await rawToolCall(
        patToken,
        "list_versions",
        { id: pageId },
        opts,
      );
      expect(parseContentPayload(listed).payload).toMatchObject({
        items: [{ version: 2 }, { version: 1 }],
      });
    });

    it("carries the unlinked notice as a block and inside the JSON for that client", async () => {
      // A connected bus machine and a token that sends no link proof.
      const { userId, d } = await memberWithMachine();
      // Hosted installs attach the note only with the bus feature on.
      const busEnv = () => ({ ...(e() as object), FEATURES: "bus" });
      try {
        const token = (await createPat(env, userId, "march-unlinked")).token;
        const headers = await negotiate("2025-03-26", busEnv(), token);
        const opts = { env: busEnv(), headers };
        const published = await rawToolCall(
          token,
          "publish_artifact",
          { title: "March", format: "markdown", content: "hello" },
          opts,
        );
        expect(published.isError, textOf(published)).toBeFalsy();
        const { id } = published.structuredContent as { id: string };

        const added = await rawToolCall(
          token,
          "add_comment",
          { id, body: "march" },
          opts,
        );
        const { payload } = parseContentPayload<{
          threadId: string;
          commentId: string;
          notLinked: string;
          notices: string[];
        }>(added);
        expect(payload.threadId).toBe(added.structuredContent?.threadId);
        expect(payload.commentId).toBe(added.structuredContent?.commentId);
        expect(payload.threadId).toEqual(expect.any(String));
        expect(payload.commentId).toEqual(expect.any(String));
        expect(payload.notLinked).toEqual(expect.any(String));
        expect(payload.notices).toHaveLength(1);
        expect(payload.notices[0]).toMatch(UNLINKED_NOTE_RE);
        expect(added.content).toHaveLength(2);
        expect(added.content[1]?.text).toBe(payload.notices[0]);
      } finally {
        d.ws.close();
      }
    });

    it("returns records when the March client sends the version header", async () => {
      const headers = await negotiate("2025-03-26", e());
      const r = await rawToolCall(
        patToken,
        "list_versions",
        { id: pageId },
        {
          env: e(),
          headers: { ...headers, "mcp-protocol-version": "2025-03-26" },
        },
      );
      expect(parseContentPayload(r).payload).toMatchObject({
        items: [{ version: 2 }, { version: 1 }],
      });
    });

    it("keeps a 2025-06-18 client on summary plus structuredContent", async () => {
      const headers = await negotiate("2025-06-18", e());
      const r = await rawToolCall(
        patToken,
        "list_versions",
        { id: pageId },
        {
          env: e(),
          headers: { ...headers, "mcp-protocol-version": "2025-06-18" },
        },
      );
      expect(expectLeanText(r)).not.toContain('"items"');
      expect(r.structuredContent).toMatchObject({
        items: [{ version: 2 }, { version: 1 }],
      });
    });
  },
);

it.each(["cursor", "opencode"])("keeps modern %s reads lean", async (name) => {
  const c = await connect(patToken, {
    modern: true,
    clientInfo: { name, version: "1.0" },
  });
  try {
    const r = await tool(c, "get_artifact", { id: pageId });
    expect(expectLeanText(r)).not.toContain("zephyr-signal-ready");
    expect(r.structuredContent?.content).toContain("zephyr-signal-ready");
  } finally {
    await close(c);
  }
});

// Exercise exactly the same payload and size contract across the two
// text-only clients, including the relay's shared User-Agent (#3473, #4985).
const readers = [
  { name: "Antigravity", wire: () => agyWire() },
  ...installs.map(({ mode, bindings }) => ({
    name: `claude.ai (${mode})`,
    wire: () => ({
      env: E(bindings),
      headers: {
        "mcp-protocol-version": "2025-11-25",
        "user-agent": "Claude-User",
        "x-anthropic-client": "ClaudeAI",
      },
    }),
  })),
];

describe.each(readers)("$name text payloads", ({ wire: clientWire }) => {
  it("get_artifact returns raw content, text, matches and diffs within their size caps", async () => {
    const wire = clientWire();

    // Raw HTML inline
    const raw = await rawToolCall(
      patToken,
      "get_artifact",
      { id: pageId },
      wire,
    );
    const { summary: rawSummary, payload: rawPayload } = parseContentPayload<{
      artifact: { id: string; title: string };
      version: { version: number };
      content: string;
    }>(raw);
    expect(rawSummary).toContain(`Board ${tag}`);
    expect(rawPayload).toEqual(raw.structuredContent);
    expect(rawPayload.content).toContain("zephyr-signal-ready");
    expect(raw.content).toHaveLength(1);

    // view: "text"
    const viewText = await rawToolCall(
      patToken,
      "get_artifact",
      { id: pageId, view: "text" },
      wire,
    );
    const { payload: textPayload } = parseContentPayload<{ content: string }>(
      viewText,
    );
    expect(textPayload).toEqual(viewText.structuredContent);
    expect(textPayload.content).toContain("# Release Board");
    expect(textPayload.content).not.toContain(".noise { display: none; }");

    // find: the page budget stays enforced in content[0].text JSON
    const found = await rawToolCall(
      patToken,
      "get_artifact",
      { id: pageId, find: "zephyr-match-token" },
      wire,
    );
    const { summary, payload: findPayload } = parseContentPayload<{
      content: string;
      matches: number;
      nextCursor?: string;
    }>(found);
    expect(findPayload).toEqual(found.structuredContent);
    expect(findPayload.matches).toBe(80);
    expect(summary).toContain("index.html 80 matches (more: pass cursor):");
    expect(findPayload.content.length).toBeLessThanOrEqual(FIND_PAGE_CHARS);
    expect(findPayload.content).toContain("zephyr-match-token");
    expect(findPayload.nextCursor).toBeTruthy();

    for (const [find, label] of [
      ["absent-marker", "0 matches"],
      ["zephyr-signal-ready", "1 match"],
    ] as const) {
      const match = await rawToolCall(
        patToken,
        "get_artifact",
        { id: pageId, find },
        wire,
      );
      expect(parseContentPayload(match).summary).toContain(
        `index.html ${label}:`,
      );
    }

    // sinceVersion: 8 KB cap stays enforced in content[0].text JSON
    const diff = await rawToolCall(
      patToken,
      "get_artifact",
      { id: pageId, sinceVersion: 1 },
      wire,
    );
    const { payload: diffPayload } = parseContentPayload<{ content: string }>(
      diff,
    );
    expect(diffPayload).toEqual(diff.structuredContent);
    expect(diffPayload.content).toContain("--- v1");
    expect(utf8Bytes(diffPayload.content)).toBeLessThanOrEqual(DIFF_MAX_BYTES);
    expect(diffPayload.content).toContain("truncated at 8 KB");

    // Over 1 MB text file: still returns downloadUrl, never inlines >1 MB content
    const overCap = await rawToolCall(
      patToken,
      "get_artifact",
      { id: bigArtifactId },
      wire,
    );
    const { payload: overPayload } = parseContentPayload<{
      content?: string;
      downloadUrl?: string;
    }>(overCap);
    expect(overPayload).toEqual(overCap.structuredContent);
    expect(overPayload.content).toBeUndefined();
    expect(overPayload.downloadUrl).toContain(`/${bigArtifactId}/v1/`);
    expect((overCap.content[0]?.text ?? "").length).toBeLessThan(8192);
  });

  it("artifact_data_list, artifact_data_get, and artifact_data_query return rows and pagination in content[0].text", async () => {
    const wire = clientWire();

    const listed = await rawToolCall(
      patToken,
      "artifact_data_list",
      { id: queueArtifactId, collection: "queue", limit: 2 },
      wire,
    );
    const { summary, payload } = parseContentPayload<{
      items: { id: string; data: { title: string; status: string } }[];
      nextCursor: string | null;
    }>(listed);
    expect(summary).toContain("2 documents");
    expect(payload).toEqual(listed.structuredContent);
    expect(payload.items).toHaveLength(2);
    expect(payload.nextCursor).toBeTruthy();
    expect(payload.items[0]?.data.title).toMatch(/^Task \d$/);

    const got = await rawToolCall(
      patToken,
      "artifact_data_get",
      { id: queueArtifactId, collection: "queue", docId: "item-3" },
      wire,
    );
    const { payload: gotPayload } = parseContentPayload<{
      doc: { id: string; data: { title: string; owner: string } } | null;
    }>(got);
    expect(gotPayload).toEqual(got.structuredContent);
    expect(gotPayload.doc?.data).toMatchObject({
      title: "Task 3",
      owner: "worker-3",
    });

    const queried = await rawToolCall(
      patToken,
      "artifact_data_query",
      {
        id: queueArtifactId,
        collection: "queue",
        query: { where: { status: "open" }, limit: 10 },
      },
      wire,
    );
    const { payload: qPayload } = parseContentPayload<{
      items: { id: string }[];
    }>(queried);
    expect(qPayload).toEqual(queried.structuredContent);
    expect(qPayload.items).toHaveLength(3);
  });

  it("list_comments returns threads, comments, cursor, and threadId reads in content[0].text", async () => {
    const wire = clientWire();

    const listed = await rawToolCall(
      patToken,
      "list_comments",
      { id: pageId },
      wire,
    );
    const { summary, payload } = parseContentPayload<{
      threads: { id: string; comments: { body: string }[] }[];
      open: number;
      cursor: string;
    }>(listed);
    expect(summary).toContain("1 thread");
    expect(payload).toEqual(listed.structuredContent);
    expect(payload.open).toBe(1);
    expect(payload.cursor).toBeTruthy();
    expect(payload.threads[0]?.id).toBe(threadId);
    expect(payload.threads[0]?.comments.map((c) => c.body)).toEqual([
      "First review note on the board.",
      "Follow-up reply with concrete decision.",
    ]);

    const single = await rawToolCall(
      patToken,
      "list_comments",
      { id: pageId, threadId },
      wire,
    );
    const { payload: singlePayload } = parseContentPayload<{
      threads: { id: string; comments: { body: string }[] }[];
    }>(single);
    expect(singlePayload).toEqual(single.structuredContent);
    expect(singlePayload.threads[0]?.comments).toHaveLength(2);

    const delta = await rawToolCall(
      patToken,
      "list_comments",
      { id: pageId, since: payload.cursor },
      wire,
    );
    const { payload: deltaPayload } = parseContentPayload<{
      threads: unknown[];
      cursor: string;
    }>(delta);
    expect(deltaPayload).toEqual(delta.structuredContent);
    expect(deltaPayload.threads).toEqual([]);
    expect(deltaPayload.cursor).toBeTruthy();

    // Other ok() tools (e.g. list_artifacts) also get JSON in content[0].text.
    const artifacts = await rawToolCall(
      patToken,
      "list_artifacts",
      { limit: 10 },
      wire,
    );
    const { payload: listPayload } = parseContentPayload<{
      items: { id: string }[];
    }>(artifacts);
    expect(listPayload).toEqual(artifacts.structuredContent);
    expect(listPayload.items.map((a) => a.id)).toContain(queueArtifactId);
  });

  it("leaves error results unchanged", async () => {
    const err = await rawToolCall(
      patToken,
      "get_artifact",
      { id: newId() },
      clientWire(),
    );
    expect(err.isError).toBe(true);
    expect(err.content[0]?.text).toMatch(/^not_found: /);
    expect(err.content[0]?.text).not.toContain("\n");
    expect(err.structuredContent).toBeUndefined();
  });
});

describe("MCP text payload selection (#3473)", () => {
  it("does NOT bloat replies for Claude Code or Codex (OAuth or PAT) on 2025-06-18+", async () => {
    // 1. Claude Code OAuth (2025-11-25)
    for (const [name, args, secret] of [
      ["get_artifact", { id: pageId }, "zephyr-signal-ready"],
      [
        "artifact_data_list",
        { id: queueArtifactId, collection: "queue", limit: 5 },
        "worker-1",
      ],
      [
        "list_comments",
        { id: pageId },
        "Follow-up reply with concrete decision.",
      ],
    ] as const) {
      const r = await rawToolCall(claudeOAuthToken, name, args, {
        headers: { "mcp-protocol-version": "2025-11-25" },
      });
      const text = expectLeanText(r);
      expect(text, `Claude Code OAuth ${name}`).not.toContain(secret);
      expect(JSON.stringify(r.structuredContent)).toContain(secret);
    }

    // 2. Codex OAuth + Codex _meta (2025-11-25)
    for (const [name, args, secret] of [
      ["get_artifact", { id: pageId }, "zephyr-signal-ready"],
      [
        "artifact_data_list",
        { id: queueArtifactId, collection: "queue", limit: 5 },
        "worker-1",
      ],
      [
        "list_comments",
        { id: pageId },
        "Follow-up reply with concrete decision.",
      ],
    ] as const) {
      const r = await rawToolCall(codexOAuthToken, name, args, codexWire());
      const text = expectLeanText(r);
      expect(text, `Codex OAuth ${name}`).not.toContain(secret);
      expect(JSON.stringify(r.structuredContent)).toContain(secret);
    }

    // 3. PAT labeled "Google Antigravity" used by a structuredContent-capable client
    // (no Antigravity _meta / UA / old protocol): PAT label must NEVER trigger bloat.
    const patLabeled = await rawToolCall(
      antigravityLabeledPat,
      "artifact_data_list",
      { id: queueArtifactId, collection: "queue", limit: 5 },
      { headers: { "mcp-protocol-version": "2025-06-18" } },
    );
    expect(expectLeanText(patLabeled)).not.toContain("worker-1");

    // 4. Modern 2026-07-28 non-Antigravity client stays lean.
    const modernClaude = await connect(claudeOAuthToken, {
      modern: true,
      clientInfo: { name: "claude-code", version: "2.0.0" },
    });
    try {
      const r = await tool(modernClaude, "artifact_data_list", {
        id: queueArtifactId,
        collection: "queue",
        limit: 5,
      });
      expect(expectLeanText(r)).not.toContain("worker-1");
    } finally {
      await close(modernClaude);
    }

    // 5. Oversized unrelated User-Agent (64 KB) does not bloat or fail.
    const hugeUa = await rawToolCall(
      patToken,
      "artifact_data_list",
      { id: queueArtifactId, collection: "queue", limit: 5 },
      {
        headers: {
          "user-agent": `CustomClient/1.0 ${"z".repeat(64 * 1024)}`,
          "mcp-protocol-version": "2025-11-25",
        },
      },
    );
    expect(expectLeanText(hugeUa)).not.toContain("worker-1");
  });

  it("triggers fallback across all non-structuredContent client signals (OAuth clientName, subagent _meta, modern clientInfo, User-Agent, pre-2025-06-18 protocol)", async () => {
    // 1. OAuth client_name "Google Antigravity" even without _meta
    const oauthOnly = await rawToolCall(
      agyOAuthToken,
      "artifact_data_list",
      { id: queueArtifactId, collection: "queue", limit: 2 },
      {
        headers: {
          "user-agent": "Go-http-client/1.1",
          "mcp-protocol-version": "2025-11-25",
        },
      },
    );
    expect(
      parseContentPayload<{ items: unknown[] }>(oauthOnly).payload.items,
    ).toHaveLength(2);

    // 2. Antigravity subagent (differing conversation_id and root_conversation_id)
    const subagent = await rawToolCall(
      patToken,
      "list_comments",
      { id: pageId },
      agyWire(uuid(), uuid()),
    );
    expect(
      parseContentPayload<{ threads: unknown[] }>(subagent).payload.threads,
    ).toHaveLength(1);

    // 3. Modern 2026-07-28 clientInfo.name "antigravity-client" (observed in agy 1.5.20)
    const modernAgy = await connect(patToken, {
      modern: true,
      clientInfo: { name: "antigravity-client", version: "v1.0.0" },
    });
    try {
      const r = await tool(modernAgy, "artifact_data_list", {
        id: queueArtifactId,
        collection: "queue",
        limit: 2,
      });
      expect(
        parseContentPayload<{ items: unknown[] }>(r).payload.items,
      ).toHaveLength(2);
    } finally {
      await close(modernAgy);
    }

    // 4. User-Agent naming Antigravity
    const uaAgy = await rawToolCall(
      patToken,
      "artifact_data_list",
      { id: queueArtifactId, collection: "queue", limit: 2 },
      {
        headers: {
          "user-agent": "Antigravity/1.5.20",
          "mcp-protocol-version": "2025-11-25",
        },
      },
    );
    expect(
      parseContentPayload<{ items: unknown[] }>(uaAgy).payload.items,
    ).toHaveLength(2);

    // 5. Pre-2025-06-18 protocol revisions (before structuredContent existed in MCP)
    for (const ver of ["2025-03-26", "2024-11-05"]) {
      const oldProto = await rawToolCall(
        patToken,
        "artifact_data_list",
        { id: queueArtifactId, collection: "queue", limit: 2 },
        { headers: { "mcp-protocol-version": ver } },
      );
      expect(
        parseContentPayload<{ items: unknown[] }>(oldProto).payload.items,
        `protocol ${ver}`,
      ).toHaveLength(2);
    }
  });
});

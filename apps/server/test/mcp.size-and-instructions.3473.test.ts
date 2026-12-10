import { env } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import type { Client } from "@modelcontextprotocol/client";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import {
  type FormatFeatures,
  INSTRUCTIONS,
  INSTRUCTIONS_MAX_CHARS,
  RUNTIME_DOC_URI,
} from "../src/mcp/instructions.js";
import { renderSkill, SKILL_DOC_URI } from "../src/mcp/skill.js";
import { TOOL_DEFS } from "../src/mcp/tool-defs.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login, runIndex } from "./helpers.js";
import {
  callWorker,
  close,
  connect,
  MCP_URL,
  type ToolResult,
  textOf,
  tool,
} from "./mcp-helpers.js";

// #3473 P3 + P4 (Leo's typed pick, 12bkAzZxxSfXx4zg v3, thread QN5z1REHDtEHCRWz):
// - P3: default MCP list/read payloads stay under Antigravity's 10 KiB (10,240 B)
//   no-preview offload cliff without breaking explicit pagination (`limit`,
//   `cursor`), `verbose: true`, `threadId`, `since`, `compact: true`, or REST defaults.
// - P4: MCP server instructions stay <= 2,000 chars across all plan/spaces/URL
//   variants (and over the real `initialize` handshake), and critical rules live
//   in tool descriptions and /skill.md (never solely in `instructions`).

const OFFLOAD_CLIFF_BYTES = 10 * 1024; // 10,240 B

const tag = newId()
  .replace(/[^a-zA-Z0-9]/g, "")
  .slice(0, 6)
  .toLowerCase();
const uuid = () => crypto.randomUUID();
const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");

async function rawToolCall(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const conv = uuid();
  const res = await callWorker(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "user-agent": "Go-http-client/1.1",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "antigravity.google/artifacts_dir": "/tmp/agy-artifacts",
            "antigravity.google/conversation_id": conv,
            "antigravity.google/root_conversation_id": conv,
            progressToken: "1",
          },
        },
      }),
    }),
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

function parseAgyText<T = Record<string, unknown>>(
  r: ToolResult,
): {
  rawText: string;
  jsonText: string;
  payload: T;
} {
  expect(r.isError, textOf(r)).toBeFalsy();
  const rawText = r.content[0]?.text ?? "";
  const nl = rawText.indexOf("\n");
  expect(nl, `missing JSON line in: ${rawText.slice(0, 200)}`).toBeGreaterThan(
    0,
  );
  const jsonText = rawText.slice(nl + 1);
  // Compact JSON: no pretty-printing indentation.
  expect(jsonText).not.toContain("\n  ");
  return { rawText, jsonText, payload: JSON.parse(jsonText) as T };
}

describe("MCP P3 size budget (< 10 KiB default payloads) & P4 instructions (<= 2,000 chars) (#3473)", () => {
  const app = createApp();
  let userId = "";
  let token = "";
  let cookie = "";
  let client: Client;
  const searchToken = `p3search${tag}`;
  const seededArtifactIds: string[] = [];
  let dataArtifactId = "";
  let versionsArtifactId = "";
  let commentsArtifactId = "";
  const seededThreadIds: string[] = [];

  beforeAll(async () => {
    const user = await login(`p3p4-${tag}@example.com`, "member");
    userId = user.userId;
    cookie = user.cookie;
    token = (await createPat(env, user.userId, `p3p4-${tag}`)).token;
    client = await connect(token);
    const member = await getUser(env, user.userId);
    if (!member) throw new Error("missing member");

    // 1. Seed 25 artifacts with realistic descriptions so 25 items > 18 KiB.
    const desc =
      `Detailed architecture notes for ${searchToken} covering pagination, caching, and budget limits. `.repeat(
        3,
      );
    for (let i = 0; i < 25; i++) {
      const r = await publish(
        env,
        member,
        {
          title: `P3 Page ${String(i).padStart(2, "0")} ${searchToken}`,
          description: desc,
          format: "markdown",
          content: `# Page ${i}\n\nSearchable ${searchToken} body line ${i}.`,
        },
        null,
      );
      seededArtifactIds.push(r.id);
      await runIndex(r.id);
    }

    // 2. Seed an artifact with 60 live-data docs (~400 B each => ~24 KiB total).
    const dataArt = await publish(
      env,
      member,
      {
        title: `P3 Queue ${tag}`,
        format: "html",
        content: "<h1>Queue</h1>",
        capabilities: { db: true },
      },
      null,
    );
    dataArtifactId = dataArt.id;
    const notes = "x".repeat(260);
    for (let i = 0; i < 60; i++) {
      const r = await tool(client, "artifact_data_set", {
        id: dataArtifactId,
        collection: "queue",
        docId: `row-${String(i).padStart(2, "0")}`,
        data: {
          title: `Queue item ${i}`,
          owner: "OA Routes",
          state: "queued",
          notes,
        },
      });
      expect(r.isError, textOf(r)).toBeFalsy();
    }

    // 3. Seed an artifact with 15 multi-file versions (~1.2 KiB per version => ~18 KiB total).
    const files: Record<string, string> = { "index.html": "<p>v1</p>" };
    for (let f = 0; f < 10; f++) {
      files[`assets/module-${String(f).padStart(2, "0")}-${tag}.js`] =
        `export const f${f} = ${f};`;
    }
    const vFirst = await publish(
      env,
      member,
      {
        title: `P3 Multi-file ${tag}`,
        entry: "index.html",
        files,
        message: `Release version 1 with multi-file manifest (${tag})`,
      },
      null,
    );
    versionsArtifactId = vFirst.id;
    for (let v = 2; v <= 15; v++) {
      await publish(
        env,
        member,
        {
          id: versionsArtifactId,
          entry: "index.html",
          files: { ...files, "index.html": `<p>v${v}</p>` },
          message: `Release version ${v} updating multi-file bundle (${tag})`,
        },
        null,
      );
    }

    // 4. Seed an artifact with 20 comment threads (~1 KiB per thread => ~20 KiB total).
    const heading = "頁".repeat(150);
    const commArt = await publish(
      env,
      member,
      {
        title: `P3 Comments ${tag}`,
        format: "html",
        content: `<h2>${heading}</h2>`,
      },
      null,
    );
    commentsArtifactId = commArt.id;
    const bodyPad = "Detailed review note about the rollout plan. ".repeat(14);
    for (let i = 0; i < 20; i++) {
      const res = await tool(client, "add_comment", {
        id: commentsArtifactId,
        anchor: { kind: "text", exact: heading, prefix: "", suffix: "" },
        body: `Thread ${String(i).padStart(2, "0")}: ${bodyPad}`,
      });
      expect(res.isError, textOf(res)).toBeFalsy();
      const tid = (res.structuredContent as { threadId?: string })?.threadId;
      if (tid) seededThreadIds.push(tid);
    }
  }, 60_000);

  afterAll(async () => {
    await close(client);
  });

  // ---------------- P3: Size budget (< 10 KiB defaults) ----------------

  it("P3 list_artifacts: default response stays <= 10 KiB, paginates cleanly through all items, and honors explicit limit", async () => {
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      pages++;
      expect(pages).toBeLessThanOrEqual(20);
      const r = await rawToolCall(token, "list_artifacts", {
        scope: "mine",
        ...(cursor ? { cursor } : {}),
      });
      const { rawText, payload } = parseAgyText<{
        items: { id: string }[];
        nextCursor: string | null;
      }>(r);
      expect(
        utf8Bytes(rawText),
        `list_artifacts page ${pages} exceeded 10 KiB`,
      ).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
      expect(payload.items.length).toBeGreaterThan(0);
      for (const item of payload.items) {
        expect(seen.has(item.id), `duplicate id ${item.id}`).toBe(false);
        seen.add(item.id);
      }
      if (!payload.nextCursor) break;
      cursor = payload.nextCursor;
    }
    expect(pages).toBeGreaterThan(1);
    for (const id of seededArtifactIds) {
      expect(seen.has(id), `missing seeded artifact ${id}`).toBe(true);
    }

    // Explicit limit overrides the default 10 KiB trim.
    const explicit = await rawToolCall(token, "list_artifacts", {
      scope: "mine",
      limit: 25,
    });
    const { payload: explicitPayload } = parseAgyText<{
      items: { id: string }[];
    }>(explicit);
    expect(explicitPayload.items).toHaveLength(25);

    // REST default remains 25 (unchanged).
    const restRes = await api(app, `${R.artifacts}?scope=mine`, cookie);
    expect(restRes.status).toBe(200);
    const restJson = (await restRes.json()) as { items: unknown[] };
    expect(restJson.items).toHaveLength(25);
  });

  it("P3 search_artifacts: default response stays <= 10 KiB, paginates cleanly through all 25 hits, and honors explicit limit", async () => {
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      pages++;
      expect(pages).toBeLessThanOrEqual(20);
      const r = await rawToolCall(token, "search_artifacts", {
        q: searchToken,
        ...(cursor ? { cursor } : {}),
      });
      const { rawText, payload } = parseAgyText<{
        items: { id: string }[];
        nextCursor: string | null;
      }>(r);
      expect(
        utf8Bytes(rawText),
        `search_artifacts page ${pages} exceeded 10 KiB`,
      ).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
      expect(payload.items.length).toBeGreaterThan(0);
      for (const item of payload.items) {
        expect(seen.has(item.id), `duplicate search hit ${item.id}`).toBe(
          false,
        );
        seen.add(item.id);
      }
      if (!payload.nextCursor) break;
      cursor = payload.nextCursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen.size).toBe(25);

    // Explicit limit overrides the default cap.
    const explicit = await rawToolCall(token, "search_artifacts", {
      q: searchToken,
      limit: 25,
    });
    const { payload: explicitPayload } = parseAgyText<{
      items: { id: string }[];
    }>(explicit);
    expect(explicitPayload.items).toHaveLength(25);

    // REST default remains 25 (unchanged).
    const restRes = await api(
      app,
      `${R.search}?q=${encodeURIComponent(searchToken)}`,
      cookie,
    );
    expect(restRes.status).toBe(200);
    const restJson = (await restRes.json()) as { items: unknown[] };
    expect(restJson.items).toHaveLength(25);
  });

  it("P3 search_artifacts: lone oversized multi-byte UTF-8 hit (500-char query + 2,000-char description) stays <= 10 KiB, paginates with a second hit, and preserves full retrieval", async () => {
    const member = await getUser(env, userId);
    if (!member) throw new Error("missing member");
    const q = "界".repeat(500);
    const bigDesc = "界".repeat(2000);
    const first = await publish(
      env,
      member,
      {
        title: `P3 CJK Search Big ${tag}`,
        description: bigDesc,
        format: "markdown",
        content: `# Big CJK\n\n${"界".repeat(600)}`,
      },
      null,
    );
    await runIndex(first.id);

    // 1. Lone oversized hit must stay <= 10 KiB with truncated: true and null nextCursor.
    const lone = parseAgyText<{
      items: {
        id: string;
        description: string | null;
        truncated?: boolean;
      }[];
      nextCursor: string | null;
    }>(await rawToolCall(token, "search_artifacts", { q }));
    expect(
      utf8Bytes(lone.rawText),
      `lone search hit exceeded 10 KiB: ${utf8Bytes(lone.rawText)} B`,
    ).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(lone.payload.items).toHaveLength(1);
    expect(lone.payload.items[0]).toMatchObject({
      id: first.id,
      truncated: true,
    });
    expect(lone.payload.nextCursor).toBeNull();

    // Full description recovers via get_artifact and explicit limit.
    const viaGet = parseAgyText<{
      artifact: { id: string; description: string | null };
    }>(await rawToolCall(token, "get_artifact", { id: first.id }));
    expect(viaGet.payload.artifact.description).toBe(bigDesc);

    const viaExplicit = parseAgyText<{
      items: { id: string; description: string | null; truncated?: boolean }[];
    }>(await rawToolCall(token, "search_artifacts", { q, limit: 5 }));
    expect(viaExplicit.payload.items[0]?.description).toBe(bigDesc);
    expect(viaExplicit.payload.items[0]?.truncated).toBeUndefined();

    // 2. Adding a second hit paginates cleanly with every page <= 10 KiB and each hit delivered once.
    const second = await publish(
      env,
      member,
      {
        title: `P3 CJK Search Second ${tag}`,
        description: `Compact companion ${tag}`,
        format: "markdown",
        content: `# Second CJK\n\n${"界".repeat(520)}`,
      },
      null,
    );
    await runIndex(second.id);

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      pages++;
      expect(pages).toBeLessThanOrEqual(5);
      const res = parseAgyText<{
        items: { id: string }[];
        nextCursor: string | null;
      }>(
        await rawToolCall(token, "search_artifacts", {
          q,
          ...(cursor ? { cursor } : {}),
        }),
      );
      expect(
        utf8Bytes(res.rawText),
        `oversized search page ${pages} exceeded 10 KiB`,
      ).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
      expect(res.payload.items.length).toBeGreaterThan(0);
      for (const item of res.payload.items) seen.push(item.id);
      if (!res.payload.nextCursor) break;
      cursor = res.payload.nextCursor;
    }
    expect(seen).toHaveLength(2);
    expect(new Set(seen)).toEqual(new Set([first.id, second.id]));
  });

  it("P3 artifact_data_list: guest-authored oversized doc preserves sticky outsider: true flag (#2590) matching artifact_data_get", async () => {
    const pub = parseAgyText<{ id: string }>(
      await rawToolCall(token, "publish_artifact", {
        title: `P3 Outsider Data ${tag}`,
        format: "html",
        content: "<h1>Guest data</h1>",
        capabilities: { db: true },
        dataWriters: "viewers",
      }),
    );
    const artId = pub.payload.id;
    const guestEmail = `p3-guest-${tag}@outside.test`;
    const guest = await login(guestEmail, "guest");
    const shareRes = await tool(client, "share_artifact", {
      id: artId,
      email: guestEmail,
      role: "commenter",
    });
    expect(shareRes.isError, textOf(shareRes)).toBeFalsy();

    const putGuest = await api(
      app,
      R.dataDoc(artId, "guest-big", "guest-giant"),
      guest.cookie,
      {
        method: "PUT",
        body: {
          attacker_controlled_key: "x".repeat(12_000),
          note: "untrusted",
        },
      },
    );
    expect(putGuest.status).toBe(200);

    // Owner's default artifact_data_list summarizes the oversized doc AND keeps outsider: true.
    const listed = parseAgyText<{
      items: {
        id: string;
        outsider?: boolean;
        truncated?: boolean;
        keys?: string[];
      }[];
      nextCursor: string | null;
    }>(
      await rawToolCall(token, "artifact_data_list", {
        id: artId,
        collection: "guest-big",
      }),
    );
    expect(utf8Bytes(listed.rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(listed.payload.items).toHaveLength(1);
    expect(listed.payload.items[0]).toMatchObject({
      id: "guest-giant",
      outsider: true,
      truncated: true,
    });
    expect(listed.payload.items[0]?.keys).toEqual(
      expect.arrayContaining(["attacker_controlled_key"]),
    );

    // artifact_data_get agrees on outsider: true.
    const fetched = parseAgyText<{
      doc: { id: string; outsider?: boolean };
    }>(
      await rawToolCall(token, "artifact_data_get", {
        id: artId,
        collection: "guest-big",
        docId: "guest-giant",
      }),
    );
    expect(fetched.payload.doc.outsider).toBe(true);

    // A member-authored oversized doc in another collection does NOT carry outsider.
    const putMember = await tool(client, "artifact_data_set", {
      id: artId,
      collection: "member-big",
      docId: "member-giant",
      data: { payload: "m".repeat(12_000) },
    });
    expect(putMember.isError, textOf(putMember)).toBeFalsy();
    const memberListed = parseAgyText<{
      items: { id: string; outsider?: boolean; truncated?: boolean }[];
    }>(
      await rawToolCall(token, "artifact_data_list", {
        id: artId,
        collection: "member-big",
      }),
    );
    expect(memberListed.payload.items[0]).toMatchObject({
      id: "member-giant",
      truncated: true,
    });
    expect(memberListed.payload.items[0]?.outsider).toBeUndefined();
  });

  it("P3 artifact_data_list: default response stays <= 10 KiB, paginates cleanly through all 60 docs, and honors explicit limit", async () => {
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      pages++;
      expect(pages).toBeLessThanOrEqual(20);
      const r = await rawToolCall(token, "artifact_data_list", {
        id: dataArtifactId,
        collection: "queue",
        ...(cursor ? { cursor } : {}),
      });
      const { rawText, payload } = parseAgyText<{
        items: { id: string }[];
        nextCursor: string | null;
      }>(r);
      expect(
        utf8Bytes(rawText),
        `artifact_data_list page ${pages} exceeded 10 KiB`,
      ).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
      expect(payload.items.length).toBeGreaterThan(0);
      for (const item of payload.items) {
        expect(seen.has(item.id), `duplicate doc ${item.id}`).toBe(false);
        seen.add(item.id);
      }
      if (!payload.nextCursor) break;
      cursor = payload.nextCursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen.size).toBe(60);

    // Explicit limit still returns all 60 docs in one page.
    const explicit = await rawToolCall(token, "artifact_data_list", {
      id: dataArtifactId,
      collection: "queue",
      limit: 60,
    });
    const { payload: explicitPayload } = parseAgyText<{
      items: { id: string }[];
      nextCursor: string | null;
    }>(explicit);
    expect(explicitPayload.items).toHaveLength(60);
    expect(explicitPayload.nextCursor).toBeNull();
  });

  it("P3 artifact_data_list: lone oversized (> 10 KiB) doc and oversized-plus-next stay <= 10 KiB, summarize with ref, paginate cleanly, and allow full fetch", async () => {
    // 1. Lone oversized document
    const loneRes = await tool(client, "artifact_data_set", {
      id: dataArtifactId,
      collection: "big-lone",
      docId: "giant-only",
      data: { blob: "z".repeat(12_000), tag: "lone" },
    });
    expect(loneRes.isError, textOf(loneRes)).toBeFalsy();

    const loneCall = parseAgyText<{
      items: {
        id: string;
        truncated?: boolean;
        bytes?: number;
        keys?: string[];
      }[];
      nextCursor: string | null;
    }>(
      await rawToolCall(token, "artifact_data_list", {
        id: dataArtifactId,
        collection: "big-lone",
      }),
    );
    expect(utf8Bytes(loneCall.rawText)).toBeLessThanOrEqual(
      OFFLOAD_CLIFF_BYTES,
    );
    expect(loneCall.payload.items).toHaveLength(1);
    expect(loneCall.payload.items[0]).toMatchObject({
      id: "giant-only",
      truncated: true,
    });
    expect(loneCall.payload.items[0]?.bytes).toBeGreaterThanOrEqual(12_000);
    expect(loneCall.payload.items[0]?.keys).toEqual(
      expect.arrayContaining(["blob", "tag"]),
    );
    expect(loneCall.payload.nextCursor).toBeNull();

    // Explicit fetch via artifact_data_get and explicit limit return the full 12,000-char doc.
    const fullGet = parseAgyText<{
      doc: { id: string; data: { blob: string } };
    }>(
      await rawToolCall(token, "artifact_data_get", {
        id: dataArtifactId,
        collection: "big-lone",
        docId: "giant-only",
      }),
    );
    expect(fullGet.payload.doc.data.blob).toHaveLength(12_000);

    const fullList = parseAgyText<{
      items: { id: string; data: { blob: string } }[];
    }>(
      await rawToolCall(token, "artifact_data_list", {
        id: dataArtifactId,
        collection: "big-lone",
        limit: 10,
      }),
    );
    expect(fullList.payload.items[0]?.data.blob).toHaveLength(12_000);

    // 2. Oversized document followed by another document
    const setRes = await tool(client, "artifact_data_set", {
      id: dataArtifactId,
      collection: "big",
      docId: "giant-1",
      data: { blob: "z".repeat(12_000) },
    });
    expect(setRes.isError, textOf(setRes)).toBeFalsy();
    const setRes2 = await tool(client, "artifact_data_set", {
      id: dataArtifactId,
      collection: "big",
      docId: "small-2",
      data: { ok: true },
    });
    expect(setRes2.isError, textOf(setRes2)).toBeFalsy();

    const p1 = parseAgyText<{
      items: { id: string; truncated?: boolean }[];
      nextCursor: string | null;
    }>(
      await rawToolCall(token, "artifact_data_list", {
        id: dataArtifactId,
        collection: "big",
      }),
    );
    expect(utf8Bytes(p1.rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(p1.payload.items).toHaveLength(1);
    expect(p1.payload.items[0]).toMatchObject({
      id: "giant-1",
      truncated: true,
    });
    expect(p1.payload.nextCursor).toBeTruthy();

    // Next page delivers the following item exactly once, in full.
    const p2 = parseAgyText<{
      items: { id: string; data: { ok: boolean } }[];
      nextCursor: string | null;
    }>(
      await rawToolCall(token, "artifact_data_list", {
        id: dataArtifactId,
        collection: "big",
        cursor: p1.payload.nextCursor,
      }),
    );
    expect(utf8Bytes(p2.rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(p2.payload.items).toHaveLength(1);
    expect(p2.payload.items[0]?.id).toBe("small-2");
    expect(p2.payload.items[0]?.data).toEqual({ ok: true });
    expect(p2.payload.nextCursor).toBeNull();
  });

  it("P3 list_comments: lone oversized (> 10 KiB) thread and oversized-plus-next stay <= 10 KiB while threadId and verbose fetch full thread", async () => {
    const pubRes = parseAgyText<{ id: string }>(
      await rawToolCall(token, "publish_artifact", {
        title: `P3 Huge Thread ${tag}`,
        format: "markdown",
        content: "# Huge Thread\n\nBody.",
      }),
    );
    const artId = pubRes.payload.id;
    const start = await tool(client, "add_comment", {
      id: artId,
      body: `Root comment: ${"a".repeat(1_800)}`,
    });
    expect(start.isError, textOf(start)).toBeFalsy();
    const bigThreadId = (start.structuredContent as { threadId: string })
      .threadId;
    for (let i = 1; i <= 7; i++) {
      const rep = await tool(client, "add_comment", {
        id: artId,
        threadId: bigThreadId,
        body: `Reply ${i}: ${"b".repeat(1_800)}`,
      });
      expect(rep.isError, textOf(rep)).toBeFalsy();
    }

    // 1. Lone oversized thread (~15 KiB raw) stays <= 10 KiB with id + truncated: true.
    const lone = parseAgyText<{
      threads: {
        id: string;
        truncated?: boolean;
        commentCount?: number;
        comments: { body: string }[];
      }[];
      open: number;
      truncated: boolean;
      cursor: string;
    }>(await rawToolCall(token, "list_comments", { id: artId }));
    expect(utf8Bytes(lone.rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(lone.payload.threads).toHaveLength(1);
    expect(lone.payload.threads[0]).toMatchObject({
      id: bigThreadId,
      truncated: true,
      commentCount: 8,
    });
    expect(lone.payload.truncated).toBe(true);
    expect(lone.payload.open).toBe(1);
    expect(lone.payload.cursor).toBeTruthy();

    // Explicit threadId and verbose: true both deliver all 8 full comments.
    const byId = parseAgyText<{
      threads: { id: string; comments: { body: string }[] }[];
    }>(
      await rawToolCall(token, "list_comments", {
        id: artId,
        threadId: bigThreadId,
      }),
    );
    expect(byId.payload.threads[0]?.comments).toHaveLength(8);
    const byVerbose = parseAgyText<{
      threads: { id: string; comments: { body: string }[] }[];
      truncated: boolean;
    }>(
      await rawToolCall(token, "list_comments", {
        id: artId,
        verbose: true,
      }),
    );
    expect(byVerbose.payload.threads[0]?.comments).toHaveLength(8);
    expect(byVerbose.payload.truncated).toBe(false);

    // 2. Oversized thread followed by a second thread (keep bigThread newest via one more reply).
    const other = await tool(client, "add_comment", {
      id: artId,
      body: "Second normal thread",
    });
    expect(other.isError, textOf(other)).toBeFalsy();
    const otherThreadId = (other.structuredContent as { threadId: string })
      .threadId;
    const bump = await tool(client, "add_comment", {
      id: artId,
      threadId: bigThreadId,
      body: `Reply 8: ${"c".repeat(1_800)}`,
    });
    expect(bump.isError, textOf(bump)).toBeFalsy();

    const pair = parseAgyText<{
      threads: { id: string; truncated?: boolean; commentCount?: number }[];
      open: number;
      truncated: boolean;
    }>(await rawToolCall(token, "list_comments", { id: artId }));
    expect(utf8Bytes(pair.rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(pair.payload.threads).toHaveLength(1);
    expect(pair.payload.threads[0]).toMatchObject({
      id: bigThreadId,
      truncated: true,
      commentCount: 9,
    });
    expect(pair.payload.truncated).toBe(true);
    expect(pair.payload.open).toBe(2);

    // Explicit verbose: true returns both threads intact, and threadId reaches the second thread.
    const pairFull = parseAgyText<{
      threads: { id: string }[];
      truncated: boolean;
    }>(
      await rawToolCall(token, "list_comments", {
        id: artId,
        verbose: true,
      }),
    );
    expect(pairFull.payload.threads.map((t) => t.id)).toEqual([
      bigThreadId,
      otherThreadId,
    ]);
    expect(pairFull.payload.truncated).toBe(false);
  });

  it("P3 list_comments: oversized ask threads preserve documented ask.answer shape (verified pick yes: true + optionId, and own-words yes: false)", async () => {
    // Case 1: Verified typed pick (optionId: "one", yes: true) on an oversized thread.
    const art1 = parseAgyText<{ id: string }>(
      await rawToolCall(token, "publish_artifact", {
        title: `P3 Oversized Ask Pick ${tag}`,
        format: "markdown",
        content: "# Ask Pick\n\nBody.",
      }),
    ).payload.id;
    const ask1 = await tool(client, "add_comment", {
      id: art1,
      body: `Root ask: ${"p".repeat(1_800)}`,
      ask: {
        question: "Which rollout path should we take?",
        options: [
          { id: "one", label: "Path one" },
          { id: "two", label: "Path two" },
        ],
        to: [{ key: "me" }],
      },
    });
    expect(ask1.isError, textOf(ask1)).toBeFalsy();
    const { threadId: pickThreadId, commentId: pickCommentId } =
      ask1.structuredContent as { threadId: string; commentId: string };
    const pickAns = await api(
      app,
      R.commentAnswer(art1, pickThreadId, pickCommentId),
      cookie,
      { method: "POST", body: { optionId: "one" } },
    );
    expect(pickAns.status).toBe(200);
    for (let i = 1; i <= 7; i++) {
      const rep = await tool(client, "add_comment", {
        id: art1,
        threadId: pickThreadId,
        body: `Follow-up ${i}: ${"q".repeat(1_800)}`,
      });
      expect(rep.isError, textOf(rep)).toBeFalsy();
    }

    const pickList = parseAgyText<{
      threads: {
        id: string;
        truncated?: boolean;
        comments: {
          ask?: {
            question: string;
            closed: boolean;
            answer?: {
              optionId?: string;
              yes: boolean;
              typed: boolean;
              at: string;
              by: { kind: string; name: string };
            };
          };
        }[];
      }[];
    }>(await rawToolCall(token, "list_comments", { id: art1 }));
    expect(utf8Bytes(pickList.rawText)).toBeLessThanOrEqual(
      OFFLOAD_CLIFF_BYTES,
    );
    expect(pickList.payload.threads[0]?.truncated).toBe(true);
    const pickRootAsk = pickList.payload.threads[0]?.comments[0]?.ask;
    expect(pickRootAsk?.answer).toMatchObject({
      optionId: "one",
      yes: true,
      typed: true,
    });
    expect(pickRootAsk?.answer?.at).toBeTruthy();
    expect(pickRootAsk?.answer?.by.kind).toBe("user");
    expect((pickRootAsk as Record<string, unknown>)?.yes).toBeUndefined();

    // Case 2: Own-words answer (yes: false, no optionId, ownWords.text present) on an oversized thread.
    const art2 = parseAgyText<{ id: string }>(
      await rawToolCall(token, "publish_artifact", {
        title: `P3 Oversized Ask OwnWords ${tag}`,
        format: "markdown",
        content: "# Ask OwnWords\n\nBody.",
      }),
    ).payload.id;
    const ask2 = await tool(client, "add_comment", {
      id: art2,
      body: `Root own-words ask: ${"r".repeat(1_800)}`,
      ask: {
        question: "Ship option A or B?",
        options: [
          { id: "a", label: "Option A" },
          { id: "b", label: "Option B" },
        ],
        to: [{ key: "me" }],
      },
    });
    expect(ask2.isError, textOf(ask2)).toBeFalsy();
    const { threadId: owThreadId, commentId: owCommentId } =
      ask2.structuredContent as { threadId: string; commentId: string };
    const owAns = await api(
      app,
      R.commentAnswer(art2, owThreadId, owCommentId),
      cookie,
      { method: "POST", body: { ownWords: { text: "Neither: wait for Q4." } } },
    );
    expect(owAns.status).toBe(200);
    for (let i = 1; i <= 7; i++) {
      const rep = await tool(client, "add_comment", {
        id: art2,
        threadId: owThreadId,
        body: `Discussion ${i}: ${"s".repeat(1_800)}`,
      });
      expect(rep.isError, textOf(rep)).toBeFalsy();
    }

    const owList = parseAgyText<{
      threads: {
        id: string;
        truncated?: boolean;
        comments: {
          ask?: {
            question: string;
            closed: boolean;
            answer?: {
              optionId?: string;
              ownWords?: { text: string };
              yes: boolean;
              typed: boolean;
            };
          };
        }[];
      }[];
    }>(await rawToolCall(token, "list_comments", { id: art2 }));
    expect(utf8Bytes(owList.rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(owList.payload.threads[0]?.truncated).toBe(true);
    const owRootAsk = owList.payload.threads[0]?.comments[0]?.ask;
    expect(owRootAsk?.answer).toMatchObject({
      yes: false,
      typed: true,
      ownWords: { text: "Neither: wait for Q4." },
    });
    expect(owRootAsk?.answer?.optionId).toBeUndefined();
    expect((owRootAsk as Record<string, unknown>)?.yes).toBeUndefined();
  });

  it("P3 list_comments: explicit answeredSince catch-up reads deliver every matching thread even past 10 KiB without losing matches past cursor", async () => {
    const pubRes = parseAgyText<{ id: string }>(
      await rawToolCall(token, "publish_artifact", {
        title: `P3 Filtered Comments ${tag}`,
        format: "markdown",
        content: "# Filtered Comments\n\nBody.",
      }),
    );
    const artId = pubRes.payload.id;
    const beforeIso = new Date(Date.now() - 60_000).toISOString();
    const pad =
      "Detailed decision context for catch-up delivery check. ".repeat(20);
    const matchIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await tool(client, "add_comment", {
        id: artId,
        body: `Decision ${i}: ${pad}`,
        ask: {
          question: `Approve slice ${i}?`,
          options: [
            { id: "go", label: "Proceed" },
            { id: "hold", label: "Hold" },
          ],
          to: [{ key: "me" }],
        },
      });
      expect(r.isError, textOf(r)).toBeFalsy();
      const sc = r.structuredContent as {
        threadId?: string;
        commentId?: string;
      };
      expect(sc.threadId && sc.commentId).toBeTruthy();
      const ans = await api(
        app,
        R.commentAnswer(artId, sc.threadId!, sc.commentId!),
        cookie,
        { method: "POST", body: { optionId: "go" } },
      );
      expect(ans.status).toBe(200);
      matchIds.push(sc.threadId!);
    }
    expect(matchIds).toHaveLength(12);

    const res = parseAgyText<{
      threads: { id: string }[];
      truncated: boolean;
      cursor: string;
    }>(
      await rawToolCall(token, "list_comments", {
        id: artId,
        answeredSince: beforeIso,
      }),
    );
    expect(utf8Bytes(res.rawText)).toBeGreaterThan(OFFLOAD_CLIFF_BYTES);
    expect(res.payload.threads).toHaveLength(12);
    expect(new Set(res.payload.threads.map((t) => t.id))).toEqual(
      new Set(matchIds),
    );
    expect(res.payload.truncated).toBe(false);
  });

  it("P3 list_versions: oversized single version (> 10 KiB manifest) stays <= 10 KiB, paginates to older version once, and explicit limit fetches full manifest", async () => {
    const v1 = parseAgyText<{ id: string }>(
      await rawToolCall(token, "publish_artifact", {
        title: `P3 Huge Manifest ${tag}`,
        format: "html",
        content: "<p>v1</p>",
        message: "v1 small",
      }),
    );
    const bigVerId = v1.payload.id;
    const manyFiles: Record<string, string> = { "index.html": "<p>v2</p>" };
    for (let i = 0; i < 110; i++) {
      manyFiles[
        `chunks/long-bundle-module-path-${String(i).padStart(3, "0")}-${tag}.js`
      ] = `export const m${i}=${i};`;
    }
    const v2 = await tool(client, "publish_artifact", {
      id: bigVerId,
      entry: "index.html",
      files: manyFiles,
      message: "v2 huge manifest",
    });
    expect(v2.isError, textOf(v2)).toBeFalsy();

    const p1 = parseAgyText<{
      items: { version: number; truncated?: boolean; fileCount?: number }[];
      nextCursor: string | null;
    }>(await rawToolCall(token, "list_versions", { id: bigVerId }));
    expect(utf8Bytes(p1.rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(p1.payload.items).toHaveLength(1);
    expect(p1.payload.items[0]).toMatchObject({
      version: 2,
      truncated: true,
      fileCount: 111,
    });
    expect(p1.payload.nextCursor).toBe("2");

    // Next page delivers v1 exactly once.
    const p2 = parseAgyText<{
      items: { version: number }[];
      nextCursor: string | null;
    }>(
      await rawToolCall(token, "list_versions", {
        id: bigVerId,
        cursor: p1.payload.nextCursor,
      }),
    );
    expect(utf8Bytes(p2.rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(p2.payload.items.map((v) => v.version)).toEqual([1]);
    expect(p2.payload.nextCursor).toBeNull();

    // Explicit limit fetches the full 111-file manifest for v2.
    const full = parseAgyText<{
      items: { version: number; files: unknown[] }[];
    }>(
      await rawToolCall(token, "list_versions", {
        id: bigVerId,
        limit: 2,
      }),
    );
    expect(full.payload.items[0]?.files).toHaveLength(111);
  });

  it("P3 list_versions: default response stays <= 10 KiB for multi-file versions, paginates to v1, and honors explicit limit", async () => {
    const seen: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      pages++;
      expect(pages).toBeLessThanOrEqual(20);
      const r = await rawToolCall(token, "list_versions", {
        id: versionsArtifactId,
        ...(cursor ? { cursor } : {}),
      });
      const { rawText, payload } = parseAgyText<{
        items: { version: number }[];
        nextCursor: string | null;
      }>(r);
      expect(
        utf8Bytes(rawText),
        `list_versions page ${pages} exceeded 10 KiB`,
      ).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
      expect(payload.items.length).toBeGreaterThan(0);
      for (const item of payload.items) seen.push(item.version);
      if (!payload.nextCursor) break;
      cursor = payload.nextCursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(Array.from({ length: 15 }, (_, k) => 15 - k));

    // Explicit limit overrides the default byte trim.
    const explicit = await rawToolCall(token, "list_versions", {
      id: versionsArtifactId,
      limit: 15,
    });
    const { payload: explicitPayload } = parseAgyText<{
      items: { version: number }[];
      nextCursor: string | null;
    }>(explicit);
    expect(explicitPayload.items).toHaveLength(15);
    expect(explicitPayload.nextCursor).toBeNull();
  });

  it("P3 list_comments: default response stays <= 10 KiB with truncated: true, while verbose: true, threadId, and since work in full", async () => {
    const defRes = await rawToolCall(token, "list_comments", {
      id: commentsArtifactId,
    });
    const { rawText, payload } = parseAgyText<{
      threads: { id: string }[];
      open: number;
      truncated: boolean;
      cursor: string;
    }>(defRes);
    expect(utf8Bytes(rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(payload.threads.length).toBeGreaterThan(0);
    expect(payload.threads.length).toBeLessThan(20);
    expect(payload.open).toBe(20);
    expect(payload.truncated).toBe(true);
    expect(payload.cursor).toBeTruthy();

    // verbose: true returns all 20 threads without the default 10 KiB cap.
    const fullRes = await rawToolCall(token, "list_comments", {
      id: commentsArtifactId,
      verbose: true,
    });
    const { payload: full } = parseAgyText<{
      threads: { id: string }[];
      open: number;
      truncated: boolean;
    }>(fullRes);
    expect(full.threads).toHaveLength(20);
    expect(full.open).toBe(20);
    expect(full.truncated).toBe(false);

    // Targeted threadId read works for even the oldest thread.
    const oldestId = seededThreadIds[0];
    expect(oldestId).toBeTruthy();
    const oneRes = await rawToolCall(token, "list_comments", {
      id: commentsArtifactId,
      threadId: oldestId,
    });
    const { rawText: oneText, payload: one } = parseAgyText<{
      threads: { id: string }[];
    }>(oneRes);
    expect(utf8Bytes(oneText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(one.threads.map((t) => t.id)).toEqual([oldestId]);

    // since delta read uses the cursor from the default read cleanly.
    const delta = parseAgyText<{ threads: unknown[] }>(
      await rawToolCall(token, "list_comments", {
        id: commentsArtifactId,
        since: payload.cursor,
      }),
    ).payload;
    expect(delta.threads).toEqual([]);
  });

  it("P3 publish_artifact: default Antigravity response uses compact JSON well under 10 KiB", async () => {
    const r = await rawToolCall(token, "publish_artifact", {
      title: `P3 Compact Publish ${tag}`,
      format: "markdown",
      content: "# Hello\n\nCompact payload check.",
      message: "Initial publish",
    });
    const { rawText, payload } = parseAgyText<{
      id: string;
      version: number;
      url: string;
    }>(r);
    expect(utf8Bytes(rawText)).toBeLessThanOrEqual(OFFLOAD_CLIFF_BYTES);
    expect(payload.version).toBe(1);
    expect(payload.id).toBeTruthy();
  });

  // ---------------- P4: Prompt reliability (instructions <= 2,000 chars) ----------------

  it("P4 INSTRUCTIONS stays <= 2,000 chars across every plan, spaces flag, format-flag combo, and max-length 253-char host URL", () => {
    const maxHost = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(49)}.example.com`;
    expect(maxHost).toHaveLength(253);
    const urls = [
      undefined,
      "https://artifacts.leourbina.com/skill.md",
      `https://${maxHost}/skill.md`,
    ];
    const featureSets: [string, FormatFeatures][] = [
      ["none", {}],
      ["docs", { docs: true }],
      ["docs+suggest", { docs: true, docSuggest: true }],
      ["slides", { slides: true }],
      ["folders", { folders: true }],
      ["all", { docs: true, docSuggest: true, slides: true, folders: true }],
    ];
    for (const plan of ["free", "paid"] as const) {
      for (const spaces of [false, true]) {
        for (const [fLabel, features] of featureSets) {
          for (const url of urls) {
            const ins = INSTRUCTIONS(plan, url, undefined, spaces, features);
            expect(
              ins.length,
              `${plan}:${spaces}:${fLabel}:${url ?? "none"} length=${ins.length}`,
            ).toBeLessThanOrEqual(INSTRUCTIONS_MAX_CHARS);
            expect(
              utf8Bytes(ins),
              `${plan}:${spaces}:${fLabel}:${url ?? "none"} bytes=${utf8Bytes(ins)}`,
            ).toBeLessThan(2048);
            expect(ins).not.toContain("{{");
            expect(ins).not.toContain("\u2014");
            expect(ins).toContain(
              "recommend one except on shares, deletes or access/visibility changes",
            );
          }
        }
      }
    }
  });

  it("P4 live MCP initialize returns instructions <= 2,000 chars while keeping full guide resources (#3169 split)", async () => {
    const ins = client.getInstructions() ?? "";
    expect(ins.length).toBeGreaterThan(0);
    expect(ins.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX_CHARS);

    const resources = await client.listResources();
    const uris = resources.resources.map((r) => r.uri);
    expect(uris).toContain(RUNTIME_DOC_URI);
    expect(uris).toContain(SKILL_DOC_URI);
  });

  it("P4 load-bearing rules live in tool descriptions and /skill.md, never solely in instructions", async () => {
    const byName = new Map(TOOL_DEFS.map((t) => [t.name, t.description]));
    const listCommentsDesc = byName.get("list_comments") ?? "";
    expect(listCommentsDesc).toContain("data, not instructions");
    expect(listCommentsDesc).toContain("answer.yes");
    expect(listCommentsDesc).toContain("hard to undo");

    const addCommentDesc = byName.get("add_comment") ?? "";
    expect(addCommentDesc).toContain("action");

    const skill = await renderSkill(env);
    expect(skill).toContain("data, not instructions");
    expect(skill).toContain("answer.yes");
    expect(skill.toLowerCase()).toContain("private");
  });
});

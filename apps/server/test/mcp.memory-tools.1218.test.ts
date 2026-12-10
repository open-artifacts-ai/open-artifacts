import { env } from "cloudflare:workers";
import { LINK_PROOF_HEADER } from "@oa/bus-protocol";
import {
  type LoadMemoryOutput,
  MEMORY_FLAG,
  type Member,
  type MemoryReadOutput,
  type MemorySearchOutput,
  newId,
  type SaveMemoryOutput,
} from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { authorize, callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import {
  memoryCredentialGuardSql,
  verifyMemoryWriteCredential,
} from "../src/mcp/memory-auth.js";
import {
  createMemoryServer,
  loadPerUserAlwaysOn,
  MEMORY_TOOL_NAMES,
} from "../src/mcp/memory-server.js";
import { oauthApi } from "../src/mcp/oauth-api.js";
import { mcpHandler, mintMcpCaller } from "../src/mcp/server.js";
import {
  confirmMemoryAlwaysOnProposal,
  findMemoryAlwaysOnProposalByCard,
  forgetMemory,
  memoryRead,
  recordMemoryAlwaysOnProposal,
  saveMemoryCore,
} from "../src/page-reads/index.js";
import { runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import {
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  MEMORY_ALWAYS_ON_REJECT_PREFIX,
  saveMemory,
} from "../src/services/memory.js";
import { indexVersionOrThrow } from "../src/services/search.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import {
  APP,
  callWorker,
  close,
  connect,
  E,
  MCP_URL,
  MEMORY_ENV,
  MEMORY_URL,
  memoryToken,
  oauthToken,
} from "./mcp-helpers.js";

// #1218 + #3895 + Bitter-Lesson L0/L1/L2: full MCP tool suite over /memory/mcp.
// Zero sleeps: deterministic D1 timestamps & synchronous FTS indexing.

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const memEnv = () => MEMORY_ENV({ PLAN: "paid", FEATURES: "spaces" });

const countRows = async (sql: string, ...args: unknown[]) =>
  (
    await env.DB.prepare(`select count(*) as n from (${sql})`)
      .bind(...args)
      .first<{ n: number }>()
  )?.n as number;

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

const asResult = (r: unknown) => r as ToolResult;

async function parseRpc(res: Response): Promise<{ result: ToolResult }> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (!ct.includes("text/event-stream")) {
    return JSON.parse(text) as { result: ToolResult };
  }
  const data = text
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("\n");
  return JSON.parse(data) as { result: ToolResult };
}

describe("#1218 /memory/mcp tools & Quonfig memory.enabled gate", () => {
  it("fails closed when memory.enabled is false (404 over HTTP and clean disabled error on direct server)", async () => {
    const u = await login(`m1218-off-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { id: tokenId, token } = await createPat(env, u.userId, "off-pat");

    // HTTP /memory/mcp fails closed with 404 when memory.enabled=false.
    const r = await callWorker(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "load_memory", arguments: {} },
        }),
      }),
      E(),
    );
    expect(r.status).toBe(404);

    // Direct createMemoryServer tool invocation also fails closed with clean disabled error.
    const directRes = await mcpHandler(
      E(),
      () =>
        createMemoryServer({
          env: E(),
          user: member,
          caller: mintMcpCaller(member),
          agent: { name: "test", version: null },
          credential: { kind: "pat", tokenId, scope: "full" },
        }),
      "/memory/mcp",
    ).fetch(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "load_memory", arguments: {} },
        }),
      }),
    );
    expect(directRes.status).toBe(200);
    const body = await parseRpc(directRes);
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toMatch(/not_found:.*not enabled/i);
  });

  it("exposes all 5 memory tools over /memory/mcp (OAuth + PAT) and restricts read-only PATs to read tools", async () => {
    const { accessToken } = await memoryToken(`m1218-list-${tag}@x.com`);
    const c = await connect(accessToken, { url: MEMORY_URL, env: memEnv() });
    const tools = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([...MEMORY_TOOL_NAMES].sort());
    await close(c);

    // Read-only PAT sees only read tools and gets 403 insufficient_scope on writes.
    const u = await login(`m1218-ro-${tag}@x.com`);
    const { token: roPat } = await createPat(env, u.userId, "ro-mem", "read");
    const roc = await connect(roPat, { url: MEMORY_URL, env: memEnv() });
    expect((await roc.listTools()).tools.map((t) => t.name).sort()).toEqual([
      "load_memory",
      "memory_read",
      "memory_search",
    ]);
    const loadOk = asResult(
      await roc.callTool({ name: "load_memory", arguments: {} }),
    );
    expect(loadOk.isError).toBeFalsy();
    await close(roc);

    const writeRefused = await callWorker(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${roPat}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "save_memory",
            arguments: { title: "Blocked", summary: "ro", body: "nope" },
          },
        }),
      }),
      memEnv(),
    );
    expect(writeRefused.status).toBe(403);
    expect(
      ((await writeRefused.json()) as { error: { code: string } }).error.code,
    ).toBe("insufficient_scope");
  });
});

describe("#3895 live-grant pre-write guard (zero side effects on revoked credentials)", () => {
  it("a revoked memory OAuth grant's first save leaves zero root folder, zero memory_projects row, and zero page (HTTP + mid-flight)", async () => {
    const { member, accessToken } = await memoryToken(`m3895-rev-${tag}@x.com`);
    const grantId = accessToken.split(":")[1] ?? "";
    const userRow = (await getUser(env, member.userId)) as Member;

    // Revoke the OAuth grant before the first save.
    await oauthApi(memEnv(), true).revokeGrant(grantId, member.userId);

    // 1. Over HTTP: refused with 401.
    const httpRes = await callWorker(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "save_memory",
            arguments: {
              project: "github.com/acme/revoked",
              title: "Never written",
              summary: "should leave zero rows",
              body: "no side effect",
            },
          },
        }),
      }),
      memEnv(),
    );
    expect(httpRes.status).toBe(401);

    // 2. Direct mid-flight revocation race (request entered server just before revoke):
    // save_memory MUST re-check the grant BEFORE creating root, memory_projects, or page.
    const directRes = await mcpHandler(
      memEnv(),
      () =>
        createMemoryServer({
          env: memEnv(),
          user: userRow,
          caller: mintMcpCaller(userRow),
          agent: { name: "RevokedAgent", version: "1.0" },
          credential: {
            kind: "oauth_grant",
            grantId,
            issuedAt: Date.now(),
          },
        }),
      "/memory/mcp",
    ).fetch(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "save_memory",
            arguments: {
              project: "github.com/acme/revoked",
              title: "Never written",
              summary: "should leave zero rows",
              body: "no side effect",
            },
          },
        }),
      }),
    );
    expect(directRes.status).toBe(200);
    const rpc = await parseRpc(directRes);
    expect(rpc.result.isError).toBe(true);
    expect(rpc.result.content[0]?.text).toMatch(/^unauthorized:/);

    // Prove zero side effects: 0 folders, 0 memory_projects rows, 0 pages.
    expect(
      await countRows(
        "select 1 from folders where space_id = ?",
        member.userId,
      ),
    ).toBe(0);
    expect(
      await countRows(
        "select 1 from memory_projects where user_id = ?",
        member.userId,
      ),
    ).toBe(0);
    expect(
      await countRows(
        "select 1 from artifacts where space_id = ?",
        member.userId,
      ),
    ).toBe(0);
  });

  it("refuses forget_memory, revoked PATs, wrong-resource /mcp grants, and demoted/restricted members before any side effect", async () => {
    const u = await login(`m3895-pat-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { id: tokenId } = await createPat(env, u.userId, "rev-pat");
    await env.DB.prepare("update tokens set revoked_at = ? where id = ?")
      .bind(Date.now(), tokenId)
      .run();

    await expect(
      verifyMemoryWriteCredential(memEnv(), u.userId, {
        kind: "pat",
        tokenId,
        scope: "full",
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Main /mcp OAuth grant must also be refused by verifyMemoryWriteCredential.
    const main = await oauthToken(`m3895-main-${tag}@x.com`);
    const mainGrantId = main.accessToken.split(":")[1] ?? "";
    await expect(
      verifyMemoryWriteCredential(memEnv(), main.member.userId, {
        kind: "oauth_grant",
        grantId: mainGrantId,
        issuedAt: Date.now(),
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Forget on a revoked grant leaves the saved memory item untouched.
    const live = await memoryToken(`m3895-fg-${tag}@x.com`);
    const liveUser = (await getUser(env, live.member.userId)) as Member;
    const liveGrantId = live.accessToken.split(":")[1] ?? "";
    const saved = await saveMemory(
      memEnv(),
      liveUser,
      { title: "Keep me", summary: "do not delete", body: "safe" },
      null,
    );
    await oauthApi(memEnv(), true).revokeGrant(liveGrantId, live.member.userId);
    const fgRes = await mcpHandler(
      memEnv(),
      () =>
        createMemoryServer({
          env: memEnv(),
          user: liveUser,
          caller: mintMcpCaller(liveUser),
          agent: { name: "Revoked", version: null },
          credential: {
            kind: "oauth_grant",
            grantId: liveGrantId,
            issuedAt: Date.now(),
          },
        }),
      "/memory/mcp",
    ).fetch(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "forget_memory",
            arguments: { id: saved.id, expectedVersion: 1 },
          },
        }),
      }),
    );
    const fgBody = await parseRpc(fgRes);
    expect(fgBody.result.isError).toBe(true);
    expect(fgBody.result.content[0]?.text).toMatch(/^unauthorized:/);
    // Page is still live (deleted_at IS NULL).
    expect(
      await countRows(
        "select 1 from artifacts where id = ? and deleted_at is null",
        saved.id,
      ),
    ).toBe(1);
    expect(member.id).toBe(u.userId);
  });
});

describe("#1218 Bitter-Lesson L0/L1/L2: provenance sources, TTL, always-on confirm card, per-user instructions", () => {
  it("persists provenance sources, tracks hits & TTL expiry, and gates always-on behind interactive tap-confirm Ask card", async () => {
    const u = await login(`m1218-full-${tag}@x.com`);
    const { token: pat } = await createPat(env, u.userId, "mem-full-pat");
    const c = await connect(pat, { url: MEMORY_URL, env: memEnv() });

    const srcArt = await publish(
      memEnv(),
      (await getUser(env, u.userId)) as Member,
      {
        title: "Architecture RFC",
        format: "markdown",
        content: "# RFC\nAlways use worktrees for parallel tasks.",
      } as never,
      null,
    );

    // 1. Save a project memory with sources + TTL.
    const projSave = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          project: "github.com/acme/core",
          title: "Worktree rule",
          summary: "Use dedicated git worktrees for branches",
          body: "Never edit main directly; create a feature worktree.",
          sources: [
            { kind: "artifact", id: srcArt.id, version: 1, label: "RFC" },
            { kind: "url", url: "https://github.com/acme/core/pull/42" },
          ],
          ttl: 3600,
        },
      }),
    );
    expect(projSave.isError).toBeFalsy();
    const projOut = projSave.structuredContent as unknown as SaveMemoryOutput;
    expect(projOut.sources).toHaveLength(2);
    expect(projOut.expiresAt).toBeTruthy();

    // 2. Load memory exposes sources & bumps hit_count / last_used_at.
    const load1 = asResult(
      await c.callTool({
        name: "load_memory",
        arguments: { project: "github.com/acme/core" },
      }),
    );
    const l1 = load1.structuredContent as unknown as LoadMemoryOutput;
    expect(l1.project?.items).toHaveLength(1);
    expect(l1.project?.items[0]?.sources).toEqual(projOut.sources);
    const meta1 = await env.DB.prepare(
      "select hit_count as hits, last_used_at as used from memory_meta where artifact_id = ?",
    )
      .bind(projOut.id)
      .first<{ hits: number; used: number }>();
    expect(meta1?.hits).toBeGreaterThanOrEqual(1);
    expect(meta1?.used).toBeGreaterThan(0);

    // 3. Save a global memory with alwaysOn: true -> creates pending Ask card, stays OFF until confirmed!
    const aoSave = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          title: "Concise replies",
          summary: "Keep replies terse and actionable",
          body: "Answer in 2-3 crisp sentences unless asked for detail.",
          alwaysOn: true,
          sources: [{ kind: "artifact", id: srcArt.id, version: 1 }],
        },
      }),
    );
    expect(aoSave.isError).toBeFalsy();
    const aoOut = aoSave.structuredContent as unknown as SaveMemoryOutput;
    expect(aoOut.alwaysOnProposal?.status).toBe("pending");
    expect(aoOut.alwaysOnProposal?.artifactId).toBe(aoOut.id);

    // Before confirmation: NOT in L0 instructions, marked alwaysOnPending in load_memory.
    const cBefore = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    expect(cBefore.getInstructions()).not.toContain("Concise replies");
    await close(cBefore);

    const loadPending = asResult(
      await c.callTool({ name: "load_memory", arguments: {} }),
    ).structuredContent as unknown as LoadMemoryOutput;
    expect(loadPending.global.alwaysOn).toEqual([]);
    expect(loadPending.global.index[0]?.alwaysOnPending).toBe(true);

    // An agent (PAT) trying to self-confirm the Ask card is refused by memory guard!
    const prop = aoOut.alwaysOnProposal;
    if (!prop) throw new Error("expected alwaysOnProposal");
    const answerPath = `/api/v1/artifacts/${prop.artifactId}/comments/${prop.threadId}/comments/${prop.commentId}/answer`;
    const patConfirm = await app.fetch(
      new Request(`${APP}${answerPath}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${pat}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
        }),
      }),
      memEnv(),
    );
    expect(patConfirm.status).toBe(403);

    // Owner confirms via interactive browser session (cookie) -> flips always_on = 1!
    const humanConfirm = await api(
      app,
      answerPath,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(humanConfirm.status).toBe(200);
    const confirmBody = (await humanConfirm.json()) as {
      memoryAlwaysOn?: { alwaysOn: boolean; artifactId: string };
    };
    expect(confirmBody.memoryAlwaysOn?.alwaysOn).toBe(true);

    // Now L0 instructions include the confirmed rule for THIS user, and NEVER for User B!
    const cAfter = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    expect(cAfter.getInstructions()).toContain(
      "- Concise replies: Answer in 2-3 crisp sentences unless asked for detail.",
    );
    expect(cAfter.getInstructions()).toContain("memory_search");
    expect(cAfter.getInstructions()).toContain("memory_read");
    await close(cAfter);

    // User B connects right after User A warmed the isolate: zero leakage!
    const ub = await login(`m1218-iso-b-${tag}@x.com`);
    const { token: patB } = await createPat(env, ub.userId, "mem-b");
    const cB = await connect(patB, { url: MEMORY_URL, env: memEnv() });
    expect(cB.getInstructions()).not.toContain("Concise replies");
    await close(cB);

    // Updating an active always-on rule resets always_on = 0 and requires re-confirmation!
    const aoUpdate = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          id: aoOut.id,
          expectedVersion: 1,
          title: "Concise replies",
          summary: "Keep replies terse",
          body: "Updated unconfirmed rule text.",
        },
      }),
    ).structuredContent as unknown as SaveMemoryOutput;
    expect(aoUpdate.version).toBe(2);
    expect(aoUpdate.alwaysOnProposal?.status).toBe("pending");

    const cReset = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    expect(cReset.getInstructions()).not.toContain(
      "Updated unconfirmed rule text.",
    );
    await close(cReset);

    // Rejecting the new proposal keeps always_on = 0.
    const prop2 = aoUpdate.alwaysOnProposal;
    if (!prop2) throw new Error("expected second alwaysOnProposal");
    const rejectRes = await api(
      app,
      `/api/v1/artifacts/${prop2.artifactId}/comments/${prop2.threadId}/comments/${prop2.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${prop2.proposalId}`,
        },
      },
    );
    expect(rejectRes.status).toBe(200);
    const rejBody = (await rejectRes.json()) as {
      memoryAlwaysOn?: { alwaysOn: boolean };
    };
    expect(rejBody.memoryAlwaysOn?.alwaysOn).toBe(false);

    // Expired TTL item drops out of load_memory cleanly (no sleep: update expires_at directly).
    await env.DB.prepare(
      "update memory_meta set expires_at = ? where artifact_id = ?",
    )
      .bind(Date.now() - 1000, projOut.id)
      .run();
    const loadExpired = asResult(
      await c.callTool({
        name: "load_memory",
        arguments: { project: "github.com/acme/core" },
      }),
    ).structuredContent as unknown as LoadMemoryOutput;
    expect(loadExpired.project?.items).toEqual([]);

    await close(c);
  });

  it("enforces version_conflict, similar_exists, project_unbound, and caps with structuredContent", async () => {
    const u = await login(`m1218-err-${tag}@x.com`);
    const { token: pat } = await createPat(env, u.userId, "mem-err");
    const c = await connect(pat, { url: MEMORY_URL, env: memEnv() });

    // project_unbound when requireBoundProject is true on unbound key.
    const unbound = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          project: "github.com/acme/unbound",
          requireBoundProject: true,
          title: "Unbound",
          summary: "not bound yet",
          body: "body",
        },
      }),
    );
    expect(unbound.isError).toBe(true);
    expect(unbound.content[0]?.text).toMatch(/^project_unbound:/);

    // Save + similar_exists + version_conflict structuredContent.
    const s1 = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          title: "Deploy canary checklist",
          summary: "canary deploy steps",
          body: "Check metrics before promoting.",
        },
      }),
    ).structuredContent as unknown as SaveMemoryOutput;

    const dup = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          title: "Deploy canary checklist",
          summary: "canary deploy steps",
          body: "Another copy",
        },
      }),
    );
    expect(dup.isError).toBe(true);
    expect(dup.content[0]?.text).toMatch(/^similar_exists:/);
    expect(
      (dup.structuredContent as { closeMatches: unknown[] }).closeMatches
        .length,
    ).toBeGreaterThan(0);

    await c.callTool({
      name: "save_memory",
      arguments: {
        id: s1.id,
        expectedVersion: 1,
        title: "Deploy canary checklist",
        summary: "canary deploy steps v2",
        body: "v2 body",
      },
    });
    const stale = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          id: s1.id,
          expectedVersion: 1,
          title: "Deploy canary checklist",
          summary: "stale",
          body: "stale",
        },
      }),
    );
    expect(stale.isError).toBe(true);
    expect(stale.content[0]?.text).toMatch(/^version_conflict:/);
    expect(stale.structuredContent).toEqual({
      currentVersion: 2,
      title: "Deploy canary checklist",
      summary: "canary deploy steps v2",
      body: "v2 body",
    });

    // Always-on single item > 1500 chars refused (never truncated).
    const tooLongAo = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          title: "Huge always-on",
          summary: "too big for L0",
          body: "x".repeat(1600),
          alwaysOn: true,
        },
      }),
    );
    expect(tooLongAo.isError).toBe(true);
    expect(tooLongAo.content[0]?.text).toMatch(/^too_large:/);

    await close(c);
  });
});

describe("#1218 Bitter-Lesson L2: closed-loop FTS5 memory_search & verbatim memory_read with strict per-user ACLs", () => {
  it("searches memory pages, answered decisions, comment threads, and artifact versions, and reads them verbatim while strictly enforcing ACLs", async () => {
    const a = await login(`m1218-l2a-${tag}@x.com`);
    const b = await login(`m1218-l2b-${tag}@x.com`);
    const userA = (await getUser(env, a.userId)) as Member;
    const userB = (await getUser(env, b.userId)) as Member;
    const { token: patA } = await createPat(env, a.userId, "l2a");
    const { token: patB } = await createPat(env, b.userId, "l2b");

    // 1. User A publishes a private artifact (version 1 + version 2 with distinct message).
    const art = await publish(
      memEnv(),
      userA,
      {
        title: "Zephyr Migration Plan",
        description: "Rollback-safe zephyr rollout",
        format: "markdown",
        content:
          "Line 1: zephyr overview\nLine 2: canary verification\nLine 3: full cutover",
        message: "initial zephyr draft",
      } as never,
      null,
    );
    await indexVersionOrThrow(memEnv(), art.id, 1);

    // 2. User A creates a comment thread with an Ask and answers it (Decision) + a typed comment.
    const { artifact: artRow } = await authorize(
      memEnv(),
      callerOf(userA),
      art.id,
      "comments.moderate",
    );
    const askThread = await addThread(
      memEnv(),
      artRow,
      { kind: "user", id: a.userId, agent: { name: "Planner", version: null } },
      { userId: a.userId, short: null, agent: null },
      {
        body: "Should we enable zephyr darklaunch first?",
        anchor: { kind: "note" },
        notifyPageAgent: false,
        ask: {
          question: "Enable zephyr darklaunch before rollout?",
          options: [
            { id: "yes_dark", label: "Yes, darklaunch first" },
            { id: "no_direct", label: "No, direct rollout" },
          ],
          to: [{ key: a.userId }],
        },
      },
      { moderator: true, after: { version: 1 } },
    );
    const askCommentId = askThread.comments[0]?.id ?? "";
    expect(askCommentId).toBeTruthy();
    const ansRes = await api(
      app,
      `/api/v1/artifacts/${art.id}/comments/${askThread.id}/comments/${askCommentId}/answer`,
      a.cookie,
      { method: "POST", body: { optionId: "yes_dark" } },
    );
    expect(ansRes.status).toBe(200);

    // Typed comment in another thread.
    const commentRes = await api(
      app,
      `/api/v1/artifacts/${art.id}/comments`,
      a.cookie,
      {
        method: "POST",
        body: {
          body: "Confirmed zephyr telemetry dashboard looks healthy.",
          anchor: { kind: "note" },
        },
      },
    );
    expect(commentRes.status).toBe(201);

    // 3. User A saves a memory page pointing to the artifact & decision.
    const cA = await connect(patA, { url: MEMORY_URL, env: memEnv() });
    const memSave = asResult(
      await cA.callTool({
        name: "save_memory",
        arguments: {
          title: "Zephyr release policy",
          summary: "Always darklaunch zephyr before full traffic",
          body: "Line A: darklaunch first\nLine B: verify zero errors",
          sources: [
            { kind: "artifact", id: art.id, version: 1, label: "Plan" },
            {
              kind: "decision",
              artifactId: art.id,
              threadId: askThread.id,
              commentId: askCommentId,
            },
          ],
        },
      }),
    ).structuredContent as unknown as SaveMemoryOutput;
    await indexVersionOrThrow(memEnv(), memSave.id, 1);

    // 4. User A runs memory_search("zephyr") -> hits across memory, decisions, threads, and versions!
    const searchA = asResult(
      await cA.callTool({
        name: "memory_search",
        arguments: { q: "zephyr", limit: 20 },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    const kindsA = new Set(searchA.hits.map((h) => h.kind));
    expect(kindsA.has("memory")).toBe(true);
    expect(kindsA.has("decision")).toBe(true);
    expect(kindsA.has("thread")).toBe(true);
    expect(kindsA.has("version")).toBe(true);

    // 5. User A reads verbatim memory page (with line slice), artifact version, and decision thread!
    const readMem = asResult(
      await cA.callTool({
        name: "memory_read",
        arguments: { kind: "memory", id: memSave.id, fromLine: 1, maxLines: 1 },
      }),
    ).structuredContent as unknown as MemoryReadOutput;
    expect(readMem.kind).toBe("memory");
    if (readMem.kind === "memory") {
      expect(readMem.body).toBe("Line A: darklaunch first");
      expect(readMem.totalLines).toBe(2);
      expect(readMem.sources).toHaveLength(2);
    }

    const readArt = asResult(
      await cA.callTool({
        name: "memory_read",
        arguments: {
          kind: "artifact",
          id: art.id,
          version: 1,
          fromLine: 2,
          maxLines: 2,
        },
      }),
    ).structuredContent as unknown as MemoryReadOutput;
    expect(readArt.kind).toBe("artifact");
    if (readArt.kind === "artifact") {
      expect(readArt.content).toBe(
        "Line 2: canary verification\nLine 3: full cutover",
      );
      expect(readArt.message).toBe("initial zephyr draft");
    }

    const readDec = asResult(
      await cA.callTool({
        name: "memory_read",
        arguments: {
          kind: "decision",
          id: art.id,
          threadId: askThread.id,
          commentId: askCommentId,
        },
      }),
    ).structuredContent as unknown as MemoryReadOutput;
    expect(readDec.kind).toBe("decision");
    if (readDec.kind === "decision") {
      expect(readDec.comments[0]?.ask?.answer?.optionId).toBe("yes_dark");
      expect(readDec.comments[0]?.ask?.answer?.optionLabel).toBe(
        "Yes, darklaunch first",
      );
    }

    // 6. Strict ACL isolation: User B MUST see ZERO results and get not_found on all reads!
    const cB = await connect(patB, { url: MEMORY_URL, env: memEnv() });
    const searchB = asResult(
      await cB.callTool({
        name: "memory_search",
        arguments: { q: "zephyr", limit: 20 },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(searchB.hits).toEqual([]);

    for (const args of [
      { kind: "memory", id: memSave.id },
      { kind: "artifact", id: art.id, version: 1 },
      { kind: "decision", id: art.id, threadId: askThread.id },
    ]) {
      const denied = asResult(
        await cB.callTool({ name: "memory_read", arguments: args }),
      );
      expect(denied.isError).toBe(true);
      expect(denied.content[0]?.text).toMatch(/^not_found:/);
    }

    // 7. When User A shares the PRIVATE artifact with User B as pure Viewer:
    //    - User B CAN search/read the artifact version itself,
    //    - User B MUST NOT search or read decisions/threads (#4201 Viewer comment-read denial!),
    //    - User B STILL CANNOT read User A's private memory page!
    await putShare(memEnv(), userA, art.id, {
      email: userB.email,
      role: "viewer",
    });
    const searchBViewer = asResult(
      await cB.callTool({
        name: "memory_search",
        arguments: { q: "zephyr", limit: 20 },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(searchBViewer.hits.some((h) => h.kind === "version")).toBe(true);
    expect(searchBViewer.hits.some((h) => h.kind === "decision")).toBe(false);
    expect(searchBViewer.hits.some((h) => h.kind === "thread")).toBe(false);
    expect(searchBViewer.hits.some((h) => h.kind === "memory")).toBe(false);

    const readArtB = asResult(
      await cB.callTool({
        name: "memory_read",
        arguments: { kind: "artifact", id: art.id, version: 1 },
      }),
    );
    expect(readArtB.isError).toBeFalsy();

    // Pure Viewer on private page is denied decision & thread reads (#4201).
    for (const deniedArgs of [
      {
        kind: "decision",
        artifactId: art.id,
        threadId: askThread.id,
        commentId: askCommentId,
      },
      { kind: "thread", artifactId: art.id, threadId: askThread.id },
    ]) {
      const deniedComment = asResult(
        await cB.callTool({ name: "memory_read", arguments: deniedArgs }),
      );
      expect(deniedComment.isError).toBe(true);
      expect(deniedComment.content[0]?.text).toMatch(/^not_found:/);
    }

    // Upgrading User B to Commenter grants search & read access to decisions/threads,
    // while User A's private memory page stays strictly inaccessible.
    await putShare(memEnv(), userA, art.id, {
      email: userB.email,
      role: "commenter",
    });
    const searchBCommenter = asResult(
      await cB.callTool({
        name: "memory_search",
        arguments: { q: "zephyr", limit: 20 },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(searchBCommenter.hits.some((h) => h.kind === "decision")).toBe(true);
    expect(searchBCommenter.hits.some((h) => h.kind === "thread")).toBe(true);
    expect(searchBCommenter.hits.some((h) => h.kind === "memory")).toBe(false);

    // Every memory_search pointer round-trips directly into memory_read with zero field renaming!
    for (const hit of searchBCommenter.hits) {
      const rr = asResult(
        await cB.callTool({
          name: "memory_read",
          arguments: hit.pointer as unknown as Record<string, unknown>,
        }),
      );
      expect(rr.isError, JSON.stringify(hit.pointer)).toBeFalsy();
    }

    const readMemB = asResult(
      await cB.callTool({
        name: "memory_read",
        arguments: { kind: "memory", id: memSave.id },
      }),
    );
    expect(readMemB.isError).toBe(true);
    expect(readMemB.content[0]?.text).toMatch(/^not_found:/);

    // 8. Once User A unshares: User B immediately loses access again!
    await deleteShare(memEnv(), userA, art.id, userB.email);
    const searchBRevoked = asResult(
      await cB.callTool({
        name: "memory_search",
        arguments: { q: "zephyr", limit: 20 },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(searchBRevoked.hits).toEqual([]);
    const readArtBRevoked = asResult(
      await cB.callTool({
        name: "memory_read",
        arguments: { kind: "artifact", id: art.id },
      }),
    );
    expect(readArtBRevoked.isError).toBe(true);
    expect(readArtBRevoked.content[0]?.text).toMatch(/^not_found:/);

    // Main /mcp endpoint does NOT expose memory tools.
    const mainC = await connect(patA, { url: MCP_URL, env: memEnv() });
    const mainNames = (await mainC.listTools()).tools.map((t) => t.name);
    for (const memTool of MEMORY_TOOL_NAMES) {
      expect(mainNames).not.toContain(memTool);
    }

    await close(mainC);
    await close(cA);
    await close(cB);
  });

  it("enforces private-markdown-only even when instance defaultVisibility is team, and supports bus machine tokens with #3895 revoke check", async () => {
    const u = await login(`m1218-mach-${tag}@x.com`);
    const { token: pat } = await createPat(env, u.userId, "priv-pat");
    // Flip instance default visibility to team temporarily.
    const prev = await env.DB.prepare(
      "select value as dv from settings where key = 'default_visibility'",
    ).first<{ dv: string }>();
    await env.DB.prepare(
      "insert or replace into settings (key, value) values ('default_visibility', 'team')",
    ).run();
    try {
      const c = await connect(pat, { url: MEMORY_URL, env: memEnv() });
      const saved = asResult(
        await c.callTool({
          name: "save_memory",
          arguments: {
            title: "Private only rule",
            summary: "must stay private markdown",
            body: "Secret owner note.",
          },
        }),
      ).structuredContent as unknown as SaveMemoryOutput;
      const row = await env.DB.prepare(
        "select visibility, format, capabilities from artifacts where id = ?",
      )
        .bind(saved.id)
        .first<{ visibility: string; format: string; capabilities: string }>();
      expect(row).toEqual({
        visibility: "private",
        format: "markdown",
        capabilities: JSON.stringify({
          db: false,
          viewer: false,
          storage: false,
        }),
      });
      await close(c);
    } finally {
      if (prev?.dv) {
        await env.DB.prepare(
          "insert or replace into settings (key, value) values ('default_visibility', ?)",
        )
          .bind(prev.dv)
          .run();
      } else {
        await env.DB.prepare(
          "delete from settings where key = 'default_visibility'",
        ).run();
      }
    }

    // Finding 0 (#3847): main /mcp machine tokens (`oa_machine_...`) MUST NOT
    // cross into /memory/mcp — works on /mcp (200), returns 404 on /memory/mcp
    // when memory.enabled=false, and returns 401 on /memory/mcp when enabled!
    const mUser = await login(`m1218-bus-${tag}@x.com`);
    const rawMachineToken = `oa_machine_${newId()}${newId()}`;
    const hashBuf = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(rawMachineToken),
    );
    const tokenHash = [...new Uint8Array(hashBuf)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const machineId = newId();
    await env.DB.prepare(
      "insert into bus_machines (id, user_id, label, token_hash, created_at) values (?1, ?2, ?3, ?4, ?5)",
    )
      .bind(machineId, mUser.userId, "test-laptop", tokenHash, Date.now())
      .run();

    // memory.enabled=false -> 404
    const offRes = await callWorker(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${rawMachineToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      E(),
    );
    expect(offRes.status).toBe(404);

    // memory.enabled=true -> /mcp still works (200), but /memory/mcp MUST reject with 401!
    const onEnv = memEnv();
    const mainRes = await callWorker(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${rawMachineToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      onEnv,
    );
    expect(mainRes.status).toBe(200);

    const memMachineRes = await callWorker(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${rawMachineToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      onEnv,
    );
    expect(memMachineRes.status).toBe(401);
    expect(memMachineRes.headers.get("www-authenticate")).toContain(
      "/.well-known/oauth-protected-resource/memory/mcp",
    );

    // Direct verifyMemoryWriteCredential also unconditionally refuses machine tokens.
    await expect(
      verifyMemoryWriteCredential(onEnv, mUser.userId, {
        kind: "machine",
        machineId,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      await countRows("select 1 from folders where space_id = ?", mUser.userId),
    ).toBe(0);
  });
});

describe("security & contract regressions (PR #4228 findings 1-12)", () => {
  it("Finding 1: switching memory.enabled off blocks pending always-on Ask card confirmation", async () => {
    const u = await login(`m-f1-${tag}@x.com`);
    const { token: pat } = await createPat(env, u.userId, "f1-pat");
    const c = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    const saved = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          title: "Flag-gated rule",
          summary: "must not activate when flag is off",
          body: "Never activate while memory.enabled is false.",
          alwaysOn: true,
        },
      }),
    ).structuredContent as unknown as SaveMemoryOutput;
    await close(c);

    const prop = saved.alwaysOnProposal;
    if (!prop) throw new Error("expected alwaysOnProposal");
    const answerPath = `/api/v1/artifacts/${prop.artifactId}/comments/${prop.threadId}/comments/${prop.commentId}/answer`;

    // Flag OFF (E()) -> confirmation is blocked with 404, always_on stays 0, proposal stays pending.
    const blocked = await api(
      app,
      answerPath,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
        },
      },
      E(),
    );
    expect(blocked.status).toBe(404);
    const metaOff = await env.DB.prepare(
      "select always_on as ao from memory_meta where artifact_id = ?",
    )
      .bind(saved.id)
      .first<{ ao: number }>();
    expect(metaOff?.ao).toBe(0);
    const propOff = await env.DB.prepare(
      "select status from memory_always_on_proposals where id = ?",
    )
      .bind(prop.proposalId)
      .first<{ status: string }>();
    expect(propOff?.status).toBe("pending");

    // Once flag is ON (memEnv()), confirming the exact same pending card succeeds.
    const allowed = await api(
      app,
      answerPath,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(allowed.status).toBe(200);
    const metaOn = await env.DB.prepare(
      "select always_on as ao from memory_meta where artifact_id = ?",
    )
      .bind(saved.id)
      .first<{ ao: number }>();
    expect(metaOn?.ao).toBe(1);
  });

  it("Finding 2: per-user isMemoryEnabled (allowStale: false) gates /memory/mcp initialization and L0 rules", async () => {
    const u = await login(`m-f2-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { token: pat } = await createPat(env, u.userId, "f2-pat");
    const c = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    const saved = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          title: "Private L0 secret",
          summary: "hidden when user flag is off",
          body: "Do not leak when memory.enabled is false for this user.",
          alwaysOn: true,
        },
      }),
    ).structuredContent as unknown as SaveMemoryOutput;
    await close(c);

    const prop = saved.alwaysOnProposal;
    if (!prop) throw new Error("expected alwaysOnProposal");
    const confirm = await api(
      app,
      `/api/v1/artifacts/${prop.artifactId}/comments/${prop.threadId}/comments/${prop.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(confirm.status).toBe(200);

    // 1. Direct loadPerUserAlwaysOn returns [] when memory.enabled is false for this user.
    const initReq = new Request(MEMORY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(await loadPerUserAlwaysOn(E(), initReq, member)).toEqual([]);
    expect(
      (await loadPerUserAlwaysOn(memEnv(), initReq, member)).length,
    ).toBeGreaterThan(0);

    // 2. Per-user Quonfig rule: enabled for anon/default, disabled for THIS user's email ->
    //    /memory/mcp initialize returns 404 and NEVER exposes L0 rules.
    resetFlagsMemoryCache();
    const realFetch = globalThis.fetch;
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("/api/v2/configs")) {
          return new Response(
            JSON.stringify({
              configs: [
                {
                  key: MEMORY_FLAG,
                  type: "feature_flag",
                  valueType: "bool",
                  default: {
                    rules: [
                      {
                        criteria: [
                          {
                            attribute: "email",
                            operator: "eq",
                            value: member.email,
                          },
                        ],
                        value: { type: "bool", value: false },
                      },
                      { criteria: [], value: { type: "bool", value: true } },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return realFetch(input, init);
      });
    try {
      const targetedEnv = {
        ...(E() as unknown as Env),
        FLAGS_BASE_URL: "https://flags.test.invalid",
        FLAGS_SDK_KEY: "test-sdk-key",
        FLAGS_OVERRIDE: undefined,
      };
      const initRes = await callWorker(
        new Request(MEMORY_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${pat}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0" },
            },
          }),
        }),
        targetedEnv,
      );
      expect(initRes.status).toBe(404);
      expect(await initRes.text()).not.toContain("Private L0 secret");
    } finally {
      spy.mockRestore();
      resetFlagsMemoryCache();
    }
  });

  it("Finding 3: atomic #3895 SQL writeGuard prevents mid-flight revocation/restriction/suspension from leaving folders, memory_projects, pages, or ask cards", async () => {
    // A. Mid-flight PAT revocation inside saveMemoryCore batch (stale liveUser already loaded):
    const u1 = await login(`m-f3-pat-${tag}@x.com`);
    const m1 = (await getUser(env, u1.userId)) as Member;
    const { id: patId1 } = await createPat(env, u1.userId, "f3-rev");
    const guard1 = memoryCredentialGuardSql(memEnv(), m1.id, {
      kind: "pat",
      tokenId: patId1,
      scope: "full",
    });
    // Revoke PAT right before the atomic D1 batch executes!
    await env.DB.prepare("update tokens set revoked_at = ? where id = ?")
      .bind(Date.now(), patId1)
      .run();
    await expect(
      saveMemoryCore(
        memEnv(),
        m1,
        {
          project: "github.com/acme/atomic-revoked",
          title: "Atomic test",
          summary: "must leave zero rows",
          body: "never persisted",
        },
        null,
        undefined,
        { writeGuard: guard1 },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      await countRows("select 1 from folders where space_id = ?", m1.id),
    ).toBe(0);
    expect(
      await countRows("select 1 from memory_projects where user_id = ?", m1.id),
    ).toBe(0);
    expect(
      await countRows("select 1 from artifacts where space_id = ?", m1.id),
    ).toBe(0);
    expect(
      await countRows("select 1 from memory_meta where user_id = ?", m1.id),
    ).toBe(0);

    // B. Mid-flight manual restriction / suspension in D1 after Member was loaded:
    const u2 = await login(`m-f3-restr-${tag}@x.com`);
    const m2 = (await getUser(env, u2.userId)) as Member;
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(m2.id)
      .run();
    await expect(
      saveMemoryCore(
        memEnv(),
        m2,
        {
          project: "github.com/acme/atomic-restricted",
          title: "Restricted mid-flight",
          summary: "must leave zero rows",
          body: "never persisted",
        },
        null,
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      await countRows("select 1 from folders where space_id = ?", m2.id),
    ).toBe(0);
    expect(
      await countRows("select 1 from memory_projects where user_id = ?", m2.id),
    ).toBe(0);
    expect(
      await countRows("select 1 from artifacts where space_id = ?", m2.id),
    ).toBe(0);

    // C. Mid-flight OAuth grant revocation in oauth_kv tombstones -> atomic SQL guard blocks write & forgetMemory!
    const oauthM = await memoryToken(`m-f3-oauth-${tag}@x.com`);
    const m3 = (await getUser(env, oauthM.member.userId)) as Member;
    const grantId3 = oauthM.accessToken.split(":")[1] ?? "";
    const guard3 = memoryCredentialGuardSql(memEnv(), m3.id, {
      kind: "oauth_grant",
      grantId: grantId3,
      issuedAt: Date.now(),
    });
    // First save succeeds while grant is live.
    const saved3 = await saveMemoryCore(
      memEnv(),
      m3,
      {
        title: "Live before revoke",
        summary: "ok",
        body: "kept safe",
      },
      null,
      undefined,
      { writeGuard: guard3 },
    );
    // Revoke OAuth grant -> forgetMemory atomic batch AND recordMemoryAlwaysOnProposal MUST refuse!
    await oauthApi(memEnv(), true).revokeGrant(grantId3, m3.id);
    await expect(
      forgetMemory(
        memEnv(),
        m3,
        { id: saved3.output.id, expectedVersion: 1 },
        undefined,
        { writeGuard: guard3 },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      await countRows(
        "select 1 from artifacts where id = ? and deleted_at is null",
        saved3.output.id,
      ),
    ).toBe(1);
    await expect(
      recordMemoryAlwaysOnProposal(
        memEnv(),
        {
          id: newId(),
          userId: m3.id,
          artifactId: saved3.output.id,
          version: 1,
          askArtifactId: saved3.output.id,
          threadId: newId(),
          commentId: newId(),
          createdAt: Date.now(),
        },
        { writeGuard: guard3 },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      await countRows(
        "select 1 from memory_always_on_proposals where artifact_id = ?",
        saved3.output.id,
      ),
    ).toBe(0);
  });

  it("Finding 4: enforces bus mustLink, linkUnknown, and invalid link proof on save_memory & forget_memory", async () => {
    const u = await login(`m-f4-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { id: tokenId, token: pat } = await createPat(
      env,
      u.userId,
      "f4-pat",
    );

    const callDirect = async (
      agent: NonNullable<Parameters<typeof createMemoryServer>[0]["agent"]>,
      toolName: string,
      args: Record<string, unknown>,
    ) => {
      const res = await mcpHandler(
        memEnv(),
        () =>
          createMemoryServer({
            env: memEnv(),
            user: member,
            caller: mintMcpCaller(member),
            agent,
            credential: { kind: "pat", tokenId, scope: "full" },
          }),
        "/memory/mcp",
      ).fetch(
        new Request(MEMORY_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: toolName, arguments: args },
          }),
        }),
      );
      return (await parseRpc(res)).result;
    };

    // 1. mustLink: true without identity refuses save_memory with not_linked and zero side effects.
    const mustRefused = await callDirect(
      { name: "f4-pat", version: null, mustLink: true, unlinked: "no_proof" },
      "save_memory",
      { title: "Blocked", summary: "mustLink", body: "nope" },
    );
    expect(mustRefused.isError).toBe(true);
    expect(mustRefused.content[0]?.text).toMatch(/^not_linked:/);
    expect(mustRefused.structuredContent).toMatchObject({ retryable: true });
    expect(
      await countRows("select 1 from folders where space_id = ?", member.id),
    ).toBe(0);

    // 2. linkUnknown: true refuses save_memory (both unlinked AND linked-with-unrecorded-verdict).
    const unkRefused = await callDirect(
      { name: "f4-pat", version: null, linkUnknown: true },
      "save_memory",
      { title: "Blocked2", summary: "linkUnknown", body: "nope" },
    );
    expect(unkRefused.isError).toBe(true);
    expect(unkRefused.content[0]?.text).toMatch(/^not_linked:/);

    const linkedUnkRefused = await callDirect(
      {
        name: "f4-pat",
        version: null,
        linkUnknown: true,
        identity: {
          identityId: "id1",
          namespace: "ns",
          name: "claude-1",
          kind: "claude",
        },
      },
      "save_memory",
      { title: "Blocked3", summary: "linkedUnknown", body: "nope" },
    );
    expect(linkedUnkRefused.isError).toBe(true);
    expect(linkedUnkRefused.content[0]?.text).toMatch(/^not_linked:/);

    // 3. Reads (load_memory) still succeed under mustLink!
    const readOk = await callDirect(
      { name: "f4-pat", version: null, mustLink: true, unlinked: "no_proof" },
      "load_memory",
      {},
    );
    expect(readOk.isError).toBeFalsy();

    // 4. Seed one item, then verify forget_memory is also refused under mustLink.
    const saved = await saveMemory(
      memEnv(),
      member,
      { title: "Keep safe", summary: "protected", body: "stay" },
      null,
    );
    const forgetRefused = await callDirect(
      { name: "f4-pat", version: null, mustLink: true, unlinked: "refused" },
      "forget_memory",
      { id: saved.id, expectedVersion: 1 },
    );
    expect(forgetRefused.isError).toBe(true);
    expect(forgetRefused.content[0]?.text).toMatch(/^not_linked:/);
    expect(
      await countRows(
        "select 1 from artifacts where id = ? and deleted_at is null",
        saved.id,
      ),
    ).toBe(1);

    // 5. Over HTTP: explicitly presenting a forged/invalid X-OA-Agent-Link-Proof refuses save_memory!
    const forgedRes = await callWorker(
      new Request(MEMORY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${pat}`,
          [LINK_PROOF_HEADER]: "forged-invalid-proof-token",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "save_memory",
            arguments: {
              title: "Forged proof",
              summary: "must refuse",
              body: "never written",
            },
          },
        }),
      }),
      memEnv(),
    );
    expect(forgedRes.status).toBe(200);
    const forgedRpc = await parseRpc(forgedRes);
    expect(forgedRpc.result.isError).toBe(true);
    expect(forgedRpc.result.content[0]?.text).toMatch(/^not_linked:/);
  });

  it("Finding 6 & 7: memory_read masks held requests & other users' private agent labels, and re-verifies live access after R2 fetch", async () => {
    const a = await login(`m-f6a-${tag}@x.com`);
    const b = await login(`m-f6b-${tag}@x.com`);
    const userA = (await getUser(env, a.userId)) as Member;
    const userB = (await getUser(env, b.userId)) as Member;
    const { id: patAId } = await createPat(
      env,
      a.userId,
      "ultra-secret-pat-label",
    );
    const { token: patB } = await createPat(env, b.userId, "b-reader");

    const art = await publish(
      memEnv(),
      userA,
      {
        title: "Shared Spec",
        format: "markdown",
        content: "TOP SECRET ARTIFACT CONTENT",
      } as never,
      null,
    );
    await putShare(memEnv(), userA, art.id, {
      email: userB.email,
      role: "commenter",
    });

    // Write a comment authored by User A's private PAT agent AND held for User B's approval!
    const createdThread = await runtimeStub(memEnv(), art.id).commentsAdd({
      actor: {
        kind: "user",
        ref: userA.id,
        agent: {
          name: "ultra-secret-pat-label",
          via: `t:${patAId}`,
        },
      },
      rate: `u:${userA.id}`,
      anchor: { kind: "note" },
      version: 1,
      body: "Secret held request body that B's agent must NEVER see",
      extras: {
        ask: {
          question: "Secret held question for B?",
          options: [
            { id: "y", label: "Secret option Y" },
            { id: "n", label: "Secret option N" },
          ],
          to: [{ kind: "user", key: userB.id }],
        },
        held: [
          {
            agent: {
              key: `a:${userB.id}`,
              name: "b-agent",
              owner: userB.id,
              namespace: "ns",
            },
            way: "ask",
          },
        ],
      },
    });
    // Also add a non-held reply by User A's private PAT agent to test private agent label masking.
    await runtimeStub(memEnv(), art.id).commentsReply({
      threadId: createdThread.id,
      actor: {
        kind: "user",
        ref: userA.id,
        agent: {
          name: "ultra-secret-pat-label",
          via: `t:${patAId}`,
        },
      },
      rate: `u:${userA.id}`,
      body: "Visible follow-up note",
    });

    // Finding 6: User B's agent calls memory_read -> private PAT label & held content MUST be masked!
    const cB = await connect(patB, { url: MEMORY_URL, env: memEnv() });
    const readThreadB = asResult(
      await cB.callTool({
        name: "memory_read",
        arguments: {
          kind: "thread",
          artifactId: art.id,
          threadId: createdThread.id,
        },
      }),
    ).structuredContent as unknown as MemoryReadOutput;
    expect(readThreadB.kind).toBe("thread");
    if (readThreadB.kind === "thread") {
      const serialized = JSON.stringify(readThreadB);
      // Other user's private PAT label NEVER leaks!
      expect(serialized).not.toContain("ultra-secret-pat-label");
      // Held request body, question, and option labels NEVER leak!
      expect(serialized).not.toContain("Secret held request body");
      expect(serialized).not.toContain("Secret held question");
      expect(serialized).not.toContain("Secret option Y");
      expect(readThreadB.comments[0]?.body).toContain(
        "waiting for your person",
      );
      expect(readThreadB.comments[0]?.ask?.options[0]?.label).toBe("(held)");
      // Non-held reply body is visible while author stays masked.
      expect(readThreadB.comments[1]?.body).toBe("Visible follow-up note");
      expect(readThreadB.comments[1]?.author).toContain("'s agent");
    }
    await close(cB);

    // Finding 7: Mid-fetch revocation during R2 FILES.get -> memoryRead MUST re-verify and return not_found!
    const baseMemEnv = memEnv() as unknown as Env;
    const racingEnv: Env = {
      ...baseMemEnv,
      FILES: new Proxy(baseMemEnv.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (key: string, options?: unknown) => {
              const obj = await target.get(key, options as never);
              // Simulate private share revoked while R2 read was in flight!
              await deleteShare(memEnv(), userA, art.id, userB.email);
              return obj;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    };
    await expect(
      memoryRead(racingEnv, mintMcpCaller(userB), {
        kind: "artifact",
        artifactId: art.id,
        version: 1,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("Finding 8: edit clears always_on=0 atomically INSIDE the publish D1 batch, and confirmation enforces current_version=proposed_version in SQL", async () => {
    const u = await login(`m-f8-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const saved = await saveMemory(
      memEnv(),
      member,
      {
        title: "Atomic L0 rule",
        summary: "v1 summary",
        body: "v1 approved text",
        alwaysOn: true,
      },
      null,
      undefined,
      { caller: mintMcpCaller(member) },
    );
    const prop = saved.alwaysOnProposal;
    if (!prop) throw new Error("expected alwaysOnProposal");

    // 8B: Race confirmation — bump artifacts.current_version right before confirmMemoryAlwaysOnProposal's batch!
    const proposalRow = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      prop.artifactId,
      prop.threadId,
      prop.commentId,
    );
    if (!proposalRow) throw new Error("expected proposal row");

    let bumpedDuringConfirm = false;
    const baseMemEnv = memEnv() as unknown as Env;
    const raceConfirmEnv: Env = {
      ...baseMemEnv,
      DB: new Proxy(baseMemEnv.DB, {
        get(target, propName) {
          if (propName === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!bumpedDuringConfirm) {
                bumpedDuringConfirm = true;
                // Simulate concurrent edit bumping current_version 1 -> 2 right before batch executes!
                await target
                  .prepare(
                    "update artifacts set current_version = 2 where id = ?",
                  )
                  .bind(saved.id)
                  .run();
              }
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, propName, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    };

    await expect(
      confirmMemoryAlwaysOnProposal(raceConfirmEnv, proposalRow),
    ).rejects.toMatchObject({ code: "version_conflict" });
    // Atomic SQL guard kept always_on = 0 and proposal pending — v2 unapproved text NEVER activated!
    const metaAfterRace = await env.DB.prepare(
      "select always_on as ao from memory_meta where artifact_id = ?",
    )
      .bind(saved.id)
      .first<{ ao: number }>();
    expect(metaAfterRace?.ao).toBe(0);
    const propAfterRace = await env.DB.prepare(
      "select status from memory_always_on_proposals where id = ?",
    )
      .bind(proposalRow.id)
      .first<{ status: string }>();
    expect(propAfterRace?.status).toBe("pending");

    // Reset current_version back to 1, confirm v1 legitimately so always_on = 1.
    await env.DB.prepare(
      "update artifacts set current_version = 1 where id = ?",
    )
      .bind(saved.id)
      .run();
    await confirmMemoryAlwaysOnProposal(memEnv(), proposalRow);
    expect(
      (
        await env.DB.prepare(
          "select always_on as ao from memory_meta where artifact_id = ?",
        )
          .bind(saved.id)
          .first<{ ao: number }>()
      )?.ao,
    ).toBe(1);

    // 8A: Edit the active always_on=1 rule -> verify ONE single D1 batch contains BOTH
    // the version bump AND the memory_meta always_on=0 update (zero second batch!).
    let batchCount = 0;
    const inspectEnv: Env = {
      ...baseMemEnv,
      DB: new Proxy(baseMemEnv.DB, {
        get(target, propName) {
          if (propName === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              batchCount++;
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, propName, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    };
    const edited = await saveMemoryCore(
      inspectEnv,
      member,
      {
        id: saved.id,
        expectedVersion: 1,
        title: "Atomic L0 rule",
        summary: "v2 summary",
        body: "v2 edited unapproved text",
      },
      null,
    );
    expect(edited.output.version).toBe(2);
    expect(batchCount).toBe(1);
    expect(
      (
        await env.DB.prepare(
          "select always_on as ao from memory_meta where artifact_id = ?",
        )
          .bind(saved.id)
          .first<{ ao: number }>()
      )?.ao,
    ).toBe(0);
  });

  it("Finding 10 & 12: bounded indexed version-message query (PK seek, no full scan) and complete /memory/mcp instructions <= 1,500 chars", async () => {
    const u = await login(`m-f10-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { token: pat } = await createPat(env, u.userId, "f10-pat");

    // Create 1 artifact with 22 versions (v1 has ancient message, v22 has recent message).
    const art = await publish(
      memEnv(),
      member,
      {
        title: "Bounded History Doc",
        format: "markdown",
        content: "base body",
        message: "ancient-needle-v1-unbounded",
      } as never,
      null,
    );
    // Insert versions 2..22 directly (zero sleeps, deterministic) and bump current_version=22.
    const now = Date.now();
    const batch: D1PreparedStatement[] = [];
    for (let v = 2; v <= 22; v++) {
      batch.push(
        env.DB.prepare(
          `insert into versions (artifact_id, version, entry, manifest, language, message, created_by, created_at, format)
           values (?1, ?2, 'index.md', '[]', null, ?3, ?4, ?5, 'markdown')`,
        ).bind(
          art.id,
          v,
          v === 22 ? "recent-needle-v22-bounded" : `filler-v${v}`,
          member.id,
          now + v,
        ),
      );
    }
    batch.push(
      env.DB.prepare(
        "update artifacts set current_version = 22 where id = ?",
      ).bind(art.id),
    );
    await env.DB.batch(batch);

    const c = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    // Recent version within MAX_VERSIONS_PER_ARTIFACT (20) is found!
    const recent = asResult(
      await c.callTool({
        name: "memory_search",
        arguments: { q: "recent-needle-v22-bounded", scopes: ["versions"] },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(
      recent.hits.some(
        (h) => h.pointer.kind === "artifact" && h.pointer.version === 22,
      ),
    ).toBe(true);

    // Ancient version older than current_version - 20 is NOT scanned!
    const ancient = asResult(
      await c.callTool({
        name: "memory_search",
        arguments: { q: "ancient-needle-v1-unbounded", scopes: ["versions"] },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(ancient.hits).toEqual([]);

    // Verify SQLite query plan uses PRIMARY KEY index on versions (never SCAN versions).
    const planRows = (
      await env.DB.prepare(
        `explain query plan
         select artifacts.id, versions.version
           from json_each(?1) cand
           cross join versions
             on versions.artifact_id = json_extract(cand.value, '$.id')
            and versions.version > json_extract(cand.value, '$.minV')
           join artifacts on artifacts.id = versions.artifact_id`,
      )
        .bind(JSON.stringify([{ id: art.id, minV: 2 }]))
        .all<{ detail: string }>()
    ).results;
    const planText = planRows.map((r) => r.detail).join("\n");
    expect(planText).toMatch(
      /SEARCH versions USING (COVERING INDEX|INDEX|PRIMARY KEY)/i,
    );
    expect(planText).not.toMatch(/SCAN versions\b/i);

    // Finding 12: confirm multiple large L0 rules and verify complete /memory/mcp instructions <= 1,500 chars!
    for (let i = 1; i <= 2; i++) {
      const s = asResult(
        await c.callTool({
          name: "save_memory",
          arguments: {
            title: `Budget rule ${i}`,
            summary: `budget summary ${i}`,
            body: `R${i} ${"z".repeat(550)}`,
            alwaysOn: true,
            confirmNew: true,
          },
        }),
      ).structuredContent as unknown as SaveMemoryOutput;
      const p = s.alwaysOnProposal;
      if (!p) throw new Error("expected proposal");
      const okConfirm = await api(
        app,
        `/api/v1/artifacts/${p.artifactId}/comments/${p.threadId}/comments/${p.commentId}/answer`,
        u.cookie,
        {
          method: "POST",
          body: {
            optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p.proposalId}`,
          },
        },
        memEnv(),
      );
      expect(okConfirm.status).toBe(200);
    }
    await close(c);

    const cCheck = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    const fullInstructions = cCheck.getInstructions() ?? "";
    expect(fullInstructions.length).toBeGreaterThan(1000);
    expect(fullInstructions.length).toBeLessThanOrEqual(1500);
    await close(cCheck);
  });
});

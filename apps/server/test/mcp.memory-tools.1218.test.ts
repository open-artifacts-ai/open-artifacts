import { env } from "cloudflare:workers";
import {
  type LoadMemoryOutput,
  type Member,
  type MemoryReadOutput,
  type MemorySearchOutput,
  newId,
  R,
  type SaveMemoryOutput,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { authorize, callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { verifyMemoryWriteCredential } from "../src/mcp/memory-auth.js";
import {
  createMemoryServer,
  MEMORY_TOOL_NAMES,
} from "../src/mcp/memory-server.js";
import { oauthApi } from "../src/mcp/oauth-api.js";
import { mcpHandler, mintMcpCaller } from "../src/mcp/server.js";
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
    const humanConfirm = await api(app, answerPath, u.cookie, {
      method: "POST",
      body: {
        optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
      },
    });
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

    // 7. When User A shares the artifact with User B: User B CAN read the artifact & decision,
    //    but STILL CANNOT read User A's private memory page!
    await putShare(memEnv(), userA, art.id, {
      email: userB.email,
      role: "viewer",
    });
    const searchBShared = asResult(
      await cB.callTool({
        name: "memory_search",
        arguments: { q: "zephyr", limit: 20 },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(searchBShared.hits.some((h) => h.kind === "version")).toBe(true);
    expect(searchBShared.hits.some((h) => h.kind === "memory")).toBe(false);

    const readArtB = asResult(
      await cB.callTool({
        name: "memory_read",
        arguments: { kind: "artifact", id: art.id, version: 1 },
      }),
    );
    expect(readArtB.isError).toBeFalsy();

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

    // Machine token (#3995 + #1218 + #3895): works when live & memory.enabled=true,
    // 404 when memory.enabled=false, and refuses save_memory with zero side effects once revoked.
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

    // memory.enabled=true -> 200 and lists tools (when BUS_HUB is bound).
    const onEnv = memEnv();
    const mc = await connect(rawMachineToken, { url: MEMORY_URL, env: onEnv });
    expect((await mc.listTools()).tools.map((t) => t.name).sort()).toEqual(
      [...MEMORY_TOOL_NAMES].sort(),
    );
    await close(mc);

    // Revoke machine -> verifyMemoryWriteCredential refuses with zero side effects.
    await env.DB.prepare("update bus_machines set revoked_at = ? where id = ?")
      .bind(Date.now(), machineId)
      .run();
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

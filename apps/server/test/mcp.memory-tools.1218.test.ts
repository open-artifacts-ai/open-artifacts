import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { LINK_PROOF_HEADER } from "@oa/bus-protocol";
import {
  DesignCommitSchema,
  type LoadMemoryOutput,
  MEMORY_FLAG,
  MEMORY_LIMITS,
  type Member,
  type MemoryReadOutput,
  type MemorySearchOutput,
  newId,
  type SaveMemoryOutput,
} from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { authorize, callerOf } from "../src/auth/authz.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { createPat } from "../src/auth/pat.js";
import { PLAN_KEY } from "../src/billing/plan.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import {
  memoryCredentialGuardSql,
  oauthTokenIdOf,
  verifyMemoryReadCredential,
  verifyMemoryWriteCredential,
} from "../src/mcp/memory-auth.js";
import { MEMORY_INSTRUCTIONS_MAX_CHARS } from "../src/mcp/memory-instructions.js";
import {
  createMemoryServer,
  loadPerUserAlwaysOn,
  MEMORY_TOOL_NAMES,
} from "../src/mcp/memory-server.js";
import { oauthApi } from "../src/mcp/oauth-api.js";
import { oauthEnv } from "../src/mcp/oauth-store.js";
import { mcpHandler, mintMcpCaller } from "../src/mcp/server.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import {
  allocateVersion,
  confirmMemoryAlwaysOnProposal,
  discardMemoryAlwaysOnProposal,
  findMemoryAlwaysOnProposalByCard,
  forgetMemory,
  loadAlwaysOnForInstructions,
  loadMemory,
  memoryRead,
  memorySearch,
  recordMemoryAlwaysOnProposal,
  rejectMemoryAlwaysOnProposal,
  saveMemoryCore,
} from "../src/page-reads/index.js";
import { liveMemoryMemberGuard } from "../src/page-reads/memory.js";
import { publishNative } from "../src/page-reads/version-writes.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import {
  publish,
  restoreVersion,
  softDelete,
} from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import {
  createSealedFolder,
  createSealedPage,
} from "../src/services/folders.js";
import {
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  MEMORY_ALWAYS_ON_DISCARD_PREFIX,
  MEMORY_ALWAYS_ON_REJECT_PREFIX,
  saveMemory,
} from "../src/services/memory.js";
import { indexVersionOrThrow } from "../src/services/search.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import {
  APP,
  authorizeUrl,
  callWorker,
  close,
  connect,
  consentPage,
  E,
  MCP_URL,
  MEMORY_ENV,
  MEMORY_URL,
  memoryToken,
  oauthToken,
  pkce,
  register,
  textOf,
  tool,
} from "./mcp-helpers.js";

// #1218 + #3895 + Bitter-Lesson L0/L1/L2: full MCP tool suite over /memory/mcp.
// Zero sleeps: deterministic D1 timestamps & synchronous FTS indexing.

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const memEnv = () => MEMORY_ENV({ PLAN: "paid", FEATURES: "spaces" }) as Env;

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

    // A 1,600-char always-on rule (over the old 1,500 cap) now fits the
    // 100,000-char always-on budget and proposes a confirm card.
    const midAo = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          title: "Long always-on",
          summary: "fits the 25k-token L0 budget",
          body: "x".repeat(1600),
          alwaysOn: true,
        },
      }),
    );
    expect(midAo.isError).toBeFalsy();

    // Always-on single item past the 16 KB item cap refused (never truncated).
    const tooLongAo = asResult(
      await c.callTool({
        name: "save_memory",
        arguments: {
          title: "Huge always-on",
          summary: "too big for one item",
          body: "x".repeat(MEMORY_LIMITS.itemBytes + 1),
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

    // 4. On /memory/mcp, memory_search and memory_read honor the OAuth consent
    //    guarantee ("Does not reach your shared artifacts, folders, or spaces.")
    //    and ONLY search/read the caller's own private sealed Memory folder!
    const searchAMemOnly = asResult(
      await cA.callTool({
        name: "memory_search",
        arguments: { q: "zephyr", limit: 20 },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(searchAMemOnly.hits.map((h) => h.kind)).toEqual(["memory"]);

    for (const badScopes of [["versions"], ["threads"], ["decisions"]]) {
      const deniedScope = asResult(
        await cA.callTool({
          name: "memory_search",
          arguments: { q: "zephyr", scopes: badScopes },
        }),
      );
      expect(deniedScope.isError).toBe(true);
      // #4452: the schema no longer advertises them, so the SDK rejects them.
      expect(deniedScope.content[0]?.text).toMatch(/Invalid arguments.*scopes/);
    }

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

    for (const badRead of [
      { kind: "artifact", id: art.id, version: 1 },
      {
        kind: "decision",
        id: art.id,
        threadId: askThread.id,
        commentId: askCommentId,
      },
      { kind: "thread", id: art.id, threadId: askThread.id },
    ]) {
      const deniedRead = asResult(
        await cA.callTool({ name: "memory_read", arguments: badRead }),
      );
      expect(deniedRead.isError).toBe(true);
      expect(deniedRead.content[0]?.text).toMatch(/^forbidden:/);
    }

    // 5. On the workspace L2 surface (`allowWorkspace: true`, main /mcp),
    //    User A searches across memory, decisions, threads, and versions and reads verbatim!
    const searchA = await memorySearch(
      memEnv(),
      mintMcpCaller(userA),
      { q: "zephyr", limit: 20 },
      { allowWorkspace: true },
    );
    const kindsA = new Set(searchA.hits.map((h) => h.kind));
    expect(kindsA.has("memory")).toBe(true);
    expect(kindsA.has("decision")).toBe(true);
    expect(kindsA.has("thread")).toBe(true);
    expect(kindsA.has("version")).toBe(true);

    const readArt = await memoryRead(
      memEnv(),
      mintMcpCaller(userA),
      {
        kind: "artifact",
        id: art.id,
        version: 1,
        fromLine: 2,
        maxLines: 2,
      },
      undefined,
      { allowWorkspace: true },
    );
    expect(readArt.kind).toBe("artifact");
    if (readArt.kind === "artifact") {
      expect(readArt.content).toBe(
        "Line 2: canary verification\nLine 3: full cutover",
      );
      expect(readArt.message).toBe("initial zephyr draft");
    }

    const readDec = await memoryRead(
      memEnv(),
      mintMcpCaller(userA),
      {
        kind: "decision",
        id: art.id,
        threadId: askThread.id,
        commentId: askCommentId,
      },
      undefined,
      { allowWorkspace: true },
    );
    expect(readDec.kind).toBe("decision");
    if (readDec.kind === "decision") {
      expect(readDec.comments[0]?.ask?.answer?.optionId).toBe("yes_dark");
      expect(readDec.comments[0]?.ask?.answer?.optionLabel).toBe(
        "Yes, darklaunch first",
      );
    }

    // 6. Strict ACL isolation: User B MUST see ZERO results and get not_found on all reads!
    const cB = await connect(patB, { url: MEMORY_URL, env: memEnv() });
    const searchB = await memorySearch(
      memEnv(),
      mintMcpCaller(userB),
      { q: "zephyr", limit: 20 },
      { allowWorkspace: true },
    );
    expect(searchB.hits).toEqual([]);

    for (const args of [
      { kind: "memory" as const, id: memSave.id },
      { kind: "artifact" as const, id: art.id, version: 1 },
      { kind: "decision" as const, id: art.id, threadId: askThread.id },
    ]) {
      await expect(
        memoryRead(memEnv(), mintMcpCaller(userB), args, undefined, {
          allowWorkspace: true,
        }),
      ).rejects.toMatchObject({ code: "not_found" });
    }

    // 7. When User A shares the PRIVATE artifact with User B as pure Viewer:
    //    - On /memory/mcp, User B STILL sees ZERO hits (private Memory only!).
    //    - On workspace L2 (`allowWorkspace: true`), User B CAN search/read the artifact
    //      version itself, MUST NOT search or read decisions/threads (#4201), and
    //      STILL CANNOT read User A's private memory page!
    await putShare(memEnv(), userA, art.id, {
      email: userB.email,
      role: "viewer",
    });
    const searchBMcp = asResult(
      await cB.callTool({
        name: "memory_search",
        arguments: { q: "zephyr", limit: 20 },
      }),
    ).structuredContent as unknown as MemorySearchOutput;
    expect(searchBMcp.hits).toEqual([]);

    const searchBViewer = await memorySearch(
      memEnv(),
      mintMcpCaller(userB),
      { q: "zephyr", limit: 20 },
      { allowWorkspace: true },
    );
    expect(searchBViewer.hits.some((h) => h.kind === "version")).toBe(true);
    expect(searchBViewer.hits.some((h) => h.kind === "decision")).toBe(false);
    expect(searchBViewer.hits.some((h) => h.kind === "thread")).toBe(false);
    expect(searchBViewer.hits.some((h) => h.kind === "memory")).toBe(false);

    const readArtB = await memoryRead(
      memEnv(),
      mintMcpCaller(userB),
      { kind: "artifact", id: art.id, version: 1 },
      undefined,
      { allowWorkspace: true },
    );
    expect(readArtB.kind).toBe("artifact");

    // Pure Viewer on private page is denied decision & thread reads (#4201).
    for (const deniedArgs of [
      {
        kind: "decision" as const,
        artifactId: art.id,
        threadId: askThread.id,
        commentId: askCommentId,
      },
      { kind: "thread" as const, artifactId: art.id, threadId: askThread.id },
    ]) {
      await expect(
        memoryRead(memEnv(), mintMcpCaller(userB), deniedArgs, undefined, {
          allowWorkspace: true,
        }),
      ).rejects.toMatchObject({ code: "not_found" });
    }

    // Upgrading User B to Commenter grants search & read access to decisions/threads on workspace L2,
    // while User A's private memory page stays strictly inaccessible.
    await putShare(memEnv(), userA, art.id, {
      email: userB.email,
      role: "commenter",
    });
    const searchBCommenter = await memorySearch(
      memEnv(),
      mintMcpCaller(userB),
      { q: "zephyr", limit: 20 },
      { allowWorkspace: true },
    );
    expect(searchBCommenter.hits.some((h) => h.kind === "decision")).toBe(true);
    expect(searchBCommenter.hits.some((h) => h.kind === "thread")).toBe(true);
    expect(searchBCommenter.hits.some((h) => h.kind === "memory")).toBe(false);

    // Every memory_search pointer round-trips directly into memory_read with zero field renaming!
    for (const hit of searchBCommenter.hits) {
      const rr = await memoryRead(
        memEnv(),
        mintMcpCaller(userB),
        hit.pointer as Parameters<typeof memoryRead>[2],
        undefined,
        { allowWorkspace: true },
      );
      expect(rr.kind).toBe(hit.pointer.kind);
    }

    const readMemB = asResult(
      await cB.callTool({
        name: "memory_read",
        arguments: { kind: "memory", id: memSave.id },
      }),
    );
    expect(readMemB.isError).toBe(true);
    expect(readMemB.content[0]?.text).toMatch(/^not_found:/);

    // 8. Once User A unshares: User B immediately loses workspace L2 access again!
    await deleteShare(memEnv(), userA, art.id, userB.email);
    const searchBRevoked = await memorySearch(
      memEnv(),
      mintMcpCaller(userB),
      { q: "zephyr", limit: 20 },
      { allowWorkspace: true },
    );
    expect(searchBRevoked.hits).toEqual([]);
    await expect(
      memoryRead(
        memEnv(),
        mintMcpCaller(userB),
        { kind: "artifact", id: art.id },
        undefined,
        { allowWorkspace: true },
      ),
    ).rejects.toMatchObject({ code: "not_found" });

    // Main /mcp endpoint keeps private memory CRUD off /mcp (only on /memory/mcp),
    // while exposing workspace L2 retrieval (`memory_search`, `memory_read`) gated on memory.enabled.
    const mainC = await connect(patA, { url: MCP_URL, env: memEnv() });
    const mainNames = (await mainC.listTools()).tools.map((t) => t.name);
    for (const memOnly of ["load_memory", "save_memory", "forget_memory"]) {
      expect(mainNames).not.toContain(memOnly);
    }
    expect(mainNames).toContain("memory_search");
    expect(mainNames).toContain("memory_read");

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
    const tokenId3 = await oauthTokenIdOf(oauthM.accessToken);
    const guard3 = memoryCredentialGuardSql(memEnv(), m3.id, {
      kind: "oauth_grant",
      grantId: grantId3,
      tokenId: tokenId3,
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
    const { id: patBId } = await createPat(env, b.userId, "b-reader");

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

    // Finding 6: User B's agent calls workspace memoryRead -> private PAT label & held content MUST be masked!
    const readThreadB = await memoryRead(
      memEnv(),
      mintMcpCaller(userB),
      {
        kind: "thread",
        artifactId: art.id,
        threadId: createdThread.id,
      },
      undefined,
      {
        allowWorkspace: true,
        agent: {
          name: "user-b-pat",
          version: null,
          via: { kind: "token", id: patBId },
        },
      },
    );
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
      memoryRead(
        racingEnv,
        mintMcpCaller(userB),
        {
          kind: "artifact",
          artifactId: art.id,
          version: 1,
        },
        undefined,
        { allowWorkspace: true },
      ),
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

  it("Finding 10 & 12: bounded indexed version-message query (PK seek, no full scan) and complete /memory/mcp instructions <= MEMORY_INSTRUCTIONS_MAX_CHARS", async () => {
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
    // Recent version within MAX_VERSIONS_PER_ARTIFACT (20) is found on workspace L2!
    const recent = await memorySearch(
      memEnv(),
      mintMcpCaller(member),
      { q: "recent-needle-v22-bounded", scopes: ["versions"] },
      { allowWorkspace: true },
    );
    expect(
      recent.hits.some(
        (h) => h.pointer.kind === "artifact" && h.pointer.version === 22,
      ),
    ).toBe(true);

    // Ancient version older than current_version - 20 is NOT scanned!
    const ancient = await memorySearch(
      memEnv(),
      mintMcpCaller(member),
      { q: "ancient-needle-v1-unbounded", scopes: ["versions"] },
      { allowWorkspace: true },
    );
    expect(ancient.hits).toEqual([]);

    // Verify SQLite query plan uses PRIMARY KEY index on versions (never SCAN versions).
    const planRows = (
      await env.DB.prepare(
        `explain query plan
         select artifacts.id, versions.version
           from json_each(?1) cand
           cross join versions
             on versions.artifact_id = json_extract(cand.value, '$.id')
            and versions.version between json_extract(cand.value, '$.minV')
                                     and json_extract(cand.value, '$.maxV')
           join artifacts on artifacts.id = versions.artifact_id`,
      )
        .bind(JSON.stringify([{ id: art.id, minV: 3, maxV: 22 }]))
        .all<{ detail: string }>()
    ).results;
    const planText = planRows.map((r) => r.detail).join("\n");
    expect(planText).toMatch(
      /SEARCH versions USING (COVERING INDEX|INDEX|PRIMARY KEY)/i,
    );
    expect(planText).not.toMatch(/SCAN versions\b/i);

    // Finding 12: confirm multiple large L0 rules and verify complete /memory/mcp instructions <= MEMORY_INSTRUCTIONS_MAX_CHARS!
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
    expect(fullInstructions.length).toBeLessThanOrEqual(
      MEMORY_INSTRUCTIONS_MAX_CHARS,
    );
    await close(cCheck);
  });

  // ------------------------------------------------------------------ Codex v2 findings (1-6, 8-9)

  it("Codex v2 Finding 1: individual OAuth access-token revocation & live SQLite unixepoch() expiry abort write batch", async () => {
    const tok = await memoryToken(`m-v2-f1-${tag}@x.com`);
    const member = (await getUser(env, tok.member.userId)) as Member;
    const grantId = tok.accessToken.split(":")[1] ?? "";
    const tokenId = await oauthTokenIdOf(tok.accessToken);
    const tokenKey = `token:${member.id}:${grantId}:${tokenId}`;

    const guard = memoryCredentialGuardSql(memEnv(), member.id, {
      kind: "oauth_grant",
      grantId,
      tokenId,
      issuedAt: Date.now(),
    });
    // Must evaluate live SQLite unixepoch() inside SQL (never a precomputed JS timestamp!).
    expect(guard.sql).toContain("unixepoch()");
    expect(guard.sql).not.toMatch(/expires_at\s*(?:>|<=)\s*\?/);

    // 1. Live save succeeds while both grant and individual access token are live.
    const saved = await saveMemoryCore(
      memEnv(),
      member,
      {
        title: "Live token item",
        summary: "initial",
        body: "v1 body",
      },
      null,
      undefined,
      { writeGuard: guard },
    );
    expect(saved.output.version).toBe(1);

    // 2. Expire ONLY the individual access token in oauth_kv AFTER `guard` was constructed
    //    (grant stays live!), and verify the SAME `guard` aborts the write batch via unixepoch().
    await env.DB.prepare(
      `insert into oauth_kv (key, value, expires_at, metadata)
       values (?1, ?2, unixepoch() - 5, null)
       on conflict(key) do update set value = excluded.value, expires_at = excluded.expires_at`,
    )
      .bind(
        tokenKey,
        JSON.stringify({
          id: tokenId,
          grantId,
          userId: member.id,
          expiresAt: Math.floor(Date.now() / 1000) - 5,
        }),
      )
      .run();

    await expect(
      saveMemoryCore(
        memEnv(),
        member,
        {
          id: saved.output.id,
          expectedVersion: 1,
          title: "Expired token edit",
          summary: "must abort",
          body: "never written",
        },
        null,
        undefined,
        { writeGuard: guard },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Also verify `verifyMemoryWriteCredential` refuses when ONLY the individual access token
    // is deleted/revoked through oauthEnv (while the grant itself stays live!).
    await oauthEnv(memEnv()).OAUTH_KV.delete(tokenKey);
    await expect(
      verifyMemoryWriteCredential(memEnv(), member.id, {
        kind: "oauth_grant",
        grantId,
        tokenId,
        issuedAt: Date.now(),
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // 3. Also verify explicit `expiresAt` in the past fails via SQLite unixepoch() even in kv mode.
    const expGuard = memoryCredentialGuardSql(memEnv(), member.id, {
      kind: "oauth_grant",
      grantId,
      tokenId,
      expiresAt: Math.floor(Date.now() / 1000) - 10,
      issuedAt: Date.now(),
    });
    expect(expGuard.sql).toContain("unixepoch()");
    await expect(
      forgetMemory(
        memEnv(),
        member,
        { id: saved.output.id, expectedVersion: 1 },
        undefined,
        { writeGuard: expGuard },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("Codex v2 Finding 2: hosted billing suspension blocks memory writes atomically even while users.status stays active", async () => {
    const owner = await login(`m-v2-f2-owner-${tag}@x.com`, "owner");
    const u = await login(`m-v2-f2-mem-${tag}@x.com`, "member");
    const member = (await getUser(env, u.userId)) as Member;
    const hostedEnv = {
      ...memEnv(),
      HOSTED: "1",
      OWNER_EMAIL: `m-v2-f2-owner-${tag}@x.com`,
    } as unknown as Env;
    const fakeBilling = {
      fetch: async () => Response.json({ ok: true }),
    } as unknown as Fetcher;

    // Seed billing.plan = suspended while member's user row remains status='active'.
    const suspendedPlan = JSON.stringify({
      tier: "team",
      status: "suspended",
      trialEndsAt: null,
      graceUntil: null,
      version: 2,
      asOf: Date.now(),
    });
    const prevPlan = await env.DB.prepare(
      "select value from settings where key = ?",
    )
      .bind(PLAN_KEY)
      .first<{ value: string }>();
    try {
      await env.DB.prepare(
        `insert into settings (key, value) values (?1, ?2)
         on conflict (key) do update set value = excluded.value`,
      )
        .bind(PLAN_KEY, suspendedPlan)
        .run();

      await withBrokerProps({ props: { BILLING: fakeBilling } }, async () => {
        // Pre-write check refuses via canConnect, AND atomic saveMemoryCore refuses with zero rows!
        await expect(
          saveMemoryCore(
            hostedEnv,
            member,
            {
              project: "github.com/acme/suspended-write",
              title: "Suspended member rule",
              summary: "must leave zero rows",
              body: "never committed",
            },
            null,
          ),
        ).rejects.toMatchObject({ code: "unauthorized" });
      });

      // Confirm users.status is still active, yet ZERO rows were created.
      expect(
        (
          await env.DB.prepare("select status from users where id = ?")
            .bind(u.userId)
            .first<{ status: string }>()
        )?.status,
      ).toBe("active");
      expect(
        await countRows("select 1 from folders where space_id = ?", u.userId),
      ).toBe(0);
      expect(
        await countRows(
          "select 1 from memory_projects where user_id = ?",
          u.userId,
        ),
      ).toBe(0);
      expect(
        await countRows("select 1 from artifacts where space_id = ?", u.userId),
      ).toBe(0);
    } finally {
      if (prevPlan) {
        await env.DB.prepare("update settings set value = ? where key = ?")
          .bind(prevPlan.value, PLAN_KEY)
          .run();
      } else {
        await env.DB.prepare("delete from settings where key = ?")
          .bind(PLAN_KEY)
          .run();
      }
      void owner;
    }
  });

  it("Codex v2 Finding 3: refused memory edit (revoked mid-flight) NEVER mutates artifact_search", async () => {
    const u = await login(`m-v2-f3-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { id: patId } = await createPat(env, u.userId, "v2-f3-pat");
    const guard = memoryCredentialGuardSql(memEnv(), member.id, {
      kind: "pat",
      tokenId: patId,
      scope: "full",
    });

    const saved = await saveMemoryCore(
      memEnv(),
      member,
      {
        title: "Original Search Title",
        summary: "Original Search Summary",
        body: "original body",
      },
      null,
      undefined,
      { writeGuard: guard },
    );
    await indexVersionOrThrow(memEnv(), saved.output.id, 1);

    // 1. Delete FTS row to also prove seedSearchStmt does NOT re-seed on a refused edit.
    const rowid = (
      await env.DB.prepare("select rowid as r from artifacts where id = ?")
        .bind(saved.output.id)
        .first<{ r: number }>()
    )?.r;
    expect(rowid).toBeDefined();
    await env.DB.prepare("delete from artifact_search where rowid = ?")
      .bind(rowid)
      .run();

    // Revoke PAT mid-flight and attempt edit.
    await env.DB.prepare("update tokens set revoked_at = ? where id = ?")
      .bind(Date.now(), patId)
      .run();

    await expect(
      saveMemoryCore(
        memEnv(),
        member,
        {
          id: saved.output.id,
          expectedVersion: 1,
          title: "Refused Mutated Title",
          summary: "Refused Mutated Summary",
          body: "mutated body",
        },
        null,
        undefined,
        { writeGuard: guard },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // seedSearchStmt MUST NOT have inserted a row on the refused edit!
    expect(
      await countRows("select 1 from artifact_search where rowid = ?", rowid),
    ).toBe(0);

    // 2. Re-index original v1, then attempt another refused edit and verify syncTitleStmt
    //    does NOT mutate the existing FTS row!
    await indexVersionOrThrow(memEnv(), saved.output.id, 1);
    await env.DB.prepare(
      "update artifact_search set title = 'SENTINEL_FTS_TITLE' where rowid = ?",
    )
      .bind(rowid)
      .run();

    await expect(
      saveMemoryCore(
        memEnv(),
        member,
        {
          id: saved.output.id,
          expectedVersion: 1,
          title: "Another Refused Title",
          summary: "Another Refused Summary",
          body: "never written",
        },
        null,
        undefined,
        { writeGuard: guard },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // If syncTitleStmt had run unguarded, it would have overwritten SENTINEL_FTS_TITLE!
    const ftsAfter = await env.DB.prepare(
      "select title, description from artifact_search where rowid = ?",
    )
      .bind(rowid)
      .first<{ title: string; description: string }>();
    expect(ftsAfter?.title).toBe("SENTINEL_FTS_TITLE");
    expect(ftsAfter?.description).toBe("Original Search Summary");
  });

  it("Codex v2 Finding 4: memory_search filters held asks and recipient holds so masked words never leak", async () => {
    const sender = await login(`m-v2-f4-sender-${tag}@x.com`);
    const receiver = await login(`m-v2-f4-recv-${tag}@x.com`);
    const senderMember = (await getUser(env, sender.userId)) as Member;
    const recvMember = (await getUser(env, receiver.userId)) as Member;

    const sharedDoc = await publish(
      memEnv(),
      senderMember,
      {
        title: "Held Words Doc",
        format: "markdown",
        content: "doc content",
        visibility: "team",
      } as never,
      null,
    );

    const threadId = newId();
    const heldCommentId = newId();
    const heldAskCommentId = newId();
    const visibleCommentId = newId();
    const heldToken = `heldsecret${tag}`;
    const heldAskToken = `heldasksecret${tag}`;
    const visibleToken = `visibleword${tag}`;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    // Seed user_words entries (trigger populates user_words_search automatically from keywords):
    // one held via held_request_items, one held via artifact_asks.held = 1, and one unheld control.
    const reqId = newId();
    await env.DB.batch([
      env.DB.prepare(
        `insert into user_words (user_id, kind, artifact_id, thread_id, comment_id, question, text, option_label, guest_question, guest_text, guest_option_label, at, eligible, keywords, guest_keywords)
         values (?1, 'typed_comment', ?2, ?3, ?4, null, ?5, null, null, ?5, null, ?6, 0, ?7, ?7)`,
      ).bind(
        sender.userId,
        sharedDoc.id,
        threadId,
        heldCommentId,
        `Secret held request ${heldToken}`,
        nowIso,
        JSON.stringify([heldToken]),
      ),
      env.DB.prepare(
        `insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at)
         values (?1, ?2, ?3, ?4, ?5, ?5)`,
      ).bind(reqId, receiver.userId, sender.userId, sharedDoc.id, now),
      env.DB.prepare(
        `insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, state, created_at, expires_at)
         values (?1, ?2, ?3, ?4, 'agent:recv', 'mention', 'held', ?5, ?6)`,
      ).bind(reqId, reqId, threadId, heldCommentId, now, now + 86_400_000),
      env.DB.prepare(
        `insert into user_words (user_id, kind, artifact_id, thread_id, comment_id, question, text, option_label, guest_question, guest_text, guest_option_label, at, eligible, keywords, guest_keywords)
         values (?1, 'decision', ?2, ?3, ?4, ?5, ?5, 'Approve', ?5, ?5, 'Approve', ?6, 0, ?7, ?7)`,
      ).bind(
        sender.userId,
        sharedDoc.id,
        threadId,
        heldAskCommentId,
        `Approve held ask ${heldAskToken}?`,
        nowIso,
        JSON.stringify([heldAskToken]),
      ),
      env.DB.prepare(
        `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, held)
         values (?1, ?2, ?3, ?4, 1, 0, 1)`,
      ).bind(sharedDoc.id, threadId, heldAskCommentId, receiver.userId),
      env.DB.prepare(
        `insert into user_words (user_id, kind, artifact_id, thread_id, comment_id, question, text, option_label, guest_question, guest_text, guest_option_label, at, eligible, keywords, guest_keywords)
         values (?1, 'typed_comment', ?2, ?3, ?4, null, ?5, null, null, ?5, null, ?6, 0, ?7, ?7)`,
      ).bind(
        sender.userId,
        sharedDoc.id,
        threadId,
        visibleCommentId,
        `Publicly visible comment ${visibleToken}`,
        nowIso,
        JSON.stringify([visibleToken]),
      ),
    ]);

    // Receiver MUST NOT see either held request comment OR held ask in workspace memorySearch!
    const rHeld = await memorySearch(
      memEnv(),
      mintMcpCaller(recvMember),
      { q: heldToken, scopes: ["threads", "decisions"] },
      { allowWorkspace: true },
    );
    expect(rHeld.hits).toEqual([]);

    const rHeldAsk = await memorySearch(
      memEnv(),
      mintMcpCaller(recvMember),
      { q: heldAskToken, scopes: ["threads", "decisions"] },
      { allowWorkspace: true },
    );
    expect(rHeldAsk.hits).toEqual([]);

    // Receiver DOES see the unheld control comment.
    const rVis = await memorySearch(
      memEnv(),
      mintMcpCaller(recvMember),
      { q: visibleToken, scopes: ["threads"] },
      { allowWorkspace: true },
    );
    expect(rVis.hits).toHaveLength(1);

    // Sender (not held) still sees their own words.
    const sHeld = await memorySearch(
      memEnv(),
      mintMcpCaller(senderMember),
      { q: heldToken, scopes: ["threads"] },
      { allowWorkspace: true },
    );
    expect(sHeld.hits).toHaveLength(1);
  });

  it("Codex v2 Finding 5: post-R2 live recheck refuses revoked credential & mid-flight restriction even on public artifacts", async () => {
    const u = await login(`m-v2-f5-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { id: patId } = await createPat(env, u.userId, "v2-f5-pat");
    const pubArt = await publish(
      memEnv(),
      member,
      {
        title: "Public Recheck Doc",
        format: "markdown",
        content: "public line 1\npublic line 2",
        visibility: "public",
      } as never,
      null,
    );

    // 1. Revoke PAT mid-flight during R2 fetch -> MUST refuse with unauthorized even though artifact is public!
    const racingPatEnv = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (...args: Parameters<R2Bucket["get"]>) => {
              const obj = await target.get(...args);
              await env.DB.prepare(
                "update tokens set revoked_at = ? where id = ?",
              )
                .bind(Date.now(), patId)
                .run();
              return obj;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      memoryRead(
        racingPatEnv,
        mintMcpCaller(member),
        { kind: "artifact", id: pubArt.id },
        undefined,
        {
          credential: { kind: "pat", tokenId: patId, scope: "full" },
          allowWorkspace: true,
        },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // 2. Restrict member mid-flight during R2 fetch (with a fresh live PAT) -> MUST refuse even on public artifact!
    const { id: livePatId } = await createPat(env, u.userId, "v2-f5-pat2");
    const racingRestrictEnv = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (...args: Parameters<R2Bucket["get"]>) => {
              const obj = await target.get(...args);
              await env.DB.prepare(
                "update users set restricted_manual = 1 where id = ?",
              )
                .bind(u.userId)
                .run();
              return obj;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      memoryRead(
        racingRestrictEnv,
        mintMcpCaller(member),
        { kind: "artifact", id: pubArt.id },
        undefined,
        {
          credential: { kind: "pat", tokenId: livePatId, scope: "full" },
          allowWorkspace: true,
        },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("Codex v2 Finding 6: L0 approval is bound to confirmed version + title; dashboard rename & version restore clear always-on", async () => {
    const u = await login(`m-v2-f6-${tag}@x.com`);
    const { token: pat } = await createPat(env, u.userId, "v2-f6-pat");
    const c = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    try {
      // Save v1 and confirm always-on.
      const s1 = asResult(
        await c.callTool({
          name: "save_memory",
          arguments: {
            title: "Confirmed Rule V1",
            summary: "s1",
            body: "Safe confirmed wording v1",
            alwaysOn: true,
          },
        }),
      ).structuredContent as unknown as SaveMemoryOutput;
      const p1 = s1.alwaysOnProposal;
      if (!p1) throw new Error("expected p1");
      const ok1 = await api(
        app,
        `/api/v1/artifacts/${p1.artifactId}/comments/${p1.threadId}/comments/${p1.commentId}/answer`,
        u.cookie,
        {
          method: "POST",
          body: {
            optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p1.proposalId}`,
          },
        },
        memEnv(),
      );
      expect(ok1.status).toBe(200);

      // Verify confirmed v1 IS in L0 instructions.
      const cL0 = await connect(pat, { url: MEMORY_URL, env: memEnv() });
      expect(cL0.getInstructions() ?? "").toContain("Confirmed Rule V1");
      await close(cL0);

      // 1. Dashboard rename (PATCH /api/v1/artifacts/:id) MUST clear always_on and NEVER inject renamed title!
      const renameRes = await api(
        app,
        `/api/v1/artifacts/${s1.id}`,
        u.cookie,
        {
          method: "PATCH",
          body: { title: "Injected Unconfirmed Title" },
        },
        memEnv(),
      );
      expect(renameRes.status).toBe(200);
      const cAfterRename = await connect(pat, {
        url: MEMORY_URL,
        env: memEnv(),
      });
      expect(cAfterRename.getInstructions() ?? "").not.toContain(
        "Injected Unconfirmed Title",
      );
      await close(cAfterRename);

      // 2. Save v2, confirm v2 as always-on, then dashboard-restore v1 -> MUST clear always_on!
      const s2 = asResult(
        await c.callTool({
          name: "save_memory",
          arguments: {
            id: s1.id,
            expectedVersion: 1,
            title: "Confirmed Rule V2",
            summary: "s2",
            body: "Safe confirmed wording v2",
            alwaysOn: true,
          },
        }),
      ).structuredContent as unknown as SaveMemoryOutput;
      const p2 = s2.alwaysOnProposal;
      if (!p2) throw new Error("expected p2");
      const ok2 = await api(
        app,
        `/api/v1/artifacts/${p2.artifactId}/comments/${p2.threadId}/comments/${p2.commentId}/answer`,
        u.cookie,
        {
          method: "POST",
          body: {
            optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p2.proposalId}`,
          },
        },
        memEnv(),
      );
      expect(ok2.status).toBe(200);

      const restoreRes = await api(
        app,
        `/api/v1/artifacts/${s1.id}/versions/1/restore`,
        u.cookie,
        { method: "POST" },
        memEnv(),
      );
      expect(restoreRes.status).toBeLessThan(300);
      const cAfterRestore = await connect(pat, {
        url: MEMORY_URL,
        env: memEnv(),
      });
      expect(cAfterRestore.getInstructions() ?? "").not.toContain(
        "Safe confirmed wording v1",
      );
      expect(cAfterRestore.getInstructions() ?? "").not.toContain(
        "Confirmed Rule V2",
      );
      await close(cAfterRestore);

      // 3. Defense-in-depth: even if memory_meta.always_on = 1 with stale version/title, SQL binding rejects it!
      await env.DB.prepare(
        "update memory_meta set always_on = 1, always_on_version = 2, always_on_title = 'Confirmed Rule V2' where artifact_id = ?",
      )
        .bind(s1.id)
        .run();
      const loaded = asResult(
        await c.callTool({ name: "load_memory", arguments: {} }),
      ).structuredContent as unknown as LoadMemoryOutput;
      expect(loaded.global.alwaysOn).toEqual([]);
      const cStale = await connect(pat, { url: MEMORY_URL, env: memEnv() });
      expect(cStale.getInstructions() ?? "").not.toContain(
        "Safe confirmed wording v1",
      );
      await close(cStale);
    } finally {
      await close(c);
    }
  });

  it("Codex v2 Finding 8: bounded version history query caps BOTH ends so concurrent publishes cannot exceed 20 versions", async () => {
    const u = await login(`m-v2-f8-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const art = await publish(
      memEnv(),
      member,
      {
        title: "Concurrent Versions Doc",
        format: "markdown",
        content: "body",
        message: "v1-initial",
      } as never,
      null,
    );
    const now = Date.now();
    const seed: D1PreparedStatement[] = [];
    for (let v = 2; v <= 20; v++) {
      seed.push(
        env.DB.prepare(
          `insert into versions (artifact_id, version, entry, manifest, language, message, created_by, created_at, format)
           values (?1, ?2, 'index.md', '[]', null, ?3, ?4, ?5, 'markdown')`,
        ).bind(art.id, v, `v${v}-filler`, member.id, now + v),
      );
    }
    seed.push(
      env.DB.prepare(
        "update artifacts set current_version = 20 where id = ?",
      ).bind(art.id),
    );
    await env.DB.batch(seed);

    // Insert concurrent versions 21..30 right before the version-history query runs
    // (after candMap captured cur = 20) — upper bound `between minV and maxV` MUST cap at 20!
    const concurrentNeedle = `concurrent-v25-${tag}`;
    let injected = false;
    const racingEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (q: string) => {
              const st = target.prepare(q);
              if (
                !injected &&
                q.includes("versions.version between json_extract")
              ) {
                injected = true;
                return new Proxy(st, {
                  get(stTarget, stProp) {
                    if (stProp === "all") {
                      return async () => {
                        const burst: D1PreparedStatement[] = [];
                        for (let v = 21; v <= 30; v++) {
                          burst.push(
                            target
                              .prepare(
                                `insert into versions (artifact_id, version, entry, manifest, language, message, created_by, created_at, format)
                                 values (?1, ?2, 'index.md', '[]', null, ?3, ?4, ?5, 'markdown')`,
                              )
                              .bind(
                                art.id,
                                v,
                                v === 25 ? concurrentNeedle : `burst-v${v}`,
                                member.id,
                                now + v,
                              ),
                          );
                        }
                        burst.push(
                          target
                            .prepare(
                              "update artifacts set current_version = 30 where id = ?",
                            )
                            .bind(art.id),
                        );
                        await target.batch(burst);
                        return stTarget.all();
                      };
                    }
                    const sv = Reflect.get(stTarget, stProp, stTarget);
                    return typeof sv === "function" ? sv.bind(stTarget) : sv;
                  },
                });
              }
              return st;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const { memorySearch } = await import("../src/page-reads/index.js");
    const res = await memorySearch(
      racingEnv,
      mintMcpCaller(member),
      {
        q: concurrentNeedle,
        scopes: ["versions"],
      },
      { allowWorkspace: true },
    );
    expect(injected).toBe(true);
    // Version 25 was beyond candMap's maxV=20 cap, so the bounded query did NOT scan > 20 versions!
    expect(res.hits).toEqual([]);
  });

  it("Codex v2 Finding 9: memory_read reads full >64 KiB text artifacts without truncation so later lines and totalLines are exact", async () => {
    const u = await login(`m-v2-f9-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // Build a ~110 KiB markdown artifact with 1,500 lines (line 1450 is well past 64 KiB!).
    const pad = "x".repeat(60);
    const lines = Array.from(
      { length: 1500 },
      (_, idx) => `L${String(idx + 1).padStart(4, "0")}: ${pad}`,
    );
    const marker = `PAST_64K_MARKER_${tag}`;
    lines[1449] = `L1450: ${marker}`;
    const fullText = lines.join("\n");
    expect(new TextEncoder().encode(fullText).byteLength).toBeGreaterThan(
      90 * 1024,
    );

    const bigArt = await publish(
      memEnv(),
      member,
      {
        title: "Large Text Artifact >64KiB",
        format: "markdown",
        content: fullText,
      } as never,
      null,
    );

    const read = await memoryRead(
      memEnv(),
      mintMcpCaller(member),
      {
        kind: "artifact",
        id: bigArt.id,
        fromLine: 1448,
        maxLines: 5,
      },
      undefined,
      { allowWorkspace: true },
    );
    expect(read.kind).toBe("artifact");
    if (read.kind === "artifact") {
      expect(read.totalLines).toBe(1500);
      expect(read.fromLine).toBe(1448);
      expect(read.toLine).toBe(1452);
      expect(read.content).toContain(marker);
    }
  });
});

describe("PR #4228 Codex v3 regression suite (Findings 2, 3, 4, 5, 6, 7, 9)", () => {
  it("Codex v3 Finding 2: KV & dual OAuth modes re-verify live KV grant before commit, and D1 mode requires live D1 grant row", async () => {
    // 1. KV mode: grant exists at pre-check, then deleted directly in KV (NO D1 tombstone!)
    //    during R2 materialize right before db.batch commit -> MUST refuse with unauthorized & 0 rows!
    const uKv = await login(`m-v3-f2-kv-${tag}@x.com`);
    const kvEnv = { ...memEnv(), OAUTH_STORE: "kv" } as Env;
    const { accessToken: kvAccess } = await memoryToken(
      `m-v3-f2-kv-${tag}@x.com`,
      "KV Memory Agent",
      uKv,
      kvEnv,
    );
    const kvGrantId = kvAccess.split(":")[1] as string;
    const kvTokenId = await oauthTokenIdOf(kvAccess);
    const kvCred = {
      kind: "oauth_grant" as const,
      grantId: kvGrantId,
      tokenId: kvTokenId,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      issuedAt: Date.now() + 10_000,
    };
    const kvMember = await verifyMemoryWriteCredential(
      kvEnv,
      uKv.userId,
      kvCred,
    );
    let deletedKvGrant = false;
    const kvRacingEnv = {
      ...kvEnv,
      FILES: new Proxy(kvEnv.FILES, {
        get(target, prop) {
          if (prop === "put") {
            return async (...args: Parameters<R2Bucket["put"]>) => {
              const out = await target.put(...args);
              if (!deletedKvGrant) {
                deletedKvGrant = true;
                // Delete directly in raw KV (no D1 oauth_kv tombstone) mid-flight!
                await (kvEnv.OAUTH_KV as KVNamespace).delete(
                  `grant:${uKv.userId}:${kvGrantId}`,
                );
              }
              return out;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;
    const kvGuard = memoryCredentialGuardSql(kvRacingEnv, kvMember.id, kvCred);
    await expect(
      saveMemoryCore(
        kvRacingEnv,
        kvMember,
        { title: "KV revoked", summary: "s", body: "never commit" },
        null,
        undefined,
        { writeGuard: kvGuard },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(deletedKvGrant).toBe(true);
    expect(
      await countRows("select 1 from folders where space_id = ?", kvMember.id),
    ).toBe(0);
    expect(
      await countRows(
        "select 1 from artifacts where space_id = ?",
        kvMember.id,
      ),
    ).toBe(0);

    // 2. Dual mode: KV-only legacy grant (present in KV, absent from D1 oauth_kv)
    //    expired/deleted in KV before commit -> MUST refuse with unauthorized & 0 rows!
    const uDual = await login(`m-v3-f2-dual-${tag}@x.com`);
    const dualEnv = { ...memEnv(), OAUTH_STORE: "dual" } as Env;
    const dualGrantId = newId();
    const dualTokenId = await oauthTokenIdOf(
      `${uDual.userId}:${dualGrantId}:sec`,
    );
    await (dualEnv.OAUTH_KV as KVNamespace).put(
      `grant:${uDual.userId}:${dualGrantId}`,
      JSON.stringify({
        id: dualGrantId,
        userId: uDual.userId,
        clientId: "dual-client",
        resource: MEMORY_URL,
      }),
    );
    await (dualEnv.OAUTH_KV as KVNamespace).put(
      `token:${uDual.userId}:${dualGrantId}:${dualTokenId}`,
      JSON.stringify({
        id: dualTokenId,
        grantId: dualGrantId,
        userId: uDual.userId,
        audience: MEMORY_URL,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    );
    const dualCred = {
      kind: "oauth_grant" as const,
      grantId: dualGrantId,
      tokenId: dualTokenId,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      issuedAt: Date.now() + 10_000,
    };
    const dualMember = await verifyMemoryWriteCredential(
      dualEnv,
      uDual.userId,
      dualCred,
    );
    let expiredDualGrant = false;
    const dualRacingEnv = {
      ...dualEnv,
      FILES: new Proxy(dualEnv.FILES, {
        get(target, prop) {
          if (prop === "put") {
            return async (...args: Parameters<R2Bucket["put"]>) => {
              const out = await target.put(...args);
              if (!expiredDualGrant) {
                expiredDualGrant = true;
                // Overwrite KV grant with an expired expiresAt right before commit!
                await (dualEnv.OAUTH_KV as KVNamespace).put(
                  `grant:${uDual.userId}:${dualGrantId}`,
                  JSON.stringify({
                    id: dualGrantId,
                    userId: uDual.userId,
                    clientId: "dual-client",
                    resource: MEMORY_URL,
                    expiresAt: Math.floor(Date.now() / 1000) - 5,
                  }),
                );
              }
              return out;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;
    const dualGuard = memoryCredentialGuardSql(
      dualRacingEnv,
      dualMember.id,
      dualCred,
    );
    await expect(
      saveMemoryCore(
        dualRacingEnv,
        dualMember,
        { title: "Dual expired", summary: "s", body: "never commit" },
        null,
        undefined,
        { writeGuard: dualGuard },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(expiredDualGrant).toBe(true);
    expect(
      await countRows(
        "select 1 from artifacts where space_id = ?",
        dualMember.id,
      ),
    ).toBe(0);

    // 3. D1 mode: SQL guard requires the live D1 grant row (`oauth_kv`).
    const uD1 = await login(`m-v3-f2-d1-${tag}@x.com`);
    const d1Env = { ...memEnv(), OAUTH_STORE: "d1" } as Env;
    const d1GrantId = newId();
    const d1TokenId = await oauthTokenIdOf(`${uD1.userId}:${d1GrantId}:sec`);
    const d1Member = (await getUser(d1Env, uD1.userId)) as Member;
    const d1Cred = {
      kind: "oauth_grant" as const,
      grantId: d1GrantId,
      tokenId: d1TokenId,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      issuedAt: Date.now() + 10_000,
    };
    // Token row exists in D1, but grant row is MISSING -> D1 SQL guard MUST refuse!
    await env.DB.prepare(
      `insert into oauth_kv (key, value, expires_at, metadata) values (?1, ?2, ?3, null)`,
    )
      .bind(
        `token:${uD1.userId}:${d1GrantId}:${d1TokenId}`,
        JSON.stringify({
          id: d1TokenId,
          grantId: d1GrantId,
          userId: uD1.userId,
        }),
        Math.floor(Date.now() / 1000) + 3600,
      )
      .run();
    const d1Guard = memoryCredentialGuardSql(d1Env, d1Member.id, d1Cred);
    await expect(
      saveMemoryCore(
        d1Env,
        d1Member,
        { title: "D1 missing grant", summary: "s", body: "never commit" },
        null,
        undefined,
        { writeGuard: d1Guard },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      await countRows(
        "select 1 from artifacts where space_id = ?",
        d1Member.id,
      ),
    ).toBe(0);
  });

  it("Codex v3 Finding 3: allocateVersion shares one atomic guard (bump + version insert via changes() = 1) and publish refuses mismatched changes", async () => {
    const u = await login(`m-v3-f3-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const art = await publish(
      memEnv(),
      member,
      { title: "Atomic Version", format: "markdown", content: "v1" } as never,
      null,
    );

    // 1. Failing guard on Statement 1 -> Statement 1 bumps 0 rows, Statement 2 inserts 0 rows (changes() = 0).
    const denied = await env.DB.batch<{ current_version: number }>(
      allocateVersion(env.DB, {
        id: art.id,
        now: Date.now(),
        agent: null,
        userId: member.id,
        format: "markdown",
        entry: "index.md",
        manifest: "[]",
        language: null,
        message: "blocked",
        guard: " and 0",
        guardArgs: [],
      }),
    );
    expect(denied[0]?.results).toEqual([]);
    expect(denied[1]?.meta?.changes).toBe(0);
    expect(
      await env.DB.prepare("select current_version from artifacts where id = ?")
        .bind(art.id)
        .first<{ current_version: number }>(),
    ).toEqual({ current_version: 1 });

    // 2. Passing guard on Statement 1 -> Statement 2 checks `changes() = 1` (never re-evaluating a ticking unixepoch() guard!),
    //    so Statement 2 ALWAYS inserts v2 whenever Statement 1 advances current_version to 2.
    const stmts = allocateVersion(env.DB, {
      id: art.id,
      now: Date.now() + 1,
      agent: null,
      userId: member.id,
      format: "markdown",
      entry: "index.md",
      manifest: "[]",
      language: null,
      message: "v2",
      guard: " and ? > unixepoch()",
      guardArgs: [Math.floor(Date.now() / 1000) + 60],
    });
    const ok = await env.DB.batch<{ current_version: number }>(stmts);
    expect(ok[0]?.results[0]?.current_version).toBe(2);
    expect(ok[1]?.meta?.changes).toBe(1);
    expect(
      await countRows(
        "select 1 from versions where artifact_id = ? and version = 2",
        art.id,
      ),
    ).toBe(1);

    // 3. Defensive check in publish() for guarded memory writes: if a batch ever
    //    reported a bumped version without inserting the version row, publish
    //    rejects with internal and NEVER deletes R2 files after commit.
    let deletedR2AfterCommit = false;
    const brokenEnv = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "delete") {
            return async (...args: Parameters<R2Bucket["delete"]>) => {
              deletedR2AfterCommit = true;
              return target.delete(...args);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (batchStmts: D1PreparedStatement[]) => {
              const fake = batchStmts.map(() => ({
                results: [],
                success: true,
                meta: { changes: 0 },
              }));
              // Simulate pinLegacy + bump returning current_version=3 while version insert wrote 0 rows.
              const bumpIdx = 1;
              fake[bumpIdx] = {
                results: [{ current_version: 3 }],
                success: true,
                meta: { changes: 1 },
              } as never;
              fake[bumpIdx + 1] = {
                results: [],
                success: true,
                meta: { changes: 0 },
              };
              return fake;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;
    await expect(
      publishNative(
        brokenEnv,
        member,
        {
          id: art.id,
          format: "markdown",
          content: "v3",
          expectedVersion: 2,
        } as never,
        null,
        undefined,
        "version",
        { writeGuard: { sql: "1 = 1", params: [] } },
      ),
    ).rejects.toMatchObject({ code: "internal" });
    expect(deletedR2AfterCommit).toBe(false);
  });

  it("Codex v3 Finding 4: mid-request billing downgrade (team -> solo or solo -> lapsed viewOnly) atomically aborts memory create with 0 rows written", async () => {
    const ownerEmail = `m-v3-f4-owner-${tag}@x.com`;
    const memberEmail = `m-v3-f4-member-${tag}@x.com`;
    const ownerLogin = await login(ownerEmail, "owner");
    const memberLogin = await login(memberEmail, "member");
    const hostedEnv = {
      ...memEnv(),
      HOSTED: "1",
      TIER: "team",
      OWNER_EMAIL: ownerEmail,
    } as Env;
    const billingStub = {
      fetch: async () => new Response("{}", { status: 200 }),
    } as unknown as Fetcher;

    const setPlan = async (plan: Record<string, unknown>) => {
      await env.DB.prepare(
        `insert into settings (key, value) values (?1, ?2)
         on conflict(key) do update set value = excluded.value`,
      )
        .bind(PLAN_KEY, JSON.stringify(plan))
        .run();
    };

    try {
      await withBrokerProps({ props: { BILLING: billingStub } }, async () => {
        // Case A: Non-billing-contact member starts save_memory on Team active;
        // mid-request (during R2 put) instance downgrades to Solo active (NOT suspended!).
        await setPlan({
          tier: "team",
          status: "active",
          trialEndsAt: null,
          graceUntil: null,
          version: 2,
          asOf: Date.now(),
        });
        const liveMember = (await getUser(
          hostedEnv,
          memberLogin.userId,
        )) as Member;
        let downgradedToSolo = false;
        const racingEnvA = {
          ...hostedEnv,
          FILES: new Proxy(hostedEnv.FILES, {
            get(target, prop) {
              if (prop === "put") {
                return async (...args: Parameters<R2Bucket["put"]>) => {
                  const out = await target.put(...args);
                  if (!downgradedToSolo) {
                    downgradedToSolo = true;
                    await setPlan({
                      tier: "solo",
                      status: "active",
                      trialEndsAt: null,
                      graceUntil: null,
                      version: 3,
                      asOf: Date.now(),
                    });
                  }
                  return out;
                };
              }
              const v = Reflect.get(target, prop, target);
              return typeof v === "function" ? v.bind(target) : v;
            },
          }),
        } as unknown as Env;
        await expect(
          saveMemoryCore(
            racingEnvA,
            liveMember,
            {
              title: "Downgrade blocked",
              summary: "s",
              body: "must not commit",
            },
            null,
          ),
        ).rejects.toMatchObject({ code: "plan_required" });
        expect(downgradedToSolo).toBe(true);
        expect(
          await countRows(
            "select 1 from folders where space_id = ?",
            liveMember.id,
          ),
        ).toBe(0);
        expect(
          await countRows(
            "select 1 from artifacts where space_id = ?",
            liveMember.id,
          ),
        ).toBe(0);

        // Case B: Billing contact owner starts save_memory on Solo active;
        // mid-request instance lapses into unpaid Solo viewOnly -> MUST block even owner!
        await setPlan({
          tier: "solo",
          status: "active",
          trialEndsAt: null,
          graceUntil: null,
          version: 4,
          asOf: Date.now(),
        });
        const liveOwner = (await getUser(
          hostedEnv,
          ownerLogin.userId,
        )) as Member;
        let lapsedSolo = false;
        const racingEnvB = {
          ...hostedEnv,
          FILES: new Proxy(hostedEnv.FILES, {
            get(target, prop) {
              if (prop === "put") {
                return async (...args: Parameters<R2Bucket["put"]>) => {
                  const out = await target.put(...args);
                  if (!lapsedSolo) {
                    lapsedSolo = true;
                    await setPlan({
                      tier: "solo",
                      status: "lapsed",
                      trialEndsAt: null,
                      graceUntil: null,
                      version: 5,
                      asOf: Date.now(),
                    });
                  }
                  return out;
                };
              }
              const v = Reflect.get(target, prop, target);
              return typeof v === "function" ? v.bind(target) : v;
            },
          }),
        } as unknown as Env;
        await expect(
          saveMemoryCore(
            racingEnvB,
            liveOwner,
            {
              title: "Lapsed solo blocked",
              summary: "s",
              body: "must not commit",
            },
            null,
          ),
        ).rejects.toMatchObject({ code: "plan_read_only" });
        expect(lapsedSolo).toBe(true);
        expect(
          await countRows(
            "select 1 from folders where space_id = ?",
            liveOwner.id,
          ),
        ).toBe(0);
        expect(
          await countRows(
            "select 1 from artifacts where space_id = ?",
            liveOwner.id,
          ),
        ).toBe(0);
      });
    } finally {
      await env.DB.prepare("delete from settings where key = ?1")
        .bind(PLAN_KEY)
        .run();
    }
  });

  it("Codex v3 Finding 5: memory_search hides lapsed held mentions identically to pending holds", async () => {
    const sender = await login(`m-v3-f5-sender-${tag}@x.com`);
    const receiver = await login(`m-v3-f5-recv-${tag}@x.com`);
    const senderMember = (await getUser(env, sender.userId)) as Member;
    const receiverMember = (await getUser(env, receiver.userId)) as Member;

    const shared = await publish(
      memEnv(),
      senderMember,
      {
        title: "Lapsed Hold Page",
        format: "markdown",
        content: "hello",
        visibility: "private",
      } as never,
      null,
    );
    await putShare(memEnv(), senderMember, shared.id, {
      email: receiverMember.email,
      role: "commenter",
    });

    const threadId = newId();
    const commentId = newId();
    const secretTerm = `lapsedsecret${tag}`;
    const now = Date.now();
    const reqId = newId();
    const itemId = newId();

    const insWord = await env.DB.prepare(
      `insert into user_words (kind, user_id, artifact_id, thread_id, comment_id, text, guest_text, at, eligible, keywords, guest_keywords)
       values ('typed_comment', ?1, ?2, ?3, ?4, ?5, ?5, ?6, 1, '[]', '[]') returning id`,
    )
      .bind(
        sender.userId,
        shared.id,
        threadId,
        commentId,
        `Confidential mention ${secretTerm}`,
        new Date(now).toISOString(),
      )
      .first<{ id: number }>();
    const entryId = insWord?.id as number;

    await env.DB.batch([
      env.DB.prepare(
        `insert into user_words_search (entry_id, guest, term) values (?1, 0, ?2)`,
      ).bind(entryId, secretTerm),
      env.DB.prepare(
        `insert into held_requests (id, sender_id, receiver_id, artifact_id, created_at, last_at)
         values (?1, ?2, ?3, ?4, ?5, ?5)`,
      ).bind(
        reqId,
        sender.userId,
        receiver.userId,
        shared.id,
        now - 8 * 86_400_000,
      ),
      env.DB.prepare(
        `insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, state, created_at, expires_at)
         values (?1, ?2, ?3, ?4, 'default', 'mention', 'lapsed', ?5, ?6)`,
      ).bind(
        itemId,
        reqId,
        threadId,
        commentId,
        now - 8 * 86_400_000,
        now - 86_400_000,
      ),
    ]);

    // Lapsed hold MUST NOT leak to the recipient's workspace memorySearch!
    const hidden = await memorySearch(
      memEnv(),
      mintMcpCaller(receiverMember),
      {
        q: secretTerm,
        scopes: ["threads"],
      },
      { allowWorkspace: true },
    );
    expect(hidden.hits).toEqual([]);

    // Sanity check: once explicitly 'allowed', the same comment IS searchable.
    await env.DB.prepare(
      "update held_request_items set state = 'allowed' where id = ?1",
    )
      .bind(itemId)
      .run();
    const visible = await memorySearch(
      memEnv(),
      mintMcpCaller(receiverMember),
      {
        q: secretTerm,
        scopes: ["threads"],
      },
      { allowWorkspace: true },
    );
    expect(visible.hits.length).toBe(1);
    expect(visible.hits[0]?.snippet).toContain(secretTerm);
  });

  it("Codex v3 Finding 6: re-verifies live credential & member eligibility AFTER reading R2/D1 before releasing L0 instructions, project memory bodies, or search hits", async () => {
    // 6a. loadAlwaysOnForInstructions: PAT revoked during R2 body read -> MUST refuse with unauthorized (never release L0!)
    const uA = await login(`m-v3-f6a-${tag}@x.com`);
    const memberA = (await getUser(env, uA.userId)) as Member;
    const patA = await createPat(env, uA.userId, "f6a-pat");
    const savedA = await saveMemory(
      memEnv(),
      memberA,
      {
        title: "Secret L0 Rule",
        summary: "always on",
        body: "NEVER_LEAK_L0_BODY",
        alwaysOn: true,
      },
      null,
    );
    const propA = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      savedA.alwaysOnProposal?.artifactId as string,
      savedA.alwaysOnProposal?.threadId as string,
      savedA.alwaysOnProposal?.commentId as string,
    );
    await confirmMemoryAlwaysOnProposal(
      memEnv(),
      propA as NonNullable<typeof propA>,
    );

    let revokedDuringL0 = false;
    const racingEnvA = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (...args: Parameters<R2Bucket["get"]>) => {
              const obj = await target.get(...args);
              if (!revokedDuringL0) {
                revokedDuringL0 = true;
                await env.DB.prepare(
                  "update tokens set revoked_at = ?1 where id = ?2",
                )
                  .bind(Date.now(), patA.id)
                  .run();
              }
              return obj;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      loadAlwaysOnForInstructions(racingEnvA, memberA.id, undefined, {
        credential: { kind: "pat", tokenId: patA.id, scope: "full" },
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(revokedDuringL0).toBe(true);

    // 6b. loadMemory (project memory bodies): PAT revoked during R2 project body read -> MUST refuse!
    const uB = await login(`m-v3-f6b-${tag}@x.com`);
    const memberB = (await getUser(env, uB.userId)) as Member;
    const patB = await createPat(env, uB.userId, "f6b-pat");
    await saveMemory(
      memEnv(),
      memberB,
      {
        project: "github.com/acme/f6b",
        title: "Secret Project Memory",
        summary: "proj",
        body: "NEVER_LEAK_PROJECT_BODY",
      },
      null,
    );
    let revokedDuringProj = false;
    const racingEnvB = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (...args: Parameters<R2Bucket["get"]>) => {
              const obj = await target.get(...args);
              if (!revokedDuringProj) {
                revokedDuringProj = true;
                await env.DB.prepare(
                  "update tokens set revoked_at = ?1 where id = ?2",
                )
                  .bind(Date.now(), patB.id)
                  .run();
              }
              return obj;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      loadMemory(
        racingEnvB,
        memberB,
        { project: "github.com/acme/f6b" },
        undefined,
        { credential: { kind: "pat", tokenId: patB.id, scope: "full" } },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(revokedDuringProj).toBe(true);

    // 6c. memorySearch: member suspended / PAT revoked AFTER FTS query reads hits, BEFORE returning hits -> MUST refuse!
    const uC = await login(`m-v3-f6c-${tag}@x.com`);
    const memberC = (await getUser(env, uC.userId)) as Member;
    const patC = await createPat(env, uC.userId, "f6c-pat");
    const uniqueToken = `f6csearch${tag}`;
    const savedC = await saveMemory(
      memEnv(),
      memberC,
      {
        title: `Searchable ${uniqueToken}`,
        summary: uniqueToken,
        body: `Body ${uniqueToken}`,
      },
      null,
    );
    await indexVersionOrThrow(memEnv(), savedC.id, savedC.version);

    let revokedDuringSearch = false;
    const wrapStmt = (st: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(st, {
        get(stTarget, stProp) {
          if (stProp === "bind") {
            return (...bindArgs: unknown[]) =>
              wrapStmt(stTarget.bind(...bindArgs));
          }
          if (stProp === "all") {
            return async () => {
              const out = await stTarget.all();
              if (!revokedDuringSearch) {
                revokedDuringSearch = true;
                await env.DB.prepare(
                  "update tokens set revoked_at = ?1 where id = ?2",
                )
                  .bind(Date.now(), patC.id)
                  .run();
              }
              return out;
            };
          }
          const sv = Reflect.get(stTarget, stProp, stTarget);
          return typeof sv === "function" ? sv.bind(stTarget) : sv;
        },
      });
    const racingEnvC = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (q: string) => {
              const st = target.prepare(q);
              if (!revokedDuringSearch && q.includes("artifact_search match")) {
                return wrapStmt(st);
              }
              return st;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      memorySearch(
        racingEnvC,
        mintMcpCaller(memberC),
        { q: uniqueToken, scopes: ["memory"] },
        { credential: { kind: "pat", tokenId: patC.id, scope: "full" } },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(revokedDuringSearch).toBe(true);
  });

  it("Codex v3 Finding 7: concurrent always-on confirmations enforce the MEMORY_LIMITS.alwaysOnChars L0 budget atomically inside SQL", async () => {
    const u = await login(`m-v3-f7-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    // One 16 KB item can't fill the 100,000-char budget, so five confirmed
    // 16,000-char filler rules take 80,004 chars first. Then each 12,009-char
    // rule fits alone (92,014), but A + "\n" + B = 104,024 > 100,000 and they
    // MUST NOT both become always_on = 1!
    const fillerIds: string[] = [];
    for (const [i, word] of [
      "Kilo",
      "Lima",
      "Mike",
      "November",
      "Oscar",
    ].entries()) {
      const filler = await saveMemory(
        memEnv(),
        member,
        {
          title: `Filler${word}`,
          summary: `filler ${word.toLowerCase()}`,
          body: word[0]?.repeat(16_000 - `- Filler${word}: `.length) ?? "",
          alwaysOn: true,
          confirmNew: true,
        },
        null,
      );
      const fp = await findMemoryAlwaysOnProposalByCard(
        memEnv(),
        filler.alwaysOnProposal?.artifactId as string,
        filler.alwaysOnProposal?.threadId as string,
        filler.alwaysOnProposal?.commentId as string,
      );
      const done = await confirmMemoryAlwaysOnProposal(
        memEnv(),
        fp as NonNullable<typeof fp>,
      );
      expect(done.demotedIds, `filler ${i}`).toEqual([]);
      fillerIds.push(filler.id);
    }
    const bodyA = "A".repeat(12_000);
    const bodyB = "B".repeat(12_000);
    const savedA = await saveMemory(
      memEnv(),
      member,
      { title: "RuleA", summary: "a", body: bodyA, alwaysOn: true },
      null,
    );
    const savedB = await saveMemory(
      memEnv(),
      member,
      {
        title: "RuleB",
        summary: "b",
        body: bodyB,
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const propA = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      savedA.alwaysOnProposal?.artifactId as string,
      savedA.alwaysOnProposal?.threadId as string,
      savedA.alwaysOnProposal?.commentId as string,
    );
    const propB = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      savedB.alwaysOnProposal?.artifactId as string,
      savedB.alwaysOnProposal?.threadId as string,
      savedB.alwaysOnProposal?.commentId as string,
    );
    expect(propA).toBeTruthy();
    expect(propB).toBeTruthy();

    // Deterministically simulate concurrent confirmation: right after B reads
    // `active = []` (so B plans `demotedIds = []`) and BEFORE B's D1 batch runs,
    // commit A's confirmation! B's SQL WHERE budget check MUST see A and refuse B!
    let racedA = false;
    const racingEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!racedA) {
                racedA = true;
                await confirmMemoryAlwaysOnProposal(
                  memEnv(),
                  propA as NonNullable<typeof propA>,
                );
              }
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      confirmMemoryAlwaysOnProposal(
        racingEnv,
        propB as NonNullable<typeof propB>,
      ),
    ).rejects.toMatchObject({ code: "memory_full" });
    expect(racedA).toBe(true);

    // Only A is active always-on; B stays always_on = 0 and pending!
    const activeRows = await env.DB.prepare(
      `select artifact_id, always_on, always_on_chars from memory_meta where user_id = ?1 and always_on = 1`,
    )
      .bind(member.id)
      .all<{
        artifact_id: string;
        always_on: number;
        always_on_chars: number;
      }>();
    expect(activeRows.results.map((r) => r.artifact_id).sort()).toEqual(
      [...fillerIds, savedA.id].sort(),
    );
    expect(
      activeRows.results.reduce((n, r) => n + r.always_on_chars, 0) +
        activeRows.results.length -
        1,
    ).toBeLessThanOrEqual(MEMORY_LIMITS.alwaysOnChars);
    const propBState = await env.DB.prepare(
      `select status from memory_always_on_proposals where id = ?1`,
    )
      .bind(propB?.id)
      .first<{ status: string }>();
    expect(propBState?.status).toBe("pending");
  });

  it("Codex v3 Finding 9: memory_read streams line-by-line from R2 obj.body so >2 MiB text artifacts serve requested slices cleanly without OOM", async () => {
    const u = await login(`m-v3-f9-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // Seed a small artifact row, then replace its R2 object + manifest size with
    // a >2.3 MiB valid text file (40,000 lines x ~62 bytes = ~2.48 MiB).
    const art = await publish(
      memEnv(),
      member,
      {
        title: "Huge Log >2MiB",
        format: "markdown",
        content: "placeholder",
      } as never,
      null,
    );
    const ver = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 1",
    )
      .bind(art.id)
      .first<{ manifest: string }>();
    const manifest = JSON.parse(ver?.manifest ?? "[]") as Array<{
      path: string;
      key: string;
      size: number;
      contentType: string;
    }>;
    const key = manifest[0]?.key as string;
    const totalLineCount = 40_000;
    const pad = "a".repeat(52);
    const targetLine = 39_997;
    const marker = `OVER_2MIB_MARKER_${tag}`;
    const chunks: string[] = [];
    for (let i = 1; i <= totalLineCount; i++) {
      chunks.push(
        i === targetLine
          ? `L${String(i).padStart(5, "0")}: ${marker}`
          : `L${String(i).padStart(5, "0")}: ${pad}`,
      );
    }
    const bigBody = chunks.join("\n");
    const byteLen = new TextEncoder().encode(bigBody).byteLength;
    expect(byteLen).toBeGreaterThan(2 * 1024 * 1024);

    await env.FILES.put(key, bigBody, {
      httpMetadata: { contentType: "text/markdown" },
    });
    if (manifest[0]) manifest[0].size = byteLen;
    await env.DB.prepare(
      "update versions set manifest = ?1 where artifact_id = ?2 and version = 1",
    )
      .bind(JSON.stringify(manifest), art.id)
      .run();

    const read = await memoryRead(
      memEnv(),
      mintMcpCaller(member),
      {
        kind: "artifact",
        id: art.id,
        fromLine: 39_995,
        maxLines: 5,
      },
      undefined,
      { allowWorkspace: true },
    );
    expect(read.kind).toBe("artifact");
    if (read.kind === "artifact") {
      expect(read.totalLines).toBe(totalLineCount);
      expect(read.fromLine).toBe(39_995);
      expect(read.toLine).toBe(39_999);
      expect(read.content).toContain(marker);
    }
  });

  it("Codex v4 Finding 1: publish succeeds when RETURNING reports meta.changes=0 (D1Shim/CPU suite) and never runs R2 cleanup after commit", async () => {
    const u = await login(`m-v4-f1-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    let deletedR2 = false;
    const shimDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const real = await target.batch(stmts);
            // Mirror apps/server/scripts/bench-env.ts D1Shim: any statement
            // returning rows (`RETURNING current_version`) reports meta.changes = 0.
            return real.map((r) =>
              r.results.length > 0
                ? { ...r, meta: { ...r.meta, changes: 0 } }
                : r,
            );
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const shimFiles = new Proxy(env.FILES, {
      get(target, prop) {
        if (prop === "delete") {
          return async (...args: Parameters<R2Bucket["delete"]>) => {
            deletedR2 = true;
            return target.delete(...args);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const shimEnv = { ...memEnv(), DB: shimDb, FILES: shimFiles } as Env;

    // 1. Normal unguarded publish succeeds cleanly with RETURNING meta.changes = 0.
    const art = await publish(
      shimEnv,
      member,
      {
        title: "D1Shim Publish",
        format: "markdown",
        content: "v1 ok",
      } as never,
      null,
    );
    expect(art.version).toBe(1);
    expect(deletedR2).toBe(false);

    // 2. Guarded memory publish ALSO succeeds cleanly when RETURNING has 1 row and version insert has changes=1.
    const saved = await saveMemoryCore(
      shimEnv,
      member,
      { title: "D1Shim Memory", summary: "s", body: "memory body ok" },
      null,
    );
    expect(saved.output.version).toBe(1);
    expect(deletedR2).toBe(false);
  });

  it("Codex v4 Finding 2: dual mode memory grant/token recheck NEVER lets a live D1 row short-circuit a KV revocation or expiry", async () => {
    const u = await login(`m-v4-f2-${tag}@x.com`);
    const dualEnv = { ...memEnv(), OAUTH_STORE: "dual" } as Env;
    const grantId = newId();
    const tokenId = await oauthTokenIdOf(`${u.userId}:${grantId}:dual-sec`);
    const grantKey = `grant:${u.userId}:${grantId}`;
    const tokenKey = `token:${u.userId}:${grantId}:${tokenId}`;
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const grantVal = JSON.stringify({
      id: grantId,
      userId: u.userId,
      clientId: "dual-client",
      resource: MEMORY_URL,
    });
    const tokenVal = JSON.stringify({
      id: tokenId,
      grantId,
      userId: u.userId,
      audience: MEMORY_URL,
      expiresAt: futureExp,
    });

    // Seed BOTH D1 (oauth_kv) and KV (OAUTH_KV) as live, unexpired rows.
    await env.DB.batch([
      env.DB.prepare(
        `insert into oauth_kv (key, value, expires_at, metadata) values (?1, ?2, ?3, null)`,
      ).bind(grantKey, grantVal, futureExp),
      env.DB.prepare(
        `insert into oauth_kv (key, value, expires_at, metadata) values (?1, ?2, ?3, null)`,
      ).bind(tokenKey, tokenVal, futureExp),
    ]);
    await (dualEnv.OAUTH_KV as KVNamespace).put(grantKey, grantVal);
    await (dualEnv.OAUTH_KV as KVNamespace).put(tokenKey, tokenVal);

    const cred = {
      kind: "oauth_grant" as const,
      grantId,
      tokenId,
      expiresAt: futureExp,
      issuedAt: Date.now() + 10_000,
    };

    // Baseline: live in both D1 and KV -> succeeds.
    await expect(
      verifyMemoryReadCredential(dualEnv, u.userId, cred),
    ).resolves.toMatchObject({ id: u.userId });

    // 1. Delete grant in KV ONLY while D1 row stays live -> MUST refuse!
    await (dualEnv.OAUTH_KV as KVNamespace).delete(grantKey);
    await expect(
      verifyMemoryReadCredential(dualEnv, u.userId, cred),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      verifyMemoryWriteCredential(dualEnv, u.userId, cred),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // 2. Restore grant in KV, then expire token in KV ONLY while D1 stays live -> MUST refuse!
    await (dualEnv.OAUTH_KV as KVNamespace).put(grantKey, grantVal);
    await (dualEnv.OAUTH_KV as KVNamespace).put(
      tokenKey,
      JSON.stringify({
        id: tokenId,
        grantId,
        userId: u.userId,
        audience: MEMORY_URL,
        expiresAt: Math.floor(Date.now() / 1000) - 5,
      }),
    );
    await expect(
      verifyMemoryReadCredential(dualEnv, u.userId, cred),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      verifyMemoryWriteCredential(dualEnv, u.userId, cred),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("Codex v4 Finding 3: two concurrent edits in the exact same millisecond NEVER let the losing edit overwrite the winner provenance or TTL", async () => {
    const u = await login(`m-v4-f3-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const initial = await saveMemoryCore(
      memEnv(),
      member,
      { title: "Concurrent TTL", summary: "v1", body: "initial body" },
      null,
    );

    const sameMs = Date.now() + 5_000;
    const winnerSrcId = newId();
    const loserSrcId = newId();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(sameMs);
    try {
      // Writer A wins v1 -> v2 at exact timestamp `sameMs` with winner provenance + 3600s TTL.
      const winner = await saveMemoryCore(
        memEnv(),
        member,
        {
          id: initial.output.id,
          expectedVersion: 1,
          title: "Concurrent TTL",
          summary: "winner v2",
          body: "winner body",
          sources: [{ kind: "artifact", id: winnerSrcId, version: 2 }],
          ttl: 3600,
        },
        null,
      );
      expect(winner.output.version).toBe(2);

      // Writer B loses the CAS race (stale expectedVersion: 1) in the EXACT SAME millisecond `sameMs`
      // with different provenance & TTL!
      await expect(
        saveMemoryCore(
          memEnv(),
          member,
          {
            id: initial.output.id,
            expectedVersion: 1,
            title: "Concurrent TTL",
            summary: "loser v2",
            body: "loser body",
            sources: [{ kind: "artifact", id: loserSrcId, version: 9 }],
            ttl: 60,
          },
          null,
        ),
      ).rejects.toMatchObject({ code: "version_conflict" });

      // Winner's provenance and TTL in memory_meta MUST remain intact!
      const meta = await env.DB.prepare(
        "select sources, expires_at from memory_meta where artifact_id = ?1",
      )
        .bind(initial.output.id)
        .first<{ sources: string | null; expires_at: number | null }>();
      expect(JSON.parse(meta?.sources ?? "[]")).toEqual([
        { kind: "artifact", id: winnerSrcId, version: 2 },
      ]);
      expect(meta?.expires_at).toBe(sameMs + 3600 * 1000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("Codex v4 Finding 4: billing trial/grace expiry takes effect immediately at ms precision without a 999 ms grace leak", async () => {
    const ownerEmail = `m-v4-f4-owner-${tag}@x.com`;
    const memberEmail = `m-v4-f4-member-${tag}@x.com`;
    await login(ownerEmail, "owner");
    const memberLogin = await login(memberEmail, "member");
    const hostedEnv = {
      ...memEnv(),
      HOSTED: "1",
      TIER: "team",
      OWNER_EMAIL: ownerEmail,
    } as Env;
    const billingStub = {
      fetch: async () => new Response("{}", { status: 200 }),
    } as unknown as Fetcher;

    const setPlan = async (plan: Record<string, unknown>) => {
      await env.DB.prepare(
        `insert into settings (key, value) values (?1, ?2)
         on conflict(key) do update set value = excluded.value`,
      )
        .bind(PLAN_KEY, JSON.stringify(plan))
        .run();
    };

    try {
      await withBrokerProps({ props: { BILLING: billingStub } }, async () => {
        // Verify SQL predicate uses sub-second precision, never floor-rounded `(unixepoch() * 1000)`.
        const sqlGuard = liveMemoryMemberGuard(
          hostedEnv,
          memberLogin.userId,
          undefined,
          { requireCreate: true },
        );
        expect(sqlGuard.sql).toContain("unixepoch('subsec')");
        expect(sqlGuard.sql).not.toContain("(unixepoch() * 1000)");
        const dbNowRow = await env.DB.prepare(
          "select cast(round(unixepoch('subsec') * 1000) as integer) as ms",
        ).first<{ ms: number }>();
        const dbNowMs = dbNowRow?.ms as number;
        // Start with active trial so `mayCreate` passes, then expire `trialEndsAt`
        // to `dbNowMs - 1` (just 1 ms ago!) right before D1 batch commit.
        await setPlan({
          tier: "trial",
          status: "active",
          trialEndsAt: dbNowMs + 60_000,
          graceUntil: null,
          version: 10,
          asOf: dbNowMs,
        });
        const liveMember = (await getUser(
          hostedEnv,
          memberLogin.userId,
        )) as Member;
        let expiredTrial = false;
        const racingEnv = {
          ...hostedEnv,
          FILES: new Proxy(hostedEnv.FILES, {
            get(target, prop) {
              if (prop === "put") {
                return async (...args: Parameters<R2Bucket["put"]>) => {
                  const out = await target.put(...args);
                  if (!expiredTrial) {
                    expiredTrial = true;
                    const nowRow = await env.DB.prepare(
                      "select cast(round(unixepoch('subsec') * 1000) as integer) as ms",
                    ).first<{ ms: number }>();
                    const nowAtPut = nowRow?.ms as number;
                    await setPlan({
                      tier: "trial",
                      status: "active",
                      trialEndsAt: nowAtPut - 1,
                      graceUntil: null,
                      version: 11,
                      asOf: nowAtPut,
                    });
                  }
                  return out;
                };
              }
              const v = Reflect.get(target, prop, target);
              return typeof v === "function" ? v.bind(target) : v;
            },
          }),
        } as unknown as Env;

        await expect(
          saveMemoryCore(
            racingEnv,
            liveMember,
            { title: "Ms-expired trial", summary: "s", body: "must fail" },
            null,
          ),
        ).rejects.toMatchObject({ code: "plan_required" });
        expect(expiredTrial).toBe(true);
        expect(
          await countRows(
            "select 1 from artifacts where space_id = ?",
            liveMember.id,
          ),
        ).toBe(0);
      });
    } finally {
      await env.DB.prepare("delete from settings where key = ?1")
        .bind(PLAN_KEY)
        .run();
    }
  });

  it("Codex v4 Finding 5: memory_search post-read recheck drops artifact and comment hits whose share or comment visibility was revoked mid-flight", async () => {
    const owner = await login(`m-v4-f5-owner-${tag}@x.com`);
    const reader = await login(`m-v4-f5-reader-${tag}@x.com`);
    const ownerMember = (await getUser(env, owner.userId)) as Member;
    const readerMember = (await getUser(env, reader.userId)) as Member;
    const token = `v4revokemid${tag}`;

    // Seed two shared private artifacts (artKeep & artRevoke) for versions search.
    const artKeep = await publish(
      memEnv(),
      ownerMember,
      {
        title: `Keep ${token}`,
        format: "markdown",
        content: `Body keep ${token}`,
        visibility: "private",
      } as never,
      null,
    );
    const artRevoke = await publish(
      memEnv(),
      ownerMember,
      {
        title: `Revoke ${token}`,
        format: "markdown",
        content: `Body revoke ${token}`,
        visibility: "private",
      } as never,
      null,
    );
    await putShare(memEnv(), ownerMember, artKeep.id, {
      email: readerMember.email,
      role: "commenter",
    });
    await putShare(memEnv(), ownerMember, artRevoke.id, {
      email: readerMember.email,
      role: "commenter",
    });
    await indexVersionOrThrow(memEnv(), artKeep.id, artKeep.version);
    await indexVersionOrThrow(memEnv(), artRevoke.id, artRevoke.version);

    // Seed a searchable comment on artRevoke (visible to commenter, denied to pure viewer).
    const threadId = newId();
    const commentId = newId();
    const commentTerm = `v4commmid${tag}`;
    const ins = await env.DB.prepare(
      `insert into user_words (kind, user_id, artifact_id, thread_id, comment_id, text, guest_text, at, eligible, keywords, guest_keywords)
       values ('typed_comment', ?1, ?2, ?3, ?4, ?5, ?5, ?6, 1, '[]', '[]') returning id`,
    )
      .bind(
        owner.userId,
        artRevoke.id,
        threadId,
        commentId,
        `Private thread note ${commentTerm}`,
        new Date().toISOString(),
      )
      .first<{ id: number }>();
    await env.DB.prepare(
      "insert into user_words_search (entry_id, guest, term) values (?1, 0, ?2)",
    )
      .bind(ins?.id, commentTerm)
      .run();

    // 1. Mid-flight share revocation during versions search -> drops artRevoke, keeps artKeep!
    let revokedArtifactMidFlight = false;
    const wrapAllOnce = (
      st: D1PreparedStatement,
      onAfter: () => Promise<void>,
    ): D1PreparedStatement =>
      new Proxy(st, {
        get(stTarget, stProp) {
          if (stProp === "bind") {
            return (...args: unknown[]) =>
              wrapAllOnce(stTarget.bind(...args), onAfter);
          }
          if (stProp === "all" || stProp === "raw") {
            return async (...args: unknown[]) => {
              const out = await (
                stTarget[stProp] as (...a: unknown[]) => Promise<unknown>
              )(...args);
              await onAfter();
              return out;
            };
          }
          const sv = Reflect.get(stTarget, stProp, stTarget);
          return typeof sv === "function" ? sv.bind(stTarget) : sv;
        },
      });
    const racingVersionsEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (q: string) => {
              const st = target.prepare(q);
              if (
                !revokedArtifactMidFlight &&
                q.includes("artifact_search") &&
                q.includes("match")
              ) {
                return wrapAllOnce(st, async () => {
                  if (!revokedArtifactMidFlight) {
                    revokedArtifactMidFlight = true;
                    await deleteShare(
                      memEnv(),
                      ownerMember,
                      artRevoke.id,
                      readerMember.email,
                    );
                  }
                });
              }
              return st;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const verRes = await memorySearch(
      racingVersionsEnv,
      mintMcpCaller(readerMember),
      { q: token, scopes: ["versions"] },
      { allowWorkspace: true },
    );
    expect(revokedArtifactMidFlight).toBe(true);
    expect(
      verRes.hits.map((h) =>
        h.pointer.kind === "artifact" ? h.pointer.id : null,
      ),
    ).toEqual([artKeep.id]);

    // 2. Re-share artRevoke as commenter, then downgrade to pure viewer mid-flight during threads search -> drops comment hit!
    await putShare(memEnv(), ownerMember, artRevoke.id, {
      email: readerMember.email,
      role: "commenter",
    });
    let downgradedCommentMidFlight = false;
    const racingCommentsEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (q: string) => {
              const st = target.prepare(q);
              if (
                !downgradedCommentMidFlight &&
                q.includes("from user_words w")
              ) {
                return wrapAllOnce(st, async () => {
                  if (!downgradedCommentMidFlight) {
                    downgradedCommentMidFlight = true;
                    await putShare(memEnv(), ownerMember, artRevoke.id, {
                      email: readerMember.email,
                      role: "viewer",
                    });
                  }
                });
              }
              return st;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const commRes = await memorySearch(
      racingCommentsEnv,
      mintMcpCaller(readerMember),
      { q: commentTerm, scopes: ["threads"] },
      { allowWorkspace: true },
    );
    expect(downgradedCommentMidFlight).toBe(true);
    expect(commRes.hits).toEqual([]);
  });

  it("Codex v4 Finding 6: confirmMemoryAlwaysOnProposal fails closed when the proposed rule R2 body is missing/unreadable", async () => {
    const u = await login(`m-v4-f6-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const saved = await saveMemory(
      memEnv(),
      member,
      {
        title: "Missing Body Rule",
        summary: "always on",
        body: "Some important rule text that must be measured",
        alwaysOn: true,
      },
      null,
    );
    const prop = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      saved.alwaysOnProposal?.artifactId as string,
      saved.alwaysOnProposal?.threadId as string,
      saved.alwaysOnProposal?.commentId as string,
    );
    expect(prop).toBeTruthy();

    // Remove the R2 body object before confirmation.
    const ver = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 1",
    )
      .bind(saved.id)
      .first<{ manifest: string }>();
    const entry = (
      JSON.parse(ver?.manifest ?? "[]") as Array<{ path: string; key: string }>
    ).find((e) => e.path === "memory.md");
    expect(entry?.key).toBeTruthy();
    await env.FILES.delete(entry?.key as string);

    await expect(
      confirmMemoryAlwaysOnProposal(memEnv(), prop as NonNullable<typeof prop>),
    ).rejects.toMatchObject({ code: "internal" });

    // Proposal MUST remain pending and memory_meta MUST NOT become always_on = 1 with an undercount!
    const meta = await env.DB.prepare(
      "select always_on, always_on_chars from memory_meta where artifact_id = ?1",
    )
      .bind(saved.id)
      .first<{ always_on: number; always_on_chars: number | null }>();
    expect(meta?.always_on ?? 0).toBe(0);
    expect(meta?.always_on_chars ?? null).toBeNull();
    const propRow = await env.DB.prepare(
      "select status from memory_always_on_proposals where id = ?1",
    )
      .bind(prop?.id)
      .first<{ status: string }>();
    expect(propRow?.status).toBe("pending");
  });

  it("Codex v4 Finding 7: memory_read enforces 2 MiB slice cap in UTF-8 bytes including newline separator bytes", async () => {
    const u = await login(`m-v4-f7-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const TWO_MIB = 2 * 1024 * 1024;

    // 1. Multi-byte UTF-8: 700,000 3-byte chars = 700,000 UTF-16 code units (< 2 MiB)
    //    but 2,100,000 UTF-8 bytes (> 2,097,152 bytes) -> MUST refuse with too_large!
    const artUtf8 = await publish(
      memEnv(),
      member,
      { title: "UTF-8 Over 2MiB", format: "markdown", content: "x" } as never,
      null,
    );
    const verUtf8 = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 1",
    )
      .bind(artUtf8.id)
      .first<{ manifest: string }>();
    const manUtf8 = JSON.parse(verUtf8?.manifest ?? "[]") as Array<{
      path: string;
      key: string;
      size: number;
      contentType: string;
    }>;
    const multibyte = "世".repeat(700_000);
    expect(multibyte.length).toBeLessThan(TWO_MIB);
    expect(new TextEncoder().encode(multibyte).byteLength).toBeGreaterThan(
      TWO_MIB,
    );
    await env.FILES.put(manUtf8[0]?.key as string, multibyte, {
      httpMetadata: { contentType: "text/markdown" },
    });
    await expect(
      memoryRead(
        memEnv(),
        mintMcpCaller(member),
        {
          kind: "artifact",
          id: artUtf8.id,
          fromLine: 1,
          maxLines: 1,
        },
        undefined,
        { allowWorkspace: true },
      ),
    ).rejects.toMatchObject({ code: "too_large" });

    // 2. Exact newline boundary: line 1 = 2 MiB exact, line 2 = "" ->
    //    fromLine:1 maxLines:1 (2 MiB) succeeds, while maxLines:2 (2 MiB + 1 "\n" byte) MUST fail with too_large!
    const artNl = await publish(
      memEnv(),
      member,
      { title: "Newline Boundary", format: "markdown", content: "x" } as never,
      null,
    );
    const verNl = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 1",
    )
      .bind(artNl.id)
      .first<{ manifest: string }>();
    const manNl = JSON.parse(verNl?.manifest ?? "[]") as Array<{
      path: string;
      key: string;
      size: number;
      contentType: string;
    }>;
    await env.FILES.put(manNl[0]?.key as string, `${"a".repeat(TWO_MIB)}\n`, {
      httpMetadata: { contentType: "text/markdown" },
    });

    const exact = await memoryRead(
      memEnv(),
      mintMcpCaller(member),
      {
        kind: "artifact",
        id: artNl.id,
        fromLine: 1,
        maxLines: 1,
      },
      undefined,
      { allowWorkspace: true },
    );
    expect(exact.kind).toBe("artifact");
    if (exact.kind === "artifact") {
      expect(new TextEncoder().encode(exact.content).byteLength).toBe(TWO_MIB);
    }

    await expect(
      memoryRead(
        memEnv(),
        mintMcpCaller(member),
        {
          kind: "artifact",
          id: artNl.id,
          fromLine: 1,
          maxLines: 2,
        },
        undefined,
        { allowWorkspace: true },
      ),
    ).rejects.toMatchObject({ code: "too_large" });
  });

  it("Codex v4 Finding 8: OAuth consent for /memory/mcp describes shared-memory permissions, NOT workspace artifact publish/delete/share", async () => {
    const u = await login(`m-v4-f8-${tag}@x.com`);
    const e = memEnv();
    const clientId = await register("Memory Agent", e);
    const { challenge } = await pkce();

    const memAuthUrl = new URL(authorizeUrl(clientId, challenge));
    memAuthUrl.searchParams.set("resource", MEMORY_URL);
    const memPage = await consentPage(memAuthUrl.toString(), u.cookie, e);
    expect(memPage.r.status).toBe(200);
    expect(memPage.body).toContain(
      "Memory Agent wants to read and change your shared memory",
    );
    expect(memPage.body).toContain("Read your global and project memory");
    expect(memPage.body).toContain("Save and forget memories");
    expect(memPage.body).toContain("Propose always-on rules");
    expect(memPage.body).toContain("/memory/mcp");
    expect(memPage.body).toContain("What it reaches");
    expect(memPage.body).not.toContain("Publish and read artifacts as you");
    expect(memPage.body).not.toContain("Manage live data");
    expect(memPage.body).not.toContain("Delete and share as you");
    expect(memPage.body).not.toContain("\u2014");

    // Standard /mcp consent still renders workspace artifact permissions.
    const mainPage = await consentPage(
      authorizeUrl(clientId, challenge),
      u.cookie,
      e,
    );
    expect(mainPage.r.status).toBe(200);
    expect(mainPage.body).toContain("Publish and read artifacts as you");
    expect(mainPage.body).toContain("Delete and share as you");
  });
});

describe("PR #4228 Codex v5 regression suite (Findings 1, 2, 5a, 5b, 6, 7, 8, 9)", () => {
  it("Codex v5 Finding 1: /memory/mcp strictly honors private-Memory-only consent guarantee (never searches/reads workspace artifacts, shared folders, spaces, or non-memory threads/decisions)", async () => {
    const owner = await login(`m-v5-f1-owner-${tag}@x.com`);
    const ownerMember = (await getUser(env, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(env, owner.userId, "v5-f1-pat");
    const uniqueWord = `v5consentonly${tag.replace(/[^a-z0-9]/gi, "")}`;

    // Workspace artifact owned by the user (non-sealed!) + comment thread + decision
    const wsArt = await publish(
      memEnv(),
      ownerMember,
      {
        title: `Workspace ${uniqueWord}`,
        description: `Shared workspace doc ${uniqueWord}`,
        format: "markdown",
        content: `Secret workspace text ${uniqueWord}`,
        visibility: "team",
      } as never,
      null,
    );
    await indexVersionOrThrow(memEnv(), wsArt.id, 1);

    const wsThread = await addThread(
      memEnv(),
      { id: wsArt.id, format: "markdown", currentVersion: 1 },
      { kind: "user", id: ownerMember.id, typed: true, agent: null },
      { userId: ownerMember.id, short: null, agent: null },
      {
        body: `Workspace thread ${uniqueWord}`,
        anchor: { kind: "note" },
        notifyPageAgent: false,
      },
    );

    // Private sealed memory notes (global + project)
    const c = await connect(ownerPat, { url: MEMORY_URL, env: memEnv() });
    try {
      const globMem = asResult(
        await c.callTool({
          name: "save_memory",
          arguments: {
            title: `Global memory ${uniqueWord}`,
            summary: `Private global ${uniqueWord}`,
            body: `Only global private note ${uniqueWord}`,
          },
        }),
      ).structuredContent as unknown as SaveMemoryOutput;
      const projMem = asResult(
        await c.callTool({
          name: "save_memory",
          arguments: {
            project: "github.com/acme/v5-f1",
            title: `Project memory ${uniqueWord}`,
            summary: `Private project ${uniqueWord}`,
            body: `Only project private note ${uniqueWord}`,
          },
        }),
      ).structuredContent as unknown as SaveMemoryOutput;
      await indexVersionOrThrow(memEnv(), globMem.id, 1);
      await indexVersionOrThrow(memEnv(), projMem.id, 1);

      // Default /memory/mcp memory_search returns ONLY private Memory items (global + project), NEVER workspace artifact or thread!
      const res = asResult(
        await c.callTool({
          name: "memory_search",
          arguments: { q: uniqueWord, limit: 20 },
        }),
      ).structuredContent as unknown as MemorySearchOutput;
      expect(res.hits.length).toBe(2);
      expect(res.hits.every((h) => h.kind === "memory")).toBe(true);
      expect(
        res.hits
          .map((h) => (h.pointer.kind === "memory" ? h.pointer.id : "bad"))
          .sort(),
      ).toEqual([globMem.id, projMem.id].sort());

      // Explicit non-memory scopes on /memory/mcp are refused (#4452: at the schema).
      for (const scopes of [
        ["versions"],
        ["threads"],
        ["decisions"],
        ["memory", "versions"],
      ]) {
        const denied = asResult(
          await c.callTool({
            name: "memory_search",
            arguments: { q: uniqueWord, scopes },
          }),
        );
        expect(denied.isError).toBe(true);
        expect(denied.content[0]?.text).toMatch(/Invalid arguments.*scopes/);
      }

      // Reading workspace artifact or thread via /memory/mcp memory_read is refused with forbidden.
      for (const args of [
        { kind: "artifact", id: wsArt.id },
        { kind: "thread", id: wsArt.id, threadId: wsThread.id },
        { kind: "decision", id: wsArt.id, threadId: wsThread.id },
      ]) {
        const denied = asResult(
          await c.callTool({ name: "memory_read", arguments: args }),
        );
        expect(denied.isError).toBe(true);
        expect(denied.content[0]?.text).toMatch(/^forbidden:/);
      }

      // Reading private memory via /memory/mcp memory_read succeeds cleanly.
      const okRead = asResult(
        await c.callTool({
          name: "memory_read",
          arguments: { kind: "memory", id: globMem.id },
        }),
      ).structuredContent as unknown as MemoryReadOutput;
      expect(okRead.kind).toBe("memory");
    } finally {
      await close(c);
    }

    // Main /mcp L2 surface (`allowWorkspace: true`) still reaches workspace artifacts and threads.
    const wsSearch = await memorySearch(
      memEnv(),
      mintMcpCaller(ownerMember),
      { q: uniqueWord, scopes: ["versions", "threads"] },
      { allowWorkspace: true },
    );
    expect(wsSearch.hits.some((h) => h.kind === "version")).toBe(true);
    expect(wsSearch.hits.some((h) => h.kind === "thread")).toBe(true);
  });

  it("Codex v5 Finding 2: save_memory version_conflict re-verifies live credential AFTER reading R2 and never leaks private body on mid-flight revocation", async () => {
    const u = await login(`m-v5-f2-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const pat = await createPat(env, u.userId, "v5-f2-pat");
    const secretBody = `TOP_SECRET_CONFLICT_BODY_${tag}`;

    // Save v1 then v2 so an update with expectedVersion: 1 triggers version_conflict.
    const v1 = await saveMemoryCore(
      memEnv(),
      member,
      { title: "Conflict Secret", summary: "v1", body: "initial" },
      null,
    );
    await saveMemoryCore(
      memEnv(),
      member,
      {
        id: v1.output.id,
        expectedVersion: 1,
        title: "Conflict Secret",
        summary: "v2",
        body: secretBody,
      },
      null,
    );

    // Revoke PAT during R2 FILES.get inside the version_conflict catch path!
    let revokedMidRead = false;
    const racingEnv = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (...args: Parameters<R2Bucket["get"]>) => {
              const obj = await target.get(...args);
              if (!revokedMidRead) {
                revokedMidRead = true;
                await env.DB.prepare(
                  "update tokens set revoked_at = ?1 where id = ?2",
                )
                  .bind(Date.now(), pat.id)
                  .run();
              }
              return obj;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const cred = {
      kind: "pat" as const,
      tokenId: pat.id,
      scope: "full" as const,
    };
    let caught: unknown;
    try {
      await saveMemoryCore(
        racingEnv,
        member,
        {
          id: v1.output.id,
          expectedVersion: 1,
          title: "Conflict Secret",
          summary: "stale edit",
          body: "stale body",
        },
        null,
        undefined,
        {
          credential: cred,
          writeGuard: memoryCredentialGuardSql(memEnv(), member.id, cred),
        },
      );
    } catch (e) {
      caught = e;
    }
    expect(revokedMidRead).toBe(true);
    expect(caught).toMatchObject({ code: "unauthorized" });
    expect(JSON.stringify(caught)).not.toContain(secretBody);
  });

  it("Codex v5 Finding 5a: pre-allocates thread/comment IDs and persists D1 proposal binding BEFORE DO commentsAdd, rolling back D1 on DO failure", async () => {
    const u = await login(`m-v5-f5a-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 1. Intercept DO commentsAdd to assert D1 proposal binding ALREADY exists at exact pre-allocated (threadId, commentId) BEFORE DO writes the Ask card!
    let sawPreboundD1 = false;
    let capturedThreadId = "";
    let capturedCommentId = "";
    const observingEnv = {
      ...memEnv(),
      ARTIFACT_RUNTIME: new Proxy(env.ARTIFACT_RUNTIME, {
        get(target, prop) {
          if (prop === "get") {
            return (id: DurableObjectId) => {
              const st = target.get(id);
              return new Proxy(st, {
                get(sTarget, sProp) {
                  if (sProp === "commentsAdd") {
                    return async (a: {
                      threadId?: string;
                      commentId?: string;
                    }) => {
                      expect(typeof a.threadId).toBe("string");
                      expect(typeof a.commentId).toBe("string");
                      capturedThreadId = a.threadId ?? "";
                      capturedCommentId = a.commentId ?? "";
                      const existing = await env.DB.prepare(
                        `select id, status from memory_always_on_proposals
                          where thread_id = ?1 and comment_id = ?2`,
                      )
                        .bind(capturedThreadId, capturedCommentId)
                        .first<{ id: string; status: string }>();
                      sawPreboundD1 = existing?.status === "pending";
                      return (
                        sTarget.commentsAdd as (x: unknown) => Promise<unknown>
                      )(a);
                    };
                  }
                  return Reflect.get(sTarget, sProp, sTarget);
                },
              });
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const saved = await saveMemory(
      observingEnv,
      member,
      {
        title: "Prebound Rule",
        summary: "d1 before do",
        body: "Always prebind D1 first",
        alwaysOn: true,
      },
      null,
    );
    expect(sawPreboundD1).toBe(true);
    expect(saved.alwaysOnProposal?.threadId).toBe(capturedThreadId);
    expect(saved.alwaysOnProposal?.commentId).toBe(capturedCommentId);

    // 2. When DO commentsAdd throws, the pre-persisted D1 pending row is rolled back cleanly!
    const failingDoEnv = {
      ...memEnv(),
      ARTIFACT_RUNTIME: new Proxy(env.ARTIFACT_RUNTIME, {
        get(target, prop) {
          if (prop === "get") {
            return (id: DurableObjectId) => {
              const st = target.get(id);
              return new Proxy(st, {
                get(sTarget, sProp) {
                  if (sProp === "commentsAdd") {
                    return async () => {
                      throw new Error("simulated DO commentsAdd outage");
                    };
                  }
                  return Reflect.get(sTarget, sProp, sTarget);
                },
              });
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      saveMemory(
        failingDoEnv,
        member,
        {
          title: "DO Failure Rule",
          summary: "rollback test",
          body: "Should roll back D1 proposal on DO failure",
          alwaysOn: true,
          confirmNew: true,
        },
        null,
      ),
    ).rejects.toThrow();

    const orphan = await env.DB.prepare(
      `select count(*) as n from memory_always_on_proposals
        where user_id = ?1 and title = 'DO Failure Rule'`,
    )
      .bind(member.id)
      .first<{ n: number }>();
    expect(orphan?.n).toBe(0);
  });

  it("Codex v5 Finding 5b: confirmation retry after DO commentsAnswer failure reconciles idempotently instead of throwing conflict", async () => {
    const u = await login(`m-v5-f5b-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const saved = await saveMemory(
      memEnv(),
      member,
      {
        title: "Idempotent Rule",
        summary: "retry after DO fail",
        body: "Always reconcile cleanly",
        alwaysOn: true,
      },
      null,
    );
    const prop = saved.alwaysOnProposal;
    if (!prop) throw new Error("expected proposal");

    // Attempt 1: D1 commits activation inside beforeCommit, then DO commentsAnswer throws!
    let failedOnce = false;
    const flakyAnswerEnv = {
      ...memEnv(),
      ARTIFACT_RUNTIME: new Proxy(env.ARTIFACT_RUNTIME, {
        get(target, propKey) {
          if (propKey === "get") {
            return (id: DurableObjectId) => {
              const st = target.get(id);
              return new Proxy(st, {
                get(sTarget, sProp) {
                  if (sProp === "commentsAnswer") {
                    return async (a: unknown) => {
                      if (!failedOnce) {
                        failedOnce = true;
                        throw new Error(
                          "simulated transient DO commentsAnswer failure",
                        );
                      }
                      return (
                        sTarget.commentsAnswer as (
                          x: unknown,
                        ) => Promise<unknown>
                      )(a);
                    };
                  }
                  return Reflect.get(sTarget, sProp, sTarget);
                },
              });
            };
          }
          const v = Reflect.get(target, propKey, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const answerPath = `/api/v1/artifacts/${prop.artifactId}/comments/${prop.threadId}/comments/${prop.commentId}/answer`;
    const first = await api(
      app,
      answerPath,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
        },
      },
      flakyAnswerEnv,
    );
    expect(failedOnce).toBe(true);
    expect(first.status).toBe(500);

    // D1 already recorded activation, while DO is still unanswered.
    const rowAfterFirst = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      prop.artifactId,
      prop.threadId,
      prop.commentId,
    );
    expect(rowAfterFirst?.status).toBe("confirmed");

    // Attempt 2: Retry confirmation -> MUST succeed idempotently (200) and record the DO answer!
    const retry = await api(
      app,
      answerPath,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
        },
      },
      flakyAnswerEnv,
    );
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as {
      ask?: { answer?: { optionId?: string } };
      memoryAlwaysOn?: { alwaysOn: boolean };
    };
    expect(retryBody.memoryAlwaysOn?.alwaysOn).toBe(true);
    expect(retryBody.ask?.answer?.optionId).toBe(
      `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`,
    );
  });

  it("Codex v5 Finding 6: expired proposal fails cleanly inside confirmation SQL and NEVER demotes live always-on rules", async () => {
    const u = await login(`m-v5-f6-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 1. Fill the 100,000-char budget to 95,018 chars with five confirmed
    //    16,000-char filler rules and one live 15,013-char rule.
    const keptIds: string[] = [];
    for (const word of ["Papa", "Quebec", "Romeo", "Sierra", "Tango"]) {
      const filler = await saveMemory(
        memEnv(),
        member,
        {
          title: `Filler${word}`,
          summary: `filler ${word.toLowerCase()}`,
          body: word[0]?.repeat(16_000 - `- Filler${word}: `.length) ?? "",
          alwaysOn: true,
          confirmNew: true,
        },
        null,
      );
      const fp = await findMemoryAlwaysOnProposalByCard(
        memEnv(),
        filler.alwaysOnProposal?.artifactId as string,
        filler.alwaysOnProposal?.threadId as string,
        filler.alwaysOnProposal?.commentId as string,
      );
      await confirmMemoryAlwaysOnProposal(
        memEnv(),
        fp as NonNullable<typeof fp>,
      );
      keptIds.push(filler.id);
    }
    const liveRule = await saveMemory(
      memEnv(),
      member,
      {
        title: "Live Rule",
        summary: "must not be demoted",
        body: "L".repeat(15_000),
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    keptIds.push(liveRule.id);
    const liveProp = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      liveRule.alwaysOnProposal?.artifactId as string,
      liveRule.alwaysOnProposal?.threadId as string,
      liveRule.alwaysOnProposal?.commentId as string,
    );
    if (!liveProp) throw new Error("expected liveProp");
    await confirmMemoryAlwaysOnProposal(memEnv(), liveProp);

    // 2. Save a candidate rule with TTL that WOULD demote a live rule if
    //    confirmed (95,018 + 1 + 5,017 = 100,036 > 100,000).
    const cand = await saveMemoryCore(
      memEnv(),
      member,
      {
        title: "Expiring Cand",
        summary: "expiring soon",
        body: "E".repeat(5_000),
        ttl: 3600,
        confirmNew: true,
      },
      null,
    );
    const candPropId = newId();
    await recordMemoryAlwaysOnProposal(memEnv(), {
      id: candPropId,
      userId: member.id,
      artifactId: cand.output.id,
      version: 1,
      title: "Expiring Cand",
      askArtifactId: cand.output.id,
      threadId: `th_${candPropId}`,
      commentId: `cm_${candPropId}`,
      createdAt: Date.now(),
    });
    const candProp = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      cand.output.id,
      `th_${candPropId}`,
      `cm_${candPropId}`,
    );
    if (!candProp) throw new Error("expected candProp");

    // 3. Simulate candidate expiring MID-FLIGHT right before the confirmation D1 batch executes!
    const confirmNow = Date.now();
    let expiredMidFlight = false;
    const racingEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!expiredMidFlight) {
                expiredMidFlight = true;
                await env.DB.prepare(
                  "update memory_meta set expires_at = ?1 where artifact_id = ?2",
                )
                  .bind(confirmNow - 1000, cand.output.id)
                  .run();
              }
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      confirmMemoryAlwaysOnProposal(racingEnv, candProp, confirmNow),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(expiredMidFlight).toBe(true);

    // Live rule MUST still be always_on = 1 (NEVER demoted!) and expired candidate MUST stay always_on = 0!
    const rows = (
      await env.DB.prepare(
        "select artifact_id as id, always_on as alwaysOn from memory_meta where user_id = ?1",
      )
        .bind(member.id)
        .all<{ id: string; alwaysOn: number }>()
    ).results;
    for (const id of keptIds)
      expect(rows.find((r) => r.id === id)?.alwaysOn, id).toBe(1);
    expect(rows.find((r) => r.id === cand.output.id)?.alwaysOn).toBe(0);
  });

  it("Codex v5 Finding 7: MEMORY_LIMITS.alwaysOnChars (100,000-char) always-on rule budget is 100% consistent across save_memory, ask card, confirmation, folder meter, and /memory/mcp instructions", async () => {
    const u = await login(`m-v5-f7-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { token: pat } = await createPat(env, u.userId, "v5-f7-pat");
    const MAX = MEMORY_LIMITS.alwaysOnChars;
    expect(MAX).toBe(100_000);

    // One item is at most 16 KB, so an exact 100,000-char block takes seven
    // rules: six 16,000-char lines and one 3,994-char line, joined by six
    // newlines (96,000 + 3,994 + 6 = 100,000).
    const words = [
      "Exact",
      "Fixed",
      "Level",
      "Margin",
      "Notch",
      "Oval",
      "Pitch",
    ];
    const lineLens = [16_000, 16_000, 16_000, 16_000, 16_000, 16_000, 3_994];
    expect(lineLens.reduce((a, b) => a + b, 0) + lineLens.length - 1).toBe(MAX);
    const lines: string[] = [];
    for (const [i, word] of words.entries()) {
      const head = `- ${word}: `;
      const body = word[0]?.repeat((lineLens[i] as number) - head.length) ?? "";
      lines.push(`${head}${body}`);
      const saved = await saveMemory(
        memEnv(),
        member,
        {
          title: word,
          summary: `exact budget rule ${i + 1}`,
          body,
          alwaysOn: true,
          confirmNew: true,
        },
        null,
      );
      const prop = saved.alwaysOnProposal;
      if (!prop) throw new Error("expected proposal");
      const confirmRes = await api(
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
      expect(confirmRes.status, `confirm ${word}`).toBe(200);
    }

    // Loaded faithfully in /memory/mcp initialize instructions, exactly at the budget.
    const c = await connect(pat, { url: MEMORY_URL, env: memEnv() });
    try {
      const ins = c.getInstructions() ?? "";
      for (const line of lines) expect(ins).toContain(line);
      expect(ins.length).toBe(MEMORY_INSTRUCTIONS_MAX_CHARS);
    } finally {
      await close(c);
    }

    // One more rule would pass the 100,000-char budget: refused, never truncated.
    await expect(
      saveMemory(
        memEnv(),
        member,
        {
          title: "Over",
          summary: "one past the budget",
          body: "Y",
          alwaysOn: true,
          confirmNew: true,
        },
        null,
      ),
    ).rejects.toMatchObject({
      code: "memory_full",
      details: { limit: MAX },
    });
  });

  it("Codex v5 Finding 8: save_memory enforces the 100-item per-scope limit alongside the byte cap and rejects the 101st item cleanly with memory_full", async () => {
    const u = await login(`m-v5-f8-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const projectKey = "github.com/acme/item-cap-100";

    // Create item 1 via saveMemoryCore to bootstrap sealed root + project folder cleanly.
    const first = await saveMemoryCore(
      memEnv(),
      member,
      {
        project: projectKey,
        title: "Item 000",
        summary: "s",
        body: "b",
        confirmNew: true,
      },
      null,
    );
    const pf = await env.DB.prepare(
      "select folder_id as folderId from memory_projects where user_id = ?1 and key = ?2",
    )
      .bind(member.id, projectKey)
      .first<{ folderId: string }>();
    if (!pf) throw new Error("expected project folder");

    // Seed 99 tiny live memory items directly into the same sealed folder (total = 100 items, << the 256 KB byte cap!).
    const now = Date.now();
    const manifest = JSON.stringify([
      {
        path: "memory.md",
        key: `seeded/${tag}`,
        size: 1,
        contentType: "text/markdown",
      },
    ]);
    const stmts: D1PreparedStatement[] = [];
    for (let i = 1; i < 100; i++) {
      const aid = newId();
      stmts.push(
        env.DB.prepare(
          `insert into artifacts (id, title, description, format, current_version, visibility, owner_id, space_id, folder_id, created_at, updated_at)
           values (?1, ?2, 's', 'markdown', 1, 'private', ?3, ?3, ?4, ?5, ?5)`,
        ).bind(
          aid,
          `Item ${String(i).padStart(3, "0")}`,
          member.id,
          pf.folderId,
          now + i,
        ),
        env.DB.prepare(
          `insert into versions (artifact_id, version, entry, manifest, format, message, created_by, created_at)
           values (?1, 1, 'memory.md', ?2, 'markdown', 'save_memory', ?3, ?4)`,
        ).bind(aid, manifest, member.id, now + i),
      );
    }
    await env.DB.batch(stmts);

    // 101st new item MUST be rejected cleanly with memory_full (itemLimit: 100)!
    await expect(
      saveMemoryCore(
        memEnv(),
        member,
        {
          project: projectKey,
          title: "Item 100 overflow",
          summary: "s",
          body: "b",
          confirmNew: true,
        },
        null,
      ),
    ).rejects.toMatchObject({
      code: "memory_full",
      details: { totalItems: 101, itemLimit: 100 },
    });

    // Updating an existing item at 100 items MUST still succeed!
    const updated = await saveMemoryCore(
      memEnv(),
      member,
      {
        project: projectKey,
        id: first.output.id,
        expectedVersion: 1,
        title: "Item 000 updated",
        summary: "s",
        body: "b2",
      },
      null,
    );
    expect(updated.output.version).toBe(2);
  });

  it("Codex v5 Finding 9: Ask card supplies all 3 options; Don't save deletes newly created v1 draft but preserves multi-version items", async () => {
    const u = await login(`m-v5-f9-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 1. Newly created v1 draft -> "Don't save" cleanly soft-deletes the draft memory!
    const v1Draft = await saveMemory(
      memEnv(),
      member,
      {
        title: "Discardable Draft",
        summary: "brand new",
        body: "Delete me if user clicks Don't save",
        alwaysOn: true,
      },
      null,
    );
    const p1 = v1Draft.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");

    const discard1 = await api(
      app,
      `/api/v1/artifacts/${p1.artifactId}/comments/${p1.threadId}/comments/${p1.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p1.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(discard1.status).toBe(200);
    const d1Body = (await discard1.json()) as {
      memoryAlwaysOn?: { alwaysOn: boolean; discarded?: boolean };
    };
    expect(d1Body.memoryAlwaysOn).toMatchObject({
      alwaysOn: false,
      discarded: true,
    });
    const draftRow = await env.DB.prepare(
      "select deleted_at as deletedAt from artifacts where id = ?1",
    )
      .bind(v1Draft.id)
      .first<{ deletedAt: number | null }>();
    expect(draftRow?.deletedAt).not.toBeNull();

    // 2. Existing memory updated to v2 with alwaysOn: true -> "Don't save" reverts back to prior version v1!
    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Existing Memory",
        summary: "v1 regular",
        body: "Keep my history",
        confirmNew: true,
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Existing Memory",
        summary: "v2 proposed always-on",
        body: "Proposed always-on update",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");

    const discard2 = await api(
      app,
      `/api/v1/artifacts/${p2.artifactId}/comments/${p2.threadId}/comments/${p2.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p2.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(discard2.status).toBe(200);
    const d2Body = (await discard2.json()) as {
      memoryAlwaysOn?: {
        alwaysOn: boolean;
        discarded?: boolean;
        reverted?: boolean;
        version?: number;
      };
    };
    expect(d2Body.memoryAlwaysOn).toMatchObject({
      alwaysOn: false,
      discarded: true,
      reverted: true,
      version: 3,
    });
    const keptRow = await env.DB.prepare(
      "select deleted_at as deletedAt, current_version as v from artifacts where id = ?1",
    )
      .bind(base.id)
      .first<{ deletedAt: number | null; v: number }>();
    expect(keptRow).toEqual({ deletedAt: null, v: 3 });
    const readReverted = await memoryRead(memEnv(), mintMcpCaller(member), {
      kind: "memory",
      id: base.id,
    });
    expect(readReverted.kind).toBe("memory");
    if (readReverted.kind === "memory") {
      expect(readReverted.version).toBe(3);
      expect(readReverted.body).toBe("Keep my history");
    }
  });
});

describe("Shared Memory Codex v6 hardening regressions (#1218/#3846/#3895)", () => {
  it("Codex v6 Finding 1: main /mcp exposes memory_search & memory_read fail-closed on memory.enabled and reaches workspace L2 when enabled", async () => {
    const u = await login(`m-v6-f1-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { token: pat } = await createPat(env, u.userId, "v6-f1-pat");

    // Seed both a private memory note and a workspace artifact, then index both synchronously.
    const mem = await saveMemory(
      memEnv(),
      member,
      {
        title: "V6 Main MCP Note",
        summary: "private note",
        body: "UniqueTokenMainMcpPrivateAlpha",
        confirmNew: true,
      },
      null,
    );
    await indexVersionOrThrow(memEnv(), mem.id, 1);

    const art = await publish(
      memEnv(),
      member,
      {
        title: "V6 Workspace Design Doc",
        format: "markdown",
        content: "# Workspace\n\nUniqueTokenMainMcpWorkspaceBeta",
      },
      null,
    );
    await indexVersionOrThrow(memEnv(), art.id, 1);

    // 1. Flag OFF on real main /mcp -> BOTH tools fail closed with clean disabled error!
    const offClient = await connect(pat, {
      env: E({ PLAN: "paid", FEATURES: "spaces" }),
    });
    try {
      const offSearch = await tool(offClient, "memory_search", {
        q: "UniqueTokenMainMcp",
      });
      expect(offSearch.isError).toBe(true);
      expect(textOf(offSearch)).toMatch(/not_found|disabled|not enabled/i);

      const offRead = await tool(offClient, "memory_read", {
        kind: "artifact",
        id: art.id,
      });
      expect(offRead.isError).toBe(true);
      expect(textOf(offRead)).toMatch(/not_found|disabled|not enabled/i);
    } finally {
      await offClient.close();
    }

    // 2. Flag ON on real main /mcp -> memory_search & memory_read reach BOTH private memory AND workspace L2!
    const onClient = await connect(pat, { env: memEnv() });
    try {
      const searchMem = await tool(onClient, "memory_search", {
        q: "UniqueTokenMainMcpPrivateAlpha",
        scopes: ["memory"],
      });
      expect(searchMem.isError, textOf(searchMem)).toBeFalsy();
      const memOut =
        searchMem.structuredContent as unknown as MemorySearchOutput;
      expect(
        memOut.hits.some(
          (h) => h.pointer.kind === "memory" && h.pointer.id === mem.id,
        ),
      ).toBe(true);

      const searchWs = await tool(onClient, "memory_search", {
        q: "UniqueTokenMainMcpWorkspaceBeta",
        scopes: ["versions"],
      });
      expect(searchWs.isError, textOf(searchWs)).toBeFalsy();
      const wsOut = searchWs.structuredContent as unknown as MemorySearchOutput;
      expect(
        wsOut.hits.some(
          (h) => h.pointer.kind === "artifact" && h.pointer.id === art.id,
        ),
      ).toBe(true);

      const readMem = await tool(onClient, "memory_read", {
        kind: "memory",
        id: mem.id,
      });
      expect(readMem.isError, textOf(readMem)).toBeFalsy();
      const readMemOut =
        readMem.structuredContent as unknown as MemoryReadOutput;
      expect(readMemOut.kind).toBe("memory");
      if (readMemOut.kind === "memory") {
        expect(readMemOut.body).toContain("UniqueTokenMainMcpPrivateAlpha");
      }

      const readWs = await tool(onClient, "memory_read", {
        kind: "artifact",
        id: art.id,
      });
      expect(readWs.isError, textOf(readWs)).toBeFalsy();
      const readWsOut = readWs.structuredContent as unknown as MemoryReadOutput;
      expect(readWsOut.kind).toBe("artifact");
      if (readWsOut.kind === "artifact") {
        expect(readWsOut.content).toContain("UniqueTokenMainMcpWorkspaceBeta");
      }
    } finally {
      await onClient.close();
    }
  });

  it("Codex v6 Finding 3: ambiguous/transport DO error after commentsAdd commits preserves the D1 binding so the live Ask card is never stranded", async () => {
    const u = await login(`m-v6-f3-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // Wrap env.RUNTIME so commentsAdd commits to the real DO and then throws a lost-reply transport error.
    let capturedThreadId = "";
    let capturedCommentId = "";
    let lostReplyInjected = false;
    const baseEnv = memEnv();
    const flakyRuntimeEnv = {
      ...baseEnv,
      ARTIFACT_RUNTIME: new Proxy(baseEnv.ARTIFACT_RUNTIME, {
        get(target, prop) {
          if (prop === "get") {
            return (doId: DurableObjectId) => {
              const realStub = target.get(doId);
              return new Proxy(realStub, {
                get(stubTarget, stubProp) {
                  if (stubProp === "commentsAdd") {
                    return async (arg: {
                      threadId?: string;
                      commentId?: string;
                    }) => {
                      const created = await (
                        stubTarget as unknown as {
                          commentsAdd: (a: unknown) => Promise<{
                            id: string;
                            comments: { id: string }[];
                          }>;
                        }
                      ).commentsAdd(arg);
                      capturedThreadId = created.id;
                      capturedCommentId = created.comments[0]?.id ?? "";
                      lostReplyInjected = true;
                      throw new Error(
                        "Network connection lost after DO commit",
                      );
                    };
                  }
                  if (stubProp === "then" || typeof stubProp === "symbol") {
                    return undefined;
                  }
                  return (...args: unknown[]) =>
                    (
                      stubTarget as unknown as Record<
                        string,
                        (...a: unknown[]) => unknown
                      >
                    )[stubProp](...args);
                },
              });
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    await expect(
      saveMemory(
        flakyRuntimeEnv,
        member,
        {
          title: "Lost DO Reply Rule",
          summary: "do commit succeeded before transport drop",
          body: "Must keep D1 proposal binding alive",
          alwaysOn: true,
        },
        null,
      ),
    ).rejects.toThrow(/Network connection lost/);
    expect(lostReplyInjected).toBe(true);
    expect(capturedThreadId).not.toBe("");
    expect(capturedCommentId).not.toBe("");

    // D1 binding MUST still exist (NOT blindly deleted!)
    const row = await env.DB.prepare(
      `select id, artifact_id as artifactId, status
         from memory_always_on_proposals
        where user_id = ?1 and thread_id = ?2 and comment_id = ?3`,
    )
      .bind(member.id, capturedThreadId, capturedCommentId)
      .first<{ id: string; artifactId: string; status: string }>();
    expect(row).toMatchObject({ status: "pending" });
    if (!row) throw new Error("expected preserved proposal row");

    // And the live Ask card in the DO MUST still be answerable by the owner!
    const confirmRes = await api(
      app,
      `/api/v1/artifacts/${row.artifactId}/comments/${capturedThreadId}/comments/${capturedCommentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: { optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${row.id}` },
      },
      memEnv(),
    );
    expect(confirmRes.status).toBe(200);
    const meta = await env.DB.prepare(
      "select always_on as alwaysOn from memory_meta where artifact_id = ?1",
    )
      .bind(row.artifactId)
      .first<{ alwaysOn: number }>();
    expect(meta?.alwaysOn).toBe(1);
  });

  it("Codex v6 Finding 4: answering a memory always-on proposal ask card idempotently returns 200 for same user + exact same optionId, and 409 for a different optionId", async () => {
    const u = await login(`m-v6-f4-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const saved = await saveMemory(
      memEnv(),
      member,
      {
        title: "Idempotent Confirm Rule",
        summary: "retry-safe confirm",
        body: "Use strict TypeScript settings.",
        alwaysOn: true,
      },
      null,
    );
    const prop = saved.alwaysOnProposal;
    if (!prop) throw new Error("expected proposal");

    const answerPath = `/api/v1/artifacts/${prop.artifactId}/comments/${prop.threadId}/comments/${prop.commentId}/answer`;
    const confirmOpt = `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${prop.proposalId}`;
    const rejectOpt = `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${prop.proposalId}`;

    // First answer: HTTP 200
    const first = await api(
      app,
      answerPath,
      u.cookie,
      { method: "POST", body: { optionId: confirmOpt } },
      memEnv(),
    );
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as {
      id: string;
      ask?: { answer?: { optionId?: string } };
      memoryAlwaysOn?: { alwaysOn: boolean };
    };
    expect(firstJson.ask?.answer?.optionId).toBe(confirmOpt);
    expect(firstJson.memoryAlwaysOn?.alwaysOn).toBe(true);

    // Replay with EXACT same user & optionId: HTTP 200 idempotent (NEVER 409!)
    const replay = await api(
      app,
      answerPath,
      u.cookie,
      { method: "POST", body: { optionId: confirmOpt } },
      memEnv(),
    );
    expect(replay.status).toBe(200);
    const replayJson = (await replay.json()) as {
      id: string;
      ask?: { answer?: { optionId?: string } };
      memoryAlwaysOn?: { alwaysOn: boolean };
    };
    expect(replayJson.id).toBe(firstJson.id);
    expect(replayJson.ask?.answer?.optionId).toBe(confirmOpt);
    expect(replayJson.memoryAlwaysOn?.alwaysOn).toBe(true);

    // Replay with a DIFFERENT optionId by the same user: STILL 409 conflict!
    const changed = await api(
      app,
      answerPath,
      u.cookie,
      { method: "POST", body: { optionId: rejectOpt } },
      memEnv(),
    );
    expect(changed.status).toBe(409);
  });

  it("Codex v6 Finding 5: confirmMemoryAlwaysOnProposal checks candidate expiry against live SQLite unixepoch('subsec') rather than a stale pre-R2 JS timestamp", async () => {
    const u = await login(`m-v6-f5-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const cand = await saveMemoryCore(
      memEnv(),
      member,
      {
        title: "Stale Clock Candidate",
        summary: "expires during R2 read",
        body: "Must be rejected by live SQLite clock",
        ttl: 3600,
        confirmNew: true,
      },
      null,
    );
    const propId = newId();
    await recordMemoryAlwaysOnProposal(memEnv(), {
      id: propId,
      userId: member.id,
      artifactId: cand.output.id,
      version: 1,
      title: "Stale Clock Candidate",
      askArtifactId: cand.output.id,
      threadId: `th_${propId}`,
      commentId: `cm_${propId}`,
      createdAt: Date.now(),
    });
    const prop = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      cand.output.id,
      `th_${propId}`,
      `cm_${propId}`,
    );
    if (!prop) throw new Error("expected prop");

    // Simulate a JS timestamp captured 10s BEFORE R2 reads while the item's expires_at
    // is ALREADY in the past relative to live SQLite unixepoch('subsec') * 1000
    // (expiresAt > staleJsNow, yet expiresAt < live SQLite clock!).
    const staleJsNow = Date.now() - 10_000;
    const alreadyExpiredByLiveClock = Date.now() - 500;
    await env.DB.prepare(
      "update memory_meta set expires_at = ?1 where artifact_id = ?2",
    )
      .bind(alreadyExpiredByLiveClock, cand.output.id)
      .run();

    await expect(
      confirmMemoryAlwaysOnProposal(memEnv(), prop, staleJsNow),
    ).rejects.toMatchObject({ code: "conflict" });

    const meta = await env.DB.prepare(
      "select always_on as alwaysOn from memory_meta where artifact_id = ?1",
    )
      .bind(cand.output.id)
      .first<{ alwaysOn: number }>();
    expect(meta?.alwaysOn).toBe(0);
  });

  it("Codex v6 Finding 7: disabling memory.enabled blocks discard (dont_save) on pending cards from trashing v1 drafts or reverting v2 updates", async () => {
    const u = await login(`m-v6-f7-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // Create a v1 draft proposal while memory.enabled is ON.
    const v1Draft = await saveMemory(
      memEnv(),
      member,
      {
        title: "Flag-Off Protected Draft",
        summary: "v1 draft",
        body: "Must not be trashed when memory.enabled is off",
        alwaysOn: true,
      },
      null,
    );
    const p1 = v1Draft.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");

    // Switch memory.enabled OFF and try answering with Don't save -> 404 fail-closed!
    const offEnv = E({ PLAN: "paid", FEATURES: "spaces" }) as Env;
    const res = await api(
      app,
      `/api/v1/artifacts/${p1.artifactId}/comments/${p1.threadId}/comments/${p1.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p1.proposalId}`,
        },
      },
      offEnv,
    );
    expect(res.status).toBe(404);

    // Draft MUST remain live (not trashed) and proposal MUST remain pending!
    const artRow = await env.DB.prepare(
      "select deleted_at as deletedAt from artifacts where id = ?1",
    )
      .bind(v1Draft.id)
      .first<{ deletedAt: number | null }>();
    expect(artRow?.deletedAt).toBeNull();
    const propRow = await env.DB.prepare(
      "select status from memory_always_on_proposals where id = ?1",
    )
      .bind(p1.proposalId)
      .first<{ status: string }>();
    expect(propRow?.status).toBe("pending");
  });

  it("Codex v6 Finding 8: discard pins BOTH current_version AND title in SQL (blocking concurrent rename on v1 trash and v2 revert)", async () => {
    const u = await login(`m-v6-f8-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 8A: Concurrent rename on v1 draft right before softDelete's D1 batch -> MUST NOT trash renamed item!
    const v1 = await saveMemory(
      memEnv(),
      member,
      {
        title: "Original V1 Title",
        summary: "v1 draft",
        body: "V1 content",
        alwaysOn: true,
      },
      null,
    );
    const p1 = v1.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");
    const p1Row = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p1.artifactId,
      p1.threadId,
      p1.commentId,
    );
    if (!p1Row) throw new Error("expected p1Row");

    let renamedV1MidFlight = false;
    const renameV1Env = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!renamedV1MidFlight) {
                renamedV1MidFlight = true;
                await env.DB.prepare(
                  "update artifacts set title = ?1 where id = ?2",
                )
                  .bind("Concurrently Renamed V1", v1.id)
                  .run();
              }
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const r1 = await discardMemoryAlwaysOnProposal(renameV1Env, member, p1Row);
    expect(renamedV1MidFlight).toBe(true);
    expect(r1).toEqual({ discarded: false });
    const v1After = await env.DB.prepare(
      "select title, deleted_at as deletedAt from artifacts where id = ?1",
    )
      .bind(v1.id)
      .first<{ title: string; deletedAt: number | null }>();
    expect(v1After).toEqual({
      title: "Concurrently Renamed V1",
      deletedAt: null,
    });

    // 8B: Concurrent rename on v2 update right before restoreVersion's D1 batch -> MUST NOT overwrite renamed item!
    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Existing V2 Guard",
        summary: "v1",
        body: "Original v1 body",
        confirmNew: true,
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Existing V2 Guard",
        summary: "v2",
        body: "Proposed v2 body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");
    const p2Row = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p2.artifactId,
      p2.threadId,
      p2.commentId,
    );
    if (!p2Row) throw new Error("expected p2Row");

    let renamedV2MidFlight = false;
    const renameV2Env = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!renamedV2MidFlight) {
                renamedV2MidFlight = true;
                await env.DB.prepare(
                  "update artifacts set title = ?1 where id = ?2",
                )
                  .bind("Concurrently Renamed V2", base.id)
                  .run();
              }
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const r2 = await discardMemoryAlwaysOnProposal(renameV2Env, member, p2Row);
    expect(renamedV2MidFlight).toBe(true);
    expect(r2).toEqual({ discarded: false });
    const v2After = await env.DB.prepare(
      "select title, current_version as v, deleted_at as deletedAt from artifacts where id = ?1",
    )
      .bind(base.id)
      .first<{ title: string; v: number; deletedAt: number | null }>();
    expect(v2After).toEqual({
      title: "Concurrently Renamed V2",
      v: 2,
      deletedAt: null,
    });
  });

  it("Codex v7 Finding (a): main /mcp memory_search and memory_read pass caller live credential into post-read checks so mid-retrieval revocation NEVER returns results", async () => {
    const u = await login(`m-v7-fa-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const saved = await saveMemory(
      memEnv(),
      member,
      {
        title: "Main MCP Live Cred Secret",
        summary: "unique-v7-fa-token-check",
        body: "TOP_SECRET_MAIN_MCP_PAYLOAD",
      },
      null,
    );

    // (a1) PAT revoked mid-retrieval during R2 FILES.get on main /mcp memory_read -> MUST error unauthorized!
    const { id: patReadId, token: patRead } = await createPat(
      env,
      u.userId,
      "v7-fa-read",
    );
    let revokedReadPat = false;
    const revokeReadEnv = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (key: string, options?: unknown) => {
              const res = await (
                target.get as (k: string, o?: unknown) => Promise<unknown>
              )(key, options);
              if (!revokedReadPat) {
                revokedReadPat = true;
                await env.DB.prepare(
                  "update tokens set revoked_at = ?1 where id = ?2",
                )
                  .bind(Date.now(), patReadId)
                  .run();
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const cRead = await connect(patRead, {
      url: MCP_URL,
      env: revokeReadEnv,
    });
    const readRes = asResult(
      await cRead.callTool({
        name: "memory_read",
        arguments: { kind: "memory", id: saved.id },
      }),
    );
    expect(revokedReadPat).toBe(true);
    expect(readRes.isError).toBe(true);
    expect(JSON.stringify(readRes)).not.toContain(
      "TOP_SECRET_MAIN_MCP_PAYLOAD",
    );
    expect(JSON.stringify(readRes)).toContain("unauthorized");
    await close(cRead);

    // (a2) PAT revoked mid-retrieval after FTS search and before post-read check on main /mcp memory_search -> MUST error unauthorized!
    const { id: patSearchId, token: patSearch } = await createPat(
      env,
      u.userId,
      "v7-fa-search",
    );
    let revokedSearchPat = false;
    const revokeSearchEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (sqlText: string) => {
              const stmt = target.prepare(sqlText);
              if (sqlText.includes("artifact_search match")) {
                return new Proxy(stmt, {
                  get(st, sp) {
                    if (sp === "bind") {
                      return (...args: unknown[]) => {
                        const bound = st.bind(...args);
                        return new Proxy(bound, {
                          get(bt, bp) {
                            if (bp === "all") {
                              return async () => {
                                const out = await bt.all();
                                if (!revokedSearchPat) {
                                  revokedSearchPat = true;
                                  await env.DB.prepare(
                                    "update tokens set revoked_at = ?1 where id = ?2",
                                  )
                                    .bind(Date.now(), patSearchId)
                                    .run();
                                }
                                return out;
                              };
                            }
                            const bv = Reflect.get(bt, bp, bt);
                            return typeof bv === "function" ? bv.bind(bt) : bv;
                          },
                        });
                      };
                    }
                    const sv = Reflect.get(st, sp, st);
                    return typeof sv === "function" ? sv.bind(st) : sv;
                  },
                });
              }
              return stmt;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const cSearch = await connect(patSearch, {
      url: MCP_URL,
      env: revokeSearchEnv,
    });
    const searchRes = asResult(
      await cSearch.callTool({
        name: "memory_search",
        arguments: { q: "unique-v7-fa-token-check" },
      }),
    );
    expect(revokedSearchPat).toBe(true);
    expect(searchRes.isError).toBe(true);
    expect(JSON.stringify(searchRes)).not.toContain(
      "Main MCP Live Cred Secret",
    );
    expect(JSON.stringify(searchRes)).toContain("unauthorized");
    await close(cSearch);

    // (a3) Machine token on main /mcp succeeds while live, and MUST error unauthorized when revoked mid-retrieval!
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
      .bind(machineId, u.userId, "v7-fa-machine", tokenHash, Date.now())
      .run();

    // Live machine token read succeeds on main /mcp
    const cMachLive = await connect(rawMachineToken, {
      url: MCP_URL,
      env: memEnv(),
    });
    const machOk = asResult(
      await cMachLive.callTool({
        name: "memory_read",
        arguments: { kind: "memory", id: saved.id },
      }),
    );
    expect(machOk.isError).toBeFalsy();
    expect(JSON.stringify(machOk)).toContain("TOP_SECRET_MAIN_MCP_PAYLOAD");
    await close(cMachLive);

    // Revoke machine token mid-retrieval during FILES.get -> MUST error unauthorized!
    let revokedMachine = false;
    const revokeMachEnv = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (key: string, options?: unknown) => {
              const res = await (
                target.get as (k: string, o?: unknown) => Promise<unknown>
              )(key, options);
              if (!revokedMachine) {
                revokedMachine = true;
                await env.DB.prepare(
                  "update bus_machines set revoked_at = ?1 where id = ?2",
                )
                  .bind(Date.now(), machineId)
                  .run();
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const cMachRev = await connect(rawMachineToken, {
      url: MCP_URL,
      env: revokeMachEnv,
    });
    const machBlocked = asResult(
      await cMachRev.callTool({
        name: "memory_read",
        arguments: { kind: "memory", id: saved.id },
      }),
    );
    expect(revokedMachine).toBe(true);
    expect(machBlocked.isError).toBe(true);
    expect(JSON.stringify(machBlocked)).not.toContain(
      "TOP_SECRET_MAIN_MCP_PAYLOAD",
    );
    expect(JSON.stringify(machBlocked)).toContain("unauthorized");
    await close(cMachRev);

    // (a4) OAuth grant on main /mcp succeeds while live, and MUST error unauthorized when revoked mid-retrieval!
    const oa = await oauthToken(`m-v7-fa-oa-${tag}@x.com`);
    const oaMember = (await getUser(env, oa.member.userId)) as Member;
    const oaSaved = await saveMemory(
      memEnv(),
      oaMember,
      {
        title: "Main MCP OAuth Secret",
        summary: "oauth-v7-fa-check",
        body: "TOP_SECRET_OAUTH_MAIN_MCP",
      },
      null,
    );
    const oaGrantId = oa.accessToken.split(":")[1] ?? "";
    const cOaLive = await connect(oa.accessToken, {
      url: MCP_URL,
      env: memEnv(),
    });
    const oaOk = asResult(
      await cOaLive.callTool({
        name: "memory_read",
        arguments: { kind: "memory", id: oaSaved.id },
      }),
    );
    expect(oaOk.isError).toBeFalsy();
    expect(JSON.stringify(oaOk)).toContain("TOP_SECRET_OAUTH_MAIN_MCP");
    await close(cOaLive);

    let revokedOa = false;
    const revokeOaEnv = {
      ...memEnv(),
      FILES: new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (key: string, options?: unknown) => {
              const res = await (
                target.get as (k: string, o?: unknown) => Promise<unknown>
              )(key, options);
              if (!revokedOa) {
                revokedOa = true;
                await oauthApi(memEnv(), true).revokeGrant(
                  oaGrantId,
                  oaMember.id,
                );
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    } as unknown as Env;

    const cOaRev = await connect(oa.accessToken, {
      url: MCP_URL,
      env: revokeOaEnv,
    });
    const oaBlocked = asResult(
      await cOaRev.callTool({
        name: "memory_read",
        arguments: { kind: "memory", id: oaSaved.id },
      }),
    );
    expect(revokedOa).toBe(true);
    expect(oaBlocked.isError).toBe(true);
    expect(JSON.stringify(oaBlocked)).not.toContain(
      "TOP_SECRET_OAUTH_MAIN_MCP",
    );
    expect(JSON.stringify(oaBlocked)).toContain("unauthorized");
    await close(cOaRev);
  });

  it("Codex v7 Finding (b): retrying an owner v1 discard (dont_save) after the draft was trashed completes idempotently with HTTP 200 (never 404), while wrong option/non-owner still 404", async () => {
    const u = await login(`m-v7-fb-${tag}@x.com`);
    const other = await login(`m-v7-fb-other-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const { token: ownerPat } = await createPat(env, u.userId, "v7-fb-pat");

    // (b1) Normal v1 discard followed by idempotent replay after draft is trashed
    const v1 = await saveMemory(
      memEnv(),
      member,
      {
        title: "Idempotent V1 Discard Draft",
        summary: "discardable v1",
        body: "Will be trashed on first discard",
        alwaysOn: true,
      },
      null,
    );
    const p1 = v1.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");
    const answerUrl = `/api/v1/artifacts/${p1.artifactId}/comments/${p1.threadId}/comments/${p1.commentId}/answer`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p1.proposalId}`;
    const confirmOpt = `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p1.proposalId}`;

    const first = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(firstBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      artifactId: v1.id,
      version: 1,
    });

    // Confirm D1 proposal row shows status = 'discarded' and draft is trashed
    const propRow = await env.DB.prepare(
      "select status from memory_always_on_proposals where id = ?1",
    )
      .bind(p1.proposalId)
      .first<{ status: string }>();
    expect(propRow?.status).toBe("discarded");

    // Replay the exact owner v1 discard POST -> MUST return HTTP 200 (not 404)!
    const replay = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(replayBody.memoryAlwaysOn).toEqual(firstBody.memoryAlwaysOn);

    // Wrong optionId on trashed draft -> MUST still return 404
    const wrongOpt = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: confirmOpt } },
      memEnv(),
    );
    expect(wrongOpt.status).toBe(404);

    // Non-owner on trashed draft -> MUST still return 404
    const stranger = await api(
      app,
      answerUrl,
      other.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(stranger.status).toBe(404);

    // Non-interactive PAT on trashed draft -> MUST still return 404
    const patRes = await app.fetch(
      new Request(`http://example.test${answerUrl}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerPat}`,
        },
        body: JSON.stringify({ optionId: discardOpt }),
      }),
      memEnv(),
    );
    expect(patRes.status).toBe(404);

    // (b2) Lost DO answer write after first discard trashed the v1 draft:
    // D1 has status = 'discarded' & draft is trashed, DO still unanswered ->
    // owner retry MUST succeed with HTTP 200 and record the DO answer!
    const v1Lost = await saveMemory(
      memEnv(),
      member,
      {
        title: "Lost DO V1 Discard Draft",
        summary: "lost do v1",
        body: "Trashed before DO reply",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const pLost = v1Lost.alwaysOnProposal;
    if (!pLost) throw new Error("expected pLost");
    const pLostRow = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      pLost.artifactId,
      pLost.threadId,
      pLost.commentId,
    );
    if (!pLostRow) throw new Error("expected pLostRow");
    // Simulate first discard committing D1 status='discarded' + softDelete, then failing before DO commentsAnswer
    const preDiscard = await discardMemoryAlwaysOnProposal(
      memEnv(),
      member,
      pLostRow,
    );
    expect(preDiscard).toEqual({ discarded: true });

    const retryLost = await api(
      app,
      `/api/v1/artifacts/${pLost.artifactId}/comments/${pLost.threadId}/comments/${pLost.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${pLost.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(retryLost.status).toBe(200);
    const retryLostBody = (await retryLost.json()) as {
      ask?: { answer?: { optionId?: string } };
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(retryLostBody.ask?.answer?.optionId).toBe(
      `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${pLost.proposalId}`,
    );
    expect(retryLostBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      artifactId: v1Lost.id,
      version: 1,
    });
  });

  it("Codex v7 Findings (c) & (d): v2 discard restores prior summary (not rejected update summary) AND replay returns exact reverted version (3, matching first response)", async () => {
    const u = await login(`m-v7-fcd-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Summary Revert Memory",
        summary: "Original v1 summary text",
        body: "Original v1 body text",
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Summary Revert Memory",
        summary: "REJECTED_V2_SUMMARY_LEAK",
        body: "REJECTED_V2_BODY_LEAK",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");
    const answerUrl = `/api/v1/artifacts/${p2.artifactId}/comments/${p2.threadId}/comments/${p2.commentId}/answer`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p2.proposalId}`;

    // First discard creates revert v3 and restores prior v1 summary + body
    const first = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(firstBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      reverted: true,
      artifactId: base.id,
      version: 3,
    });

    // Finding (d): memory_read & load_memory MUST show the restored v1 summary, NEVER the rejected v2 summary!
    const readBack = await memoryRead(memEnv(), mintMcpCaller(member), {
      kind: "memory",
      id: base.id,
    });
    expect(readBack.kind).toBe("memory");
    if (readBack.kind === "memory") {
      expect(readBack.version).toBe(3);
      expect(readBack.summary).toBe("Original v1 summary text");
      expect(readBack.body).toBe("Original v1 body text");
      expect(readBack.summary).not.toContain("REJECTED_V2_SUMMARY_LEAK");
    }
    const loaded = await loadMemory(memEnv(), member, {});
    const idxEntry = loaded.global.index.find((i) => i.id === base.id);
    expect(idxEntry?.summary).toBe("Original v1 summary text");

    // Finding (c): D1 persisted reverted_version = 3 and replaying the discard returns EXACT version: 3!
    const propRow = await env.DB.prepare(
      "select status, reverted_version as revertedVersion from memory_always_on_proposals where id = ?1",
    )
      .bind(p2.proposalId)
      .first<{ status: string; revertedVersion: number | null }>();
    expect(propRow).toEqual({ status: "discarded", revertedVersion: 3 });

    const replay = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(replayBody.memoryAlwaysOn).toEqual(firstBody.memoryAlwaysOn);

    // Also verify retry after lost DO write on v2 discard does NOT create v4 and returns version: 3!
    const base2 = await saveMemory(
      memEnv(),
      member,
      {
        title: "Lost DO V2 Revert Memory",
        summary: "v1 prior summary two",
        body: "v1 prior body two",
        confirmNew: true,
      },
      null,
    );
    const v2Lost = await saveMemory(
      memEnv(),
      member,
      {
        id: base2.id,
        expectedVersion: 1,
        title: "Lost DO V2 Revert Memory",
        summary: "v2 bad summary two",
        body: "v2 bad body two",
        alwaysOn: true,
      },
      null,
    );
    const p2Lost = v2Lost.alwaysOnProposal;
    if (!p2Lost) throw new Error("expected p2Lost");
    const p2LostRow = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p2Lost.artifactId,
      p2Lost.threadId,
      p2Lost.commentId,
    );
    if (!p2LostRow) throw new Error("expected p2LostRow");
    const preRevert = await discardMemoryAlwaysOnProposal(
      memEnv(),
      member,
      p2LostRow,
    );
    expect(preRevert).toEqual({ discarded: true, reverted: true, version: 3 });

    const retryV2 = await api(
      app,
      `/api/v1/artifacts/${p2Lost.artifactId}/comments/${p2Lost.threadId}/comments/${p2Lost.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p2Lost.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(retryV2.status).toBe(200);
    const retryV2Body = (await retryV2.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(retryV2Body.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      reverted: true,
      artifactId: base2.id,
      version: 3,
    });
    const art2 = await env.DB.prepare(
      "select current_version as v, description from artifacts where id = ?1",
    )
      .bind(base2.id)
      .first<{ v: number; description: string }>();
    expect(art2).toEqual({ v: 3, description: "v1 prior summary two" });
  });

  it("Codex v7 Finding (e): distinct D1 terminal states (rejected vs discarded) prevent a lost DO answer write from ever letting discard reverse Save as regular memory", async () => {
    const u = await login(`m-v7-fe-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 1. Owner chooses "Save as regular memory" -> D1 transitions to 'rejected', but DO answer write is lost.
    // A subsequent "Don't save" (discard) on the still-unanswered Ask card MUST fail with 409 conflict
    // and MUST NOT revert or trash the saved regular memory!
    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Keep Regular Decision",
        summary: "v1 summary",
        body: "v1 body",
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Keep Regular Decision",
        summary: "v2 saved regular summary",
        body: "v2 saved regular body",
        alwaysOn: true,
      },
      null,
    );
    const p = v2.alwaysOnProposal;
    if (!p) throw new Error("expected p");

    // Simulate D1 commit of "Save as regular memory" while DO write was lost
    const rejected = await rejectMemoryAlwaysOnProposal(memEnv(), p.proposalId);
    expect(rejected).toBe(true);

    const lateDiscard = await api(
      app,
      `/api/v1/artifacts/${p.artifactId}/comments/${p.threadId}/comments/${p.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(lateDiscard.status).toBe(409);

    // Item MUST remain intact at v2 with v2 summary & body, and proposal status remains 'rejected'
    const readIntact = await memoryRead(memEnv(), mintMcpCaller(member), {
      kind: "memory",
      id: base.id,
    });
    expect(readIntact.kind).toBe("memory");
    if (readIntact.kind === "memory") {
      expect(readIntact.version).toBe(2);
      expect(readIntact.summary).toBe("v2 saved regular summary");
      expect(readIntact.body).toBe("v2 saved regular body");
    }
    const propAfter = await env.DB.prepare(
      "select status from memory_always_on_proposals where id = ?1",
    )
      .bind(p.proposalId)
      .first<{ status: string }>();
    expect(propAfter?.status).toBe("rejected");

    // Replaying "Save as regular memory" (reject) reconciles cleanly with HTTP 200!
    const reconcileReject = await api(
      app,
      `/api/v1/artifacts/${p.artifactId}/comments/${p.threadId}/comments/${p.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${p.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(reconcileReject.status).toBe(200);

    // 2. Conversely, if D1 already transitioned to 'discarded' (lost DO write on v2 discard),
    // a later "Save as regular memory" (reject) MUST fail with 409 conflict!
    const base2 = await saveMemory(
      memEnv(),
      member,
      {
        title: "Keep Discarded Decision",
        summary: "v1 keep",
        body: "v1 keep body",
        confirmNew: true,
      },
      null,
    );
    const v2b = await saveMemory(
      memEnv(),
      member,
      {
        id: base2.id,
        expectedVersion: 1,
        title: "Keep Discarded Decision",
        summary: "v2 discard me",
        body: "v2 discard me body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2b.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");
    const p2Row = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p2.artifactId,
      p2.threadId,
      p2.commentId,
    );
    if (!p2Row) throw new Error("expected p2Row");
    await discardMemoryAlwaysOnProposal(memEnv(), member, p2Row);

    const lateReject = await api(
      app,
      `/api/v1/artifacts/${p2.artifactId}/comments/${p2.threadId}/comments/${p2.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${p2.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(lateReject.status).toBe(409);
  });

  it("Codex v8 Finding 1: v1 discard replay after owner rename returns discarded: false (never hard-coded true), while trashed v1 replay still returns discarded: true", async () => {
    const u = await login(`m-v8-f1-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 1A: Owner rename wins mid-flight during v1 discard (right before softDelete's D1 batch) ->
    // first discard marks proposal 'discarded', leaves draft live, and returns discarded: false.
    // Replaying the identical discard request MUST ALSO return discarded: false (never discarded: true)!
    const v1Renamed = await saveMemory(
      memEnv(),
      member,
      {
        title: "V1 Original Before Rename",
        summary: "v1 original summary",
        body: "v1 original body",
        alwaysOn: true,
      },
      null,
    );
    const p1 = v1Renamed.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");

    const answerUrl = `/api/v1/artifacts/${p1.artifactId}/comments/${p1.threadId}/comments/${p1.commentId}/answer`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p1.proposalId}`;

    let renamedV1MidFlight = false;
    const renameDuringV1DiscardEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!renamedV1MidFlight) {
                renamedV1MidFlight = true;
                const patchRes = await api(
                  app,
                  `/api/v1/artifacts/${v1Renamed.id}`,
                  u.cookie,
                  {
                    method: "PATCH",
                    body: { title: "V1 Owner Renamed Title" },
                  },
                  memEnv(),
                );
                expect(patchRes.status).toBe(200);
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const first = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      renameDuringV1DiscardEnv,
    );
    expect(renamedV1MidFlight).toBe(true);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(firstBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: false,
      artifactId: v1Renamed.id,
      version: 1,
    });

    const propRow = await env.DB.prepare(
      "select status, discarded_artifact as discardedArtifact from memory_always_on_proposals where id = ?1",
    )
      .bind(p1.proposalId)
      .first<{ status: string; discardedArtifact: number }>();
    expect(propRow).toEqual({ status: "discarded", discardedArtifact: 0 });

    const artRow = await env.DB.prepare(
      "select title, deleted_at as deletedAt from artifacts where id = ?1",
    )
      .bind(v1Renamed.id)
      .first<{ title: string; deletedAt: number | null }>();
    expect(artRow).toEqual({
      title: "V1 Owner Renamed Title",
      deletedAt: null,
    });

    // Identical replay MUST return discarded: false matching the first response!
    const replay = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(replayBody.memoryAlwaysOn).toEqual(firstBody.memoryAlwaysOn);

    // 1B: Normal v1 discard (no owner rename) trashes draft, sets discarded_artifact = 1, and replay returns discarded: true.
    const v1Trashed = await saveMemory(
      memEnv(),
      member,
      {
        title: "V1 Clean Discard Target",
        summary: "v1 clean summary",
        body: "v1 clean body",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const p1b = v1Trashed.alwaysOnProposal;
    if (!p1b) throw new Error("expected p1b");
    const answerUrlB = `/api/v1/artifacts/${p1b.artifactId}/comments/${p1b.threadId}/comments/${p1b.commentId}/answer`;
    const discardOptB = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p1b.proposalId}`;

    const firstB = await api(
      app,
      answerUrlB,
      u.cookie,
      { method: "POST", body: { optionId: discardOptB } },
      memEnv(),
    );
    expect(firstB.status).toBe(200);
    const firstBBody = (await firstB.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(firstBBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      artifactId: v1Trashed.id,
      version: 1,
    });

    const propRowB = await env.DB.prepare(
      "select status, discarded_artifact as discardedArtifact from memory_always_on_proposals where id = ?1",
    )
      .bind(p1b.proposalId)
      .first<{ status: string; discardedArtifact: number }>();
    expect(propRowB).toEqual({ status: "discarded", discardedArtifact: 1 });

    const replayB = await api(
      app,
      answerUrlB,
      u.cookie,
      { method: "POST", body: { optionId: discardOptB } },
      memEnv(),
    );
    expect(replayB.status).toBe(200);
    const replayBBody = (await replayB.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(replayBBody.memoryAlwaysOn).toEqual(firstBBody.memoryAlwaysOn);
  });

  it("Codex v8 Finding 2: concurrent overlapping v2 discards BOTH return reverted: true + version: 3 (never stale discarded: false, version: 2)", async () => {
    const u = await login(`m-v8-f2-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 2A: Overlapping HTTP POST /answer requests where Request B reads the stale
    // pre-commit proposal snapshot BEFORE Request A commits reverted_version = 3.
    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Overlapping V2 Discard Rule",
        summary: "v1 original summary",
        body: "v1 original body",
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Overlapping V2 Discard Rule",
        summary: "v2 proposed summary",
        body: "v2 proposed body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");
    const answerUrl = `/api/v1/artifacts/${p2.artifactId}/comments/${p2.threadId}/comments/${p2.commentId}/answer`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p2.proposalId}`;

    let markSecondAtReserve!: () => void;
    const secondAtReserve = new Promise<void>((resolve) => {
      markSecondAtReserve = resolve;
    });
    let releaseSecond!: () => void;
    const allowSecond = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let pausedSecondOnce = false;

    const baseEnv = memEnv();
    const delayedSecondEnv = {
      ...baseEnv,
      ARTIFACT_RUNTIME: new Proxy(baseEnv.ARTIFACT_RUNTIME, {
        get(target, prop) {
          if (prop === "get") {
            return (id: DurableObjectId) => {
              const stub = target.get(id);
              return new Proxy(stub, {
                get(stubTarget, stubProp) {
                  if (stubProp === "then") return undefined;
                  if (stubProp === "commentsAnswerReserve") {
                    return async (...args: unknown[]) => {
                      if (!pausedSecondOnce) {
                        pausedSecondOnce = true;
                        markSecondAtReserve();
                        await allowSecond;
                      }
                      return await (
                        stubTarget as unknown as {
                          commentsAnswerReserve: (
                            ...a: unknown[]
                          ) => Promise<unknown>;
                        }
                      ).commentsAnswerReserve(...args);
                    };
                  }
                  if (typeof stubProp === "string") {
                    return (...args: unknown[]) =>
                      (
                        stubTarget as unknown as Record<
                          string,
                          (...a: unknown[]) => unknown
                        >
                      )[stubProp](...args);
                  }
                  return Reflect.get(stubTarget, stubProp, stubTarget);
                },
              });
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    // Start Request B first; it completes memoryAlwaysOnDecision with stale revertedVersion: null
    // and pauses right before commentsAnswerReserve.
    const reqBPromise = api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      delayedSecondEnv,
    );
    await secondAtReserve;

    // Now Request A runs to completion, committing v3, reverted_version = 3, and DO answer.
    const reqA = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(reqA.status).toBe(200);
    const reqABody = (await reqA.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(reqABody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      reverted: true,
      artifactId: base.id,
      version: 3,
    });

    // Release Request B -> enters commentsAnswerReserve (alreadyAnswered: true) -> idempotentResult()
    // MUST re-read fresh D1 reverted_version = 3 and match Request A!
    releaseSecond();
    const reqB = await reqBPromise;
    expect(reqB.status).toBe(200);
    const reqBBody = (await reqB.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(reqBBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      reverted: true,
      artifactId: base.id,
      version: 3,
    });

    // 2B: Direct D1 race inside discardMemoryAlwaysOnProposal: while Caller 2 has
    // claimed status = 'discarded' (with discarded_artifact IS NULL and reverted_version
    // IS NULL), a racing Caller 1 proceeds through the CAS-guarded restoreVersion,
    // commits v3 + reverted_version = 3, and Caller 2's CAS-guarded batch conflicts
    // cleanly and reads back reverted_version = 3 (only ONE revert version created!).
    const baseRace = await saveMemory(
      memEnv(),
      member,
      {
        title: "CAS Race V2 Discard Rule",
        summary: "v1 cas summary",
        body: "v1 cas body",
        confirmNew: true,
      },
      null,
    );
    const v2Race = await saveMemory(
      memEnv(),
      member,
      {
        id: baseRace.id,
        expectedVersion: 1,
        title: "CAS Race V2 Discard Rule",
        summary: "v2 cas summary",
        body: "v2 cas body",
        alwaysOn: true,
      },
      null,
    );
    const p2Race = v2Race.alwaysOnProposal;
    if (!p2Race) throw new Error("expected p2Race");
    const p2RaceRow = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p2Race.artifactId,
      p2Race.threadId,
      p2Race.commentId,
    );
    if (!p2RaceRow) throw new Error("expected p2RaceRow");

    let caller1Result:
      | Awaited<ReturnType<typeof discardMemoryAlwaysOnProposal>>
      | undefined;
    let racedOnce = false;
    const racingEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!racedOnce) {
                racedOnce = true;
                caller1Result = await discardMemoryAlwaysOnProposal(
                  memEnv(),
                  member,
                  p2RaceRow,
                );
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const caller2Result = await discardMemoryAlwaysOnProposal(
      racingEnv,
      member,
      p2RaceRow,
    );
    expect(racedOnce).toBe(true);
    expect(caller1Result).toEqual({
      discarded: true,
      reverted: true,
      version: 3,
    });
    expect(caller2Result).toEqual({
      discarded: true,
      reverted: true,
      version: 3,
    });
    const raceArt = await env.DB.prepare(
      "select current_version as v from artifacts where id = ?1",
    )
      .bind(baseRace.id)
      .first<{ v: number }>();
    expect(raceArt).toEqual({ v: 3 });
    const replayAfterCommit = await discardMemoryAlwaysOnProposal(
      memEnv(),
      member,
      p2RaceRow,
    );
    expect(replayAfterCommit).toEqual({
      discarded: true,
      reverted: true,
      version: 3,
    });

    // 2C: When an owner edit actually wins mid-flight during v2 discard (v3 created by owner
    // right before restoreVersion's batch), BOTH first discard and replay report discarded: false
    // with live currentVersion: 3.
    const baseOwner = await saveMemory(
      memEnv(),
      member,
      {
        title: "Owner Edit Wins V2 Discard",
        summary: "v1 owner summary",
        body: "v1 owner body",
        confirmNew: true,
      },
      null,
    );
    const v2Owner = await saveMemory(
      memEnv(),
      member,
      {
        id: baseOwner.id,
        expectedVersion: 1,
        title: "Owner Edit Wins V2 Discard",
        summary: "v2 proposed owner summary",
        body: "v2 proposed owner body",
        alwaysOn: true,
      },
      null,
    );
    const p2Owner = v2Owner.alwaysOnProposal;
    if (!p2Owner) throw new Error("expected p2Owner");

    const ownerAnswerUrl = `/api/v1/artifacts/${p2Owner.artifactId}/comments/${p2Owner.threadId}/comments/${p2Owner.commentId}/answer`;
    const ownerDiscardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p2Owner.proposalId}`;

    let ownerEditedMidFlight = false;
    const ownerEditWinsEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!ownerEditedMidFlight) {
                ownerEditedMidFlight = true;
                await saveMemory(
                  memEnv(),
                  member,
                  {
                    id: baseOwner.id,
                    expectedVersion: 2,
                    title: "Owner Edit Wins V2 Discard",
                    summary: "v3 owner summary",
                    body: "v3 owner body",
                  },
                  null,
                );
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const ownerFirst = await api(
      app,
      ownerAnswerUrl,
      u.cookie,
      { method: "POST", body: { optionId: ownerDiscardOpt } },
      ownerEditWinsEnv,
    );
    expect(ownerEditedMidFlight).toBe(true);
    expect(ownerFirst.status).toBe(200);
    const ownerFirstBody = (await ownerFirst.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(ownerFirstBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: false,
      artifactId: baseOwner.id,
      version: 3,
    });

    const ownerReplay = await api(
      app,
      ownerAnswerUrl,
      u.cookie,
      { method: "POST", body: { optionId: ownerDiscardOpt } },
      memEnv(),
    );
    expect(ownerReplay.status).toBe(200);
    const ownerReplayBody = (await ownerReplay.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(ownerReplayBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: false,
      artifactId: baseOwner.id,
      version: 3,
    });
  });

  it("Codex v8 Finding 3: v2 discard updates artifact_search.description immediately, captures live prior_summary across concurrent owner description PATCH, and refuses to overwrite owner post-proposal description PATCH", async () => {
    const u = await login(`m-v8-f3-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const mcpCaller = mintMcpCaller(member);

    // 3(a): FTS sync — v2 discard immediately updates artifact_search.description in the same restore batch.
    const ftsBase = await saveMemory(
      memEnv(),
      member,
      {
        title: "FTS Sync Revert Rule",
        summary: "AlphaOriginalFtsSummaryToken",
        body: "Alpha original body",
      },
      null,
    );
    const ftsV2 = await saveMemory(
      memEnv(),
      member,
      {
        id: ftsBase.id,
        expectedVersion: 1,
        title: "FTS Sync Revert Rule",
        summary: "OmegaDiscardedV2FtsToken",
        body: "Omega rejected v2 body",
        alwaysOn: true,
      },
      null,
    );
    const pFts = ftsV2.alwaysOnProposal;
    if (!pFts) throw new Error("expected pFts");

    const ftsBefore = await env.DB.prepare(
      "select description from artifact_search where artifact_id = ?1",
    )
      .bind(ftsBase.id)
      .first<{ description: string | null }>();
    expect(ftsBefore?.description).toBe("OmegaDiscardedV2FtsToken");

    const ftsDiscard = await api(
      app,
      `/api/v1/artifacts/${pFts.artifactId}/comments/${pFts.threadId}/comments/${pFts.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${pFts.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(ftsDiscard.status).toBe(200);

    // Immediately after restoreVersion (no async queue drain), artifact_search.description MUST be synced!
    const ftsAfter = await env.DB.prepare(
      "select description from artifact_search where artifact_id = ?1",
    )
      .bind(ftsBase.id)
      .first<{ description: string | null }>();
    expect(ftsAfter?.description).toBe("AlphaOriginalFtsSummaryToken");

    const searchRejected = await memorySearch(memEnv(), mcpCaller, {
      q: "OmegaDiscardedV2FtsToken",
      scopes: ["memory"],
    });
    expect(
      searchRejected.hits.map((h) =>
        h.pointer.kind === "memory" ? h.pointer.id : null,
      ),
    ).not.toContain(ftsBase.id);

    const searchRestored = await memorySearch(memEnv(), mcpCaller, {
      q: "AlphaOriginalFtsSummaryToken",
      scopes: ["memory"],
    });
    expect(
      searchRestored.hits.map((h) =>
        h.pointer.kind === "memory" ? h.pointer.id : null,
      ),
    ).toContain(ftsBase.id);

    // 3(b): Atomic prior_summary capture across concurrent owner description PATCH between initial read and publish.
    const patchBase = await saveMemory(
      memEnv(),
      member,
      {
        title: "Atomic Prior Summary Rule",
        summary: "StaleInitialV1Summary",
        body: "v1 body content",
        confirmNew: true,
      },
      null,
    );
    let patchedBeforePublish = false;
    const racePatchEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!patchedBeforePublish) {
                patchedBeforePublish = true;
                const pRes = await api(
                  app,
                  `/api/v1/artifacts/${patchBase.id}`,
                  u.cookie,
                  {
                    method: "PATCH",
                    body: { description: "OwnerLivePatchedV1Summary" },
                  },
                  memEnv(),
                );
                expect(pRes.status).toBe(200);
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const patchV2 = await saveMemory(
      racePatchEnv,
      member,
      {
        id: patchBase.id,
        expectedVersion: 1,
        title: "Atomic Prior Summary Rule",
        summary: "ProposedV2OverwritingSummary",
        body: "v2 proposed body",
        alwaysOn: true,
      },
      null,
    );
    expect(patchedBeforePublish).toBe(true);
    const pPatch = patchV2.alwaysOnProposal;
    if (!pPatch) throw new Error("expected pPatch");

    const pPatchRow = await env.DB.prepare(
      "select prior_summary as priorSummary, proposed_summary as proposedSummary from memory_always_on_proposals where id = ?1",
    )
      .bind(pPatch.proposalId)
      .first<{
        priorSummary: string | null;
        proposedSummary: string | null;
      }>();
    expect(pPatchRow).toEqual({
      priorSummary: "OwnerLivePatchedV1Summary",
      proposedSummary: "ProposedV2OverwritingSummary",
    });

    // Discarding v2 MUST restore "OwnerLivePatchedV1Summary" in both artifacts AND artifact_search!
    const discardPatchV2 = await api(
      app,
      `/api/v1/artifacts/${pPatch.artifactId}/comments/${pPatch.threadId}/comments/${pPatch.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${pPatch.proposalId}`,
        },
      },
      memEnv(),
    );
    expect(discardPatchV2.status).toBe(200);

    const artRestored = await env.DB.prepare(
      "select current_version as v, description from artifacts where id = ?1",
    )
      .bind(patchBase.id)
      .first<{ v: number; description: string | null }>();
    expect(artRestored).toEqual({
      v: 3,
      description: "OwnerLivePatchedV1Summary",
    });
    const ftsPatchRestored = await env.DB.prepare(
      "select description from artifact_search where artifact_id = ?1",
    )
      .bind(patchBase.id)
      .first<{ description: string | null }>();
    expect(ftsPatchRestored?.description).toBe("OwnerLivePatchedV1Summary");

    // 3(c1): Owner post-proposal description PATCH before discard -> discard refuses to overwrite!
    const guardBase = await saveMemory(
      memEnv(),
      member,
      {
        title: "Owner Description Guard Rule",
        summary: "GuardV1Summary",
        body: "Guard v1 body",
        confirmNew: true,
      },
      null,
    );
    const guardV2 = await saveMemory(
      memEnv(),
      member,
      {
        id: guardBase.id,
        expectedVersion: 1,
        title: "Owner Description Guard Rule",
        summary: "GuardV2ProposedSummary",
        body: "Guard v2 body",
        alwaysOn: true,
      },
      null,
    );
    const pGuard = guardV2.alwaysOnProposal;
    if (!pGuard) throw new Error("expected pGuard");

    const ownerDescPatch = await api(
      app,
      `/api/v1/artifacts/${guardBase.id}`,
      u.cookie,
      {
        method: "PATCH",
        body: { description: "OwnerPostProposalDescription" },
      },
      memEnv(),
    );
    expect(ownerDescPatch.status).toBe(200);

    const guardAnswerUrl = `/api/v1/artifacts/${pGuard.artifactId}/comments/${pGuard.threadId}/comments/${pGuard.commentId}/answer`;
    const guardDiscardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${pGuard.proposalId}`;
    const guardDiscard = await api(
      app,
      guardAnswerUrl,
      u.cookie,
      { method: "POST", body: { optionId: guardDiscardOpt } },
      memEnv(),
    );
    expect(guardDiscard.status).toBe(200);
    const guardDiscardBody = (await guardDiscard.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(guardDiscardBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: false,
      artifactId: guardBase.id,
      version: 2,
    });

    const guardArtAfter = await env.DB.prepare(
      "select current_version as v, description from artifacts where id = ?1",
    )
      .bind(guardBase.id)
      .first<{ v: number; description: string | null }>();
    expect(guardArtAfter).toEqual({
      v: 2,
      description: "OwnerPostProposalDescription",
    });
    const guardFtsAfter = await env.DB.prepare(
      "select description from artifact_search where artifact_id = ?1",
    )
      .bind(guardBase.id)
      .first<{ description: string | null }>();
    expect(guardFtsAfter?.description).toBe("OwnerPostProposalDescription");

    // Replaying the discard also returns discarded: false, version: 2
    const guardReplay = await api(
      app,
      guardAnswerUrl,
      u.cookie,
      { method: "POST", body: { optionId: guardDiscardOpt } },
      memEnv(),
    );
    expect(guardReplay.status).toBe(200);
    const guardReplayBody = (await guardReplay.json()) as {
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(guardReplayBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: false,
      artifactId: guardBase.id,
      version: 2,
    });

    // 3(c2): Mid-flight owner description PATCH right before restoreVersion's SQL CAS batch ->
    // SQL `description is ?` guard blocks revert atomically!
    const midBase = await saveMemory(
      memEnv(),
      member,
      {
        title: "MidFlight Description Guard Rule",
        summary: "MidV1Summary",
        body: "Mid v1 body",
        confirmNew: true,
      },
      null,
    );
    const midV2 = await saveMemory(
      memEnv(),
      member,
      {
        id: midBase.id,
        expectedVersion: 1,
        title: "MidFlight Description Guard Rule",
        summary: "MidV2ProposedSummary",
        body: "Mid v2 body",
        alwaysOn: true,
      },
      null,
    );
    const pMid = midV2.alwaysOnProposal;
    if (!pMid) throw new Error("expected pMid");
    const pMidRow = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      pMid.artifactId,
      pMid.threadId,
      pMid.commentId,
    );
    if (!pMidRow) throw new Error("expected pMidRow");

    let patchedMidFlight = false;
    const midDescEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!patchedMidFlight) {
                patchedMidFlight = true;
                const pRes = await api(
                  app,
                  `/api/v1/artifacts/${midBase.id}`,
                  u.cookie,
                  {
                    method: "PATCH",
                    body: { description: "OwnerMidFlightDescription" },
                  },
                  memEnv(),
                );
                expect(pRes.status).toBe(200);
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const midRes = await discardMemoryAlwaysOnProposal(
      midDescEnv,
      member,
      pMidRow,
    );
    expect(patchedMidFlight).toBe(true);
    expect(midRes).toEqual({ discarded: false });

    const midArtAfter = await env.DB.prepare(
      "select current_version as v, description from artifacts where id = ?1",
    )
      .bind(midBase.id)
      .first<{ v: number; description: string | null }>();
    expect(midArtAfter).toEqual({
      v: 2,
      description: "OwnerMidFlightDescription",
    });
    const midFtsAfter = await env.DB.prepare(
      "select description from artifact_search where artifact_id = ?1",
    )
      .bind(midBase.id)
      .first<{ description: string | null }>();
    expect(midFtsAfter?.description).toBe("OwnerMidFlightDescription");
  });

  it("Codex v9 Finding (b): overlapping identical discard returns committed version (HTTP 200) while DO answer persistence is pending", async () => {
    const u = await login(`m-v9-fb-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Overlapping V2 Discard Pending DO",
        summary: "v1 original summary",
        body: "v1 original body",
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Overlapping V2 Discard Pending DO",
        summary: "v2 proposed summary",
        body: "v2 proposed body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");
    const answerUrl = `/api/v1/artifacts/${p2.artifactId}/comments/${p2.threadId}/comments/${p2.commentId}/answer`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p2.proposalId}`;
    let markSecondAtAnswer!: () => void;
    const secondAtAnswer = new Promise<void>((resolve) => {
      markSecondAtAnswer = resolve;
    });
    let releaseSecond!: () => void;
    const allowSecond = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let pausedSecondOnce = false;

    const baseEnv = memEnv();
    const delayedSecondEnv = {
      ...baseEnv,
      ARTIFACT_RUNTIME: new Proxy(baseEnv.ARTIFACT_RUNTIME, {
        get(target, prop) {
          if (prop === "get") {
            return (id: DurableObjectId) => {
              const stub = target.get(id);
              return new Proxy(stub, {
                get(stubTarget, stubProp) {
                  if (stubProp === "then") return undefined;
                  if (stubProp === "commentsAnswer") {
                    return async (...args: unknown[]) => {
                      if (!pausedSecondOnce) {
                        pausedSecondOnce = true;
                        markSecondAtAnswer();
                        await allowSecond;
                      }
                      return await (
                        stubTarget as unknown as {
                          commentsAnswer: (...a: unknown[]) => Promise<unknown>;
                        }
                      ).commentsAnswer(...args);
                    };
                  }
                  if (typeof stubProp === "string") {
                    return (...args: unknown[]) =>
                      (
                        stubTarget as unknown as Record<
                          string,
                          (...a: unknown[]) => unknown
                        >
                      )[stubProp](...args);
                  }
                  return Reflect.get(stubTarget, stubProp, stubTarget);
                },
              });
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const reqBPromise = api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      delayedSecondEnv,
    );
    await secondAtAnswer;

    // Request A arrives while Request B holds the DO lock AFTER committing
    // status = 'discarded' and reverted_version = 3 in D1.
    const reqA = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );

    releaseSecond();
    const reqB = await reqBPromise;
    const first = (await reqB.json()) as {
      ask?: { answer?: { optionId?: string } };
      memoryAlwaysOn?: { version?: number };
    };
    const duplicate = (await reqA.json()) as {
      ask?: { answer?: { optionId?: string } };
      memoryAlwaysOn?: { version?: number };
    };
    expect([
      reqB.status,
      first.memoryAlwaysOn?.version,
      reqA.status,
      duplicate.memoryAlwaysOn?.version,
    ]).toEqual([200, 3, 200, 3]);
    expect(first.ask?.answer?.optionId).toBe(discardOpt);
    expect(duplicate.ask?.answer?.optionId).toBe(discardOpt);
  });

  it("Codex v9 Finding (c): v2+ discard restores the original SQL NULL description (and FTS description) for a sealed page", async () => {
    const u = await login(`m-v9-fc-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;
    const root = await createSealedFolder(memEnv(), u.userId, null, "Memory");
    const base = await createSealedPage(memEnv(), member, root.id, {
      title: "Nullable rule",
      files: { "memory.md": "private rules" },
      entry: "memory.md",
    } as never);
    const read = () =>
      env.DB.prepare(
        "select current_version, description from artifacts where id = ?",
      )
        .bind(base.id)
        .first<{ current_version: number; description: string | null }>();
    expect(await read()).toEqual({ current_version: 1, description: null });

    const { alwaysOnProposal: p } = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Nullable rule",
        summary: "proposed summary",
        body: "new rule",
        alwaysOn: true,
      },
      null,
    );
    if (!p) throw new Error("missing proposal");

    const propBefore = await env.DB.prepare(
      "select prior_summary as priorSummary from memory_always_on_proposals where id = ?",
    )
      .bind(p.proposalId)
      .first<{ priorSummary: string | null }>();
    expect(propBefore).toEqual({ priorSummary: null });

    const res = await api(
      app,
      `/api/v1/artifacts/${base.id}/comments/${p.threadId}/comments/${p.commentId}/answer`,
      u.cookie,
      {
        method: "POST",
        body: { optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p.proposalId}` },
      },
      memEnv(),
    );
    expect(res.status).toBe(200);
    expect(await read()).toEqual({ current_version: 3, description: null });

    const ftsAfter = await env.DB.prepare(
      "select description from artifact_search where artifact_id = ?",
    )
      .bind(base.id)
      .first<{ description: string | null }>();
    expect(ftsAfter?.description ?? null).toBeNull();
  });

  it("Codex v9 Finding (a): keeps a completed v1 no-op discard FINAL when the DO answer was lost and owner renames back", async () => {
    const u = await login(`m-v9-fa-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const v1Renamed = await saveMemory(
      memEnv(),
      member,
      {
        title: "V1 Original Before Rename",
        summary: "v1 original summary",
        body: "v1 original body",
        alwaysOn: true,
      },
      null,
    );
    const p1 = v1Renamed.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");

    const answerUrl = `/api/v1/artifacts/${p1.artifactId}/comments/${p1.threadId}/comments/${p1.commentId}/answer`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p1.proposalId}`;

    let renamedV1MidFlight = false;
    const renameDuringV1DiscardEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!renamedV1MidFlight) {
                renamedV1MidFlight = true;
                const patchRes = await api(
                  app,
                  `/api/v1/artifacts/${v1Renamed.id}`,
                  u.cookie,
                  {
                    method: "PATCH",
                    body: { title: "V1 Owner Renamed Title" },
                  },
                  memEnv(),
                );
                expect(patchRes.status).toBe(200);
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const row = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p1.artifactId,
      p1.threadId,
      p1.commentId,
    );
    if (!row) throw new Error("missing proposal");
    const original = await discardMemoryAlwaysOnProposal(
      renameDuringV1DiscardEnv,
      member,
      row,
    );
    expect(original).toEqual({ discarded: false });

    // Owner renames the artifact back to its original title.
    const back = await api(
      app,
      `/api/v1/artifacts/${p1.artifactId}`,
      u.cookie,
      { method: "PATCH", body: { title: row.title } },
      memEnv(),
    );
    expect(back.status).toBe(200);

    // Retry arrives after the lost DO answer: D1 status='discarded' with
    // discarded_artifact=0 MUST be treated as FINAL — never softDelete!
    const retry = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(retry.status).toBe(200);
    const response = (await retry.json()) as {
      memoryAlwaysOn?: { discarded?: boolean; version?: number };
    };
    const live = await env.DB.prepare(
      "select deleted_at is null as live from artifacts where id = ?",
    )
      .bind(p1.artifactId)
      .first<{ live: number }>();
    expect([response.memoryAlwaysOn?.discarded, live?.live]).toEqual([
      false,
      1,
    ]);
  });

  it("Codex v10 Finding 1: transient restore failure on v2 discard leaves discard unfinalized so retry succeeds with HTTP 200, reverted: true, version: 3, and restores prior description", async () => {
    const u = await login(`m-v10-f1-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Transient Restore Retry V2",
        summary: "v1 prior description to restore",
        body: "v1 prior body",
        confirmNew: true,
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Transient Restore Retry V2",
        summary: "v2 proposed summary",
        body: "v2 proposed body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");

    const answerUrl = `/api/v1/artifacts/${p2.artifactId}/comments/${p2.threadId}/comments/${p2.commentId}/answer`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p2.proposalId}`;

    // Inject a transient D1 failure inside restoreVersion's batch AFTER
    // discardMemoryAlwaysOnProposal has claimed status = 'discarded'.
    let injectedFailure = false;
    const failingRestoreEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!injectedFailure) {
                injectedFailure = true;
                throw new Error("simulated transient D1 restore failure");
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const failed = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      failingRestoreEnv,
    );
    expect(injectedFailure).toBe(true);
    expect(failed.status).toBe(500);

    // Proposal row MUST be status='discarded' with BOTH discarded_artifact and
    // reverted_version NULL (interrupted, NOT finalized as no-op!).
    const midProposal = await env.DB.prepare(
      `select status, discarded_artifact as discardedArtifact, reverted_version as revertedVersion
         from memory_always_on_proposals where id = ?1`,
    )
      .bind(p2.proposalId)
      .first<{
        status: string;
        discardedArtifact: number | null;
        revertedVersion: number | null;
      }>();
    expect(midProposal).toEqual({
      status: "discarded",
      discardedArtifact: null,
      revertedVersion: null,
    });

    // Artifact is still at v2 (not reverted yet) and DO Ask card is still unanswered.
    const midArt = await env.DB.prepare(
      "select current_version as v, description from artifacts where id = ?1",
    )
      .bind(base.id)
      .first<{ v: number; description: string | null }>();
    expect(midArt).toEqual({ v: 2, description: "v2 proposed summary" });

    // Retry with healthy env: MUST proceed to restoreVersion and succeed!
    const retry = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as {
      ask?: { answer?: { optionId?: string } };
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(retryBody.ask?.answer?.optionId).toBe(discardOpt);
    expect(retryBody.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      reverted: true,
      artifactId: base.id,
      version: 3,
    });

    const finalArt = await env.DB.prepare(
      "select current_version as v, description from artifacts where id = ?1",
    )
      .bind(base.id)
      .first<{ v: number; description: string | null }>();
    expect(finalArt).toEqual({
      v: 3,
      description: "v1 prior description to restore",
    });

    const finalProposal = await env.DB.prepare(
      `select status, discarded_artifact as discardedArtifact, reverted_version as revertedVersion
         from memory_always_on_proposals where id = ?1`,
    )
      .bind(p2.proposalId)
      .first<{
        status: string;
        discardedArtifact: number | null;
        revertedVersion: number | null;
      }>();
    expect(finalProposal).toEqual({
      status: "discarded",
      discardedArtifact: null,
      revertedVersion: 3,
    });
  });

  it("Codex v10 Finding 2: lost DO answer + different option holds active DO reservation -> discard replay returns 409 and preserves that reservation", async () => {
    const u = await login(`m-v10-f2-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Reservation Isolation Rule",
        summary: "v1 summary",
        body: "v1 body",
        confirmNew: true,
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Reservation Isolation Rule",
        summary: "v2 proposed summary",
        body: "v2 proposed body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");

    const answerUrl = `/api/v1/artifacts/${p2.artifactId}/comments/${p2.threadId}/comments/${p2.commentId}/answer`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p2.proposalId}`;
    const confirmOpt = `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p2.proposalId}`;
    const rejectOpt = `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${p2.proposalId}`;

    // 1. Finalize the discard in D1 while simulating a lost DO answer write.
    const row = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p2.artifactId,
      p2.threadId,
      p2.commentId,
    );
    if (!row) throw new Error("expected proposal row");
    const preDiscard = await discardMemoryAlwaysOnProposal(
      memEnv(),
      member,
      row,
    );
    expect(preDiscard).toEqual({ discarded: true, reverted: true, version: 3 });

    // 2. A DIFFERENT option (confirmOpt) acquires an active DO reservation lock.
    const stub = runtimeStub(memEnv(), p2.artifactId);
    const confirmReservation = await stub.commentsAnswerReserve({
      threadId: p2.threadId,
      commentId: p2.commentId,
      by: { kind: "user", ref: member.id, typed: true },
      optionId: confirmOpt,
      rate: `u:${member.id}`,
      canDecide: true,
      requireUnedited: true,
      requireUnanswered: true,
      allowIdempotentSameOption: true,
    });
    expect(confirmReservation.lockId).toBeTruthy();

    // 3. Replaying discard over HTTP MUST return 409 (NOT bypass the different
    // option's active reservation and NOT clear it).
    const replay = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(replay.status).toBe(409);

    // 4. Even a direct DO commentsAnswer with allowAlreadyCommitted: true for
    // discardOpt MUST refuse with conflict while confirmOpt holds the lock.
    let directAnswerErr: unknown;
    try {
      await stub.commentsAnswer({
        threadId: p2.threadId,
        commentId: p2.commentId,
        by: { kind: "user", ref: member.id, typed: true },
        optionId: discardOpt,
        rate: `u:${member.id}`,
        counted: true,
        allowAlreadyCommitted: true,
        canDecide: true,
        guest: false,
      });
    } catch (err) {
      directAnswerErr = err;
    }
    expect(String(directAnswerErr)).toMatch(
      /oa:conflict:This confirmation is already in progress\./,
    );

    // 5. Prove confirmOpt's active reservation is STILL preserved in the DO
    // (a competing reserve for rejectOpt fails with conflict, and a wrong token
    // cannot release it).
    let competingReserveErr: unknown;
    try {
      await stub.commentsAnswerReserve({
        threadId: p2.threadId,
        commentId: p2.commentId,
        by: { kind: "user", ref: member.id, typed: true },
        optionId: rejectOpt,
        rate: `u:${member.id}`,
        canDecide: true,
        requireUnedited: false,
        requireUnanswered: true,
      });
    } catch (err) {
      competingReserveErr = err;
    }
    expect(String(competingReserveErr)).toMatch(
      /oa:conflict:This confirmation is already in progress\./,
    );

    // Wrong lockId MUST NOT clear confirmReservation's lock.
    await stub.commentsAnswerRelease({
      commentId: p2.commentId,
      lockId: "wrong-lock-token",
    });
    const stillLocked = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(stillLocked.status).toBe(409);

    // 6. Once confirmReservation releases its OWN lock token, the discard replay
    // succeeds idempotently with HTTP 200, reverted: true, version: 3.
    await stub.commentsAnswerRelease({
      commentId: p2.commentId,
      lockId: confirmReservation.lockId,
    });
    const afterRelease = await api(
      app,
      answerUrl,
      u.cookie,
      { method: "POST", body: { optionId: discardOpt } },
      memEnv(),
    );
    expect(afterRelease.status).toBe(200);
    const body = (await afterRelease.json()) as {
      ask?: { answer?: { optionId?: string } };
      memoryAlwaysOn?: Record<string, unknown>;
    };
    expect(body.ask?.answer?.optionId).toBe(discardOpt);
    expect(body.memoryAlwaysOn).toEqual({
      alwaysOn: false,
      discarded: true,
      reverted: true,
      artifactId: base.id,
      version: 3,
    });
  });

  it("Final surgical fix 1: non-divergence not_found on v1 softDelete and v2 restoreVersion leaves discarded_artifact NULL and surfaces 404", async () => {
    const u = await login(`m-final-f1-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 1. v1 proposal: caller loses active membership/restriction check in D1
    // while live artifact STILL matches the proposal -> softDelete throws not_found.
    const v1 = await saveMemory(
      memEnv(),
      member,
      {
        title: "Non-Divergence V1 Rule",
        summary: "v1 exact summary",
        body: "v1 body",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const p1 = v1.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");
    const row1 = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p1.artifactId,
      p1.threadId,
      p1.commentId,
    );
    if (!row1) throw new Error("expected row1");

    // Simulate caller restriction in D1 so softDelete's SQL membership check fails
    // with not_found even though the live artifact has NOT diverged.
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?1")
      .bind(member.id)
      .run();

    await expect(
      discardMemoryAlwaysOnProposal(memEnv(), member, row1),
    ).rejects.toMatchObject({ code: "not_found" });

    // Proposal MUST stay unfinalized (discarded_artifact IS NULL), and artifact still live.
    const midP1 = await env.DB.prepare(
      `select status, discarded_artifact as discardedArtifact, reverted_version as revertedVersion
         from memory_always_on_proposals where id = ?1`,
    )
      .bind(p1.proposalId)
      .first<{
        status: string;
        discardedArtifact: number | null;
        revertedVersion: number | null;
      }>();
    expect(midP1).toEqual({
      status: "discarded",
      discardedArtifact: null,
      revertedVersion: null,
    });
    const liveV1 = await env.DB.prepare(
      "select deleted_at from artifacts where id = ?1",
    )
      .bind(v1.id)
      .first<{ deleted_at: number | null }>();
    expect(liveV1?.deleted_at).toBeNull();

    // Once restriction is lifted, retrying discard cleanly soft-deletes v1!
    await env.DB.prepare("update users set restricted_manual = 0 where id = ?1")
      .bind(member.id)
      .run();
    const okV1 = await discardMemoryAlwaysOnProposal(memEnv(), member, row1);
    expect(okV1).toEqual({ discarded: true });
    const trashedV1 = await env.DB.prepare(
      "select deleted_at from artifacts where id = ?1",
    )
      .bind(v1.id)
      .first<{ deleted_at: number | null }>();
    expect(trashedV1?.deleted_at).not.toBeNull();

    // 2. v2 proposal: restoreVersion throws not_found while live artifact still matches v2.
    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Non-Divergence V2 Rule",
        summary: "v1 prior summary",
        body: "v1 prior body",
        confirmNew: true,
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Non-Divergence V2 Rule",
        summary: "v2 proposed summary",
        body: "v2 proposed body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");
    const row2 = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p2.artifactId,
      p2.threadId,
      p2.commentId,
    );
    if (!row2) throw new Error("expected row2");

    // Simulate a transient/membership not_found during restoreVersion's version read
    // while the live artifact row still matches v2.
    let interceptedRestoreRead = false;
    const notFoundRestoreEnv = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (q: string) => {
              const st = target.prepare(q);
              if (
                !interceptedRestoreRead &&
                q.includes("from versions v join artifacts a")
              ) {
                interceptedRestoreRead = true;
                return new Proxy(st, {
                  get(stTarget, stProp) {
                    if (stProp === "bind") {
                      return (...args: unknown[]) => {
                        const bound = stTarget.bind(...args);
                        return new Proxy(bound, {
                          get(bTarget, bProp) {
                            if (bProp === "first") {
                              return async () => null;
                            }
                            const bv = Reflect.get(bTarget, bProp, bTarget);
                            return typeof bv === "function"
                              ? bv.bind(bTarget)
                              : bv;
                          },
                        });
                      };
                    }
                    const sv = Reflect.get(stTarget, stProp, stTarget);
                    return typeof sv === "function" ? sv.bind(stTarget) : sv;
                  },
                });
              }
              return st;
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    await expect(
      discardMemoryAlwaysOnProposal(notFoundRestoreEnv, member, row2),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(interceptedRestoreRead).toBe(true);

    // Proposal MUST stay unfinalized (discarded_artifact IS NULL, reverted_version IS NULL).
    const midP2 = await env.DB.prepare(
      `select status, discarded_artifact as discardedArtifact, reverted_version as revertedVersion
         from memory_always_on_proposals where id = ?1`,
    )
      .bind(p2.proposalId)
      .first<{
        status: string;
        discardedArtifact: number | null;
        revertedVersion: number | null;
      }>();
    expect(midP2).toEqual({
      status: "discarded",
      discardedArtifact: null,
      revertedVersion: null,
    });

    // Retry with healthy env cleanly reverts v2 -> v3!
    const okV2 = await discardMemoryAlwaysOnProposal(memEnv(), member, row2);
    expect(okV2).toEqual({ discarded: true, reverted: true, version: 3 });
  });

  it("Final surgical fix 2: finalized discarded_artifact=0 blocks stale in-flight softDelete and restoreVersion even after title is restored", async () => {
    const u = await login(`m-final-f2-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 1. v1 stale in-flight softDelete blocked by SQL proposal guard after another caller finalized discarded_artifact = 0
    //    AND the owner renamed the title back to the original proposed title.
    const v1 = await saveMemory(
      memEnv(),
      member,
      {
        title: "Stale Guard V1 Rule",
        summary: "v1 summary",
        body: "v1 body",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const p1 = v1.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");
    const row1 = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p1.artifactId,
      p1.threadId,
      p1.commentId,
    );
    if (!row1) throw new Error("expected row1");

    let racedV1 = false;
    const staleV1Env = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!racedV1) {
                racedV1 = true;
                // Owner renames title -> Caller 2 discards and finalizes discarded_artifact=0
                // -> Owner renames title BACK to original before Caller 1's softDelete batch runs!
                const r1 = await api(
                  app,
                  `/api/v1/artifacts/${v1.id}`,
                  u.cookie,
                  { method: "PATCH", body: { title: "Temporary V1 Rename" } },
                  memEnv(),
                );
                expect(r1.status).toBe(200);
                const c2 = await discardMemoryAlwaysOnProposal(
                  memEnv(),
                  member,
                  row1,
                );
                expect(c2).toEqual({ discarded: false });
                const r2 = await api(
                  app,
                  `/api/v1/artifacts/${v1.id}`,
                  u.cookie,
                  { method: "PATCH", body: { title: row1.title } },
                  memEnv(),
                );
                expect(r2.status).toBe(200);
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const staleV1Out = await discardMemoryAlwaysOnProposal(
      staleV1Env,
      member,
      row1,
    );
    expect(racedV1).toBe(true);
    expect(staleV1Out).toEqual({ discarded: false });

    // Artifact MUST still be live (NEVER trashed by stale softDelete!), and proposal stays discarded_artifact=0.
    const v1Art = await env.DB.prepare(
      "select deleted_at, title, current_version as v from artifacts where id = ?1",
    )
      .bind(v1.id)
      .first<{ deleted_at: number | null; title: string; v: number }>();
    expect(v1Art).toEqual({
      deleted_at: null,
      title: row1.title,
      v: 1,
    });
    const v1Prop = await env.DB.prepare(
      "select discarded_artifact as discardedArtifact from memory_always_on_proposals where id = ?1",
    )
      .bind(p1.proposalId)
      .first<{ discardedArtifact: number | null }>();
    expect(v1Prop?.discardedArtifact).toBe(0);

    // 2. v2 stale in-flight restoreVersion blocked by SQL proposal guard after another caller finalized discarded_artifact = 0
    //    AND the owner renamed the title back to the original proposed title.
    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "Stale Guard V2 Rule",
        summary: "v1 prior summary",
        body: "v1 prior body",
        confirmNew: true,
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Stale Guard V2 Rule",
        summary: "v2 proposed summary",
        body: "v2 proposed body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");
    const row2 = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p2.artifactId,
      p2.threadId,
      p2.commentId,
    );
    if (!row2) throw new Error("expected row2");

    let racedV2 = false;
    const staleV2Env = {
      ...memEnv(),
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!racedV2) {
                racedV2 = true;
                const r1 = await api(
                  app,
                  `/api/v1/artifacts/${base.id}`,
                  u.cookie,
                  { method: "PATCH", body: { title: "Temporary V2 Rename" } },
                  memEnv(),
                );
                expect(r1.status).toBe(200);
                const c2 = await discardMemoryAlwaysOnProposal(
                  memEnv(),
                  member,
                  row2,
                );
                expect(c2).toEqual({ discarded: false });
                const r2 = await api(
                  app,
                  `/api/v1/artifacts/${base.id}`,
                  u.cookie,
                  { method: "PATCH", body: { title: row2.title } },
                  memEnv(),
                );
                expect(r2.status).toBe(200);
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }),
    } as unknown as Env;

    const staleV2Out = await discardMemoryAlwaysOnProposal(
      staleV2Env,
      member,
      row2,
    );
    expect(racedV2).toBe(true);
    expect(staleV2Out).toEqual({ discarded: false });

    // Artifact MUST stay at v2 with v2 summary (NEVER reverted to v3!), and proposal stays discarded_artifact=0.
    const v2Art = await env.DB.prepare(
      "select current_version as v, title, description from artifacts where id = ?1",
    )
      .bind(base.id)
      .first<{ v: number; title: string; description: string | null }>();
    expect(v2Art).toEqual({
      v: 2,
      title: row2.title,
      description: "v2 proposed summary",
    });
    expect(
      await countRows(
        "select 1 from versions where artifact_id = ? and version = 3",
        base.id,
      ),
    ).toBe(0);
    const v2Prop = await env.DB.prepare(
      `select discarded_artifact as discardedArtifact, reverted_version as revertedVersion
         from memory_always_on_proposals where id = ?1`,
    )
      .bind(p2.proposalId)
      .first<{
        discardedArtifact: number | null;
        revertedVersion: number | null;
      }>();
    expect(v2Prop).toEqual({
      discardedArtifact: 0,
      revertedVersion: null,
    });
  });

  it("Final surgical fix 3: token-bearing DO commentsAnswer with mismatched optionId returns 409 conflict and preserves the reservation lock", async () => {
    const u = await login(`m-final-f3-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const v1 = await saveMemory(
      memEnv(),
      member,
      {
        title: "Lock Option Binding Rule",
        summary: "v1 summary",
        body: "v1 body",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const p1 = v1.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");

    const confirmOpt = `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p1.proposalId}`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p1.proposalId}`;
    const rejectOpt = `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${p1.proposalId}`;
    const stub = runtimeStub(memEnv(), p1.artifactId);

    // 1. Reserve a lock specifically for confirmOpt.
    const reservation = await stub.commentsAnswerReserve({
      threadId: p1.threadId,
      commentId: p1.commentId,
      by: { kind: "user", ref: member.id, typed: true },
      optionId: confirmOpt,
      rate: `u:${member.id}`,
      canDecide: true,
      requireUnedited: true,
      requireUnanswered: true,
    });
    expect(reservation.lockId).toBeTruthy();

    // 2. Call token-bearing commentsAnswer with the VALID lockId but a MISMATCHED optionId (discardOpt):
    //    MUST fail with 409 conflict AND preserve the reservation lock!
    let mismatchErr: unknown;
    try {
      await stub.commentsAnswer({
        threadId: p1.threadId,
        commentId: p1.commentId,
        by: { kind: "user", ref: member.id, typed: true },
        optionId: discardOpt,
        rate: `u:${member.id}`,
        counted: true,
        lockId: reservation.lockId,
        canDecide: true,
        guest: false,
      });
    } catch (err) {
      mismatchErr = err;
    }
    expect(String(mismatchErr)).toMatch(
      /oa:conflict:This confirmation is already in progress\./,
    );

    // 3. Prove the reservation lock is STILL active (was NOT released):
    //    a competing reserve for rejectOpt fails with conflict!
    let competingErr: unknown;
    try {
      await stub.commentsAnswerReserve({
        threadId: p1.threadId,
        commentId: p1.commentId,
        by: { kind: "user", ref: member.id, typed: true },
        optionId: rejectOpt,
        rate: `u:${member.id}`,
        canDecide: true,
        requireUnedited: false,
        requireUnanswered: true,
      });
    } catch (err) {
      competingErr = err;
    }
    expect(String(competingErr)).toMatch(
      /oa:conflict:This confirmation is already in progress\./,
    );

    // 4. Using the SAME lockId with the MATCHING optionId (confirmOpt) succeeds and releases the lock.
    const matched = await stub.commentsAnswer({
      threadId: p1.threadId,
      commentId: p1.commentId,
      by: { kind: "user", ref: member.id, typed: true },
      optionId: confirmOpt,
      rate: `u:${member.id}`,
      counted: true,
      lockId: reservation.lockId,
      canDecide: true,
      guest: false,
    });
    expect(matched.comment.ask?.answer?.optionId).toBe(confirmOpt);
  });

  it("Final tiny fix 1: finalized discarded_artifact=0 cannot be overwritten to 1 or clear always-on metadata even under same-ms timestamp", async () => {
    const u = await login(`m-same-ms-final-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    // 1. v1: same-millisecond delete + finalizeNoOp (discarded_artifact = 0) before stale softDelete batch runs
    const v1 = await saveMemory(
      memEnv(),
      member,
      {
        title: "SameMs V1 Guard Rule",
        summary: "v1 summary",
        body: "v1 body",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const p1 = v1.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");
    const row1 = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p1.artifactId,
      p1.threadId,
      p1.commentId,
    );
    if (!row1) throw new Error("expected row1");

    const fixedMs1 = Date.now() + 10_000;
    const nowSpy1 = vi.spyOn(Date, "now").mockReturnValue(fixedMs1);
    let racedV1 = false;
    try {
      const staleV1Env = {
        ...memEnv(),
        DB: new Proxy(env.DB, {
          get(target, prop) {
            if (prop === "batch") {
              return async (stmts: D1PreparedStatement[]) => {
                if (!racedV1) {
                  racedV1 = true;
                  // Delete artifact at the EXACT same millisecond, then finalize discarded_artifact=0.
                  await softDelete(memEnv(), member, v1.id);
                  const c2 = await discardMemoryAlwaysOnProposal(
                    memEnv(),
                    member,
                    row1,
                  );
                  expect(c2).toEqual({ discarded: false });
                }
                return target.batch(stmts);
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
        }),
      } as unknown as Env;

      const staleV1Out = await discardMemoryAlwaysOnProposal(
        staleV1Env,
        member,
        row1,
      );
      expect(racedV1).toBe(true);
      expect(staleV1Out).toEqual({ discarded: false });
    } finally {
      nowSpy1.mockRestore();
    }

    const v1Prop = await env.DB.prepare(
      `select discarded_artifact as discardedArtifact, reverted_version as revertedVersion
         from memory_always_on_proposals where id = ?1`,
    )
      .bind(p1.proposalId)
      .first<{
        discardedArtifact: number | null;
        revertedVersion: number | null;
      }>();
    expect(v1Prop).toEqual({ discardedArtifact: 0, revertedVersion: null });

    // 2. v2: same-millisecond restore to matching manifest + finalizeNoOp (discarded_artifact = 0)
    //    + active always-on metadata before stale restoreVersion batch runs
    const base = await saveMemory(
      memEnv(),
      member,
      {
        title: "SameMs V2 Guard Rule",
        summary: "v1 prior summary",
        body: "v1 prior body",
        confirmNew: true,
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "SameMs V2 Guard Rule",
        summary: "v2 proposed summary",
        body: "v2 proposed body",
        alwaysOn: true,
      },
      null,
    );
    const p2 = v2.alwaysOnProposal;
    if (!p2) throw new Error("expected p2");
    const row2 = await findMemoryAlwaysOnProposalByCard(
      memEnv(),
      p2.artifactId,
      p2.threadId,
      p2.commentId,
    );
    if (!row2) throw new Error("expected row2");

    const fixedMs2 = fixedMs1 + 1_000;
    const nowSpy2 = vi.spyOn(Date, "now").mockReturnValue(fixedMs2);
    let racedV2 = false;
    try {
      const staleV2Env = {
        ...memEnv(),
        DB: new Proxy(env.DB, {
          get(target, prop) {
            if (prop === "batch") {
              return async (stmts: D1PreparedStatement[]) => {
                if (!racedV2) {
                  racedV2 = true;
                  // Restore v1 -> v3 at the EXACT same millisecond (same manifest & creator),
                  // finalize discarded_artifact=0, and mark v3 always_on=1 in memory_meta.
                  const restored = await restoreVersion(
                    memEnv(),
                    mintRequestCaller(callerOf(member)),
                    base.id,
                    1,
                    null,
                  );
                  expect(restored.version).toBe(3);
                  const c2 = await discardMemoryAlwaysOnProposal(
                    memEnv(),
                    member,
                    row2,
                  );
                  expect(c2).toEqual({ discarded: false });
                  await env.DB.prepare(
                    `update memory_meta
                        set always_on = 1,
                            always_on_version = 3,
                            always_on_title = ?2,
                            always_on_chars = 42
                      where artifact_id = ?1`,
                  )
                    .bind(base.id, row2.title)
                    .run();
                }
                return target.batch(stmts);
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
        }),
      } as unknown as Env;

      const staleV2Out = await discardMemoryAlwaysOnProposal(
        staleV2Env,
        member,
        row2,
      );
      expect(racedV2).toBe(true);
      expect(staleV2Out).toEqual({ discarded: false });
    } finally {
      nowSpy2.mockRestore();
    }

    // Proposal MUST stay finalized at discarded_artifact=0, reverted_version=null.
    const v2Prop = await env.DB.prepare(
      `select discarded_artifact as discardedArtifact, reverted_version as revertedVersion
         from memory_always_on_proposals where id = ?1`,
    )
      .bind(p2.proposalId)
      .first<{
        discardedArtifact: number | null;
        revertedVersion: number | null;
      }>();
    expect(v2Prop).toEqual({ discardedArtifact: 0, revertedVersion: null });

    // Active always-on metadata on v3 MUST NOT have been cleared by the stale batch.
    const meta = await env.DB.prepare(
      `select always_on as alwaysOn, always_on_version as alwaysOnVersion, always_on_title as alwaysOnTitle, always_on_chars as alwaysOnChars
         from memory_meta where artifact_id = ?1`,
    )
      .bind(base.id)
      .first<{
        alwaysOn: number;
        alwaysOnVersion: number | null;
        alwaysOnTitle: string | null;
        alwaysOnChars: number | null;
      }>();
    expect(meta).toEqual({
      alwaysOn: 1,
      alwaysOnVersion: 3,
      alwaysOnTitle: row2.title,
      alwaysOnChars: 42,
    });
  });

  it("Final tiny fix 2: migrated legacy lock row with option_id='' rejects token-bearing answers with 409 and preserves the lock", async () => {
    const u = await login(`m-legacy-lock-${tag}@x.com`);
    const member = (await getUser(env, u.userId)) as Member;

    const v1 = await saveMemory(
      memEnv(),
      member,
      {
        title: "Legacy Empty Option Lock Rule",
        summary: "v1 summary",
        body: "v1 body",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const p1 = v1.alwaysOnProposal;
    if (!p1) throw new Error("expected p1");

    const confirmOpt = `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p1.proposalId}`;
    const discardOpt = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${p1.proposalId}`;
    const stub = runtimeStub(memEnv(), p1.artifactId);

    // 1. Acquire a reservation lock, then mutate its stored option_id to '' to simulate
    //    a pre-migration DO lock row altered by `add column option_id text not null default ''`.
    const reservation = await stub.commentsAnswerReserve({
      threadId: p1.threadId,
      commentId: p1.commentId,
      by: { kind: "user", ref: member.id, typed: true },
      optionId: confirmOpt,
      rate: `u:${member.id}`,
      canDecide: true,
      requireUnedited: true,
      requireUnanswered: true,
    });
    expect(reservation.lockId).toBeTruthy();

    await runInDurableObject(
      stub as unknown as DurableObjectStub<ArtifactRuntime>,
      (_instance, state) => {
        state.storage.sql.exec(
          "update comment_answer_locks set option_id = '' where comment_id = ?",
          p1.commentId,
        );
      },
    );

    // 2. Token-bearing commentsAnswer with a mismatched option (discardOpt), the original option (confirmOpt),
    //    or empty optionId + ownWords MUST ALL fail closed with 409 conflict.
    for (const attempt of [
      { optionId: discardOpt },
      { optionId: confirmOpt },
      { optionId: "", ownWords: "legacy bypass attempt" },
    ]) {
      let err: unknown;
      try {
        await stub.commentsAnswer({
          threadId: p1.threadId,
          commentId: p1.commentId,
          by: { kind: "user", ref: member.id, typed: true },
          optionId: attempt.optionId,
          ...(attempt.ownWords !== undefined
            ? { ownWords: attempt.ownWords }
            : {}),
          rate: `u:${member.id}`,
          counted: true,
          lockId: reservation.lockId,
          canDecide: true,
          guest: false,
        });
      } catch (e) {
        err = e;
      }
      expect(String(err)).toMatch(
        /oa:conflict:This confirmation is already in progress\./,
      );
    }

    // 3. The legacy lock row MUST still be intact (not released) and the card MUST remain unanswered.
    const lockCount = await runInDurableObject(
      stub as unknown as DurableObjectStub<ArtifactRuntime>,
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "select count(*) as n from comment_answer_locks where comment_id = ? and lock_id = ?",
            p1.commentId,
            reservation.lockId,
          )
          .toArray()[0]?.n ?? 0,
    );
    expect(lockCount).toBe(1);

    // 4. Releasing the legacy lock token allows a clean answer afterward.
    await stub.commentsAnswerRelease({
      commentId: p1.commentId,
      lockId: reservation.lockId,
    });
    const afterRelease = await stub.commentsAnswer({
      threadId: p1.threadId,
      commentId: p1.commentId,
      by: { kind: "user", ref: member.id, typed: true },
      optionId: confirmOpt,
      rate: `u:${member.id}`,
      counted: true,
      canDecide: true,
      guest: false,
    });
    expect(afterRelease.comment.ask?.answer?.optionId).toBe(confirmOpt);
  });

  it("memory_read on a native Design artifact reports format: 'design' instead of 'html'", async () => {
    const e = MEMORY_ENV({
      PLAN: "paid",
      FEATURES: "spaces",
      FLAG_OVERRIDES: "memory.enabled=1,design.enabled=true",
    }) as Env;
    const owner = await login(`design-mem-read-${tag}@example.com`);
    const pat = await createPat(e, owner.userId, "design-mem-read-pat");
    const client = await connect(pat.token, { env: e });
    try {
      const created = await tool(client, "design_create", {
        title: "Native Design for memory_read",
        requestId: crypto.randomUUID(),
      });
      expect(created.isError, JSON.stringify(created)).toBeFalsy();
      const { id, version } = DesignCommitSchema.parse(
        created.structuredContent,
      );

      const readRes = await tool(client, "memory_read", {
        kind: "artifact",
        id,
      });
      expect(readRes.isError, JSON.stringify(readRes)).toBeFalsy();
      const payload = readRes.structuredContent as Extract<
        MemoryReadOutput,
        { kind: "artifact" }
      >;
      expect(payload.kind).toBe("artifact");
      expect(payload.id).toBe(id);
      expect(payload.version).toBe(version);
      expect(payload.format).toBe("design");
      expect(payload.title).toBe("Native Design for memory_read");
      expect(payload.totalLines).toBeGreaterThan(0);
    } finally {
      await close(client);
    }
  });
});

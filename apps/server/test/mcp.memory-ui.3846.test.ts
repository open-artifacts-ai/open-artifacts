import { env } from "cloudflare:workers";
import {
  type CommentList,
  type FolderDetail,
  MCP_PATH,
  MEMORY_LIMITS,
  MEMORY_MCP_PATH,
  newId,
  type OAuthClient,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import designMemoryConsent from "../../../design/screens/oauth-memory-consent.html?raw";
import { createApp } from "../src/app.js";
import {
  consentClientIcon,
  consentClientMarkId,
} from "../src/mcp/client-marks.js";
import { MEMORY_CONSENT_TEMPLATE } from "../src/mcp/consent-template.js";
import { stripTemplateComment } from "../src/mcp/template.js";
import {
  formatMemoryReaches,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  MEMORY_ALWAYS_ON_DISCARD_PREFIX,
  MEMORY_ALWAYS_ON_REJECT_PREFIX,
  memoryConsentSummary,
  saveMemory,
} from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import {
  APP,
  authorizeUrl,
  callWorker,
  consentPage,
  E,
  MCP_URL,
  MEMORY_ENV,
  MEMORY_URL,
  memoryToken,
  nextIp,
  oauthToken,
  pkce,
  REDIRECT,
  register,
  tokenRequest,
} from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const memEnv = () => MEMORY_ENV();
const foldersAndMemoryEnv = () =>
  E({ FLAG_OVERRIDES: "folders.enabled=1,memory.enabled=1" });
const foldersOnlyEnv = () =>
  E({ FLAG_OVERRIDES: "folders.enabled=1,memory.enabled=0" });

describe("Shared Memory UI server (#3846): consent template and helper", () => {
  it("MEMORY_CONSENT_TEMPLATE matches design/screens/oauth-memory-consent.html with comment stripped", () => {
    expect(MEMORY_CONSENT_TEMPLATE).toBe(
      stripTemplateComment(designMemoryConsent),
    );
    expect(MEMORY_CONSENT_TEMPLATE).not.toContain("\u2014");
    expect(MEMORY_CONSENT_TEMPLATE).toContain("{{client_icon}}");
  });

  it("consentClientIcon resolves brand marks for known clients and falls back to plug for unknown clients", () => {
    expect(consentClientMarkId("Claude Code")).toBe("claude-code");
    expect(consentClientMarkId("Antigravity")).toBe("antigravity");
    expect(consentClientMarkId("Codex CLI")).toBe("codex");
    expect(consentClientMarkId("Cursor")).toBe("cursor");
    expect(consentClientMarkId("Unknown Custom Agent")).toBe("unknown");
    expect(consentClientIcon("Claude Code")).toContain(
      'data-client-mark="claude-code"',
    );
    expect(consentClientIcon("Claude Code")).toContain("#D97757");
    expect(consentClientIcon("Antigravity")).toContain(
      'data-client-mark="antigravity"',
    );
    expect(consentClientIcon("Codex")).toContain('data-client-mark="codex"');
    expect(consentClientIcon("Cursor")).toContain('data-client-mark="cursor"');
    expect(consentClientIcon("Unknown Custom Agent")).toContain(
      'data-client-mark="unknown"',
    );
    expect(consentClientIcon("Unknown Custom Agent")).toContain(
      'class="ico-plug"',
    );
  });

  it("formatMemoryReaches handles empty, populated, and >3 projects cleanly", () => {
    expect(
      formatMemoryReaches({
        globalItems: 0,
        alwaysOnCount: 0,
        alwaysOnChars: 0,
        projectCount: 0,
        projectNames: [],
        projectItems: 0,
      }),
    ).toEqual({
      reaches_state: "empty",
      global_label: "No memories saved yet",
      global_summary: "0 items · 0 projects",
      projects_label: "",
      projects_summary: "",
      reaches_guard:
        "New memories stay private under My Artifacts > Memory. Does not reach shared artifacts or folders.",
    });

    expect(
      formatMemoryReaches({
        globalItems: 14,
        alwaysOnCount: 4,
        alwaysOnChars: 920,
        projectCount: 5,
        projectNames: ["alpha", "beta", "gamma", "delta", "epsilon"],
        projectItems: 38,
      }),
    ).toEqual({
      reaches_state: "populated",
      global_label: "Global memory",
      global_summary:
        "14 items · 4 always-on (920 / 100,000 chars in the biggest session)",
      projects_label: "Project folders (5)",
      projects_summary: "alpha, beta, gamma +2 more · 38 items",
      reaches_guard:
        "Does not reach your shared artifacts, folders, or spaces.",
    });
  });
});

describe("Shared Memory UI server (#3846): /memory/mcp OAuth consent", () => {
  it("fails closed with invalid_target when memory.enabled=false", async () => {
    const m = await login(`m3846-off-${tag}@x.com`);
    const clientId = await register("Claude Code", E());
    const { challenge } = await pkce();
    const url = authorizeUrl(clientId, challenge).replace(
      encodeURIComponent(MCP_URL),
      encodeURIComponent(MEMORY_URL),
    );
    const page = await consentPage(url, m.cookie, E());
    expect(page.r.status).toBe(302);
    const loc = new URL(page.r.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get("error")).toBe("invalid_target");
    expect(page.body).not.toContain("wants to read and change");
  });

  it("renders empty and populated live 'What it reaches' counts, escapes client name, and completes full OAuth flow when memory.enabled=true", async () => {
    const m = await login(`m3846-on-${tag}@x.com`);
    const member = await getUser(env, m.userId);
    expect(member).toBeTruthy();

    const clientId = await register("Claude Code <script>", memEnv());
    const { verifier, challenge } = await pkce();
    const url = authorizeUrl(clientId, challenge).replace(
      encodeURIComponent(MCP_URL),
      encodeURIComponent(MEMORY_URL),
    );

    // 1. First-time empty memory consent screen
    const emptyPage = await consentPage(url, m.cookie, memEnv());
    expect(emptyPage.r.status).toBe(200);
    expect(emptyPage.body).toContain(
      "Claude Code &lt;script&gt; wants to read and change your shared memory",
    );
    expect(emptyPage.body).not.toContain("<script>");
    expect(emptyPage.body).toContain('data-client-mark="claude-code"');
    expect(emptyPage.body).toContain("#D97757");
    expect(emptyPage.body).not.toContain('data-client-mark="unknown"');
    expect(emptyPage.body).not.toContain("\u2014");
    expect(emptyPage.body).toContain('data-consent-reaches="empty"');
    expect(emptyPage.body).toContain("No memories saved yet");
    expect(emptyPage.body).toContain("0 items · 0 projects");
    expect(emptyPage.body).toContain("/memory/mcp");
    expect(emptyPage.body).toContain("Read your global and project memory");
    expect(emptyPage.body).toContain("Save and forget memories");
    expect(emptyPage.body).toContain("Propose always-on rules");

    // 2. Seed global + project memories and verify live counts appear on consent
    await saveMemory(
      env,
      member as NonNullable<typeof member>,
      {
        title: "No em dashes",
        summary: "Keep replies terse",
        body: "Avoid em dashes in all replies.",
        confirmNew: true,
      },
      null,
    );
    await saveMemory(
      env,
      member as NonNullable<typeof member>,
      {
        project: "github.com/open-artifacts-ai/open-artifacts",
        title: "Worktree cleanup",
        summary: "Always clean git worktrees",
        body: "Remove finished worktrees immediately.",
        confirmNew: true,
      },
      null,
    );
    await saveMemory(
      env,
      member as NonNullable<typeof member>,
      {
        project: "github.com/open-artifacts-ai/quonfig",
        title: "Fail closed",
        summary: "Default flags off in prod",
        body: "Every new flag defaults to false.",
        confirmNew: true,
      },
      null,
    );

    const populated = await consentPage(url, m.cookie, memEnv());
    expect(populated.r.status).toBe(200);
    expect(populated.body).toContain('data-consent-reaches="populated"');
    expect(populated.body).toContain("Global memory");
    expect(populated.body).toContain(
      `1 item · 0 always-on (0 / ${MEMORY_LIMITS.alwaysOnChars.toLocaleString("en-US")} chars in the biggest session)`,
    );
    expect(populated.body).toContain(
      "(0 / 100,000 chars in the biggest session)",
    );
    expect(populated.body).toContain("Project folders (2)");
    expect(populated.body).toContain("open-artifacts, quonfig · 2 items");
    expect(populated.body).toContain(
      "Does not reach your shared artifacts, folders, or spaces.",
    );

    // 3. Approve memory consent and exchange code for a memory-only access token
    const form = new URLSearchParams({
      csrf: populated.csrf,
      request: populated.request,
      decision: "approve",
    }).toString();
    const approved = await callWorker(
      new Request(`${APP}/oauth/authorize`, {
        method: "POST",
        headers: {
          cookie: [m.cookie, ...populated.cookies].join("; "),
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(form.length),
        },
        body: form,
      }),
      memEnv(),
    );
    expect(approved.status).toBe(302);
    const code = new URL(
      approved.headers.get("location") ?? "",
    ).searchParams.get("code");
    expect(code).toBeTruthy();

    const tok = await tokenRequest(
      {
        grant_type: "authorization_code",
        code: code ?? "",
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
      },
      memEnv(),
    );
    expect(tok.status).toBe(200);
    const { access_token } = (await tok.json()) as { access_token: string };

    const callRpc = (endpointUrl: string) =>
      callWorker(
        new Request(endpointUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${access_token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "cf-connecting-ip": nextIp(),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
          }),
        }),
        memEnv(),
      );
    expect((await callRpc(MEMORY_URL)).status).toBe(200);
    expect((await callRpc(MCP_URL)).status).toBe(401);
  });

  it("denying memory consent redirects with access_denied; flipping memory.enabled off before POST fails closed", async () => {
    const m = await login(`m3846-deny-${tag}@x.com`);
    const clientId = await register("Deny Agent", memEnv());
    const url = authorizeUrl(clientId, (await pkce()).challenge).replace(
      encodeURIComponent(MCP_URL),
      encodeURIComponent(MEMORY_URL),
    );

    const p1 = await consentPage(url, m.cookie, memEnv());
    expect(p1.r.status).toBe(200);
    // Unknown client falls back to the plug icon
    expect(p1.body).toContain('data-client-mark="unknown"');
    expect(p1.body).toContain('class="ico-plug"');

    // Known clients (Antigravity, Codex, Cursor) render their brand marks
    for (const [name, expectedMark] of [
      ["Antigravity", "antigravity"],
      ["Codex", "codex"],
      ["Cursor", "cursor"],
    ] as const) {
      const cid = await register(name, memEnv());
      const curl = authorizeUrl(cid, (await pkce()).challenge).replace(
        encodeURIComponent(MCP_URL),
        encodeURIComponent(MEMORY_URL),
      );
      const cp = await consentPage(curl, m.cookie, memEnv());
      expect(cp.r.status).toBe(200);
      expect(cp.body).toContain(`data-client-mark="${expectedMark}"`);
      expect(cp.body).not.toContain('data-client-mark="unknown"');
    }
    const denyForm = new URLSearchParams({
      csrf: p1.csrf,
      request: p1.request,
      decision: "deny",
    }).toString();
    const denied = await callWorker(
      new Request(`${APP}/oauth/authorize`, {
        method: "POST",
        headers: {
          cookie: [m.cookie, ...p1.cookies].join("; "),
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(denyForm.length),
        },
        body: denyForm,
      }),
      memEnv(),
    );
    expect(denied.status).toBe(302);
    expect(
      new URL(denied.headers.get("location") ?? "").searchParams.get("error"),
    ).toBe("access_denied");

    // Start consent with flag ON, then submit approve after flag flips OFF -> fails closed
    const p2 = await consentPage(url, m.cookie, memEnv());
    expect(p2.r.status).toBe(200);
    const approveForm = new URLSearchParams({
      csrf: p2.csrf,
      request: p2.request,
      decision: "approve",
    }).toString();
    const closed = await callWorker(
      new Request(`${APP}/oauth/authorize`, {
        method: "POST",
        headers: {
          cookie: [m.cookie, ...p2.cookies].join("; "),
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(approveForm.length),
        },
        body: approveForm,
      }),
      E(),
    );
    expect(closed.status).toBe(302);
    expect(
      new URL(closed.headers.get("location") ?? "").searchParams.get("error"),
    ).toBe("invalid_target");
  });
});

describe("Shared Memory UI server (#3846): OAuthClient.resource & sealed folder memory metadata", () => {
  it("OAuth clients list filters out /memory/mcp grants when memory.enabled=false and refuses githubReads on memory grants", async () => {
    const email = `m3846-grants-${tag}@x.com`;
    const main = await oauthToken(email, "Claude Main");
    const mem = await memoryToken(email, "Claude Memory", main.member);
    const mainGrantId = main.accessToken.split(":")[1];
    const memGrantId = mem.accessToken.split(":")[1];

    // Flag OFF: /memory/mcp grant is filtered out completely (never shown as a workspace connection)
    const offRes = await app.fetch(
      new Request(`http://app.localhost${R.oauthClients}`, {
        headers: { cookie: main.member.cookie },
      }),
      E(),
    );
    expect(offRes.status).toBe(200);
    const offList = (await offRes.json()) as OAuthClient[];
    expect(offList.find((c) => c.grantId === mainGrantId)).toBeDefined();
    expect(offList.find((c) => c.grantId === memGrantId)).toBeUndefined();
    for (const c of offList) {
      expect(c.resource).toBeUndefined();
    }

    // Flag ON: both grants returned and resource distinguishes /mcp vs /memory/mcp
    const onRes = await app.fetch(
      new Request(`http://app.localhost${R.oauthClients}`, {
        headers: { cookie: main.member.cookie },
      }),
      memEnv(),
    );
    expect(onRes.status).toBe(200);
    const onList = (await onRes.json()) as OAuthClient[];
    expect(onList.find((c) => c.grantId === mainGrantId)?.resource).toBe(
      MCP_PATH,
    );
    expect(onList.find((c) => c.grantId === memGrantId)?.resource).toBe(
      MEMORY_MCP_PATH,
    );

    // PATCH githubReads on a memory grant is refused cleanly
    const patchRes = await api(
      app,
      R.oauthClient(memGrantId ?? ""),
      main.member.cookie,
      { method: "PATCH", body: { githubReads: true } },
      memEnv(),
    );
    expect(patchRes.status).toBe(400);
  });

  it("GET /api/v1/folders/:id attaches live memory metadata on sealed Memory folders only when memory.enabled=true", async () => {
    const m = await login(`m3846-folder-${tag}@x.com`);
    const member = await getUser(env, m.userId);
    expect(member).toBeTruthy();

    await saveMemory(
      env,
      member as NonNullable<typeof member>,
      {
        title: "Terse replies",
        summary: "Short answers",
        body: "Keep answers brief.",
        confirmNew: true,
      },
      null,
    );
    await saveMemory(
      env,
      member as NonNullable<typeof member>,
      {
        project: "github.com/open-artifacts-ai/open-artifacts",
        title: "Flags default false",
        summary: "Quonfig rule",
        body: "Always default flags to false in prod.",
        confirmNew: true,
      },
      null,
    );

    const topRes = await app.fetch(
      new Request(`http://app.localhost${R.folders}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(topRes.status).toBe(200);
    const top = (await topRes.json()) as {
      items: { id: string; name: string; kind: string }[];
    };
    const root = top.items.find((f) => f.kind === "sealed");
    expect(root).toBeTruthy();

    // memory.enabled=false -> sealed memory folders are omitted from GET /api/v1/folders
    // AND direct GET /api/v1/folders/:id + /children return 404 even for interactive sessions
    const offTopRes = await app.fetch(
      new Request(`http://app.localhost${R.folders}`, {
        headers: { cookie: m.cookie },
      }),
      foldersOnlyEnv(),
    );
    expect(offTopRes.status).toBe(200);
    const offTop = (await offTopRes.json()) as {
      items: { id: string; name: string; kind: string }[];
    };
    expect(offTop.items.find((f) => f.kind === "sealed")).toBeUndefined();

    const offDetailRes = await app.fetch(
      new Request(`http://app.localhost${R.folder(root?.id ?? "")}`, {
        headers: { cookie: m.cookie },
      }),
      foldersOnlyEnv(),
    );
    expect(offDetailRes.status).toBe(404);

    const offChildrenRes = await app.fetch(
      new Request(`http://app.localhost${R.folderChildren(root?.id ?? "")}`, {
        headers: { cookie: m.cookie },
      }),
      foldersOnlyEnv(),
    );
    expect(offChildrenRes.status).toBe(404);

    // Direct and inherited folder-share reads ALSO return 404 (not 403 sealed_folder) when memory.enabled=false
    const offDirectSharesRes = await app.fetch(
      new Request(`http://app.localhost${R.folderShares(root?.id ?? "")}`, {
        headers: { cookie: m.cookie },
      }),
      foldersOnlyEnv(),
    );
    expect(offDirectSharesRes.status).toBe(404);
    expect(
      ((await offDirectSharesRes.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("not_found");

    const offInheritedSharesRes = await app.fetch(
      new Request(
        `http://app.localhost${R.folderShares(root?.id ?? "")}?inherited=1`,
        { headers: { cookie: m.cookie } },
      ),
      foldersOnlyEnv(),
    );
    expect(offInheritedSharesRes.status).toBe(404);
    expect(
      (
        (await offInheritedSharesRes.json()) as {
          error?: { code?: string };
        }
      ).error?.code,
    ).toBe("not_found");

    // memory.enabled=true -> direct & inherited share reads refuse sealed folder with 403 sealed_folder
    const onDirectSharesRes = await app.fetch(
      new Request(`http://app.localhost${R.folderShares(root?.id ?? "")}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(onDirectSharesRes.status).toBe(403);
    expect(
      ((await onDirectSharesRes.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("sealed_folder");

    const onInheritedSharesRes = await app.fetch(
      new Request(
        `http://app.localhost${R.folderShares(root?.id ?? "")}?inherited=1`,
        { headers: { cookie: m.cookie } },
      ),
      foldersAndMemoryEnv(),
    );
    expect(onInheritedSharesRes.status).toBe(403);
    expect(
      (
        (await onInheritedSharesRes.json()) as {
          error?: { code?: string };
        }
      ).error?.code,
    ).toBe("sealed_folder");

    // memory.enabled=true -> root has always-on meter, global stats, and subfolder stats
    const onDetailRes = await app.fetch(
      new Request(`http://app.localhost${R.folder(root?.id ?? "")}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(onDetailRes.status).toBe(200);
    const onDetail = (await onDetailRes.json()) as FolderDetail;
    expect(onDetail.memory).toBeDefined();
    expect(onDetail.memory?.scope).toBe("global");
    expect(onDetail.memory?.alwaysOnLimit).toBe(MEMORY_LIMITS.alwaysOnChars);
    expect(onDetail.memory?.alwaysOnLimit).toBe(100_000);
    expect(onDetail.memory?.itemLimit).toBe(100);
    expect(onDetail.memory?.bytesLimit).toBe(MEMORY_LIMITS.globalBytes);
    expect(onDetail.memory?.bytesLimit).toBe(262_144);
    expect(onDetail.memory?.itemCount).toBe(1);
    expect(onDetail.memory?.bytes).toBeGreaterThan(0);

    const subEntries = Object.entries(onDetail.memory?.subfolders ?? {});
    expect(subEntries).toHaveLength(1);
    const [projFolderId, projStats] = subEntries[0] as [
      string,
      { itemCount: number; bytes: number; projectKey?: string },
    ];
    expect(projStats.projectKey).toBe(
      "github.com/open-artifacts-ai/open-artifacts",
    );
    expect(projStats.itemCount).toBe(1);
    expect(projStats.bytes).toBeGreaterThan(0);

    // Project subfolder detail and share reads return 404 when memory.enabled=false
    const offProjRes = await app.fetch(
      new Request(`http://app.localhost${R.folder(projFolderId)}`, {
        headers: { cookie: m.cookie },
      }),
      foldersOnlyEnv(),
    );
    expect(offProjRes.status).toBe(404);

    const offProjSharesRes = await app.fetch(
      new Request(`http://app.localhost${R.folderShares(projFolderId)}`, {
        headers: { cookie: m.cookie },
      }),
      foldersOnlyEnv(),
    );
    expect(offProjSharesRes.status).toBe(404);

    const offProjInheritedRes = await app.fetch(
      new Request(
        `http://app.localhost${R.folderShares(projFolderId)}?inherited=1`,
        { headers: { cookie: m.cookie } },
      ),
      foldersOnlyEnv(),
    );
    expect(offProjInheritedRes.status).toBe(404);

    const projRes = await app.fetch(
      new Request(`http://app.localhost${R.folder(projFolderId)}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(projRes.status).toBe(200);
    const projDetail = (await projRes.json()) as FolderDetail;
    expect(projDetail.memory?.scope).toBe("project");
    expect(projDetail.memory?.projectKey).toBe(
      "github.com/open-artifacts-ai/open-artifacts",
    );
    expect(projDetail.memory?.itemCount).toBe(1);
  });

  it("GET /api/v1/folders/:id/shares?inherited=1 with a malformed cursor returns 404 (not 400) on a hidden sealed memory folder when memory.enabled=false", async () => {
    const m = await login(`m3846-inhcur-${tag}@x.com`);
    const member = await getUser(env, m.userId);
    expect(member).toBeTruthy();

    await saveMemory(
      env,
      member as NonNullable<typeof member>,
      {
        title: "Cursor ordering",
        summary: "Auth before cursor parse",
        body: "Malformed cursor must not leak hidden sealed folders.",
        confirmNew: true,
      },
      null,
    );

    const topRes = await app.fetch(
      new Request(`http://app.localhost${R.folders}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(topRes.status).toBe(200);
    const top = (await topRes.json()) as {
      items: { id: string; kind: string }[];
    };
    const root = top.items.find((f) => f.kind === "sealed");
    expect(root).toBeTruthy();

    const offMalformedRes = await app.fetch(
      new Request(
        `http://app.localhost${R.folderShares(root?.id ?? "")}?inherited=1&cursor=not-valid-base64!!!`,
        { headers: { cookie: m.cookie } },
      ),
      foldersOnlyEnv(),
    );
    expect(offMalformedRes.status).toBe(404);
    expect(
      ((await offMalformedRes.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("not_found");

    // Control: on an accessible normal folder, malformed cursor still returns 400 bad_request
    const createNormalRes = await api(
      app,
      R.folders,
      m.cookie,
      { method: "POST", body: { name: `normal-cur-${tag}` } },
      foldersOnlyEnv(),
    );
    expect(createNormalRes.status).toBe(201);
    const normalFolder = (await createNormalRes.json()) as { id: string };

    const normalMalformedRes = await app.fetch(
      new Request(
        `http://app.localhost${R.folderShares(normalFolder.id)}?inherited=1&cursor=not-valid-base64!!!`,
        { headers: { cookie: m.cookie } },
      ),
      foldersOnlyEnv(),
    );
    expect(normalMalformedRes.status).toBe(400);
    expect(
      ((await normalMalformedRes.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("bad_request");
  });

  it("wires live always_on counts/chars into consent & folder metadata and attaches ask.memoryProposal on saveMemory(alwaysOn: true)", async () => {
    const m = await login(`m3846-l0wire-${tag}@x.com`);
    const member = await getUser(env, m.userId);
    expect(member).toBeTruthy();

    const saved = await saveMemory(
      env,
      member as NonNullable<typeof member>,
      {
        title: "No em dashes",
        summary: "Avoid em dashes",
        body: "Never use em dashes in replies.",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const proposal = saved.alwaysOnProposal;
    expect(proposal).toBeDefined();
    const expectedChars = "- No em dashes: Never use em dashes in replies."
      .length;

    // 1. Saved Ask card carries structured ask.memoryProposal for MemoryAlwaysOnAskCard
    const commentsRes = await app.fetch(
      new Request(`http://app.localhost${R.comments(saved.id)}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(commentsRes.status).toBe(200);
    const comments = (await commentsRes.json()) as CommentList;
    const thread = comments.threads.find((t) => t.id === proposal?.threadId);
    const ask = thread?.comments[0]?.ask;
    expect(ask?.options).toEqual([
      {
        id: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${proposal?.proposalId}`,
        label: "Add to Always-on",
      },
      {
        id: `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${proposal?.proposalId}`,
        label: "Save as regular memory",
      },
      {
        id: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${proposal?.proposalId}`,
        label: "Don't save",
      },
    ]);
    expect(ask?.memoryProposal).toEqual({
      kind: "always_on_memory",
      ruleText: "No em dashes: Never use em dashes in replies.",
      ruleChars: expectedChars,
      currentAlwaysOnChars: 0,
      maxAlwaysOnChars: MEMORY_LIMITS.alwaysOnChars,
      options: {
        always: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${proposal?.proposalId}`,
        regular: `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${proposal?.proposalId}`,
        discard: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${proposal?.proposalId}`,
      },
    });

    // 2. Before confirmation: alwaysOnCount is 0 and per-item alwaysOn is false
    expect(await memoryConsentSummary(env, m.userId)).toMatchObject({
      globalItems: 1,
      alwaysOnCount: 0,
      alwaysOnChars: 0,
    });

    // 3. Owner confirms via interactive browser session
    const confirmRes = await api(
      app,
      R.commentAnswer(
        saved.id,
        proposal?.threadId ?? "",
        proposal?.commentId ?? "",
      ),
      m.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${proposal?.proposalId}`,
        },
      },
      foldersAndMemoryEnv(),
    );
    expect(confirmRes.status).toBe(200);

    // 4. Consent summary, consent HTML, and folder metadata all reflect real always_on counts & chars
    expect(await memoryConsentSummary(env, m.userId)).toMatchObject({
      globalItems: 1,
      alwaysOnCount: 1,
      alwaysOnChars: expectedChars,
    });

    const clientId = await register("Claude Code", memEnv());
    const consentUrl = authorizeUrl(clientId, (await pkce()).challenge).replace(
      encodeURIComponent(MCP_URL),
      encodeURIComponent(MEMORY_URL),
    );
    const consent = await consentPage(consentUrl, m.cookie, memEnv());
    expect(consent.r.status).toBe(200);
    expect(consent.body).toContain(
      `1 item · 1 always-on (${expectedChars} / 100,000 chars in the biggest session)`,
    );

    const topRes = await app.fetch(
      new Request(`http://app.localhost${R.folders}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(topRes.status).toBe(200);
    const root = (
      (await topRes.json()) as { items: { id: string; kind: string }[] }
    ).items.find((f) => f.kind === "sealed");
    expect(root).toBeTruthy();

    const detailRes = await app.fetch(
      new Request(`http://app.localhost${R.folder(root?.id ?? "")}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as FolderDetail;
    expect(detail.memory?.alwaysOnCount).toBe(1);
    expect(detail.memory?.alwaysOnChars).toBe(expectedChars);
    expect(detail.memory?.items?.[saved.id]).toMatchObject({
      alwaysOn: true,
      chars: expectedChars,
    });

    // 5. Next always-on proposal sees live currentAlwaysOnChars
    const second = await saveMemory(
      env,
      member as NonNullable<typeof member>,
      {
        title: "Use pnpm",
        summary: "Package manager",
        body: "Always run pnpm, not npm.",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const secondCommentsRes = await app.fetch(
      new Request(`http://app.localhost${R.comments(second.id)}`, {
        headers: { cookie: m.cookie },
      }),
      foldersAndMemoryEnv(),
    );
    expect(secondCommentsRes.status).toBe(200);
    const secondComments = (await secondCommentsRes.json()) as CommentList;
    const secondAsk = secondComments.threads.find(
      (t) => t.id === second.alwaysOnProposal?.threadId,
    )?.comments[0]?.ask;
    expect(secondAsk?.memoryProposal).toEqual({
      kind: "always_on_memory",
      ruleText: "Use pnpm: Always run pnpm, not npm.",
      ruleChars: "- Use pnpm: Always run pnpm, not npm.".length,
      currentAlwaysOnChars: expectedChars,
      maxAlwaysOnChars: MEMORY_LIMITS.alwaysOnChars,
      options: {
        always: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${second.alwaysOnProposal?.proposalId}`,
        regular: `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${second.alwaysOnProposal?.proposalId}`,
        discard: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${second.alwaysOnProposal?.proposalId}`,
      },
    });

    // 6. Owner clicks "Don't save" on the newly created second draft -> cleanly soft-deletes draft memory!
    const discardRes = await api(
      app,
      R.commentAnswer(
        second.id,
        second.alwaysOnProposal?.threadId ?? "",
        second.alwaysOnProposal?.commentId ?? "",
      ),
      m.cookie,
      {
        method: "POST",
        body: {
          optionId: `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${second.alwaysOnProposal?.proposalId}`,
        },
      },
      foldersAndMemoryEnv(),
    );
    expect(discardRes.status).toBe(200);
    const discardBody = (await discardRes.json()) as {
      memoryAlwaysOn?: { alwaysOn: boolean; discarded?: boolean };
    };
    expect(discardBody.memoryAlwaysOn).toMatchObject({
      alwaysOn: false,
      discarded: true,
    });
    expect(await memoryConsentSummary(env, m.userId)).toMatchObject({
      globalItems: 1,
      alwaysOnCount: 1,
      alwaysOnChars: expectedChars,
    });
  });
});

// Keep api import referenced for consistency with oauth tests
void api;

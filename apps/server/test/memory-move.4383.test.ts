import { env } from "cloudflare:workers";
import { type Member, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import {
  ensureMemoryRoot,
  ensureProjectFolder,
  saveMemory,
} from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
} as unknown as Env;
const FLAGS_ON = {
  ...(ON as object),
  FLAG_OVERRIDES: "folders.enabled=1,memory.enabled=1",
} as unknown as Env;
const AGENT = { name: "Scout", version: "1.0" } as never;
const PROJECT_KEY = "github.com/acme/app";

async function person(name: string) {
  const { userId, cookie } = await login(`${name}-${tag}@x.com`, "member");
  const user = (await getUser(env, userId)) as Member;
  return { user, cookie };
}

async function setupMemory(u: Member) {
  const root = await ensureMemoryRoot(ON, u.id);
  const proj = await ensureProjectFolder(ON, u.id, PROJECT_KEY as never);
  const globalItem = await saveMemory(
    ON,
    u,
    {
      title: `move-global-${tag}`,
      summary: "test global rule",
      body: "body of global rule",
    } as never,
    AGENT,
  );
  const projectItem = await saveMemory(
    ON,
    u,
    {
      title: `move-project-${tag}`,
      summary: "test project rule",
      body: "body of project rule",
      project: PROJECT_KEY,
    } as never,
    AGENT,
  );
  return { root, proj, globalItem, projectItem };
}

describe("Memory move: owner sealed-to-sealed (#4383)", () => {
  it("owner can move a memory from global to a project subfolder", async () => {
    const { user, cookie } = await person("mv1");
    const { proj, globalItem } = await setupMemory(user);
    const app = createApp();

    const artId = globalItem.id;
    const res = await api(app, R.moveArtifactFolder(artId), cookie, {
      method: "POST",
      body: { folderId: proj.folderId },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; folderId?: string };
    expect(body.id).toBe(artId);

    const row = await env.DB.prepare(
      "select folder_id as folderId from artifacts where id = ?",
    )
      .bind(artId)
      .first<{ folderId: string }>();
    expect(row?.folderId).toBe(proj.folderId);
  });

  it("owner can move a memory from project subfolder to global root", async () => {
    const { user, cookie } = await person("mv2");
    const { root, projectItem } = await setupMemory(user);
    const app = createApp();

    const artId = projectItem.id;
    const res = await api(app, R.moveArtifactFolder(artId), cookie, {
      method: "POST",
      body: { folderId: root.id },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; folderId?: string };
    expect(body.id).toBe(artId);

    const row = await env.DB.prepare(
      "select folder_id as folderId from artifacts where id = ?",
    )
      .bind(artId)
      .first<{ folderId: string }>();
    expect(row?.folderId).toBe(root.id);
  });

  it("non-owner cannot move memory from another user's sealed folder", async () => {
    const { user: owner } = await person("mv3-owner");
    const { cookie: otherCookie } = await person("mv3-other");
    const { proj, globalItem } = await setupMemory(owner);
    const app = createApp();

    const res = await api(
      app,
      R.moveArtifactFolder(globalItem.id),
      otherCookie,
      {
        method: "POST",
        body: { folderId: proj.folderId },
      },
    );
    expect(res.status).toBe(404);
  });

  it("cannot move a non-sealed page into a sealed folder", async () => {
    const { user, cookie } = await person("mv4");
    const { root } = await setupMemory(user);
    const app = createApp();

    const normalRes = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: "normal page",
          format: "markdown",
          content: "# normal page",
        },
      },
      ON,
    );
    expect(normalRes.status).toBe(201);
    const normalArt = (await normalRes.json()) as { id: string };

    const moveRes = await api(app, R.moveArtifactFolder(normalArt.id), cookie, {
      method: "POST",
      body: { folderId: root.id },
    });
    expect(moveRes.status).toBe(403);
    const err = await errOf(moveRes);
    expect(err.code).toBe("sealed_folder");
  });

  it("cannot move a sealed memory item out to a normal folder", async () => {
    const { user, cookie } = await person("mv5");
    const { globalItem } = await setupMemory(user);
    const app = createApp();

    const folderRes = await api(app, "/api/v1/folders", cookie, {
      method: "POST",
      body: { name: `norm-${tag}` },
    });
    expect(folderRes.status).toBe(201);
    const normalFolder = (await folderRes.json()) as { id: string };

    const moveRes = await api(
      app,
      R.moveArtifactFolder(globalItem.id),
      cookie,
      {
        method: "POST",
        body: { folderId: normalFolder.id },
      },
    );
    expect(moveRes.status).toBe(403);
    const err = await errOf(moveRes);
    expect(err.code).toBe("sealed_folder");
  });

  // #4446 acceptance line 1 only: the folder detail returns the items map for a
  // project subfolder. This moves the artifact with the plain folder-move route;
  // it does not cover the real memory move or demote flow (line 2 waits on Leo's decision).
  it("project folder detail returns the items map with pending approval metadata (#4446 line 1)", async () => {
    const { user, cookie } = await person("mv4446");
    const { proj, globalItem } = await setupMemory(user);
    const app = createApp();

    const moved = await api(app, R.moveArtifactFolder(globalItem.id), cookie, {
      method: "POST",
      body: { folderId: proj.folderId },
    });
    expect(moved.status).toBe(200);
    const proposalId = newId();
    await env.DB.prepare(
      `insert into ask_effects
         (id, ask_ref, kind, actor_id, ask_artifact_id, target_artifact_id,
          confirm_option_id, cancel_option_id, payload_json, status, created_at)
       values (?1, ?2, 'memory_always_on', ?3, ?4, ?4, ?5, ?6, ?7, 'pending', ?8)`,
    )
      .bind(
        proposalId,
        `artifact:${globalItem.id}:thread-4446:comment-4446`,
        user.id,
        globalItem.id,
        `confirm_memory_always_on_${proposalId}`,
        `reject_memory_always_on_${proposalId}`,
        JSON.stringify({
          artifactId: globalItem.id,
          version: 1,
          title: "pending rule",
          proposedSummary: null,
          priorSummary: null,
          askArtifactId: globalItem.id,
          threadId: "thread-4446",
          commentId: "comment-4446",
        }),
        Date.now(),
      )
      .run();

    const res = await api(app, R.folder(proj.folderId), cookie, {}, FLAGS_ON);
    expect(res.status).toBe(200);
    const detail = (await res.json()) as {
      memory?: {
        scope: string;
        items?: Record<string, Record<string, unknown>>;
      };
    };
    expect(detail.memory?.scope).toBe("project");
    expect(detail.memory?.items?.[globalItem.id]).toMatchObject({
      alwaysOnPending: true,
      pendingAskArtifactId: globalItem.id,
      pendingAskThreadId: "thread-4446",
    });
  });
});

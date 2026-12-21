// #1499: folders are GA (always on). Verifies folder HTTP routes, folder trash
// and descendant hiding, restore, and MCP folder tools work cleanly.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { api, login } from "./helpers.js";
import { close, connect, tool } from "./mcp-helpers.js";

const app = createApp();
const ON = { ...(env as object) } as Env;

const tag = newId().slice(0, 6).toLowerCase();
let cookie: string;
let userId: string;
let pat: string;
/** A page made with no folderId, for the move route. */
let page: string;

beforeAll(async () => {
  ({ cookie, userId } = await login(`flag-ga-${tag}@x.com`, "owner"));
  pat = (await createPat(env, userId, "folders-ga")).token;
  const r = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: { title: "plain", format: "markdown", content: "# hi" },
    },
    ON,
  );
  expect(r.status).toBe(201);
  page = ((await r.json()) as { id: string }).id;
});

describe("folders GA surfaces", () => {
  it("HTTP folder routes open", async () => {
    expect((await api(app, R.folders, cookie, {}, ON)).status).toBe(200);
    const made = await api(
      app,
      R.folders,
      cookie,
      { method: "POST", body: { name: `on-${tag}` } },
      ON,
    );
    expect(made.status).toBe(201);
    const f = (await made.json()) as { id: string };
    expect((await api(app, R.folder(f.id), cookie, {}, ON)).status).toBe(200);
    expect((await api(app, R.folderShares(f.id), cookie, {}, ON)).status).toBe(
      200,
    );
    expect(
      (
        await api(
          app,
          R.moveFolder(f.id),
          cookie,
          { method: "POST", body: { parentId: null } },
          ON,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.moveArtifactFolder(page),
          cookie,
          { method: "POST", body: { folderId: null } },
          ON,
        )
      ).status,
    ).toBe(200);
  });

  it("GET /api/v1/trash includes trashed folders and drops them on restore", async () => {
    const made = await api(
      app,
      R.folders,
      cookie,
      { method: "POST", body: { name: `trash-${tag}` } },
      ON,
    );
    expect(made.status).toBe(201);
    const f = (await made.json()) as { id: string; name: string };

    // Detail returns explicit `can` flags for the personal owner.
    const det = await api(app, R.folder(f.id), cookie, {}, ON);
    expect(det.status).toBe(200);
    expect(
      ((await det.json()) as { can?: Record<string, boolean> }).can,
    ).toEqual({
      rename: true,
      move: true,
      share: true,
      trash: true,
      createFolder: true,
      createPage: true,
    });

    // Trash the folder.
    expect(
      (await api(app, R.trashFolder(f.id), cookie, { method: "POST" }, ON))
        .status,
    ).toBe(200);

    // Trashed folder is returned.
    const onTrash = await api(app, R.trash, cookie, {}, ON);
    expect(onTrash.status).toBe(200);
    const onBody = (await onTrash.json()) as {
      folders?: { id: string; name: string }[];
    };
    expect(onBody.folders?.some((x) => x.id === f.id)).toBe(true);

    // Restore removes it from /api/v1/trash.
    expect(
      (await api(app, R.restoreFolder(f.id), cookie, { method: "POST" }, ON))
        .status,
    ).toBe(200);
    const afterRestore = await api(app, R.trash, cookie, {}, ON);
    expect(afterRestore.status).toBe(200);
    const afterBody = (await afterRestore.json()) as {
      folders?: { id: string }[];
    };
    expect(afterBody.folders?.some((x) => x.id === f.id)).toBe(false);
  });

  it("GET /api/v1/trash omits descendant pages of trashed folders when folders.enabled is on, and restoring the folder restores access to them", async () => {
    const parentRes = await api(
      app,
      R.folders,
      cookie,
      { method: "POST", body: { name: `parent-trash-${tag}` } },
      ON,
    );
    expect(parentRes.status).toBe(201);
    const parent = (await parentRes.json()) as { id: string };

    const childRes = await api(
      app,
      R.folders,
      cookie,
      {
        method: "POST",
        body: { name: `child-trash-${tag}`, parentId: parent.id },
      },
      ON,
    );
    expect(childRes.status).toBe(201);
    const child = (await childRes.json()) as { id: string };

    const liveFolderRes = await api(
      app,
      R.folders,
      cookie,
      { method: "POST", body: { name: `live-folder-${tag}` } },
      ON,
    );
    expect(liveFolderRes.status).toBe(201);
    const liveFolder = (await liveFolderRes.json()) as { id: string };

    // Publish one page directly in parent, one in child subfolder, and one individually deleted in a live folder.
    const p1Res = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: `in-parent-${tag}`,
          format: "markdown",
          content: "# parent",
          folderId: parent.id,
        },
      },
      ON,
    );
    expect(p1Res.status).toBe(201);
    const p1 = (await p1Res.json()) as { id: string };

    const p2Res = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: `in-child-${tag}`,
          format: "markdown",
          content: "# child",
          folderId: child.id,
        },
      },
      ON,
    );
    expect(p2Res.status).toBe(201);
    const p2 = (await p2Res.json()) as { id: string };

    const pLiveRes = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: `deleted-in-live-${tag}`,
          format: "markdown",
          content: "# live",
          folderId: liveFolder.id,
        },
      },
      ON,
    );
    expect(pLiveRes.status).toBe(201);
    const pLive = (await pLiveRes.json()) as { id: string };
    expect(
      (await api(app, R.artifact(pLive.id), cookie, { method: "DELETE" }, ON))
        .status,
    ).toBe(204);

    // Trash parent folder (takes child folder + p1 + p2 with it).
    expect(
      (await api(app, R.trashFolder(parent.id), cookie, { method: "POST" }, ON))
        .status,
    ).toBe(200);

    // Flag on: parent folder is listed; child folder and descendant pages p1 & p2 are omitted;
    // individually deleted page in live folder IS listed.
    const onTrash = await api(app, R.trash, cookie, {}, ON);
    expect(onTrash.status).toBe(200);
    const onBody = (await onTrash.json()) as {
      items: { id: string }[];
      folders?: { id: string }[];
    };
    expect(onBody.folders?.some((x) => x.id === parent.id)).toBe(true);
    expect(onBody.folders?.some((x) => x.id === child.id)).toBe(false);
    expect(onBody.items.some((x) => x.id === p1.id)).toBe(false);
    expect(onBody.items.some((x) => x.id === p2.id)).toBe(false);
    expect(onBody.items.some((x) => x.id === pLive.id)).toBe(true);

    // Restoring parent restores access to both descendant pages.
    expect(
      (
        await api(
          app,
          R.restoreFolder(parent.id),
          cookie,
          { method: "POST" },
          ON,
        )
      ).status,
    ).toBe(200);
    expect((await api(app, R.artifact(p1.id), cookie, {}, ON)).status).toBe(
      200,
    );
    expect((await api(app, R.artifact(p2.id), cookie, {}, ON)).status).toBe(
      200,
    );
  });

  it("MCP folder tools open", async () => {
    const c = await connect(pat, { env: ON });
    try {
      const r = await tool(c, "create_folder", { name: `mcp-${tag}` });
      expect(r.isError).toBeFalsy();
    } finally {
      await close(c);
    }
  });
});

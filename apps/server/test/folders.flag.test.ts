// #1499 PR: folders are GA (`folders.enabled` defaults on) but the key stays a
// kill-switch. This file sets the kill-switch (FLAG_OVERRIDES
// `folders.enabled=false`) and proves every folder surface is a 404 / disabled
// MCP result, then proves the same surfaces open cleanly when it is on.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { api, errOf, login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
const OFF = {
  ...(env as object),
  FLAG_OVERRIDES: "folders.enabled=false",
} as Env;
const ON = {
  ...(env as object),
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;
const DISABLED = "Folders are not enabled on this instance.";

const tag = newId().slice(0, 6).toLowerCase();
let cookie: string;
let userId: string;
let pat: string;
/** A page made with no folderId, for the use_move / copy 404 paths. */
let page: string;

const folderId = () => newId();

const notFound = async (r: Response) => {
  expect(r.status).toBe(404);
  expect((await errOf(r)).code).toBe("not_found");
};

beforeAll(async () => {
  ({ cookie, userId } = await login(`flag-off-${tag}@x.com`, "owner"));
  pat = (await createPat(env, userId, "folders-flag")).token;
  // A plain page under the off env: normal non-folder publish still works.
  const r = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: { title: "plain", format: "markdown", content: "# hi" },
    },
    OFF,
  );
  expect(r.status).toBe(201);
  page = ((await r.json()) as { id: string }).id;
});

describe("folders off: the 7 folder HTTP routes are 404", () => {
  it("GET /api/v1/folders", async () => {
    await notFound(await api(app, R.folders, cookie, {}, OFF));
  });
  it("POST /api/v1/folders", async () => {
    await notFound(
      await api(
        app,
        R.folders,
        cookie,
        { method: "POST", body: { name: "x" } },
        OFF,
      ),
    );
  });
  it("GET /api/v1/folders/:id", async () => {
    await notFound(await api(app, R.folder(folderId()), cookie, {}, OFF));
  });
  it("PATCH /api/v1/folders/:id", async () => {
    await notFound(
      await api(
        app,
        R.folder(folderId()),
        cookie,
        { method: "PATCH", body: { name: "x" } },
        OFF,
      ),
    );
  });
  it("GET /api/v1/folders/:id/children", async () => {
    await notFound(
      await api(app, R.folderChildren(folderId()), cookie, {}, OFF),
    );
  });
  it("POST /api/v1/folders/:id/trash", async () => {
    await notFound(
      await api(
        app,
        R.trashFolder(folderId()),
        cookie,
        { method: "POST" },
        OFF,
      ),
    );
  });
  it("POST /api/v1/folders/:id/restore", async () => {
    await notFound(
      await api(
        app,
        R.restoreFolder(folderId()),
        cookie,
        { method: "POST" },
        OFF,
      ),
    );
  });
  it("POST /api/v1/folders/:id/move", async () => {
    await notFound(
      await api(
        app,
        R.moveFolder(folderId()),
        cookie,
        { method: "POST", body: { parentId: null } },
        OFF,
      ),
    );
  });
  it("GET /api/v1/folders/:id/shares", async () => {
    await notFound(await api(app, R.folderShares(folderId()), cookie, {}, OFF));
  });
  it("PUT /api/v1/folders/:id/shares", async () => {
    await notFound(
      await api(
        app,
        R.folderShares(folderId()),
        cookie,
        { method: "PUT", body: { email: "a@x.com", role: "viewer" } },
        OFF,
      ),
    );
  });
  it("DELETE /api/v1/folders/:id/shares/:email", async () => {
    await notFound(
      await api(
        app,
        R.folderShare(folderId(), "a@x.com"),
        cookie,
        { method: "DELETE" },
        OFF,
      ),
    );
  });
  it("POST /api/v1/artifacts/:id/folder", async () => {
    await notFound(
      await api(
        app,
        R.moveArtifactFolder(page),
        cookie,
        { method: "POST", body: { folderId: null } },
        OFF,
      ),
    );
  });
});

describe("folders off: folderId params on artifact and search routes are 404", () => {
  it("GET /api/v1/artifacts?folderId", async () => {
    await notFound(
      await api(app, `${R.artifacts}?folderId=${folderId()}`, cookie, {}, OFF),
    );
  });
  it("POST /api/v1/artifacts with folderId (create)", async () => {
    await notFound(
      await api(
        app,
        R.artifacts,
        cookie,
        {
          method: "POST",
          body: {
            title: "t",
            format: "markdown",
            content: "# hi",
            folderId: folderId(),
          },
        },
        OFF,
      ),
    );
  });
  it("POST /api/v1/artifacts with an existing id and folderId (use_move)", async () => {
    await notFound(
      await api(
        app,
        R.artifacts,
        cookie,
        {
          method: "POST",
          body: {
            id: page,
            folderId: folderId(),
            title: "t",
            format: "markdown",
            content: "# hi",
          },
        },
        OFF,
      ),
    );
  });
  it("POST /api/v1/artifacts/:id/copy with folderId", async () => {
    await notFound(
      await api(
        app,
        R.copyArtifact(page),
        cookie,
        { method: "POST", body: { folderId: folderId() } },
        OFF,
      ),
    );
  });
  it("GET /api/v1/search?folderId", async () => {
    await notFound(
      await api(app, `${R.search}?folderId=${folderId()}`, cookie, {}, OFF),
    );
  });
  it("normal create, list and search without folderId still succeed", async () => {
    const created = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: { title: "normal", format: "markdown", content: "# hi" },
      },
      OFF,
    );
    expect(created.status).toBe(201);
    expect((await api(app, R.artifacts, cookie, {}, OFF)).status).toBe(200);
    expect(
      (await api(app, `${R.search}?q=normal`, cookie, {}, OFF)).status,
    ).toBe(200);
  });
});

describe("folders off: folder MCP tools are disabled", () => {
  it("every folder tool and folderId input answers the disabled line", async () => {
    const c = await connect(pat, { env: OFF });
    try {
      for (const [name, args] of [
        ["create_folder", { name: "x" }],
        ["get_folder", { id: folderId() }],
        ["rename_folder", { id: folderId(), name: "x" }],
        ["trash_folder", { id: folderId() }],
        ["restore_folder", { id: folderId() }],
        ["move_artifacts_folder", { ids: [page], folderId: null }],
        ["move_artifact_folder", { id: page, folderId: folderId() }],
        ["move_folder", { id: folderId(), parentId: null }],
        [
          "publish_artifact",
          {
            title: "t",
            format: "markdown",
            content: "x",
            folderId: folderId(),
          },
        ],
        ["list_artifacts", { folderId: folderId() }],
        ["search_artifacts", { folderId: folderId() }],
      ] as const) {
        const r = await tool(c, name, args as never);
        expect(r.isError, `${name} isError`).toBe(true);
        expect(textOf(r), `${name} text`).toBe(DISABLED);
      }
    } finally {
      await close(c);
    }
  });
});

describe("folders on: FLAG_OVERRIDES opens the same surfaces", () => {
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

  it("GET /api/v1/trash includes trashed folders when on, omits when off, and drops them on restore", async () => {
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

    // Flag off: legacy shape, `folders` property omitted.
    const offTrash = await api(app, R.trash, cookie, {}, OFF);
    expect(offTrash.status).toBe(200);
    const offBody = (await offTrash.json()) as Record<string, unknown>;
    expect("folders" in offBody).toBe(false);

    // Flag on: trashed folder is returned.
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

    // Flag off: legacy trash listing is unchanged (still lists deleted artifacts regardless of folder state).
    const offTrash = await api(app, R.trash, cookie, {}, OFF);
    expect(offTrash.status).toBe(200);
    const offBody = (await offTrash.json()) as {
      items: { id: string }[];
      folders?: unknown;
    };
    expect("folders" in offBody).toBe(false);
    expect(offBody.items.some((x) => x.id === p1.id)).toBe(true);
    expect(offBody.items.some((x) => x.id === p2.id)).toBe(true);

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

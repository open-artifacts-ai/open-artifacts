import { env } from "cloudflare:workers";
import { type FolderChildren, type Member, newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { makeFolder } from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;

describe("GET /api/v1/folders/:id/children operator parity (#4382)", () => {
  let cookie: string;
  let user: Member;
  let folderId: string;
  let htmlId: string;
  let mdId: string;

  beforeAll(async () => {
    const email = `folder-op-${tag}@x.com`;
    const auth = await login(email, "member");
    cookie = auth.cookie;
    user = (await getUser(env, auth.userId)) as Member;

    const folder = await makeFolder(ON, user, { name: `Root-${tag}` });
    folderId = folder.id;
    await makeFolder(ON, user, {
      name: `Child-${tag}`,
      parentId: folderId,
    });

    const p1Res = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: "Alpha HTML Page",
          format: "html",
          content: "<h1>Alpha</h1>",
          visibility: "public",
          folderId,
        },
      },
      ON,
    );
    expect(p1Res.status).toBe(201);
    htmlId = ((await p1Res.json()) as { id: string }).id;

    const p2Res = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: "Zebra Markdown Doc",
          format: "markdown",
          content: "# Zebra",
          visibility: "private",
          folderId,
        },
      },
      ON,
    );
    expect(p2Res.status).toBe(201);
    mdId = ((await p2Res.json()) as { id: string }).id;
  });

  it("unfiltered returns both subfolders and artifacts", async () => {
    const res = await api(app, R.folderChildren(folderId), cookie, {}, ON);
    expect(res.status).toBe(200);
    const body = (await res.json()) as FolderChildren;
    expect(body.folders.length).toBe(1);
    expect(body.items.map((a) => a.id).sort()).toEqual([htmlId, mdId].sort());
  });

  it("filters by format and hides subfolders when artifact-filtered", async () => {
    const res = await api(
      app,
      `${R.folderChildren(folderId)}?format=html`,
      cookie,
      {},
      ON,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as FolderChildren;
    expect(body.folders).toEqual([]);
    expect(body.items.map((a) => a.id)).toEqual([htmlId]);
  });

  it("filters by audience=public and audience=only_me", async () => {
    const pub = await api(
      app,
      `${R.folderChildren(folderId)}?audience=public`,
      cookie,
      {},
      ON,
    );
    expect(pub.status).toBe(200);
    const pubBody = (await pub.json()) as FolderChildren;
    expect(pubBody.folders).toEqual([]);
    expect(pubBody.items.map((a) => a.id)).toEqual([htmlId]);

    const priv = await api(
      app,
      `${R.folderChildren(folderId)}?audience=only_me`,
      cookie,
      {},
      ON,
    );
    expect(priv.status).toBe(200);
    const privBody = (await priv.json()) as FolderChildren;
    expect(privBody.folders).toEqual([]);
    expect(privBody.items.map((a) => a.id)).toEqual([mdId]);
  });

  it("sorts by title ascending", async () => {
    const res = await api(
      app,
      `${R.folderChildren(folderId)}?sort=title`,
      cookie,
      {},
      ON,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as FolderChildren;
    expect(body.items.map((a) => a.title)).toEqual([
      "Alpha HTML Page",
      "Zebra Markdown Doc",
    ]);
  });
});

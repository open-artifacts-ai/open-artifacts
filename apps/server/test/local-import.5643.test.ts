// #5643: files imported from the user's computer carry a "local:" importKey.
// Running the import again never undoes what the owner did with a page.
import { env } from "cloudflare:workers";
import { type ArtifactSummary, newId, R, type UploadCreated } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { appendUploadChunk } from "../src/services/upload-chunks.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const E = (flags: string): Env =>
  ({
    ...(env as object),
    PLAN: "paid",
    FEATURES: "spaces",
    FLAG_OVERRIDES: `folders.enabled=true,${flags}`,
  }) as unknown as Env;
const ON = E("onboarding.context_bootstrap=true");
const OFF = E("");

let n = 0;
const person = () => login(`imp${n++}-${tag}@x.com`);
type Who = Awaited<ReturnType<typeof person>>;
const publish = (who: Who, body: object, e = ON) =>
  api(
    app,
    R.artifacts,
    who.cookie,
    {
      method: "POST",
      body: {
        title: "Plan",
        format: "markdown",
        content: "v1",
        visibility: "private",
        ...body,
      },
    },
    e,
  );
const published = async (who: Who, body: object) => {
  const r = await publish(who, body);
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as { id: string; version: number };
};
const get = async (who: Who, id: string, e = ON) =>
  (await (
    await api(app, R.artifact(id), who.cookie, {}, e)
  ).json()) as ArtifactSummary;
const folder = async (who: Who, name: string) => {
  const r = await api(
    app,
    R.folders,
    who.cookie,
    { method: "POST", body: { name } },
    ON,
  );
  expect(r.status, await r.clone().text()).toBe(201);
  return ((await r.json()) as { id: string }).id;
};
/** What the owner did to the page after the first import. */
const ownerChanges = (who: Who, id: string, folderId: string) =>
  env.DB.batch([
    env.DB.prepare(
      "update artifacts set visibility = 'public', comments = 0, title = 'My name', folder_id = ? where id = ?",
    ).bind(folderId, id),
    env.DB.prepare(
      "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, 'viewer', ?, 1)",
    ).bind(id, `friend-${tag}@x.com`, who.userId),
  ]);
const state = async (id: string) => ({
  page: await env.DB.prepare(
    "select visibility, comments, folder_id as folder from artifacts where id = ?",
  )
    .bind(id)
    .first(),
  shares: (
    await env.DB.prepare("select email, role from shares where artifact_id = ?")
      .bind(id)
      .all()
  ).results,
});

describe("importKey under onboarding.context_bootstrap", () => {
  it("works with only that flag on, and is refused with both off", async () => {
    const u = await person();
    const importKey = `local:${tag}/flag.md`;
    const refused = await publish(u, { importKey }, OFF);
    expect(refused.status).toBe(400);
    expect((await errOf(refused)).details).toMatchObject({
      reason: "feature_disabled",
    });
    const a = await published(u, { importKey });
    expect((await get(u, a.id)).importKey).toBe(importKey);
    expect((await get(u, a.id, OFF)).importKey).toBeUndefined();
  });
});

describe("a second local import", () => {
  it("skips unchanged content and keeps sharing, folder, settings and name", async () => {
    const u = await person();
    const [first, moved] = [
      await folder(u, "Imports"),
      await folder(u, "Mine"),
    ];
    const body = { importKey: `local:${tag}/a.md`, folderId: first };
    const a = await published(u, body);
    await ownerChanges(u, a.id, moved);
    const before = await state(a.id);

    expect(await published(u, { ...body, comments: true })).toMatchObject({
      id: a.id,
      version: 1,
    });
    expect(await state(a.id)).toEqual(before);
    expect(await get(u, a.id)).toMatchObject({
      currentVersion: 1,
      title: "My name",
    });

    const b = await published(u, {
      ...body,
      content: "v2",
      dataWriters: "editors",
      autoFile: true,
    });
    expect(b).toMatchObject({ id: a.id, version: 2 });
    expect(await state(a.id)).toEqual(before);
  });

  it("skips an unchanged upload, and versions a changed one", async () => {
    const u = await person();
    const member = await getUser(env as Env, u.userId);
    if (!member) throw new Error("no user");
    const send = async (html: string) => {
      const r = await api(
        app,
        R.uploads,
        u.cookie,
        { method: "POST", body: { path: "index.html" } },
        ON,
      );
      const up = (await r.json()) as UploadCreated;
      await appendUploadChunk(
        { ...ON, FLAG_OVERRIDES: "artifacts.react_runtime=true" } as Env,
        member,
        {
          uploadId: up.uploadId,
          index: 0,
          data: btoa(html),
          encoding: "base64",
          final: true,
        },
      );
      return published(u, {
        id: up.artifactId,
        importKey: `local:${tag}/up.html`,
        format: undefined,
        content: undefined,
        entry: "index.html",
        files: { "index.html": { uploadId: up.uploadId } },
      });
    };
    const a = await send("<p>one</p>");
    expect(await send("<p>one</p>")).toMatchObject({ id: a.id, version: 1 });
    expect(await send("<p>two</p>")).toMatchObject({ id: a.id, version: 2 });
  });

  it("leaves a page the owner trashed in the trash, and says so", async () => {
    const u = await person();
    const importKey = `local:${tag}/trash.md`;
    const a = await published(u, { importKey });
    await env.DB.prepare("update artifacts set deleted_at = 5 where id = ?")
      .bind(a.id)
      .run();
    const r = await publish(u, { importKey, content: "v2" });
    expect(r.status).toBe(409);
    expect((await errOf(r)).details).toEqual({
      path: "importKey",
      reason: "import_key_trashed",
      id: a.id,
    });
    const row = await env.DB.prepare(
      "select deleted_at as d, current_version as v from artifacts where id = ?",
    )
      .bind(a.id)
      .first();
    expect(row).toEqual({ d: 5, v: 1 });
  });

  it("other import keys still apply the settings they are given", async () => {
    const u = await person();
    const body = { importKey: `claude:${tag}:x`, content: "same" };
    const a = await published(u, { ...body, visibility: "team" });
    await published(u, body);
    expect((await get(u, a.id)).visibility).toBe("private");
  });
});

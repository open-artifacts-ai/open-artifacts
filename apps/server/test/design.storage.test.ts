import { env as baseEnv } from "cloudflare:workers";
import {
  ArtifactSummarySchema,
  DESIGN_CREATE_PATH,
  DESIGN_SOURCE,
  DesignCommitSchema,
  PageSchema,
  PublishResultSchema,
  R,
  UploadCreatedSchema,
  VersionInfoSchema,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { allocateVersion } from "../src/page-reads/version-writes.js";
import { upsertSite } from "../src/services/sites.js";
import { getUser } from "../src/services/users.js";
import { api as baseApi, login } from "./helpers.js";
import { connect as baseConnect, E as baseE, tool } from "./mcp-helpers.js";

const env = { ...baseEnv, FLAG_OVERRIDES: "design.enabled=true" } as Env;
const E = (over: Record<string, unknown> = {}) =>
  baseE({ FLAG_OVERRIDES: "design.enabled=true", ...over });
const api: typeof baseApi = (a, path, auth, init = {}, e = env) =>
  baseApi(a, path, auth, init, e);
const connect: typeof baseConnect = (token, opts = {}) =>
  baseConnect(token, { env, ...opts });
const app = createApp();
const page = PageSchema(ArtifactSummarySchema);

it("refuses a public native Design as a single-page or Hub site despite its rollback HTML discriminator", async () => {
  const owner = await login(`design-site-${crypto.randomUUID()}@x.com`);
  const created = await api(app, DESIGN_CREATE_PATH, owner.cookie, {
    method: "POST",
    body: { title: "Native site refusal", requestId: crypto.randomUUID() },
  });
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  expect(
    (
      await api(app, R.artifact(id), owner.cookie, {
        method: "PATCH",
        body: { visibility: "public" },
      })
    ).status,
  ).toBe(200);
  const actor = await getUser(env, owner.userId);
  if (!actor) throw new Error("Missing owner");
  expect(
    await env.DB.prepare(
      "select format,native_design from artifacts where id=?",
    )
      .bind(id)
      .first(),
  ).toMatchObject({ format: "html", native_design: 1 });
  for (const mode of ["single", "hub"] as const) {
    await expect(
      upsertSite(
        env,
        actor,
        "design.example.com",
        { artifactId: id, mode },
        Date.now(),
      ),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: "A site must serve an HTML artifact",
    });
  }
  expect(
    await env.DB.prepare("select host from sites where host=?")
      .bind("design.example.com")
      .first(),
  ).toBeNull();
  expect(
    (
      await api(app, R.artifact(id), owner.cookie, {
        method: "PATCH",
        body: { visibility: "private" },
      })
    ).status,
  ).toBe(200);
});

it("rejects old and wrong-kind writers without changing pinned bytes or accounting", async () => {
  const owner = await login(`design-downgrade-${crypto.randomUUID()}@x.com`);
  const created = await api(app, DESIGN_CREATE_PATH, owner.cookie, {
    method: "POST",
    body: { title: "Preserved Design", requestId: crypto.randomUUID() },
  });
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const pinned = async () => {
    const response = await api(
      app,
      R.versionFile(id, 1, DESIGN_SOURCE),
      owner.cookie,
    );
    expect(response.status).toBe(200);
    return response.text();
  };
  const oldBytes = await pinned();
  const slotResponse = await api(app, R.uploads, owner.cookie, {
    method: "POST",
    body: { artifactId: id, path: "index.html", size: 32 },
  });
  expect(slotResponse.status).toBe(201);
  const { uploadId } = UploadCreatedSchema.parse(await slotResponse.json());
  const { id: token } = await createPat(env, owner.userId, "Former writer");

  // The shipped allocation SQL omitted both flags and would otherwise see HTML.
  await expect(
    env.DB.batch([
      env.DB.prepare(
        "update artifacts set current_version = current_version + 1, updated_at = ?, last_agent_name = ?, last_agent_version = ?, format = ? where id = ? and deleted_at is null returning current_version",
      ).bind(2, null, null, "html", id),
      env.DB.prepare(
        "insert into versions (artifact_id, version, entry, manifest, language, message, agent_name, agent_version, agent_via, agent_identity, created_by, created_at, format) select id, current_version, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? from artifacts where id = ? and deleted_at is null",
      ).bind(
        "index.html",
        "[]",
        null,
        "legacy restore",
        null,
        null,
        null,
        null,
        owner.userId,
        2,
        "html",
        id,
      ),
      env.DB.prepare("update uploads set consumed = 1 where id = ?").bind(
        uploadId,
      ),
    ]),
  ).rejects.toThrow(/invalid native Design version/);

  const wrong = await env.DB.batch(
    allocateVersion(env.DB, {
      id,
      now: 2,
      agent: {
        name: "Wrong kind",
        version: null,
        via: { kind: "token", id: token },
      },
      userId: owner.userId,
      format: "html",
      entry: "index.html",
      manifest: "[]",
      language: null,
      message: null,
    }),
  );
  expect(wrong.map(({ meta }) => meta.changes)).toEqual([0, 0, 0, 0]);
  const actual = await env.DB.prepare(
    `select current_version as head,
       (select count(*) from versions where artifact_id = artifacts.id) as versions,
       (select count(*) from design_requests where artifact_id = artifacts.id) as receipts,
       (select consumed from uploads where id = ?) as consumed,
       (select versions_published from tokens where id = ?) as published
     from artifacts where id = ?`,
  )
    .bind(uploadId, token, id)
    .first();
  expect(actual).toEqual({
    head: 1,
    versions: 1,
    receipts: 1,
    consumed: 0,
    published: 0,
  });
  expect(await pinned()).toBe(oldBytes);
});

it.each(["0", "1"])(
  "keeps Design and HTML filters distinct with DOCS_PREVIEW=%s",
  async (preview) => {
    const owner = await login(`design-storage-${crypto.randomUUID()}@x.com`);
    const instance = E({
      PLAN: "paid",
      DOCS_PREVIEW: preview,
      FLAG_OVERRIDES: "design.enabled=true,docs.enabled=true",
    });
    const instanceApp = {
      fetch: (r: Request, _e: unknown, c: never) => app.fetch(r, instance, c),
    };
    const post = (path: string, body: unknown) =>
      api(instanceApp as never, path, owner.cookie, { method: "POST", body });

    const created = await post(DESIGN_CREATE_PATH, {
      title: "Typed storage",
      requestId: crypto.randomUUID(),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { id } = DesignCommitSchema.parse(await created.json());
    const html = await post(R.artifacts, {
      title: "Plain HTML with a Design directory",
      format: "html",
      entry: "design/index.html",
      files: { "design/index.html": "<p>Ordinary HTML</p>" },
    });
    expect(html.status, await html.clone().text()).toBe(201);
    const ordinary = PublishResultSchema.parse(await html.json()).id;
    let doc: string | undefined;
    if (preview === "1") {
      const response = await post(R.artifacts, {
        title: "Collaborative Document",
        format: "doc",
        content: "# Doc",
      });
      expect(response.status, await response.clone().text()).toBe(201);
      doc = PublishResultSchema.parse(await response.json()).id;
    }

    const { results: raw } = await env.DB.prepare(
      `select a.format as artifact_format, a.native_design as artifact_kind,
       v.format as version_format, v.native_design as version_kind, v.entry
     from artifacts a join versions v on v.artifact_id = a.id
     where a.id in (?, ?) order by a.native_design desc`,
    )
      .bind(id, ordinary)
      .all();
    expect(raw).toEqual([
      {
        artifact_format: "html",
        artifact_kind: 1,
        version_format: "html",
        version_kind: 1,
        entry: DESIGN_SOURCE,
      },
      {
        artifact_format: "html",
        artifact_kind: 0,
        version_format: "html",
        version_kind: 0,
        entry: "design/index.html",
      },
    ]);

    const client = await connect(
      (await createPat(env, owner.userId, "Storage filters")).token,
      { env: instance },
    );
    try {
      const rest = async (format: string) => {
        const response = await api(
          instanceApp as never,
          `${R.artifacts}?format=${format}`,
          owner.cookie,
        );
        expect(response.status).toBe(200);
        return page.parse(await response.json()).items.map((item) => item.id);
      };
      const mcp = async (format: string) => {
        const result = await tool(client, "list_artifacts", { format });
        expect(result.isError).toBeFalsy();
        return page
          .parse(result.structuredContent)
          .items.map((item) => item.id);
      };
      for (const list of [rest, mcp]) {
        expect(await list("design")).toEqual([id]);
        expect(await list("html")).toEqual([ordinary]);
        if (doc) expect(await list("doc")).toEqual([doc]);
      }
      const response = await api(
        instanceApp as never,
        R.versions(id),
        owner.cookie,
      );
      expect(response.status).toBe(200);
      expect(
        VersionInfoSchema.array().parse(await response.json()),
      ).toMatchObject([{ version: 1, format: "design", entry: DESIGN_SOURCE }]);
      const pinned = await tool(client, "get_artifact", { id, version: 1 });
      expect(pinned.structuredContent).toMatchObject({
        artifact: { format: "design" },
        version: { version: 1, format: "design", entry: DESIGN_SOURCE },
      });
    } finally {
      await client.close();
    }
  },
);

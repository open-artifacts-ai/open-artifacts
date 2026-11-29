import { env } from "cloudflare:workers";
import {
  ArtifactSummarySchema,
  DESIGN_CREATE_PATH,
  DESIGN_SOURCE,
  DesignCommitSchema,
  PageSchema,
  PublishResultSchema,
  R,
  VersionInfoSchema,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { api, login } from "./helpers.js";
import { connect, E, tool } from "./mcp-helpers.js";

const app = createApp();
const page = PageSchema(ArtifactSummarySchema);

it.each(["0", "1"])(
  "keeps Design and HTML filters distinct with DOCS_PREVIEW=%s",
  async (preview) => {
    const owner = await login(`design-storage-${crypto.randomUUID()}@x.com`);
    const instance = E({ PLAN: "paid", DOCS_PREVIEW: preview });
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

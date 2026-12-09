import { env as baseEnv } from "cloudflare:workers";
import {
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designElementField,
  designPath,
  R,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { indexVersionOrThrow } from "../src/services/search.js";
import { api as baseApi, login } from "./helpers.js";
import { connect as baseConnect, tool } from "./mcp-helpers.js";

const env = { ...baseEnv, FLAG_OVERRIDES: "design.enabled=true" } as Env;
const api: typeof baseApi = (a, path, auth, init = {}, e = env) =>
  baseApi(a, path, auth, init, e);
const connect: typeof baseConnect = (token, opts = {}) =>
  baseConnect(token, { env, ...opts });

it("indexes active native Design labels across create, edit, removal and restore", async () => {
  const owner = await login(`design-search-${crypto.randomUUID()}@x.com`);
  const app = createApp();
  const post = (path: string, body?: unknown) =>
    api(app, path, owner.cookie, { method: "POST", body });
  const heading = crypto.randomUUID();
  const initial = "Quokka Obsidian Support";
  const changed = "Capybara Jade Support";
  const created = await post(DESIGN_CREATE_PATH, {
    requestId: crypto.randomUUID(),
    title: "Service directory",
    pages: [
      {
        id: crypto.randomUUID(),
        name: "Page",
        boards: [
          {
            id: crypto.randomUUID(),
            device: "desktop",
            name: "Board",
            elements: [{ id: heading, kind: "heading", label: initial }],
          },
        ],
      },
    ],
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const path = designPath(id);
  const inspect = async () => {
    const response = await api(app, path, owner.cookie);
    expect(response.status).toBe(200);
    const { native } = DesignSnapshotSchema.parse(await response.json());
    if (!native) throw new Error("Missing native Design layout");
    return native;
  };
  const client = await connect(
    (await createPat(env, owner.userId, "Design search")).token,
  );
  try {
    const matches = async (q: string) => {
      const result = await tool(client, "search_artifacts", { q });
      expect(result.isError).toBeFalsy();
      const { items } = result.structuredContent as { items: { id: string }[] };
      return items.map((item) => item.id);
    };
    await indexVersionOrThrow(env, id, 1);
    expect(await matches(initial)).toContain(id);
    expect(await matches("Review the release")).not.toContain(id);

    const original = await inspect();
    const edit = await post(path, {
      requestId: crypto.randomUUID(),
      baseVersion: 1,
      changes: [
        {
          field: designElementField(heading),
          revision: original.elements[heading]?.revision,
          value: changed,
        },
      ],
    });
    expect(edit.status, await edit.clone().text()).toBe(200);
    await indexVersionOrThrow(env, id, 2);
    expect(await matches(changed)).toContain(id);
    expect(await matches(initial)).not.toContain(id);

    const edited = await inspect();
    const empty = edited.layout.value.map((page) => ({
      ...page,
      boards: page.boards.map((board) => ({ ...board, elements: [] })),
    }));
    const removed = await post(path, {
      requestId: crypto.randomUUID(),
      baseVersion: 2,
      changes: [
        { field: "layout", revision: edited.layout.revision, value: empty },
        {
          field: designElementField(heading),
          revision: edited.elements[heading]?.revision,
          value: null,
        },
      ],
    });
    expect(removed.status, await removed.clone().text()).toBe(200);
    await indexVersionOrThrow(env, id, 3);
    expect(await matches(changed)).not.toContain(id);
    expect(await matches("Review the release")).not.toContain(id);

    const restored = await post(R.restoreVersion(id, 1));
    expect(restored.status, await restored.clone().text()).toBe(201);
    await indexVersionOrThrow(env, id, 4);
    await indexVersionOrThrow(env, id, 3);
    expect(await matches(initial)).toContain(id);
    expect(await matches(changed)).not.toContain(id);
  } finally {
    await client.close();
  }
});

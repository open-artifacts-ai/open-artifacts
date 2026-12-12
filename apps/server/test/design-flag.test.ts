import { env } from "cloudflare:workers";
import {
  ContentUrlSchema,
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designPath,
  R,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { contentCall } from "./assets-stub.js";
import { api, login, runIndex } from "./helpers.js";
import { connect, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
const req = () => crypto.randomUUID();
const on = { ...env, FLAG_OVERRIDES: "design.enabled=true" } as Env;
const off = {
  ...env,
  ENVIRONMENT: "production",
  QUONFIG_SDK_KEY: undefined,
  FLAG_OVERRIDES: undefined,
  FEATURES: undefined,
} as Env;

it.each(["sample", "blank"] as const)(
  "flag-off restore cannot bypass rollout through a %s source",
  async (template) => {
    const owner = await login(`design-restore-flag-${req()}@x.com`);
    const credential = await createPat(env, owner.userId, "Restore rollout");
    const created = await api(
      app,
      DESIGN_CREATE_PATH,
      credential.token,
      {
        method: "POST",
        body: { requestId: req(), title: "Restore rollout", template },
      },
      on,
    );
    expect(created.status).toBe(201);
    const { id } = DesignCommitSchema.parse(await created.json());
    const snapshot = DesignSnapshotSchema.parse(
      await (await api(app, designPath(id), credential.token, {}, on)).json(),
    );
    expect(Boolean(snapshot.native)).toBe(template === "blank");
    const before = await env.DB.prepare(
      "select current_version from artifacts where id=?",
    )
      .bind(id)
      .first("current_version");
    const refused = await api(
      app,
      R.restoreVersion(id, 1),
      credential.token,
      { method: "POST" },
      off,
    );
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({
      error: { message: "Design is not enabled on this instance." },
    });
    expect(
      await env.DB.prepare("select current_version from artifacts where id=?")
        .bind(id)
        .first("current_version"),
    ).toBe(before);
    expect(
      await env.DB.prepare(
        "select count(*) n from versions where artifact_id=?",
      )
        .bind(id)
        .first("n"),
    ).toBe(1);
    const restored = await api(
      app,
      R.restoreVersion(id, 1),
      credential.token,
      { method: "POST" },
      on,
    );
    expect(restored.status).toBe(201);
    expect((await restored.json()) as { version: number }).toMatchObject({
      version: 2,
    });
    expect(
      await env.DB.prepare(
        "select count(*) n from versions where artifact_id=?",
      )
        .bind(id)
        .first("n"),
    ).toBe(2);
  },
);

it("defaults closed for all four REST routes, before malformed payload parsing", async () => {
  const owner = await login(`design-off-${req()}@x.com`);
  const credential = await createPat(env, owner.userId, "Production flag-off");
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    credential.token,
    {
      method: "POST",
      body: { requestId: req(), title: "Existing Design" },
    },
    on,
  );
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const before = await env.DB.prepare("select count(*) n from artifacts").first(
    "n",
  );
  for (const [method, path] of [
    ["POST", DESIGN_CREATE_PATH],
    ["GET", designPath(id)],
    ["POST", designPath(id)],
    ["POST", `${designPath(id)}/undo`],
  ]) {
    const response = await api(
      app,
      path,
      credential.token,
      {
        method,
        ...(method !== "GET" && { body: { malformed: true } }),
      },
      off,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { message: "Design is not enabled on this instance." },
    });
  }
  expect(
    await env.DB.prepare("select count(*) n from artifacts").first("n"),
  ).toBe(before);
});

it("flag-on REST creates, inspects, applies and undoes through the normal contract", async () => {
  const owner = await login(`design-on-${req()}@x.com`);
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    owner.cookie,
    {
      method: "POST",
      body: { requestId: req(), title: "Flagged Design" },
    },
    on,
  );
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const inspected = await api(app, designPath(id), owner.cookie, {}, on);
  expect(inspected.status).toBe(200);
  const snapshot = DesignSnapshotSchema.parse(await inspected.json());
  const applied = await api(
    app,
    designPath(id),
    owner.cookie,
    {
      method: "POST",
      body: {
        requestId: req(),
        baseVersion: 1,
        changes: [
          {
            field: "welcome.heading.title",
            revision: snapshot.fields["welcome.heading.title"].revision,
            value: "Changed",
          },
        ],
      },
    },
    on,
  );
  expect(applied.status).toBe(200);
  const undone = await api(
    app,
    `${designPath(id)}/undo`,
    owner.cookie,
    {
      method: "POST",
      body: { requestId: req(), version: 2 },
    },
    on,
  );
  expect(undone.status).toBe(200);
  expect(DesignCommitSchema.parse(await undone.json()).version).toBe(3);
});

it("all four MCP tools give the clean disabled error with the rollout off", async () => {
  const owner = await login(`design-mcp-off-${req()}@x.com`);
  const token = await createPat(env, owner.userId, "Flag-off agent");
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    token.token,
    {
      method: "POST",
      body: { requestId: req(), title: "Existing MCP target" },
    },
    on,
  );
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const client = await connect(token.token, { env: off });
  try {
    for (const [name, input] of [
      ["design_create", { title: "Disabled", requestId: req() }],
      ["design_inspect", { id }],
      [
        "design_apply",
        {
          id,
          requestId: req(),
          baseVersion: 1,
          changes: [
            {
              field: "welcome.heading.title",
              revision: req(),
              value: "Disabled",
            },
          ],
        },
      ],
      ["design_undo", { id, requestId: req(), version: 1 }],
    ] as const) {
      const result = await tool(client, name, input);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Design is not enabled");
    }
  } finally {
    await client.close();
  }
});

it("flag-on MCP retains all four normal Design operations", async () => {
  const owner = await login(`design-mcp-on-${req()}@x.com`);
  const token = await createPat(env, owner.userId, "Flag-on agent");
  const client = await connect(token.token, { env: on });
  try {
    const created = await tool(client, "design_create", {
      title: "Enabled",
      requestId: req(),
    });
    expect(created.isError).not.toBe(true);
    const { id } = DesignCommitSchema.parse(created.structuredContent);
    const inspected = await tool(client, "design_inspect", { id });
    expect(inspected.isError).not.toBe(true);
    const snapshot = DesignSnapshotSchema.parse(inspected.structuredContent);
    const applied = await tool(client, "design_apply", {
      id,
      requestId: req(),
      baseVersion: 1,
      changes: [
        {
          field: "welcome.heading.title",
          revision: snapshot.fields["welcome.heading.title"].revision,
          value: "Agent change",
        },
      ],
    });
    expect(applied.isError).not.toBe(true);
    expect(DesignCommitSchema.parse(applied.structuredContent).version).toBe(2);
    const undone = await tool(client, "design_undo", {
      id,
      requestId: req(),
      version: 2,
    });
    expect(undone.isError).not.toBe(true);
    expect(DesignCommitSchema.parse(undone.structuredContent).version).toBe(3);
  } finally {
    await client.close();
  }
});

it("fails closed on format=design in REST and MCP list/search when design.enabled is false", async () => {
  const owner = await login(`design-filter-flag-${req()}@x.com`);
  const token = await createPat(env, owner.userId, "Filter flag agent");
  const keyword = `DesignFilterToken${req().slice(0, 8)}`;
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    token.token,
    {
      method: "POST",
      body: { requestId: req(), title: keyword },
    },
    on,
  );
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  await runIndex(id);

  // REST list & search with format=design fail closed (404) when flag is off.
  for (const path of [
    `${R.artifacts}?format=design`,
    `${R.search}?q=${encodeURIComponent(keyword)}&format=design`,
  ]) {
    const res = await api(app, path, token.token, {}, off);
    expect(res.status, path).toBe(404);
    expect(await res.json()).toMatchObject({
      error: { message: "Design is not enabled on this instance." },
    });
  }

  // REST list & search with format=design return the artifact when flag is on.
  const listOn = await api(
    app,
    `${R.artifacts}?format=design`,
    token.token,
    {},
    on,
  );
  expect(listOn.status).toBe(200);
  expect(
    ((await listOn.json()) as { items: { id: string }[] }).items.map(
      (i) => i.id,
    ),
  ).toContain(id);
  const searchOn = await api(
    app,
    `${R.search}?q=${encodeURIComponent(keyword)}&format=design`,
    token.token,
    {},
    on,
  );
  expect(searchOn.status).toBe(200);
  expect(
    ((await searchOn.json()) as { items: { id: string }[] }).items.map(
      (i) => i.id,
    ),
  ).toContain(id);

  // MCP list_artifacts & search_artifacts fail closed when flag is off.
  const clientOff = await connect(token.token, { env: off });
  try {
    const mcpListOff = await tool(clientOff, "list_artifacts", {
      format: "design",
    });
    expect(mcpListOff.isError).toBe(true);
    expect(textOf(mcpListOff)).toContain("Design is not enabled");
    const mcpSearchOff = await tool(clientOff, "search_artifacts", {
      q: keyword,
      format: "design",
    });
    expect(mcpSearchOff.isError).toBe(true);
    expect(textOf(mcpSearchOff)).toContain("Design is not enabled");
  } finally {
    await clientOff.close();
  }

  // MCP list_artifacts & search_artifacts succeed when flag is on.
  const clientOn = await connect(token.token, { env: on });
  try {
    const mcpListOn = await tool(clientOn, "list_artifacts", {
      format: "design",
    });
    expect(mcpListOn.isError).not.toBe(true);
    expect(
      (mcpListOn.structuredContent as { items: { id: string }[] }).items.map(
        (i) => i.id,
      ),
    ).toContain(id);
    const mcpSearchOn = await tool(clientOn, "search_artifacts", {
      q: keyword,
      format: "design",
    });
    expect(mcpSearchOn.isError).not.toBe(true);
    expect(
      (mcpSearchOn.structuredContent as { items: { id: string }[] }).items.map(
        (i) => i.id,
      ),
    ).toContain(id);
  } finally {
    await clientOn.close();
  }
});

const both = {
  ...env,
  FLAG_OVERRIDES: "design.enabled=true,design.html_artboards=true",
} as Env;
const htmlOnly = {
  ...env,
  FLAG_OVERRIDES: "design.html_artboards=true",
} as Env;
const section = (name: string, extra = "") =>
  `<section data-artboard data-name="${name}" data-width="320" data-height="200"${extra}><h1>${name}</h1></section>`;
const bundle = (src = "artboards/hero.html") => ({
  requestId: req(),
  title: "HTML boards",
  pages: [
    {
      id: req(),
      name: "Page 1",
      boards: [
        {
          id: req(),
          name: "Hero",
          device: "desktop",
          kind: "html",
          src,
          size: { width: 320, height: 200 },
          elements: [],
        },
      ],
    },
  ],
  files: { [src]: `<!doctype html><p>${src}</p>` },
});

const owned = async () => {
  const owner = await login(`design-html-${req()}@x.com`);
  const post = (path: string, body: unknown, e: Env) =>
    api(app, path, owner.cookie, { method: "POST", body }, e);
  return { owner, post };
};

it("HTML Artboards: the html flag alone never opens Design", async () => {
  const { post } = await owned();
  const refused = await post(
    DESIGN_CREATE_PATH,
    { requestId: req(), title: "x", html: section("A") },
    htmlOnly,
  );
  expect(refused.status).toBe(404);
});

it("HTML Artboards: design.enabled alone refuses html, files and html boards on create", async () => {
  const { post } = await owned();
  for (const body of [
    { requestId: req(), title: "x", html: section("A") },
    bundle(),
  ]) {
    const refused = await post(DESIGN_CREATE_PATH, body, on);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { details: { reason: "design_html_artboards_disabled" } },
    });
  }
});

it("HTML Artboards: both flags create from a bundle and from shorthand, served sandboxed", async () => {
  const { owner, post } = await owned();
  for (const body of [
    bundle(),
    {
      requestId: req(),
      title: "Shorthand",
      html: `${section("Hero")}${section("Hero")}`,
    },
  ]) {
    const created = await post(DESIGN_CREATE_PATH, body, both);
    expect(created.status, await created.clone().text()).toBe(201);
    const { id } = DesignCommitSchema.parse(await created.json());
    const snapshot = DesignSnapshotSchema.parse(
      await (await api(app, designPath(id), owner.cookie, {}, both)).json(),
    );
    const boards = snapshot.native?.layout.value.flatMap((p) => p.boards) ?? [];
    expect(boards.every((b) => b.kind === "html" && b.src)).toBe(true);
    expect(Object.keys(snapshot.native?.html?.value ?? {}).sort()).toEqual(
      boards.map((b) => b.src).sort(),
    );
    const { url } = ContentUrlSchema.parse(
      await (await api(app, R.contentUrl(id, 1), owner.cookie)).json(),
    );
    const ref = snapshot.native?.html?.value?.[boards[0]?.src ?? ""];
    if (!ref || typeof ref === "string") throw new Error("expected a ref");
    expect(ref.file).toMatch(/^design\/artboards\/[a-f0-9]{64}\.html$/);
    const file = await contentCall(new URL(ref.file, url).pathname);
    expect(file.status).toBe(200);
    const csp = file.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("sandbox");
    expect(csp).toContain("frame-ancestors");
    const index = await (
      await contentCall(new URL("design/index.html", url).pathname)
    ).text();
    // The Preview links to the file: a framed copy would be refused by its frame-ancestors.
    expect(index).not.toContain("<iframe");
    expect(index).toContain(`<a href="${ref.file.replace(/^design\//, "")}"`);
  }
});

it("HTML Artboards: a src without a file, an orphan file and a changed body are refused", async () => {
  const { post } = await owned();
  const missing = bundle();
  const { files: _files, ...noFiles } = missing;
  const noFile = await post(
    DESIGN_CREATE_PATH,
    { ...noFiles, files: { "artboards/other.html": "<p>x</p>" } },
    both,
  );
  expect(noFile.status).toBe(400);
  expect(await noFile.json()).toMatchObject({
    error: { details: { reason: "design_html_src_missing" } },
  });
  const orphan = bundle();
  orphan.files["artboards/extra.html"] = "<p>x</p>";
  const refused = await post(DESIGN_CREATE_PATH, orphan, both);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: { details: { reason: "design_html_file_orphan" } },
  });
  const first = bundle();
  expect((await post(DESIGN_CREATE_PATH, first, both)).status).toBe(201);
  const again = await post(DESIGN_CREATE_PATH, first, both);
  expect(again.status).toBe(201);
  const changed = {
    ...first,
    files: { "artboards/hero.html": "<p>different</p>" },
  };
  expect((await post(DESIGN_CREATE_PATH, changed, both)).status).toBe(409);
});

it("HTML Artboards: an empty HTML file is refused with 400, not 500", async () => {
  const { post } = await owned();
  const empty = bundle();
  empty.files["artboards/hero.html"] = "";
  const refused = await post(DESIGN_CREATE_PATH, empty, both);
  expect(refused.status).toBe(400);
});

it("HTML Artboards: flag off refuses an html.<slug> write; flag on accepts it", async () => {
  const { owner, post } = await owned();
  const created = await post(DESIGN_CREATE_PATH, bundle(), both);
  const { id } = DesignCommitSchema.parse(await created.json());
  const read = async (e: Env) =>
    DesignSnapshotSchema.parse(
      await (await api(app, designPath(id), owner.cookie, {}, e)).json(),
    );
  const write = async (version: number, value: string, e: Env) =>
    post(
      designPath(id),
      {
        requestId: req(),
        baseVersion: version,
        changes: [
          {
            field: "html.hero",
            revision: (await read(both)).native?.html?.revision ?? null,
            value,
          },
        ],
      },
      e,
    );
  for (const e of [on, htmlOnly]) {
    const refused = await write(1, "<p>nope</p>", e);
    expect(refused.status).toBe(e === on ? 400 : 404);
    if (e === on)
      expect(await refused.json()).toMatchObject({
        error: { details: { reason: "design_html_artboards_disabled" } },
      });
  }
  expect((await read(both)).version).toBe(1);
  const accepted = await write(1, "<p>yes</p>", both);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect((await read(both)).version).toBe(2);
});

it("HTML Artboards: flag off passes unchanged boards through and refuses add or remove; restore and undo keep files", async () => {
  const { owner, post } = await owned();
  const created = await post(DESIGN_CREATE_PATH, bundle(), both);
  const { id } = DesignCommitSchema.parse(await created.json());
  const read = async (e: Env) =>
    DesignSnapshotSchema.parse(
      await (await api(app, designPath(id), owner.cookie, {}, e)).json(),
    );
  const layoutWrite = (
    revision: string | null,
    version: number,
    value: unknown,
    e: Env,
  ) =>
    post(
      designPath(id),
      {
        requestId: req(),
        baseVersion: version,
        changes: [{ field: "layout", revision, value }],
      },
      e,
    );
  const v1 = await read(both);
  const layout = v1.native?.layout.value ?? [];
  const moved = structuredClone(layout);
  const board = moved[0]?.boards[0];
  if (!board) throw new Error("no board");
  board.position = { x: 40, y: 20 };
  const move = await layoutWrite(
    v1.native?.layout.revision ?? null,
    1,
    moved,
    on,
  );
  expect(move.status, await move.clone().text()).toBe(200);
  const v2 = await read(on);
  const removed = structuredClone(v2.native?.layout.value ?? []);
  if (removed[0]) removed[0].boards = [];
  const refusedRemove = await layoutWrite(
    v2.native?.layout.revision ?? null,
    2,
    removed,
    on,
  );
  expect(refusedRemove.status).toBe(400);
  expect(await refusedRemove.json()).toMatchObject({
    error: { details: { reason: "design_html_artboards_disabled" } },
  });
  const undone = await post(
    `${designPath(id)}/undo`,
    { requestId: req(), version: 2 },
    on,
  );
  expect(undone.status, await undone.clone().text()).toBe(200);
  const restored = await post(R.restoreVersion(id, 1), undefined, both);
  expect(restored.status).toBe(201);
  const { version } = (await restored.json()) as { version: number };
  const { url } = ContentUrlSchema.parse(
    await (await api(app, R.contentUrl(id, version), owner.cookie)).json(),
  );
  const ref = (await read(both)).native?.html?.value?.["artboards/hero.html"];
  if (!ref || typeof ref === "string") throw new Error("expected a ref");
  expect((await contentCall(new URL(ref.file, url).pathname)).status).toBe(200);
});

it("HTML Artboards: flag-off restore cannot add HTML boards back", async () => {
  const { owner, post } = await owned();
  const created = await post(DESIGN_CREATE_PATH, bundle(), both);
  const { id } = DesignCommitSchema.parse(await created.json());
  const read = async (e: Env) =>
    DesignSnapshotSchema.parse(
      await (await api(app, designPath(id), owner.cookie, {}, e)).json(),
    );
  const v1 = await read(both);
  const removed = structuredClone(v1.native?.layout.value ?? []);
  if (removed[0]) removed[0].boards = [];
  const removedWrite = await post(
    designPath(id),
    {
      requestId: req(),
      baseVersion: 1,
      changes: [
        {
          field: "layout",
          revision: v1.native?.layout.revision ?? null,
          value: removed,
        },
      ],
    },
    both,
  );
  expect(removedWrite.status, await removedWrite.clone().text()).toBe(200);
  const before = await env.DB.prepare(
    "select current_version from artifacts where id=?",
  )
    .bind(id)
    .first("current_version");
  const refused = await post(R.restoreVersion(id, 1), undefined, on);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: { details: { reason: "design_html_artboards_disabled" } },
  });
  expect(
    await env.DB.prepare("select current_version from artifacts where id=?")
      .bind(id)
      .first("current_version"),
  ).toBe(before);
});

it("HTML Artboards: a stale html.<slug> revision with the flag off gets the disabled error, not a conflict", async () => {
  const { owner, post } = await owned();
  const created = await post(DESIGN_CREATE_PATH, bundle(), both);
  const { id } = DesignCommitSchema.parse(await created.json());
  const stale = await post(
    designPath(id),
    {
      requestId: req(),
      baseVersion: 1,
      changes: [{ field: "html.hero", revision: null, value: "<p>x</p>" }],
    },
    on,
  );
  expect(stale.status).toBe(400);
  expect(await stale.json()).toMatchObject({
    error: { details: { reason: "design_html_artboards_disabled" } },
  });
});

it("HTML Artboards: one request cannot remove a board and write its file", async () => {
  const { owner, post } = await owned();
  const created = await post(DESIGN_CREATE_PATH, bundle(), both);
  const { id } = DesignCommitSchema.parse(await created.json());
  const v1 = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), owner.cookie, {}, both)).json(),
  );
  const removed = structuredClone(v1.native?.layout.value ?? []);
  if (removed[0]) removed[0].boards = [];
  const res = await post(
    designPath(id),
    {
      requestId: req(),
      baseVersion: 1,
      changes: [
        {
          field: "layout",
          revision: v1.native?.layout.revision ?? null,
          value: removed,
        },
        {
          field: "html.hero",
          revision: v1.native?.html?.revision ?? null,
          value: "<p>orphan</p>",
        },
      ],
    },
    both,
  );
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({
    error: { details: { reason: "design_html_src_missing" } },
  });
});

it("HTML Artboards: with the flag off, undo cannot rewrite the file of a deleted board", async () => {
  const { owner, post } = await owned();
  const created = await post(DESIGN_CREATE_PATH, bundle(), both);
  const { id } = DesignCommitSchema.parse(await created.json());
  const read = async () =>
    DesignSnapshotSchema.parse(
      await (await api(app, designPath(id), owner.cookie, {}, both)).json(),
    );
  const v1 = await read();
  const edit = await post(
    designPath(id),
    {
      requestId: req(),
      baseVersion: 1,
      changes: [
        {
          field: "html.hero",
          revision: v1.native?.html?.revision ?? null,
          value: "<p>n</p>",
        },
      ],
    },
    both,
  );
  expect(edit.status, await edit.clone().text()).toBe(200);
  const v2 = await read();
  const removed = structuredClone(v2.native?.layout.value ?? []);
  if (removed[0]) removed[0].boards = [];
  const del = await post(
    designPath(id),
    {
      requestId: req(),
      baseVersion: 2,
      changes: [
        {
          field: "layout",
          revision: v2.native?.layout.revision ?? null,
          value: removed,
        },
      ],
    },
    both,
  );
  expect(del.status, await del.clone().text()).toBe(200);
  const undone = await post(
    `${designPath(id)}/undo`,
    { requestId: req(), version: 2 },
    on,
  );
  expect(undone.status).toBe(400);
  expect(await undone.json()).toMatchObject({
    error: { details: { reason: "design_html_artboards_disabled" } },
  });
});

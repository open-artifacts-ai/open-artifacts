import { env as baseEnv } from "cloudflare:workers";
import { initialDesign, renderDesign } from "@oa/render/design";
import {
  ContentUrlSchema,
  DESIGN_ASSET,
  DESIGN_CREATE_PATH,
  DESIGN_ELEMENT_HISTORY_LIMIT,
  DESIGN_PREVIEW,
  DESIGN_SOURCE,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designAppearanceField,
  designBoardPath,
  designElementField,
  designPath,
  R,
  UploadCreatedSchema,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  commitNativeVersion,
  nativeCreateState,
} from "../src/page-reads/index.js";
import { indexVersionOrThrow } from "../src/services/search.js";
import { contentCall } from "./assets-stub.js";
import {
  api as baseApi,
  errOf,
  fetchAndWait,
  login,
  requestCallerFor,
} from "./helpers.js";
import { connect as baseConnect, textOf, tool } from "./mcp-helpers.js";

const env = { ...baseEnv, FLAG_OVERRIDES: "design.enabled=true" } as Env;
const api: typeof baseApi = (a, path, auth, init = {}, e = env) =>
  baseApi(a, path, auth, init, e);
const connect: typeof baseConnect = (token, opts = {}) =>
  baseConnect(token, { env, ...opts });
const app = createApp();
const reqId = () => crypto.randomUUID();
const email = (tag: string) => `${tag}-${reqId()}@x.com`;

it("keeps legacy native Artboard versions intact when a later version adopts a surface", async () => {
  const address = email("legacy-board");
  const { userId, cookie } = await login(address);
  const board = reqId();
  const source = initialDesign("blank");
  if (!source.native) throw new Error("Missing native design");
  source.native.layout.value = [
    {
      id: reqId(),
      name: "Support desk",
      boards: [
        {
          id: board,
          name: "Mobile",
          device: "mobile",
          mode: "authoring",
          elements: [],
        },
      ],
    },
  ];
  const oldFiles = renderDesign(source);
  const authority = await nativeCreateState(
    env,
    requestCallerFor({
      kind: "user",
      user: {
        id: userId,
        email: address,
        name: null,
        lastSeenAt: null,
        role: "member",
      },
    }),
    null,
    { title: "Existing native design", requestId: reqId() },
  );
  const { id } = await commitNativeVersion(env, authority.authority, {
    source,
    inverse: "[]",
  });
  const path = designPath(id);
  const post = (url: string, body: unknown) =>
    api(app, url, cookie, { method: "POST", body });
  const inspect = async (version?: number) =>
    DesignSnapshotSchema.parse(
      await (
        await api(app, version ? `${path}?version=${version}` : path, cookie)
      ).json(),
    );
  const first = (await inspect(1)).native?.layout;
  expect(first).toEqual(source.native.layout);
  if (!first) throw new Error("Missing legacy layout");
  const update = async (version: number, layout: typeof first) =>
    post(path, {
      requestId: reqId(),
      baseVersion: version,
      changes: [
        { field: "layout", revision: layout.revision, value: layout.value },
      ],
    });
  const ordinary = structuredClone(first);
  ordinary.value[0].boards[0].name = "Renamed";
  const renamed = await update(1, ordinary);
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  const second = (await inspect()).native?.layout;
  expect(second?.value[0].boards[0].background).toBeUndefined();
  if (!second) throw new Error("Missing renamed layout");
  second.value[0].boards[0].background = "transparent";
  const modern = await update(2, second);
  expect(modern.status, await modern.clone().text()).toBe(200);
  const preview = R.versionFile(id, 1, designBoardPath(board));
  expect(await (await api(app, preview, cookie)).text()).toBe(
    oldFiles[designBoardPath(board)],
  );
  expect((await inspect(1)).native?.layout).toEqual(first);
  const currentPreview = R.versionFile(id, 3, designBoardPath(board));
  expect(await (await api(app, currentPreview, cookie)).text()).toContain(
    "background-color:transparent",
  );
  const undone = await post(`${path}/undo`, { requestId: reqId(), version: 3 });
  expect(undone.status, await undone.clone().text()).toBe(200);
  expect(
    (await inspect()).native?.layout.value[0].boards[0].background,
  ).toBeUndefined();
});

it("commits only valid Design image uploads and keeps bytes pinned through replacement and undo", async () => {
  const owner = await login(email("image-owner"));
  const outsider = await login(email("image-outsider"));
  const post = (path: string, body: unknown, cookie = owner.cookie) =>
    api(app, path, cookie, { method: "POST", body });
  const create = async (title: string) =>
    DesignCommitSchema.parse(
      await (
        await post(DESIGN_CREATE_PATH, {
          title,
          template: "blank",
          requestId: reqId(),
        })
      ).json(),
    ).id;
  const id = await create("Design assets");
  const another = await create("Another Design");
  const path = designPath(id);
  const inspect = async () =>
    DesignSnapshotSchema.parse(
      await (await api(app, path, owner.cookie)).json(),
    );
  const base = await inspect();
  const element = reqId();
  const tiny =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==";
  const png = Uint8Array.from(atob(tiny), (char) => char.charCodeAt(0));
  const legacy = await post(path, {
    requestId: reqId(),
    baseVersion: base.version,
    changes: [
      {
        field: "layout",
        revision: base.native?.layout.revision,
        value: [
          {
            id: reqId(),
            name: "Page",
            boards: [
              {
                id: reqId(),
                name: "Board",
                device: "desktop",
                elements: [{ id: element, kind: "image" }],
              },
            ],
          },
        ],
      },
      { field: designElementField(element), revision: null, value: "Picture" },
      {
        field: designAppearanceField(element),
        revision: null,
        value: { image: `data:image/png;base64,${tiny}` },
      },
    ],
  });
  expect(legacy.status).toBe(200);
  const inline = await inspect();
  expect(inline.native?.appearance?.[element]?.value?.image).toBe(
    `data:image/png;base64,${tiny}`,
  );

  const slot = async (
    bytes: Uint8Array<ArrayBuffer>,
    artifactId = id,
    digestOverride?: string,
  ) => {
    const hash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const asset = `design/assets/${digestOverride ?? hash}.png`;
    const response = await post(R.uploads, {
      artifactId,
      path: asset,
      size: bytes.length,
      sha256: hash,
    });
    expect(response.status).toBe(201);
    return { asset, ...UploadCreatedSchema.parse(await response.json()) };
  };
  const put = (url: string, bytes: Uint8Array<ArrayBuffer>) =>
    app.fetch(
      new Request(url, {
        method: "PUT",
        body: bytes,
        headers: { "content-length": String(bytes.length) },
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
  const command = (
    snapshot: typeof inline,
    asset: string,
    uploadId?: string,
  ) => ({
    requestId: reqId(),
    baseVersion: snapshot.version,
    changes: [
      {
        field: designAppearanceField(element),
        revision: snapshot.native?.appearance?.[element]?.revision,
        value: { image: asset },
      },
    ],
    ...(uploadId ? { uploads: { [asset]: uploadId } } : {}),
  });
  const image = await slot(png);
  const other = await slot(png, another);
  expect((await put(other.url, png)).status).toBe(204);
  expect((await post(path, command(inline, image.asset))).status).toBe(400);
  expect(
    (await post(path, command(inline, image.asset, other.uploadId))).status,
  ).toBe(400);
  const save = command(inline, image.asset, image.uploadId);
  expect((await post(path, save)).status).toBe(400);
  expect((await put(image.url, png.subarray(1))).status).toBe(400);
  expect(
    (
      await post(
        R.uploads,
        { artifactId: id, path: image.asset },
        outsider.cookie,
      )
    ).status,
  ).toBe(404);
  expect(await inspect()).toEqual(inline);
  expect((await put(image.url, png)).status).toBe(204);
  const saved = await post(path, save);
  expect(saved.status, await saved.clone().text()).toBe(200);
  expect(await (await post(path, save)).json()).toEqual(await saved.json());
  const first = await inspect();
  const file = (asset: string, version: number, cookie = owner.cookie) =>
    api(app, R.versionFile(id, version, asset), cookie);
  expect((await file(image.asset, first.version, outsider.cookie)).status).toBe(
    404,
  );
  expect((await file(image.asset, inline.version)).status).toBe(404);
  expect(
    new Uint8Array(
      await (await file(image.asset, first.version)).arrayBuffer(),
    ),
  ).toEqual(png);
  const malformedBytes = new TextEncoder().encode("<html>not an image</html>");
  const malformed = await slot(malformedBytes);
  expect((await put(malformed.url, malformedBytes)).status).toBe(204);
  expect(
    (await post(path, command(first, malformed.asset, malformed.uploadId)))
      .status,
  ).toBe(400);
  const badHash = await slot(png, id, "0".repeat(64));
  expect((await put(badHash.url, png)).status).toBe(204);
  expect(
    (await post(path, command(first, badHash.asset, badHash.uploadId))).status,
  ).toBe(400);
  const truncated = png.subarray(0, 33);
  const incomplete = await slot(truncated);
  expect((await put(incomplete.url, truncated)).status).toBe(204);
  const rejected = await post(
    path,
    command(first, incomplete.asset, incomplete.uploadId),
  );
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({
    error: { details: { reason: "design_image_invalid" } },
  });
  expect(
    (
      await post(
        path,
        command(
          first,
          `data:image/png;base64,${btoa(String.fromCharCode(...truncated))}`,
        ),
      )
    ).status,
  ).toBe(400);
  expect(await inspect()).toEqual(first);
  const replacementBytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGN4GSXyHwAF3gJXIBlWoAAAAABJRU5ErkJggg==",
    ),
    (char) => char.charCodeAt(0),
  );
  const replacement = await slot(replacementBytes);
  expect((await put(replacement.url, replacementBytes)).status).toBe(204);
  const replace = command(first, replacement.asset, replacement.uploadId);
  expect(await inspect()).toEqual(first);
  expect(
    new Uint8Array(
      await (await file(image.asset, first.version)).arrayBuffer(),
    ),
  ).toEqual(png);
  const replaced = await post(path, replace);
  expect(replaced.status).toBe(200);
  expect(await (await post(path, replace)).json()).toEqual(
    await replaced.json(),
  );
  const second = await inspect();
  expect(second.version).toBe(first.version + 1);
  expect((await file(replacement.asset, first.version)).status).toBe(404);
  expect((await file(image.asset, second.version)).status).toBe(404);
  expect(
    new Uint8Array(
      await (await file(replacement.asset, second.version)).arrayBuffer(),
    ),
  ).toEqual(replacementBytes);
  const undo = await post(`${path}/undo`, {
    requestId: reqId(),
    version: second.version,
  });
  expect(undo.status, await undo.clone().text()).toBe(200);
  const undone = await inspect();
  expect(undone.native?.appearance?.[element]?.value?.image).toBe(image.asset);
  expect(
    new Uint8Array(
      await (await file(image.asset, undone.version)).arrayBuffer(),
    ),
  ).toEqual(png);
  expect(
    new Uint8Array(
      await (await file(replacement.asset, second.version)).arrayBuffer(),
    ),
  ).toEqual(replacementBytes);

  // Materialize the losing upload, then let a same-field winner advance D1
  // before the losing request runs its version batch.
  const racing = await slot(replacementBytes);
  expect((await put(racing.url, replacementBytes)).status).toBe(204);
  const loser = command(undone, racing.asset, racing.uploadId);
  let entered = false;
  const competing = withBatch(async (stmts) => {
    if (!entered) {
      entered = true;
      const winner = await post(path, {
        requestId: reqId(),
        baseVersion: undone.version,
        changes: [
          {
            field: designAppearanceField(element),
            revision: undone.native?.appearance?.[element]?.revision,
            value: { image: image.asset, width: 80 },
          },
        ],
      });
      expect(winner.status, await winner.clone().text()).toBe(200);
    }
    return env.DB.batch(stmts);
  });
  const rejectedRace = await postWithEnv(path, owner.cookie, loser, competing);
  expect(rejectedRace.status, await rejectedRace.clone().text()).toBe(409);
  expect(entered).toBe(true);
  expect((await inspect()).version).toBe(undone.version + 1);
  expect(
    await env.DB.prepare("select consumed from uploads where id = ?")
      .bind(racing.uploadId)
      .first("consumed"),
  ).toBe(0);
  expect(
    await env.DB.prepare(
      "select version from design_requests where artifact_id = ? and request_id = ?",
    )
      .bind(id, loser.requestId)
      .first(),
  ).toBeNull();
});

it("keeps authored layer appearance independently versioned and protects a legacy creation undo", async () => {
  const owner = await login(email("layer-appearance"));
  const post = (path: string, body: unknown) =>
    api(app, path, owner.cookie, { method: "POST", body });
  const { id } = DesignCommitSchema.parse(
    await (
      await post(DESIGN_CREATE_PATH, {
        requestId: reqId(),
        title: "Layer appearance",
        template: "blank",
      })
    ).json(),
  );
  const path = designPath(id);
  const inspect = async (version?: number) =>
    DesignSnapshotSchema.parse(
      await (
        await api(
          app,
          version ? `${path}?version=${version}` : path,
          owner.cookie,
        )
      ).json(),
    );
  const base = await inspect();
  const parent = reqId();
  const child = reqId();
  const board = reqId();
  const layout = [
    {
      id: reqId(),
      name: "Page",
      boards: [
        {
          id: board,
          name: "Artboard",
          device: "desktop",
          mode: "authoring",
          elements: [
            { id: parent, kind: "container" },
            { id: child, kind: "text", parentId: parent },
          ],
        },
      ],
    },
  ];
  const created = await post(path, {
    requestId: reqId(),
    baseVersion: base.version,
    changes: [
      {
        field: "layout",
        revision: base.native?.layout.revision,
        value: layout,
      },
      { field: designElementField(parent), revision: null, value: "Card" },
      { field: designElementField(child), revision: null, value: "Breadcrumb" },
    ],
  });
  expect(created.status, await created.clone().text()).toBe(200);
  const existing = await inspect();
  const edited = await post(path, {
    requestId: reqId(),
    baseVersion: existing.version,
    changes: [
      {
        field: designAppearanceField(parent),
        revision: null,
        value: { direction: "row", gap: 8, fill: "#e0eaff" },
      },
    ],
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  const after = await inspect();
  expect(after.native?.layout).toEqual(existing.native?.layout);
  expect(after.native?.elements).toEqual(existing.native?.elements);
  expect((await inspect(existing.version)).native?.appearance).toBeUndefined();
  const { url } = ContentUrlSchema.parse(
    await (
      await api(app, R.contentUrl(id, after.version), owner.cookie)
    ).json(),
  );
  const rendered = await (
    await contentCall(new URL(DESIGN_PREVIEW, url).pathname)
  ).text();
  expect(rendered).toContain(
    `data-design-element="${parent}" data-surface-layer="container" style="gap:8px;padding:12px;background-color:#e0eaff;display:flex;flex-direction:row;align-items:start;justify-content:start" data-container><p id="element-${child}"`,
  );

  const undo = await post(`${path}/undo`, {
    requestId: reqId(),
    version: existing.version,
  });
  expect(undo.status).toBe(409);
  expect(await inspect()).toEqual(after);
  const invalid = await post(path, {
    requestId: reqId(),
    baseVersion: after.version,
    changes: [
      {
        field: designAppearanceField(child),
        revision: null,
        value: { fill: "red;display:none" },
      },
      {
        field: designElementField(child),
        revision: after.native?.elements[child]?.revision,
        value: "Would overwrite",
      },
    ],
  });
  expect(invalid.status).toBe(400);
  expect(await inspect()).toEqual(after);

  const renamed = await post(path, {
    requestId: reqId(),
    baseVersion: after.version,
    changes: [
      {
        field: designElementField(parent),
        revision: after.native?.elements[parent]?.revision,
        value: "Account card",
      },
    ],
  });
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  const undoAppearance = await post(`${path}/undo`, {
    requestId: reqId(),
    version: after.version,
  });
  expect(undoAppearance.status, await undoAppearance.clone().text()).toBe(200);
  const undone = await inspect();
  expect(undone.native?.appearance?.[parent]?.value).toBeNull();
  expect(undone.native?.elements[parent]?.value).toBe("Account card");
  expect(await inspect(after.version)).toEqual(after);
});

it("commits atomic Design updates across REST and MCP and preserves pinned dependencies", async () => {
  const owner = await login(email("designer"));
  const viewerEmail = email("viewer");
  const viewer = await login(viewerEmail);
  const stranger = await login(email("stranger"));
  const post = (path: string, body: unknown, auth = owner.cookie) =>
    api(app, path, auth, { method: "POST", body });
  const created = await post(DESIGN_CREATE_PATH, {
    title: "Release boards",
    requestId: reqId(),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const { url } = ContentUrlSchema.parse(
    await (await api(app, R.contentUrl(id, 1), owner.cookie)).json(),
  );
  const view = await contentCall(new URL(url).pathname);
  expect(view.status).toBe(302);
  expect(view.headers.get("location")).toBe(DESIGN_PREVIEW);
  const rendered = await contentCall(new URL(DESIGN_PREVIEW, url).pathname);
  expect(rendered.headers.get("content-type")).toMatch(/^text\/html/);
  expect(rendered.headers.get("content-security-policy")).toMatch(
    /^sandbox .*frame-ancestors/,
  );
  expect(rendered.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await rendered.text()).toContain('title="welcome board"');
  const source = await contentCall(new URL(DESIGN_SOURCE, url).pathname);
  expect(source.headers.get("content-type")).toMatch(/^application\/json/);
  expect(await source.json()).toMatchObject({ renderer: "html-v1" });
  const path = designPath(id);
  const inspect = async (v?: number) => {
    const r = await api(app, v ? `${path}?version=${v}` : path, owner.cookie);
    expect(r.status, await r.clone().text()).toBe(200);
    return DesignSnapshotSchema.parse(await r.json());
  };
  const base = await inspect();
  const change = <F extends keyof typeof base.fields>(
    field: F,
    value: (typeof base.fields)[F]["value"],
  ) => ({
    field,
    revision: base.fields[field].revision,
    value,
  });
  const human = {
    requestId: reqId(),
    baseVersion: 1,
    changes: [change("welcome.heading.title", "A new title")],
  };
  const agent = {
    requestId: reqId(),
    baseVersion: 1,
    changes: [change("token.spacing", 32)],
  };
  const pat = await createPat(env, owner.userId, "Spacing agent");
  const client = await connect(pat.token);
  try {
    const native = await tool(client, "get_artifact", {
      id,
      includeContent: true,
    });
    expect(native.structuredContent).toMatchObject({
      artifact: { format: "design" },
      version: { format: "design", entry: DESIGN_SOURCE },
      content: expect.stringContaining('"renderer": "html-v1"'),
    });
    const listed = await tool(client, "list_artifacts", { format: "design" });
    expect(listed.structuredContent).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id, format: "design" }),
      ]),
    });
    const start = await tool(client, "design_inspect", { id, version: 1 });
    expect(DesignSnapshotSchema.parse(start.structuredContent)).toEqual(base);

    const [humanResult, agentResult] = await Promise.all([
      post(path, human),
      tool(client, "design_apply", { id, ...agent }),
    ]);
    expect(humanResult.status, await humanResult.clone().text()).toBe(200);
    expect(agentResult.isError, textOf(agentResult)).toBeFalsy();
    const humanVersion = ((await humanResult.json()) as { version: number })
      .version;
    await indexVersionOrThrow(env, id, 3);
    const matches = await tool(client, "search_artifacts", {
      q: "A new title",
    });
    expect(matches.structuredContent).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id, format: "design" }),
      ]),
    });
    const head = await inspect();
    expect(head.version).toBe(3);
    expect(head.fields["token.spacing"].value).toBe(32);
    expect(head.fields["welcome.heading.title"].value).toBe("A new title");
    expect(
      (await tool(client, "design_apply", { id, ...agent })).structuredContent,
    ).toEqual(agentResult.structuredContent);
    expect(await (await post(path, human)).json()).toMatchObject({
      version: humanVersion,
    });
    expect(
      (await post(path, { ...human, changes: [change("asset.mark", "moon")] }))
        .status,
    ).toBe(409);

    const losing = await tool(client, "design_apply", {
      id,
      requestId: reqId(),
      baseVersion: 1,
      changes: [
        change("welcome.heading.title", "Competing title"),
        change("asset.mark", "moon"),
      ],
    });
    expect(losing.isError).toBe(true);
    expect(textOf(losing)).toContain('"currentVersion":3');
    expect(textOf(losing)).toContain('"value":"A new title"');
    expect((await inspect()).fields["asset.mark"].value).toBe("sun");

    expect(
      (
        await tool(client, "design_undo", {
          id,
          requestId: reqId(),
          version: humanVersion,
        })
      ).isError,
    ).toBe(true);
    const undo = { requestId: reqId(), version: humanVersion };
    const reversed = await post(`${path}/undo`, undo);
    expect(reversed.status).toBe(200);
    expect(await (await post(`${path}/undo`, undo)).json()).toMatchObject({
      version: 4,
    });
    const after = await inspect();
    expect(after.fields["welcome.heading.title"].value).toBe(
      base.fields["welcome.heading.title"].value,
    );
    expect(after.fields["token.spacing"].value).toBe(32);
    expect(
      (await post(`${path}/undo`, { ...undo, requestId: reqId() })).status,
    ).toBe(409);

    const asset = (version: number) =>
      api(app, R.versionFile(id, version, DESIGN_ASSET), owner.cookie);
    const originalAsset = await (await asset(1)).text();
    const updated = await post(path, {
      requestId: reqId(),
      baseVersion: 4,
      changes: [
        {
          field: "asset.mark",
          revision: after.fields["asset.mark"].revision,
          value: "moon",
        },
      ],
    });
    expect(updated.status).toBe(200);
    expect(await (await asset(5)).text()).not.toBe(originalAsset);
    expect(await (await asset(1)).text()).toBe(originalAsset);
    const restore = await post(
      `/api/v1/artifacts/${id}/versions/1/restore`,
      {},
    );
    expect(restore.status, await restore.clone().text()).toBe(201);
    expect(DesignCommitSchema.parse(await restore.json()).version).toBe(6);
    expect(await (await asset(6)).text()).toBe(originalAsset);
    expect((await inspect(6)).fields).toEqual(base.fields);
    expect((await post(path, { ...human, requestId: reqId() })).status).toBe(
      409,
    );

    const versions = await api(
      app,
      `/api/v1/artifacts/${id}/versions`,
      owner.cookie,
    );
    const history = (await versions.json()) as {
      version: number;
      agent?: unknown;
    }[];
    expect(
      history.find(
        (item) => item.version === agentResult.structuredContent?.version,
      )?.agent,
    ).toMatchObject({ name: "Spacing agent" });
    expect(
      (
        await post(`/api/v1/artifacts/${id}/versions`, {
          format: "html",
          content: "<p>replace</p>",
        })
      ).status,
    ).toBe(400);
    expect((await api(app, path, stranger.cookie)).status).toBe(404);
    expect((await api(app, path, null)).status).toBe(404);
    expect(
      (
        await api(app, R.shares(id), owner.cookie, {
          method: "PUT",
          body: { email: viewerEmail, role: "viewer" },
        })
      ).status,
    ).toBe(200);
    expect((await api(app, path, viewer.cookie)).status).toBe(200);
    expect((await post(path, human, viewer.cookie)).status).toBe(404);
    expect((await post(`${path}/undo`, undo, viewer.cookie)).status).toBe(404);
    expect(
      (
        await errOf(
          await post(path, {
            ...human,
            changes: [change("token.spacing", 99)],
          }),
        )
      ).code,
    ).toBe("bad_request");
  } finally {
    await client.close();
  }
});

it("commits one receipt for parallel exact retries and rejects the stale same-field loser", async () => {
  const owner = await login(email("race"));
  const created = await api(app, DESIGN_CREATE_PATH, owner.cookie, {
    method: "POST",
    body: { title: "Race", requestId: reqId() },
  });
  const { id } = (await created.json()) as { id: string };
  const path = designPath(id);
  const snapshot = DesignSnapshotSchema.parse(
    await (await api(app, path, owner.cookie)).json(),
  );
  const change = {
    field: "token.spacing",
    revision: snapshot.fields["token.spacing"].revision,
    value: 24,
  };
  const body = { requestId: reqId(), baseVersion: 1, changes: [change] };
  const post = (data: unknown) =>
    api(app, path, owner.cookie, { method: "POST", body: data });
  const [a, b] = await Promise.all([post(body), post(body)]);
  expect(a.status, await a.clone().text()).toBe(200);
  expect(b.status, await b.clone().text()).toBe(200);
  expect(await a.json()).toEqual(await b.json());
  const head = DesignSnapshotSchema.parse(
    await (await api(app, path, owner.cookie)).json(),
  );
  expect(head.version).toBe(2);

  const next = (value: number) =>
    post({
      requestId: reqId(),
      baseVersion: head.version,
      changes: [
        { ...change, revision: head.fields["token.spacing"].revision, value },
      ],
    });
  const competing = await Promise.all([next(28), next(30)]);
  expect(competing.map((r) => r.status).sort()).toEqual([200, 409]);
  const latest = DesignSnapshotSchema.parse(
    await (await api(app, path, owner.cookie)).json(),
  );
  expect(latest.version).toBe(3);
});

function withBatch(
  batch: (statements: D1PreparedStatement[]) => Promise<unknown>,
  hideCommitProbe = false,
) {
  return {
    ...env,
    DB: new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") return batch;
        if (key === "prepare" && hideCommitProbe)
          return (sql: string) => {
            if (sql.includes("and manifest = ?"))
              throw new Error("primary unavailable");
            return target.prepare(sql);
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };
}

function postWithEnv(
  path: string,
  cookie: string,
  data: unknown,
  e: unknown = env,
) {
  return fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method: "POST",
      headers: {
        cookie,
        "x-oa-request": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify(data),
    }),
    e,
  );
}

it.each([false, true])(
  "keeps committed Design files if the batch reply is lost (primary unavailable: %s)",
  async (unavailable) => {
    const owner = await login(email("lost-reply"));
    const create = { title: "Lost reply", requestId: reqId() };
    const { id } = (await (
      await postWithEnv(DESIGN_CREATE_PATH, owner.cookie, create)
    ).json()) as { id: string };
    const path = designPath(id);
    const initial = DesignSnapshotSchema.parse(
      await (await api(app, path, owner.cookie)).json(),
    );
    const body = {
      requestId: reqId(),
      baseVersion: 1,
      changes: [
        {
          field: "token.spacing",
          revision: initial.fields["token.spacing"].revision,
          value: 30,
        },
      ],
    };
    const lost = withBatch(async (stmts) => {
      await env.DB.batch(stmts);
      throw new Error("D1 batch reply lost");
    }, unavailable);
    expect((await postWithEnv(path, owner.cookie, body, lost)).status).toBe(
      unavailable ? 500 : 200,
    );
    const replay = await postWithEnv(path, owner.cookie, body);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ version: 2 });
    const pinned = await api(app, `${path}?version=2`, owner.cookie);
    expect(pinned.status).toBe(200);
    expect(
      DesignSnapshotSchema.parse(await pinned.json()).fields["token.spacing"]
        .value,
    ).toBe(30);
    expect(
      (await api(app, R.versionFile(id, 2, DESIGN_ASSET), owner.cookie)).status,
    ).toBe(200);
    expect(
      (await api(app, R.versionFile(id, 2, DESIGN_SOURCE), owner.cookie))
        .status,
    ).toBe(200);
  },
);

it("cleans files after a confirmed rollback and safely retries the same creation", async () => {
  const owner = await login(email("rollback"));
  const input = { requestId: reqId(), title: "Retry creation" };
  const written: string[] = [];
  const failed = withBatch(async (stmts) => {
    // A real SQLite constraint failure rolls back the transaction.
    return env.DB.batch([
      ...stmts,
      env.DB.prepare("insert into users (id) values ('invalid')"),
    ]);
  });
  failed.FILES = new Proxy(env.FILES, {
    get(target, key) {
      if (key === "put")
        return (
          path: string,
          ...args: Parameters<R2Bucket["put"]> extends [string, ...infer Rest]
            ? Rest
            : never
        ) => {
          written.push(path);
          return target.put(path, ...args);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  expect(
    (await postWithEnv(DESIGN_CREATE_PATH, owner.cookie, input, failed)).status,
  ).toBe(500);
  expect(written.length).toBeGreaterThan(0);
  expect(await Promise.all(written.map((key) => env.FILES.head(key)))).toEqual(
    written.map(() => null),
  );
  const [created, duplicate] = await Promise.all([
    postWithEnv(DESIGN_CREATE_PATH, owner.cookie, input),
    postWithEnv(DESIGN_CREATE_PATH, owner.cookie, input),
  ]);
  expect(created.status).toBe(201);
  expect(duplicate.status).toBe(201);
  const result = await created.json();
  expect(await duplicate.json()).toEqual(result);
  expect(
    await (await postWithEnv(DESIGN_CREATE_PATH, owner.cookie, input)).json(),
  ).toEqual(result);
});

it("keeps a nested HTML entry ordinary and rejects generic Design publishing", async () => {
  const owner = await login(email("ordinary-html"));
  const files = { [DESIGN_PREVIEW]: "<h1>Nested HTML</h1>" };
  const publish = (format?: "design") =>
    api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: { title: "HTML", entry: DESIGN_PREVIEW, files, format },
    });
  expect((await publish("design")).status).toBe(400);
  const created = await publish();
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  expect(
    await (await api(app, R.artifact(id), owner.cookie)).json(),
  ).toMatchObject({ format: "html" });
  expect((await api(app, designPath(id), owner.cookie)).status).toBe(400);
  const updated = await api(app, R.versions(id), owner.cookie, {
    method: "POST",
    body: {
      entry: DESIGN_PREVIEW,
      files: { [DESIGN_PREVIEW]: "<h1>Updated HTML</h1>" },
    },
  });
  expect(updated.status).toBe(201);
  const restored = await api(app, R.restoreVersion(id, 1), owner.cookie, {
    method: "POST",
  });
  expect(restored.status).toBe(201);
  expect(
    await (await api(app, R.versions(id), owner.cookie)).json(),
  ).toMatchObject([
    { format: "html", entry: DESIGN_PREVIEW },
    { format: "html", entry: DESIGN_PREVIEW },
    { format: "html", entry: DESIGN_PREVIEW },
  ]);
});

it("replays a lost MCP create reply using the same credential over REST", async () => {
  const owner = await login(email("mcp-create"));
  const pat = await createPat(env, owner.userId, "Design creation");
  const input = { title: "Stable artifact", requestId: reqId() };
  const lost = withBatch(async (stmts) => {
    await env.DB.batch(stmts);
    throw new Error("D1 batch reply lost");
  }, true);
  const client = await connect(pat.token, { env: lost });
  try {
    expect((await tool(client, "design_create", input)).isError).toBe(true);
  } finally {
    await client.close();
  }
  const replay = await api(app, DESIGN_CREATE_PATH, pat.token, {
    method: "POST",
    body: input,
  });
  expect(replay.status).toBe(201);
  const { id } = (await replay.json()) as { id: string };
  const normal = await connect(pat.token);
  try {
    expect(
      (await tool(normal, "design_create", input)).structuredContent,
    ).toMatchObject({ id, version: 1, format: "design" });
    expect(
      (await tool(normal, "design_create", { ...input, title: "Different" }))
        .isError,
    ).toBe(true);
  } finally {
    await normal.close();
  }
  expect(
    (await api(app, `${designPath(id)}?version=1`, owner.cookie)).status,
  ).toBe(200);
  const count = await env.DB.prepare(
    "select count(*) as n from artifacts where owner_id = ?",
  )
    .bind(owner.userId)
    .first<number>("n");
  expect(count).toBe(1);
});

it.each(["sample", "blank"])(
  "revalidates a shared editor's %s Design restore inside the version batch",
  async (template) => {
    const owner = await login(email("restore-owner"));
    const sharedEmail = email("restore-editor");
    const editor = await login(sharedEmail);
    const { id } = (await (
      await postWithEnv(DESIGN_CREATE_PATH, owner.cookie, {
        title: "Restore",
        requestId: reqId(),
        template,
      })
    ).json()) as { id: string };
    expect(
      (
        await api(app, R.shares(id), owner.cookie, {
          method: "PUT",
          body: { email: sharedEmail, role: "editor" },
        })
      ).status,
    ).toBe(200);
    const route = `/api/v1/artifacts/${id}/versions/1/restore`;
    expect((await postWithEnv(route, editor.cookie, {})).status).toBe(201);
    const revoke = withBatch(async (stmts) => {
      await env.DB.prepare(
        "delete from shares where artifact_id = ? and email = ?",
      )
        .bind(id, sharedEmail)
        .run();
      return env.DB.batch(stmts);
    });
    expect((await postWithEnv(route, editor.cookie, {}, revoke)).status).toBe(
      404,
    );
    const snapshot = DesignSnapshotSchema.parse(
      await (await api(app, designPath(id), owner.cookie)).json(),
    );
    expect(snapshot.version).toBe(2);
  },
);

it("preserves IDs committed while a native restore was preparing its source", async () => {
  const owner = await login(email("restore-race"));
  const { id } = DesignCommitSchema.parse(
    await (
      await postWithEnv(DESIGN_CREATE_PATH, owner.cookie, {
        title: "Restore race",
        requestId: reqId(),
        template: "blank",
      })
    ).json(),
  );
  const path = designPath(id);
  const base = DesignSnapshotSchema.parse(
    await (await api(app, path, owner.cookie)).json(),
  );
  const element = reqId();
  const changes = [
    {
      field: "layout",
      revision: base.native?.layout.revision,
      value: [
        {
          id: reqId(),
          name: "Page",
          boards: [
            {
              id: reqId(),
              name: "Board",
              device: "desktop",
              elements: [{ id: element, kind: "heading" }],
            },
          ],
        },
      ],
    },
    {
      field: designElementField(element),
      revision: null,
      value: "Concurrent heading",
    },
  ];
  let entered = false;
  const concurrent = withBatch(async (stmts) => {
    if (!entered) {
      entered = true;
      const applied = await postWithEnv(path, owner.cookie, {
        requestId: reqId(),
        baseVersion: 1,
        changes,
      });
      expect(applied.status, await applied.clone().text()).toBe(200);
    }
    return env.DB.batch(stmts);
  });
  const response = await postWithEnv(
    R.restoreVersion(id, 1),
    owner.cookie,
    {},
    concurrent,
  );
  expect(response.status, await response.clone().text()).toBe(201);
  const head = DesignSnapshotSchema.parse(
    await (await api(app, path, owner.cookie)).json(),
  );
  expect(head.version).toBe(3);
  expect(head.native?.layout.value).toEqual([]);
  expect(head.native?.elements[element]).toMatchObject({ value: null });
});

it("reports the native element-history limit even after restoring an empty canvas", async () => {
  const owner = await login(email("restore-capacity"));
  const { id } = DesignCommitSchema.parse(
    await (
      await postWithEnv(DESIGN_CREATE_PATH, owner.cookie, {
        title: "Element history",
        requestId: reqId(),
        template: "blank",
      })
    ).json(),
  );
  const path = designPath(id);
  const inspect = async () =>
    DesignSnapshotSchema.parse(
      await (await api(app, path, owner.cookie)).json(),
    );
  const page = reqId();
  const board = reqId();
  const replace = async (count: number) => {
    const base = await inspect();
    const ids = Array.from({ length: count }, reqId);
    return postWithEnv(path, owner.cookie, {
      requestId: reqId(),
      baseVersion: base.version,
      changes: [
        {
          field: "layout",
          revision: base.native?.layout.revision,
          value: [
            {
              id: page,
              name: "Page",
              boards: [
                {
                  id: board,
                  name: "Board",
                  device: "desktop",
                  elements: ids.map((id) => ({ id, kind: "text" })),
                },
              ],
            },
          ],
        },
        ...Object.entries(base.native?.elements ?? {}).flatMap(
          ([id, { value, revision }]) =>
            value === null
              ? []
              : [{ field: designElementField(id), revision, value: null }],
        ),
        ...ids.map((id) => ({
          field: designElementField(id),
          revision: null,
          value: "Text",
        })),
      ],
    });
  };
  for (let used = 0; used < DESIGN_ELEMENT_HISTORY_LIMIT; used += 32) {
    const result = await replace(32);
    expect(result.status, await result.clone().text()).toBe(200);
  }
  expect(
    (await postWithEnv(R.restoreVersion(id, 1), owner.cookie, {})).status,
  ).toBe(201);
  const head = await inspect();
  expect(head.native?.layout.value).toEqual([]);
  expect(Object.values(head.native?.elements ?? {})).toHaveLength(
    DESIGN_ELEMENT_HISTORY_LIMIT,
  );
  const rejected = await replace(1);
  expect(rejected.status).toBe(400);
  expect(await errOf(rejected)).toMatchObject({
    code: "bad_request",
    details: {
      reason: "design_element_history_full",
      limit: DESIGN_ELEMENT_HISTORY_LIMIT,
    },
  });
  expect((await inspect()).version).toBe(head.version);
});

it("authors a native canvas through one MCP create and renders container wrapping", async () => {
  const owner = await login(email("design-author"));
  const pat = await createPat(env, owner.userId, "Design author");
  const client = await connect(pat.token);
  const parent = reqId();
  const child = reqId();
  const mobileHeading = reqId();
  const input = {
    title: "Service directory",
    styles: { heading: { color: "#226644", fontSize: 24 } },
    requestId: reqId(),
    pages: [
      {
        id: reqId(),
        name: "Portal",
        boards: [
          {
            id: reqId(),
            name: "Directory",
            device: "desktop",
            elements: [
              { id: parent, kind: "container" },
              {
                id: child,
                parentId: parent,
                kind: "heading",
                label: "Services",
                appearance: { style: "heading" },
              },
            ],
          },
          {
            id: reqId(),
            name: "Mobile",
            device: "mobile",
            elements: [
              {
                id: mobileHeading,
                kind: "heading",
                label: "Mobile services",
                appearance: { style: "heading" },
              },
            ],
          },
        ],
      },
    ],
  };
  try {
    const created = await tool(client, "design_create", input);
    const { id } = DesignCommitSchema.parse(created.structuredContent);
    expect(
      (await tool(client, "design_create", input)).structuredContent,
    ).toMatchObject({ id, version: 1 });
    const inspected = await tool(client, "design_inspect", { id });
    const snapshot = DesignSnapshotSchema.parse(inspected.structuredContent);
    expect(snapshot.native?.elements[child]?.value).toBe("Services");
    expect(snapshot.native?.appearance?.[parent]?.value).toEqual({
      wrap: false,
    });
    const scoped = await tool(client, "design_inspect", {
      id,
      boardId: input.pages[0]?.boards[0]?.id,
    });
    expect(scoped.structuredContent).toMatchObject({
      version: 1,
      board: { name: "Directory" },
      elements: { [child]: snapshot.native?.elements[child] },
    });
    expect(scoped.structuredContent).not.toHaveProperty("native");
    expect(scoped.structuredContent).not.toHaveProperty([
      "elements",
      mobileHeading,
    ]);
    expect(snapshot.native?.elements[mobileHeading]?.value).toBe(
      "Mobile services",
    );
    expect(
      (await tool(client, "design_inspect", { id, boardId: reqId() })).isError,
    ).toBe(true);
    const view = await api(app, R.contentUrl(id, 1), owner.cookie);
    const { url } = ContentUrlSchema.parse(await view.json());
    const html = await (
      await contentCall(new URL(DESIGN_PREVIEW, url).pathname)
    ).text();
    expect(html).toContain("flex-wrap:nowrap");
    expect(html).toContain("Services");
    expect(html.match(/color:#226644/g)).toHaveLength(2);
    const partial = {
      id,
      baseVersion: 1,
      requestId: reqId(),
      changes: [
        {
          field: designAppearanceField(child),
          revision: snapshot.native?.appearance?.[child]?.revision,
          merge: true,
          value: { fontSize: 30 },
        },
        {
          field: "styles",
          revision: snapshot.native?.styles?.revision,
          value: { heading: { color: "#AA3355", fontSize: 24 } },
        },
      ],
    };
    expect(
      (await tool(client, "design_apply", partial)).structuredContent,
    ).toMatchObject({ version: 2 });
    expect(
      (await tool(client, "design_apply", partial)).structuredContent,
    ).toMatchObject({ version: 2 });
    const next = DesignSnapshotSchema.parse(
      (await tool(client, "design_inspect", { id })).structuredContent,
    );
    expect(next.native?.appearance?.[child]?.value).toEqual({
      style: "heading",
      fontSize: 30,
    });
    expect(next.native?.appearance?.[mobileHeading]).toEqual(
      snapshot.native?.appearance?.[mobileHeading],
    );
    const changedView = ContentUrlSchema.parse(
      await (await api(app, R.contentUrl(id, 2), owner.cookie)).json(),
    );
    const changedHtml = await (
      await contentCall(new URL(DESIGN_PREVIEW, changedView.url).pathname)
    ).text();
    expect(changedHtml.match(/color:#AA3355/g)).toHaveLength(2);
    expect(changedHtml).toContain("font-size:30px");
    const removeStyle = await tool(client, "design_apply", {
      id,
      baseVersion: 2,
      requestId: reqId(),
      changes: [
        { field: "styles", revision: next.native?.styles?.revision, value: {} },
      ],
    });
    expect(removeStyle.isError).toBe(true);
    expect(
      (
        await tool(client, "design_undo", {
          id,
          version: 2,
          requestId: reqId(),
        })
      ).structuredContent,
    ).toMatchObject({ version: 3 });
    const undone = DesignSnapshotSchema.parse(
      (await tool(client, "design_inspect", { id })).structuredContent,
    );
    expect(undone.native?.styles?.value).toEqual(input.styles);
    expect(undone.native?.appearance?.[child]?.value).toEqual({
      style: "heading",
    });
  } finally {
    await client.close();
  }
});

it("renders legacy Free layer shells in the standalone and index viewports", () => {
  const source = initialDesign("blank");
  if (!source.native) throw new Error("Missing native Design");
  const board = reqId(),
    card = reqId(),
    badge = reqId();
  source.native.layout.value = [
    {
      id: reqId(),
      name: "Legacy page",
      boards: [
        {
          id: board,
          name: "Legacy board",
          device: "mobile",
          elements: [
            { id: card, kind: "container" },
            {
              id: badge,
              kind: "input",
              parentId: card,
              placement: { mode: "free", x: 0, y: -8 },
            },
          ],
        },
      ],
    },
  ];
  source.native.elements[card] = { revision: reqId(), value: "Service card" };
  source.native.elements[badge] = {
    revision: reqId(),
    value: "Find a service",
  };
  source.native.appearance = {
    [badge]: {
      revision: reqId(),
      value: {
        width: 440,
        widthMode: "fixed",
        height: 20,
        heightMode: "fixed",
      },
    },
  };
  const files = renderDesign(source);
  for (const path of [designBoardPath(board), DESIGN_PREVIEW]) {
    expect(files[path]).toContain(
      'tabindex="0" style="width:390px;max-width:none;height:532px;min-height:0;overflow:auto;align-content:safe center"',
    );
    expect(files[path]).toContain("data-design-hybrid");
    expect(files[path]).toContain(`data-design-element="${card}"`);
    expect(files[path]).toContain(
      `data-design-element="${badge}" data-design-kind="input" data-design-free style="position:absolute;left:0px;top:-8px;min-width:0px;min-height:0px;width:440px;height:20px"><input`,
    );
    expect(
      files[path].match(new RegExp(`data-design-element="${badge}"`, "g")),
    ).toHaveLength(1);
  }
});

it("validates resolved Free sizing atomically and reports semantic Undo conflicts", async () => {
  const { cookie } = await login(email("free-sizing"));
  const post = (path: string, body: unknown) =>
    api(app, path, cookie, { method: "POST", body });
  const layer = reqId();
  const placement = { mode: "free", x: 0, y: -12 } as const;
  const create = (widthMode: "hug" | "fill" | "fixed") =>
    post(DESIGN_CREATE_PATH, {
      requestId: reqId(),
      title: "Service card",
      styles: { badge: { widthMode } },
      pages: [
        {
          id: reqId(),
          name: "Services",
          boards: [
            {
              id: reqId(),
              name: "Review",
              device: "mobile",
              elements: [
                {
                  id: layer,
                  kind: "text",
                  label: "Available",
                  placement,
                  appearance: { style: "badge" },
                },
              ],
            },
          ],
        },
      ],
    });
  for (const [mode, reason] of [
    ["fill", "design_free_fill"],
    ["fixed", "design_free_fixed_size"],
  ] as const) {
    const rejected = await create(mode);
    expect(rejected.status).toBe(400);
    expect(await errOf(rejected)).toMatchObject({
      details: { layerId: layer, axis: "width", reason },
    });
  }
  const { id } = DesignCommitSchema.parse(await (await create("hug")).json());
  const path = designPath(id);
  const inspect = async (version?: number) => {
    const result = DesignSnapshotSchema.parse(
      await (
        await api(app, version ? `${path}?version=${version}` : path, cookie)
      ).json(),
    );
    if (!result.native) throw new Error("Missing native Design");
    return { ...result, native: result.native };
  };
  const initial = await inspect();
  const layout = structuredClone(initial.native.layout.value);
  delete layout[0].boards[0].elements[0].placement;
  const apply = (
    baseVersion: number,
    changes: unknown[],
    requestId = reqId(),
  ) => post(path, { requestId, baseVersion, changes });
  const moved = await apply(initial.version, [
    {
      field: "layout",
      revision: initial.native.layout.revision,
      value: layout,
    },
  ]);
  const flow = DesignCommitSchema.parse(await moved.json());
  const styled = await apply(flow.version, [
    {
      field: "styles",
      revision: initial.native.styles?.revision,
      value: { badge: { widthMode: "fill" } },
    },
  ]);
  const fill = DesignCommitSchema.parse(await styled.json());
  const undoRequest = reqId();
  const undone = await post(`${path}/undo`, {
    requestId: undoRequest,
    version: flow.version,
  });
  expect(undone.status).toBe(409);
  expect(await errOf(undone)).toMatchObject({
    code: "version_conflict",
    details: {
      reason: "design_free_fill",
      currentVersion: fill.version,
      fields: expect.arrayContaining([
        expect.objectContaining({ field: "styles" }),
      ]),
    },
  });
  expect((await inspect()).version).toBe(fill.version);
  const head = await inspect();
  const repaired = await apply(head.version, [
    {
      field: designAppearanceField(layer),
      revision: head.native.appearance?.[layer]?.revision,
      value: { widthMode: "fixed", width: 72 },
      merge: true,
    },
    {
      field: designElementField(layer),
      revision: head.native.elements[layer].revision,
      value: "Booking open",
    },
  ]);
  expect(repaired.ok, await repaired.clone().text()).toBeTruthy();
  const retry = await post(`${path}/undo`, {
    requestId: undoRequest,
    version: flow.version,
  });
  expect(retry.ok, await retry.clone().text()).toBeTruthy();
  const restored = await inspect();
  expect(
    restored.native.layout.value[0].boards[0].elements[0].placement,
  ).toEqual(placement);
  expect(restored.native.appearance?.[layer]?.value).toMatchObject({
    style: "badge",
    width: 72,
    widthMode: "fixed",
  });
  expect(restored.native.elements[layer].value).toBe("Booking open");
  expect(
    (await inspect(fill.version)).native.layout.value[0].boards[0].elements[0]
      .placement,
  ).toBeUndefined();
  const rejection = await apply(restored.version, [
    {
      field: designAppearanceField(layer),
      revision: restored.native.appearance?.[layer]?.revision,
      value: { style: "badge" },
    },
  ]);
  expect(rejection.status).toBe(400);
  const request = reqId();
  const changes = [
    {
      field: "layout",
      revision: restored.native.layout.revision,
      value: restored.native.layout.value,
    },
    {
      field: designAppearanceField(layer),
      revision: restored.native.appearance?.[layer]?.revision,
      value: { width: 96 },
      merge: true,
    },
  ];
  const resize = DesignCommitSchema.parse(
    await (await apply(restored.version, changes, request)).json(),
  );
  expect(
    DesignCommitSchema.parse(
      await (await apply(restored.version, changes, request)).json(),
    ),
  ).toEqual(resize);
  expect((await inspect()).native.layout.revision).not.toBe(
    restored.native.layout.revision,
  );
});

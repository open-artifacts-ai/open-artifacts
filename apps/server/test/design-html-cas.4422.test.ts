import { env } from "cloudflare:workers";
import { initialDesign, renderDesign } from "@oa/render/design";
import {
  ContentUrlSchema,
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designHtmlBlobPath,
  designPath,
  R,
} from "@oa/shared";
import { expect, it } from "vitest";
import type { z } from "zod";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { TOOL_DEFS } from "../src/mcp/tool-defs.js";
import {
  commitNativeVersion,
  nativeCreateState,
} from "../src/page-reads/index.js";
import { contentCall } from "./assets-stub.js";
import { api, login, requestCallerFor } from "./helpers.js";

const app = createApp();
const req = () => crypto.randomUUID();
const both = {
  ...env,
  FLAG_OVERRIDES: "design.enabled=true,design.html_artboards=true",
} as Env;
const on = { ...env, FLAG_OVERRIDES: "design.enabled=true" } as Env;

const sha256 = async (text: string) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

const board = (n: number) => ({
  id: req(),
  name: `Board ${n}`,
  device: "desktop",
  kind: "html",
  src: `artboards/b${n}.html`,
  size: { width: 320, height: 200 },
  elements: [],
});
const htmlBundle = (bodies: string[], primitive = 0) => ({
  requestId: req(),
  title: "CAS boards",
  pages: [
    {
      id: req(),
      name: "Page 1",
      boards: [
        ...Array.from({ length: primitive }, (_, i) => ({
          id: req(),
          name: `P${i}`,
          device: "desktop",
          elements: [],
        })),
        ...bodies.map((_, i) => board(i)),
      ],
    },
  ],
  files: Object.fromEntries(bodies.map((b, i) => [`artboards/b${i}.html`, b])),
});

type Layout = NonNullable<
  z.infer<typeof DesignSnapshotSchema>["native"]
>["layout"]["value"];

const owned = async () => {
  const owner = await login(`design-cas-${req()}@x.com`);
  const post = (path: string, body: unknown, e: Env = both) =>
    api(app, path, owner.cookie, { method: "POST", body }, e);
  const read = async (id: string, version?: number, e: Env = both) =>
    DesignSnapshotSchema.parse(
      await (
        await api(
          app,
          version ? `${designPath(id)}?version=${version}` : designPath(id),
          owner.cookie,
          {},
          e,
        )
      ).json(),
    );
  const create = async (body: unknown) => {
    const res = await post(DESIGN_CREATE_PATH, body);
    expect(res.status, await res.clone().text()).toBe(201);
    return DesignCommitSchema.parse(await res.json()).id;
  };
  const serve = async (id: string, version: number, path: string) => {
    const { url } = ContentUrlSchema.parse(
      await (await api(app, R.contentUrl(id, version), owner.cookie)).json(),
    );
    return contentCall(new URL(path, url).pathname);
  };
  const setLayout = async (
    id: string,
    version: number,
    edit: (layout: Layout) => void,
  ) => {
    const snap = await read(id, version);
    const layout = structuredClone(snap.native?.layout.value ?? []);
    edit(layout);
    return post(designPath(id), {
      requestId: req(),
      baseVersion: version,
      changes: [
        {
          field: "layout",
          revision: snap.native?.layout.revision ?? null,
          value: layout,
        },
      ],
    });
  };
  return { owner, post, read, create, serve, setLayout };
};

type Entry = { path: string; key: string; digest?: string };
const manifestOf = async (id: string, version: number) =>
  JSON.parse(
    (await env.DB.prepare(
      "select manifest from versions where artifact_id=? and version=?",
    )
      .bind(id, version)
      .first<string>("manifest")) ?? "[]",
  ) as Entry[];
const blobPaths = (m: Entry[]) =>
  m.filter((f) => /^design\/artboards\/[a-f0-9]{64}\.html$/.test(f.path));

it("stores references only, one file per distinct body, and links them from the Preview", async () => {
  const { read, create, serve } = await owned();
  const same = "<p>same</p>";
  const id = await create(htmlBundle([same, same, "<p>other</p>"]));
  const snap = await read(id);
  const html = snap.native?.html?.value ?? {};
  const expected = designHtmlBlobPath(await sha256(same));
  expect(html["artboards/b0.html"]).toEqual({
    file: expected,
    bytes: same.length,
  });
  expect(html["artboards/b1.html"]).toEqual(html["artboards/b0.html"]);
  const manifest = await manifestOf(id, 1);
  expect(blobPaths(manifest).map((f) => f.path)).toHaveLength(2);
  expect(manifest.some((f) => /artboards\/b\d+\.html$/.test(f.path))).toBe(
    false,
  );
  const blob = manifest.find((f) => f.path === expected);
  expect(blob?.digest).toBe(await sha256(same));
  const file = await serve(id, 1, expected);
  expect(file.status).toBe(200);
  expect(await file.text()).toContain(same);
  expect(file.headers.get("content-security-policy")).toContain("sandbox");
  const index = await (await serve(id, 1, "design/index.html")).text();
  expect(index).toContain(`<a href="${expected.replace("design/", "")}"`);
});

it("carries a file forward across three versions on the same storage key", async () => {
  const { read, create, serve, setLayout } = await owned();
  const id = await create(htmlBundle(["<p>carried</p>"]));
  const moved = await setLayout(id, 1, (l) => {
    l[0].boards[0].position = { x: 10, y: 10 };
  });
  expect(moved.status, await moved.clone().text()).toBe(200);
  const renamed = await setLayout(id, 2, (l) => {
    l[0].boards[0].name = "Renamed";
  });
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  const path = designHtmlBlobPath(await sha256("<p>carried</p>"));
  const entries = await Promise.all(
    [1, 2, 3].map(async (v) =>
      (await manifestOf(id, v)).find((f) => f.path === path),
    ),
  );
  expect(entries[0]?.key).toBeTruthy();
  expect(entries[1]?.key).toBe(entries[0]?.key);
  expect(entries[2]?.key).toBe(entries[0]?.key);
  expect(entries[2]?.digest).toBe(entries[0]?.digest);
  expect((await serve(id, 3, path)).status).toBe(200);
  const head = await read(id);
  expect(head.native?.html?.value?.["artboards/b0.html"]).toMatchObject({
    file: path,
  });
});

it("undoes the deletion of an HTML board, and keeps the file while it is deleted", async () => {
  const { create, serve, setLayout, post, read } = await owned();
  const id = await create(htmlBundle(["<p>back</p>", "<p>stay</p>"]));
  const path = designHtmlBlobPath(await sha256("<p>back</p>"));
  const removed = await setLayout(id, 1, (l) => {
    l[0].boards = l[0].boards.slice(1);
  });
  expect(removed.status, await removed.clone().text()).toBe(200);
  expect(blobPaths(await manifestOf(id, 2)).map((f) => f.path)).toContain(path);
  const undone = await post(`${designPath(id)}/undo`, {
    requestId: req(),
    version: 2,
  });
  expect(undone.status, await undone.clone().text()).toBe(200);
  const head = await read(id);
  expect(head.native?.layout.value[0].boards).toHaveLength(2);
  expect((await serve(id, 3, path)).status).toBe(200);
});

it("restores an earlier version with its files on the same keys", async () => {
  const { create, post, setLayout, serve } = await owned();
  const id = await create(htmlBundle(["<p>restore</p>"]));
  const path = designHtmlBlobPath(await sha256("<p>restore</p>"));
  expect(
    (
      await setLayout(id, 1, (l) => {
        l[0].boards[0].position = { x: 5, y: 5 };
      })
    ).status,
  ).toBe(200);
  const restored = await post(R.restoreVersion(id, 1), undefined);
  expect(restored.status, await restored.clone().text()).toBe(201);
  const key = (await manifestOf(id, 1)).find((f) => f.path === path)?.key;
  expect((await manifestOf(id, 3)).find((f) => f.path === path)?.key).toBe(key);
  expect((await serve(id, 3, path)).status).toBe(200);
});

it("keeps a legacy inline Design readable, rendered, applicable and restorable", async () => {
  const { owner, post, read, serve } = await owned();
  const source = initialDesign("blank");
  if (!source.native) throw new Error("no native");
  source.native.layout.value = [
    { id: req(), name: "Page 1", boards: [board(0) as never] },
  ];
  source.native.html = {
    value: { "artboards/b0.html": "<p>inline</p>" },
    revision: req(),
  };
  const state = await nativeCreateState(
    both,
    requestCallerFor({
      kind: "user",
      user: {
        id: owner.userId,
        email: "x@x.com",
        name: null,
        lastSeenAt: null,
        role: "member",
      },
    }),
    null,
    { title: "Legacy", requestId: req() },
  );
  const { id } = await commitNativeVersion(both, state.authority, {
    source,
    inverse: "[]",
  });
  expect(renderDesign(source)["design/artboards/b0.html"]).toBe(
    "<p>inline</p>",
  );
  const v1 = await read(id);
  expect(v1.native?.html?.value?.["artboards/b0.html"]).toBe("<p>inline</p>");
  expect(
    await (await serve(id, 1, "design/artboards/b0.html")).text(),
  ).toContain("<p>inline</p>");
  for (const e of [both, on]) {
    const head = await read(id, undefined, e);
    const layout = structuredClone(head.native?.layout.value ?? []);
    layout[0].boards[0].position = { x: head.version, y: 1 };
    const applied = await post(
      designPath(id),
      {
        requestId: req(),
        baseVersion: head.version,
        changes: [
          {
            field: "layout",
            revision: head.native?.layout.revision ?? null,
            value: layout,
          },
        ],
      },
      e,
    );
    expect(applied.status, await applied.clone().text()).toBe(200);
  }
  const head = await read(id);
  expect(head.native?.html?.value?.["artboards/b0.html"]).toBe("<p>inline</p>");
  expect(
    (await serve(id, head.version, "design/artboards/b0.html")).status,
  ).toBe(200);
  const restored = await post(R.restoreVersion(id, 1), undefined);
  expect(restored.status, await restored.clone().text()).toBe(201);
  expect(
    await (await serve(id, 4, "design/artboards/b0.html")).text(),
  ).toContain("<p>inline</p>");
});

it("refuses an apply or restore when a referenced file is missing or does not match its hash", async () => {
  const { create, setLayout, post } = await owned();
  const id = await create(htmlBundle(["<p>tamper</p>"]));
  const path = designHtmlBlobPath(await sha256("<p>tamper</p>"));
  const original = await manifestOf(id, 1);
  const write = (version: number, manifest: Entry[]) =>
    env.DB.prepare(
      "update versions set manifest=? where artifact_id=? and version=?",
    )
      .bind(JSON.stringify(manifest), id, version)
      .run();
  await write(
    1,
    original.map((f) =>
      f.path === path ? { ...f, digest: "0".repeat(64) } : f,
    ),
  );
  const mismatch = await setLayout(id, 1, (l) => {
    l[0].boards[0].position = { x: 1, y: 1 };
  });
  expect(mismatch.status).toBe(400);
  expect(await mismatch.json()).toMatchObject({
    error: { details: { reason: "design_html_file_missing" } },
  });
  await write(
    1,
    original.filter((f) => f.path !== path),
  );
  const missing = await setLayout(id, 1, (l) => {
    l[0].boards[0].position = { x: 2, y: 2 };
  });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({
    error: { details: { reason: "design_html_file_missing" } },
  });
  const restore = await post(R.restoreVersion(id, 1), undefined);
  expect(restore.status).toBe(400);
  expect(await restore.json()).toMatchObject({
    error: { details: { reason: "design_html_file_missing" } },
  });
});

it("enforces the board and file caps end to end", async () => {
  const { post, create } = await owned();
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => `<p>board ${i}</p>`);
  await create(htmlBundle(many(48)));
  expect((await post(DESIGN_CREATE_PATH, htmlBundle(many(49)))).status).toBe(
    400,
  );
  await create(htmlBundle(many(48), 12));
  expect((await post(DESIGN_CREATE_PATH, htmlBundle(many(1), 13))).status).toBe(
    400,
  );
  await create(htmlBundle([`<p>${"x".repeat(128 * 1024 - 8)}</p>`]));
  const big = await post(
    DESIGN_CREATE_PATH,
    htmlBundle([`<p>${"x".repeat(128 * 1024)}</p>`]),
  );
  expect(big.status).toBe(400);
});

it("a copy of a Design serves the same files", async () => {
  const { owner, create, serve } = await owned();
  const id = await create(htmlBundle(["<p>copied</p>"]));
  const path = designHtmlBlobPath(await sha256("<p>copied</p>"));
  const copied = await api(
    app,
    R.copyArtifact(id),
    owner.cookie,
    { method: "POST", body: {} },
    both,
  );
  expect(copied.status, await copied.clone().text()).toBe(201);
  const { id: copyId } = (await copied.json()) as { id: string };
  expect((await serve(copyId, 1, path)).status).toBe(200);
});

it("the Design tool descriptions state the HTML caps", () => {
  const text = (name: string) =>
    TOOL_DEFS.find((t) => t.name === name)?.description ?? "";
  for (const name of ["design_create"]) {
    expect(text(name)).toContain("48 HTML Artboards");
    expect(text(name)).toContain("128 KiB");
    expect(text(name)).toContain("256 KiB");
  }
  expect(text("design_apply")).toContain("html.<slug>");
  expect(text("design_apply")).not.toContain("cannot be edited here");
  expect(text("design_inspect")).toContain("{file, bytes}");
});

const htmlEdits = async () => {
  const o = await owned();
  const write = async (
    id: string,
    version: number,
    changes: { slug: string; value: unknown; revision?: string | null }[],
    e: Env = both,
  ) => {
    const snap = await o.read(id, version);
    return o.post(
      designPath(id),
      {
        requestId: req(),
        baseVersion: version,
        changes: changes.map(({ slug, value, revision }) => ({
          field: `html.${slug}`,
          revision:
            revision === undefined
              ? (snap.native?.html?.revision ?? null)
              : revision,
          value,
        })),
      },
      e,
    );
  };
  const undo = (id: string, version: number) =>
    o.post(`${designPath(id)}/undo`, { requestId: req(), version });
  return { ...o, write, undo };
};
const refOf = async (
  read: (
    id: string,
    v?: number,
  ) => Promise<z.infer<typeof DesignSnapshotSchema>>,
  id: string,
  v: number,
  slug: string,
) => read(id, v).then((s) => s.native?.html?.value?.[`artboards/${slug}.html`]);

it("replaces one board's file, keeps the sibling blob and serves the new bytes", async () => {
  const { create, read, write, serve } = await htmlEdits();
  const id = await create(htmlBundle(["<p>one</p>", "<p>two</p>"]));
  const before = await refOf(read, id, 1, "b1");
  const res = await write(id, 1, [{ slug: "b0", value: "<p>changed</p>" }]);
  expect(res.status, await res.clone().text()).toBe(200);
  const path = designHtmlBlobPath(await sha256("<p>changed</p>"));
  expect(await refOf(read, id, 2, "b0")).toEqual({
    file: path,
    bytes: "<p>changed</p>".length,
  });
  expect(await refOf(read, id, 2, "b1")).toEqual(before);
  const manifest = await manifestOf(id, 2);
  expect(blobPaths(manifest).map((f) => f.path)).toContain(path);
  expect(await (await serve(id, 2, path)).text()).toContain("<p>changed</p>");
  const sibling = (before as { file: string }).file;
  expect((await serve(id, 2, sibling)).status).toBe(200);
});

it("stores one blob when two boards carry the identical body", async () => {
  const { create, write, read } = await htmlEdits();
  const id = await create(htmlBundle(["<p>a</p>", "<p>b</p>"]));
  const res = await write(id, 1, [
    { slug: "b0", value: "<p>same</p>" },
    { slug: "b1", value: "<p>same</p>" },
  ]);
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await refOf(read, id, 2, "b0")).toEqual(
    await refOf(read, id, 2, "b1"),
  );
  const path = designHtmlBlobPath(await sha256("<p>same</p>"));
  expect(
    blobPaths(await manifestOf(id, 2)).filter((f) => f.path === path),
  ).toHaveLength(1);
});

it("undoes a body replacement and serves the old blob again", async () => {
  const { create, write, undo, read, serve } = await htmlEdits();
  const id = await create(htmlBundle(["<p>old</p>"]));
  const old = await refOf(read, id, 1, "b0");
  expect(
    (await write(id, 1, [{ slug: "b0", value: "<p>new</p>" }])).status,
  ).toBe(200);
  const undone = await undo(id, 2);
  expect(undone.status, await undone.clone().text()).toBe(200);
  expect(await refOf(read, id, 3, "b0")).toEqual(old);
  expect(
    await (await serve(id, 3, (old as { file: string }).file)).text(),
  ).toContain("<p>old</p>");
});

it("edits two boards in one apply and undoes both", async () => {
  const { create, write, undo, read } = await htmlEdits();
  const id = await create(htmlBundle(["<p>a</p>", "<p>b</p>"]));
  const a = await refOf(read, id, 1, "b0");
  const b = await refOf(read, id, 1, "b1");
  const res = await write(id, 1, [
    { slug: "b0", value: "<p>A2</p>" },
    { slug: "b1", value: "<p>B2</p>" },
  ]);
  expect(res.status, await res.clone().text()).toBe(200);
  const undone = await undo(id, 2);
  expect(undone.status, await undone.clone().text()).toBe(200);
  expect(await refOf(read, id, 3, "b0")).toEqual(a);
  expect(await refOf(read, id, 3, "b1")).toEqual(b);
});

it("refuses a stale html revision with the html field named", async () => {
  const { create, write } = await htmlEdits();
  const id = await create(htmlBundle(["<p>a</p>"]));
  const res = await write(id, 1, [
    { slug: "b0", value: "<p>x</p>", revision: req() },
  ]);
  expect(res.status).toBe(409);
  const body = (await res.json()) as {
    error: { code: string; details: { fields: { field: string }[] } };
  };
  expect(body.error.code).toBe("version_conflict");
  expect(body.error.details.fields[0].field).toBe("html.b0");
});

it("refuses an oversize body and an oversize total, not a 500", async () => {
  const { create, write } = await htmlEdits();
  const id = await create(htmlBundle(["<p>a</p>", "<p>b</p>"]));
  const big = await write(id, 1, [
    { slug: "b0", value: "x".repeat(128 * 1024 + 1) },
  ]);
  expect(big.status).toBe(400);
  const multi = await write(id, 1, [
    { slug: "b0", value: "\u00e9".repeat(64 * 1024 + 1) },
  ]);
  expect(multi.status).toBe(413);
  expect(await multi.json()).toMatchObject({
    error: { details: { reason: "design_html_too_large" } },
  });
  const total = await write(id, 1, [
    { slug: "b0", value: `a${"x".repeat(128 * 1024 - 1)}` },
    { slug: "b1", value: `b${"y".repeat(128 * 1024 - 1)}` },
  ]);
  expect(total.status, await total.clone().text()).toBe(200);
  const id2 = await create(htmlBundle(["<p>a</p>", "<p>b</p>", "<p>c</p>"]));
  const s = await write(id2, 1, [
    { slug: "b0", value: `a${"x".repeat(100 * 1024)}` },
    { slug: "b1", value: `b${"y".repeat(100 * 1024)}` },
    { slug: "b2", value: `c${"z".repeat(100 * 1024)}` },
  ]);
  expect(s.status).toBe(413);
  expect(await s.json()).toMatchObject({
    error: { details: { reason: "design_html_too_large" } },
  });
});

it("refuses an unknown or deleted slug, an empty body and merge", async () => {
  const { create, write, setLayout, read, post } = await htmlEdits();
  const id = await create(htmlBundle(["<p>a</p>", "<p>b</p>"]));
  const unknown = await write(id, 1, [{ slug: "nope", value: "<p>x</p>" }]);
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({
    error: { details: { reason: "design_html_src_missing" } },
  });
  const empty = await write(id, 1, [{ slug: "b0", value: "" }]);
  expect(empty.status).toBe(400);
  const snap = await read(id, 1);
  const merged = await post(designPath(id), {
    requestId: req(),
    baseVersion: 1,
    changes: [
      {
        field: "html.b0",
        revision: snap.native?.html?.revision ?? null,
        value: "<p>x</p>",
        merge: true,
      },
    ],
  });
  expect(merged.status).toBe(400);
  const removed = await setLayout(id, 1, (l) => {
    l[0].boards = l[0].boards.slice(1);
  });
  expect(removed.status).toBe(200);
  const gone = await write(id, 2, [{ slug: "b0", value: "<p>x</p>" }]);
  expect(gone.status).toBe(400);
  expect(await gone.json()).toMatchObject({
    error: { details: { reason: "design_html_src_missing" } },
  });
});

it("applies a leaf patch and leaves every other byte alone", async () => {
  const { create, write, serve, read } = await htmlEdits();
  const source =
    '<div class="a" data-x="1">\n  <h1>Hello</h1>\n  <p>World</p>\n</div>\n';
  const id = await create(htmlBundle([source]));
  const res = await write(id, 1, [
    {
      slug: "b0",
      value: {
        patches: [
          {
            locator: { kind: "element_path", path: "h1" },
            beforeText: "Hello",
            afterText: "Bonjour",
          },
        ],
      },
    },
  ]);
  expect(res.status, await res.clone().text()).toBe(200);
  const ref = (await refOf(read, id, 2, "b0")) as { file: string };
  expect(await (await serve(id, 2, ref.file)).text()).toContain(
    source.replace("Hello", "Bonjour"),
  );
});

it("reports a patch beforeText mismatch as a conflict and a script patch as refused", async () => {
  const { create, write } = await htmlEdits();
  const id = await create(
    htmlBundle(['<h1>Hello</h1><script>var a = "x";</script>']),
  );
  const mismatch = await write(id, 1, [
    {
      slug: "b0",
      value: {
        patches: [
          {
            locator: { kind: "element_path", path: "h1" },
            beforeText: "Nope",
            afterText: "Z",
          },
        ],
      },
    },
  ]);
  expect(mismatch.status).toBe(409);
  expect(await mismatch.json()).toMatchObject({
    error: {
      code: "version_conflict",
      details: { reason: "design_html_patch_conflict" },
    },
  });
  const refused = await write(id, 1, [
    {
      slug: "b0",
      value: {
        patches: [
          {
            locator: { kind: "element_path", path: "script" },
            beforeText: 'var a = "x";',
            afterText: "evil()",
          },
        ],
      },
    },
  ]);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: { details: { reason: "design_html_patch_refused" } },
  });
});

it("replaces a legacy inline board and undo restores the string", async () => {
  const { owner, post, read, serve } = await owned();
  const source = initialDesign("blank");
  if (!source.native) throw new Error("no native");
  source.native.layout.value = [
    { id: req(), name: "Page 1", boards: [board(0) as never] },
  ];
  source.native.html = {
    value: { "artboards/b0.html": "<p>inline</p>" },
    revision: req(),
  };
  const state = await nativeCreateState(
    both,
    requestCallerFor({
      kind: "user",
      user: {
        id: owner.userId,
        email: "x@x.com",
        name: null,
        lastSeenAt: null,
        role: "member",
      },
    }),
    null,
    { title: "Legacy", requestId: req() },
  );
  const { id } = await commitNativeVersion(both, state.authority, {
    source,
    inverse: "[]",
  });
  const v1 = await read(id);
  const applied = await post(designPath(id), {
    requestId: req(),
    baseVersion: 1,
    changes: [
      {
        field: "html.b0",
        revision: v1.native?.html?.revision ?? null,
        value: "<p>replaced</p>",
      },
    ],
  });
  expect(applied.status, await applied.clone().text()).toBe(200);
  const path = designHtmlBlobPath(await sha256("<p>replaced</p>"));
  expect(
    (await read(id)).native?.html?.value?.["artboards/b0.html"],
  ).toMatchObject({ file: path });
  expect(await (await serve(id, 2, path)).text()).toContain("<p>replaced</p>");
  const undone = await post(`${designPath(id)}/undo`, {
    requestId: req(),
    version: 2,
  });
  expect(undone.status, await undone.clone().text()).toBe(200);
  expect((await read(id)).native?.html?.value?.["artboards/b0.html"]).toBe(
    "<p>inline</p>",
  );
});

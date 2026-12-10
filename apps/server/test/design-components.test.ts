import { env as baseEnv } from "cloudflare:workers";
import {
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  type DesignComponentOp,
  DesignSnapshotSchema,
  designBoardPath,
  designElementField,
  designPath,
  projectDesignComponents,
  R,
  UploadCreatedSchema,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { api as baseApi, errOf, login } from "./helpers.js";
import { connect as baseConnect, textOf, tool } from "./mcp-helpers.js";

const env = { ...baseEnv, FLAG_OVERRIDES: "design.enabled=true" } as Env;
const api: typeof baseApi = (a, path, auth, init = {}, e = env) =>
  baseApi(a, path, auth, init, e);
const connect: typeof baseConnect = (token, opts = {}) =>
  baseConnect(token, { env, ...opts });
const app = createApp();
const uuid = () => crypto.randomUUID();

async function portal() {
  const owner = await login(`portal-${uuid()}@example.com`);
  const [
    desktop,
    mobile,
    group,
    root,
    copy,
    cta,
    definitionId,
    main,
    text,
    action,
  ] = Array.from({ length: 10 }, uuid);
  const post = (path: string, body: unknown) =>
    api(app, path, owner.cookie, { method: "POST", body });
  const creation = await post(DESIGN_CREATE_PATH, {
    requestId: uuid(),
    title: "Portal cards",
    styles: {
      card: { widthMode: "fill", height: 160, radius: 12, fill: "#efeaff" },
    },
    pages: [
      {
        id: uuid(),
        name: "Services",
        boards: [
          {
            id: desktop,
            device: "desktop",
            name: "Desktop",
            elements: [
              { id: group, kind: "container" },
              {
                id: root,
                kind: "container",
                parentId: group,
                appearance: { style: "card" },
              },
              {
                id: copy,
                kind: "heading",
                parentId: root,
                label: "Service queue",
              },
              {
                id: cta,
                kind: "button",
                parentId: root,
                label: "Review mobile",
                targetBoardId: mobile,
              },
            ],
          },
        ],
      },
      {
        id: uuid(),
        name: "Phone",
        boards: [
          { id: mobile, device: "mobile", name: "Mobile", elements: [] },
        ],
      },
    ],
  });
  expect(creation.status, await creation.clone().text()).toBe(201);
  const { id } = DesignCommitSchema.parse(await creation.json());
  const path = designPath(id);
  const inspect = async (version?: number) => {
    const snapshot = DesignSnapshotSchema.parse(
      await (
        await api(
          app,
          version === undefined ? path : `${path}?version=${version}`,
          owner.cookie,
        )
      ).json(),
    );
    if (!snapshot.native)
      throw new Error("Portal Design requires native source");
    return { ...snapshot, native: snapshot.native };
  };
  type Snapshot = Awaited<ReturnType<typeof inspect>>;
  const payload = <Op extends DesignComponentOp>(
    base: Snapshot,
    componentOp: Op,
    requestId = uuid(),
  ) => ({ requestId, baseVersion: base.version, componentOp });
  const revisions = ({ native }: Snapshot) => ({
    layoutRevision: native.layout.revision,
    componentsRevision: native.components?.revision ?? null,
  });
  const promote = (base: Snapshot) =>
    payload(base, {
      kind: "createFromSelection",
      ...revisions(base),
      boardId: desktop,
      rootLayerId: root,
      definitionId,
      name: "Portal card",
      nodeIdsByLayerId: { [root]: main, [copy]: text, [cta]: action },
    });
  const saved = async (response: Response) => {
    expect(response.status, await response.clone().text()).toBe(200);
    return DesignCommitSchema.parse(await response.json());
  };
  return {
    owner,
    id,
    path,
    inspect,
    payload,
    promote,
    revisions,
    saved,
    post,
    desktop,
    mobile,
    root,
    copy,
    cta,
    definitionId,
    main,
    text,
    action,
    group,
  };
}

it("promotes and projects three Portal cards with versioned MCP, comments and HTML parity", async () => {
  const f = await portal();
  const initial = await f.inspect();
  const promote = f.promote(initial);
  const [first, retry] = await Promise.all([
    f.post(f.path, promote),
    f.post(f.path, promote),
  ]);
  const promoted = await f.saved(first);
  expect(await f.saved(retry)).toEqual(promoted);
  expect(promoted.version).toBe(2);
  const linked = await f.inspect();
  expect(linked.native.layout.value[0].boards[0].elements).toEqual([
    { id: f.group, kind: "container" },
    { id: f.root, kind: "instance", parentId: f.group },
  ]);
  expect(linked.native.elements[f.copy].value).toBeNull();

  const pat = await createPat(env, f.owner.userId, "Components");
  const client = await connect(pat.token);
  try {
    const listed = await client.listTools();
    expect(
      JSON.stringify(
        listed.tools.find(({ name }) => name === "design_apply")?.inputSchema,
      ),
    ).toContain("setInstanceGeometry");
    const [phoneRoot, phoneText, phoneAction, freeRoot, freeText, freeAction] =
      Array.from({ length: 6 }, uuid);
    const phone = f.payload(linked, {
      kind: "insertInstance",
      ...f.revisions(linked),
      boardId: f.mobile,
      definitionId: f.definitionId,
      rootSize: { width: { mode: "fixed", px: 260 } },
      layerIds: {
        [f.main]: phoneRoot,
        [f.text]: phoneText,
        [f.action]: phoneAction,
      },
    });
    const phoneResult = await tool(client, "design_apply", {
      id: f.id,
      ...phone,
    });
    expect(phoneResult.isError, textOf(phoneResult)).toBeFalsy();
    const withPhone = await f.inspect();
    await f.saved(
      await f.post(
        f.path,
        f.payload(withPhone, {
          kind: "insertInstance",
          ...f.revisions(withPhone),
          boardId: f.desktop,
          definitionId: f.definitionId,
          placement: { mode: "free", x: 18, y: 210 },
          rootSize: {
            width: { mode: "fixed", px: 320 },
            height: { mode: "hug" },
          },
          layerIds: {
            [f.main]: freeRoot,
            [f.text]: freeText,
            [f.action]: freeAction,
          },
        }),
      ),
    );
    const all = await f.inspect();
    const changed = await tool(client, "design_apply", {
      id: f.id,
      ...f.payload(all, {
        kind: "setOverride",
        instanceId: phoneRoot,
        nodeId: f.text,
        componentsRevision: all.native.components?.revision ?? null,
        values: { label: "Mobile queue", appearance: { color: "#123456" } },
      }),
    });
    expect(changed.isError, textOf(changed)).toBeFalsy();
    const overridden = await f.inspect();
    const definition =
      overridden.native.components?.value?.definitions[f.definitionId];
    if (!definition) throw new Error("Missing Portal Main");
    const update = await f.saved(
      await f.post(
        f.path,
        f.payload(overridden, {
          kind: "updateDefinition",
          definitionId: f.definitionId,
          componentsRevision: overridden.native.components?.revision ?? null,
          name: definition.name,
          nodes: definition.nodes.map((node) =>
            node.id === f.main
              ? {
                  ...node,
                  appearance: {
                    ...node.appearance,
                    padding: 18,
                    fill: "#d0ffde",
                  },
                }
              : node,
          ),
          addedLayerIdsByInstance: {},
        }),
      ),
    );
    const updated = await f.inspect(update.version);
    const project = projectDesignComponents(updated.native);
    expect(project.layer(f.root)?.appearance).toMatchObject({
      widthMode: "fill",
      padding: 18,
      fill: "#d0ffde",
    });
    expect(project.layer(phoneRoot)?.appearance).toMatchObject({
      widthMode: "fixed",
      width: 260,
      padding: 18,
    });
    expect(project.layer(freeRoot)?.appearance).toMatchObject({
      widthMode: "fixed",
      width: 320,
      heightMode: "hug",
      padding: 18,
    });
    expect(project.layer(phoneText)).toMatchObject({
      label: "Mobile queue",
      appearance: { color: "#123456" },
      lineage: {
        definitionId: f.definitionId,
        definitionNodeId: f.text,
        instanceId: phoneRoot,
      },
    });

    const comment = await f.post(R.comments(f.id), {
      version: update.version,
      body: "Check the mobile heading",
      anchor: {
        kind: "text",
        exact: "Mobile queue",
        prefix: "",
        suffix: "",
        elementId: phoneText,
      },
    });
    expect(comment.status, await comment.clone().text()).toBe(201);
    const scope = await tool(client, "design_inspect", {
      id: f.id,
      boardId: f.mobile,
      version: update.version,
      includeComments: true,
    });
    expect(scope.isError, textOf(scope)).toBeFalsy();
    expect(scope.structuredContent).toMatchObject({
      resolvedElements: project
        .board(f.mobile)
        .map(({ layer, label, appearance, lineage }) => ({
          ...layer,
          label,
          ...(appearance && { appearance }),
          ...(lineage && { provenance: lineage }),
        })),
      elements: { [phoneRoot]: { value: null } },
      comments: [
        {
          anchor: { kind: "text", elementId: phoneText, exact: "Mobile queue" },
        },
      ],
    });
    const html = async (board: string, version: number) =>
      (
        await api(
          app,
          R.versionFile(f.id, version, designBoardPath(board)),
          f.owner.cookie,
        )
      ).text();
    expect(await html(f.mobile, update.version)).toContain(
      `data-design-element="${phoneText}"`,
    );
    expect(await html(f.mobile, update.version)).toContain("Mobile queue");
    expect(await html(f.desktop, update.version)).toContain(
      `data-design-element="${freeRoot}"`,
    );
    expect(await html(f.mobile, all.version)).not.toContain("Mobile queue");
    expect(await html(f.desktop, 1)).toContain(
      `data-design-element="${f.copy}"`,
    );

    const ordinaryPatch = {
      field: designElementField(f.copy),
      revision: updated.native.elements[f.copy].revision,
      value: "Raw mutation",
    };
    expect(
      (
        await f.post(f.path, {
          requestId: uuid(),
          baseVersion: updated.version,
          changes: [ordinaryPatch],
        })
      ).status,
    ).toBe(400);
    const invalid = await tool(client, "design_apply", {
      id: f.id,
      ...phone,
      changes: [ordinaryPatch],
    });
    expect(invalid.isError).toBeTruthy();
    expect((await f.inspect()).version).toBe(updated.version);
  } finally {
    await client.close();
  }
});

it("guards linked sizing, preserves detach identity and verifies the restore ledger", async () => {
  const f = await portal();
  const initial = await f.inspect();
  await f.saved(await f.post(f.path, f.promote(initial)));
  const linked = await f.inspect();
  const place = f.payload(linked, {
    kind: "setInstanceGeometry",
    ...f.revisions(linked),
    instanceId: f.root,
    placement: { mode: "free", x: -18, y: 8 },
    rootSize: { width: { mode: "fixed", px: 240 } },
  });
  await f.saved(await f.post(f.path, place));
  const placed = await f.inspect();
  const resize = await f.saved(
    await f.post(
      f.path,
      f.payload(placed, {
        kind: "setInstanceGeometry",
        ...f.revisions(placed),
        instanceId: f.root,
        rootSize: { height: { mode: "fixed", px: 145 } },
      }),
    ),
  );
  const sized = await f.inspect();
  expect(sized.native.layout.value).toEqual(placed.native.layout.value);
  expect(sized.native.layout.revision).not.toBe(placed.native.layout.revision);
  const staleUndo = await f.post(`${f.path}/undo`, {
    requestId: uuid(),
    version: placed.version,
  });
  expect((await errOf(staleUndo)).code).toBe("version_conflict");

  const reset = await f.post(
    f.path,
    f.payload(sized, {
      kind: "setInstanceGeometry",
      ...f.revisions(sized),
      instanceId: f.root,
      rootSize: { width: null },
    }),
  );
  expect(reset.status).toBe(400);
  expect(await reset.json()).toMatchObject({
    error: { details: { reason: "design_free_fill" } },
  });
  const noChange = f.payload(sized, {
    kind: "setInstanceGeometry",
    ...f.revisions(sized),
    instanceId: f.root,
    rootSize: { height: { mode: "fixed", px: 145 } },
  });
  const rejected = await f.post(f.path, noChange);
  expect(rejected.status).toBe(400);
  const rejection = await errOf(rejected);
  expect(rejection).toMatchObject({ details: { reason: "design_no_changes" } });
  expect((await f.inspect()).version).toBe(resize.version);
  const unrelated = await f.saved(
    await f.post(f.path, {
      requestId: uuid(),
      baseVersion: sized.version,
      changes: [
        {
          field: "token.spacing",
          revision: sized.fields["token.spacing"].revision,
          value: 24,
        },
      ],
    }),
  );
  const retried = await f.post(f.path, noChange);
  expect(retried.status).toBe(400);
  expect(await errOf(retried)).toEqual(rejection);
  expect((await f.inspect()).version).toBe(unrelated.version);

  const detach = await f.saved(
    await f.post(
      f.path,
      f.payload(sized, {
        kind: "detachInstances",
        ...f.revisions(sized),
        instanceIds: [f.root],
      }),
    ),
  );
  const detached = await f.inspect();
  expect(detached.native.elements[f.copy].value).toBe("Service queue");
  const projected = projectDesignComponents(sized.native).board(f.desktop);
  const ordinary = projectDesignComponents(detached.native).board(f.desktop);
  expect(ordinary).toEqual(projected.map(({ lineage: _, ...node }) => node));
  await f.saved(
    await f.post(`${f.path}/undo`, {
      requestId: uuid(),
      version: detach.version,
    }),
  );
  const relinked = await f.inspect();
  expect(
    projectDesignComponents(relinked.native).layer(f.copy)?.lineage?.instanceId,
  ).toBe(f.root);

  const restored = await f.post(R.restoreVersion(f.id, 1), {});
  expect(restored.status, await restored.clone().text()).toBe(201);
  const legacy = await f.inspect();
  expect(legacy.native.components).toBeUndefined();
  expect(legacy.native.elements[f.main].value).toBeNull();
  const reused = await f.post(f.path, f.promote(legacy));
  expect(reused.status).toBe(400);
  expect((await f.inspect()).version).toBe(legacy.version);
});

it("retains uploaded images in unused definitions across deletion, Undo and restore", async () => {
  const f = await portal();
  await f.saved(await f.post(f.path, f.promote(await f.inspect())));
  const linked = await f.inspect();
  const [unused, root, heading, button, image] = Array.from(
    { length: 5 },
    uuid,
  );
  await f.saved(
    await f.post(
      f.path,
      f.payload(linked, {
        kind: "duplicateDefinition",
        componentsRevision: linked.native.components?.revision ?? null,
        definitionId: f.definitionId,
        newDefinitionId: unused,
        name: "Unused card",
        nodeIdsByNodeId: {
          [f.main]: root,
          [f.text]: heading,
          [f.action]: button,
        },
      }),
    ),
  );
  const copy = await f.inspect();
  const original = copy.native.components?.value?.definitions[unused];
  if (!original) throw new Error("Missing copied definition");
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==",
    ),
    (char) => char.charCodeAt(0),
  );
  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const path = `design/assets/${sha256}.png`;
  const upload = await f.post(R.uploads, {
    artifactId: f.id,
    path,
    size: bytes.length,
    sha256,
  });
  expect(upload.status, await upload.clone().text()).toBe(201);
  const { uploadId, url } = UploadCreatedSchema.parse(await upload.json());
  const put = await app.fetch(
    new Request(url, {
      method: "PUT",
      body: bytes,
      headers: { "content-length": String(bytes.length) },
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(put.status).toBe(204);
  const update = f.payload(copy, {
    kind: "updateDefinition",
    componentsRevision: copy.native.components?.revision ?? null,
    definitionId: unused,
    name: original.name,
    nodes: [
      ...original.nodes,
      {
        id: image,
        parentId: root,
        kind: "image",
        label: "Logo",
        appearance: { image: path },
      },
    ],
    addedLayerIdsByInstance: {},
  });
  expect((await f.post(f.path, update)).status).toBe(400);
  expect(await f.inspect()).toEqual(copy);
  const attached = await f.saved(
    await f.post(f.path, { ...update, uploads: { [path]: uploadId } }),
  );
  const current = await f.inspect();
  const file = (version: number) =>
    api(app, R.versionFile(f.id, version, path), f.owner.cookie);
  expect(
    new Uint8Array(await (await file(attached.version)).arrayBuffer()),
  ).toEqual(bytes);
  const deleted = await f.saved(
    await f.post(
      f.path,
      f.payload(current, {
        kind: "deleteDefinition",
        definitionId: unused,
        componentsRevision: current.native.components?.revision ?? null,
      }),
    ),
  );
  expect((await file(deleted.version)).status).toBe(404);
  const undo = await f.saved(
    await f.post(`${f.path}/undo`, {
      requestId: uuid(),
      version: deleted.version,
    }),
  );
  expect(
    new Uint8Array(await (await file(undo.version)).arrayBuffer()),
  ).toEqual(bytes);
  const restored = await f.post(R.restoreVersion(f.id, attached.version), {});
  expect(restored.status, await restored.clone().text()).toBe(201);
  expect(
    new Uint8Array(
      await (await file((await f.inspect()).version)).arrayBuffer(),
    ),
  ).toEqual(bytes);
});

it("commits and undoes a near-capacity promotion receipt in D1", async () => {
  const f = await portal();
  const native = (await f.inspect()).native;
  const board = native.layout.value[0].boards[0];
  const extra = Array.from({ length: 92 }, () => ({
    id: uuid(),
    kind: "text" as const,
    parentId: f.root,
  }));
  board.elements.push(...extra);
  const prepared = await f.saved(
    await f.post(f.path, {
      requestId: uuid(),
      baseVersion: 1,
      changes: [
        {
          field: "layout",
          revision: native.layout.revision,
          value: native.layout.value,
        },
        ...extra.flatMap(({ id }) => [
          {
            field: designElementField(id),
            revision: null,
            value: "x".repeat(160),
          },
          {
            field: `appearance.${id}`,
            revision: null,
            value: { fontSize: 16, color: "#abcdef" },
          },
        ]),
      ],
    }),
  );
  const base = await f.inspect(prepared.version);
  const input = f.promote(base);
  Object.assign(
    input.componentOp.nodeIdsByLayerId,
    Object.fromEntries(extra.map(({ id }) => [id, uuid()])),
  );
  const promoted = await f.saved(await f.post(f.path, input));
  const row = await env.DB.prepare(
    "select inverse from design_requests where artifact_id = ? and version = ?",
  )
    .bind(f.id, promoted.version)
    .first<{ inverse: string }>();
  expect(JSON.parse(row?.inverse ?? "null")).toMatchObject({
    schemaVersion: 1,
  });
  expect(row?.inverse?.length ?? 0).toBeGreaterThan(25_000);
  const snapshot = await f.inspect();
  expect(
    projectDesignComponents(snapshot.native).board(f.desktop),
  ).toHaveLength(96);
  const undone = await f.saved(
    await f.post(`${f.path}/undo`, {
      requestId: uuid(),
      version: promoted.version,
    }),
  );
  const restored = await f.inspect(undone.version);
  expect(restored.native.components?.value).toBeNull();
  expect(
    projectDesignComponents(restored.native).board(f.desktop),
  ).toHaveLength(96);
  expect(Object.keys(restored.native.elements)).toHaveLength(192);
});

it("restores an old board whose ID is retained as a later component tombstone", async () => {
  const f = await portal();
  const base = await f.inspect();
  const removeMobile = async (snapshot: typeof base) => {
    const layout = structuredClone(snapshot.native.layout.value);
    layout[1].boards = [];
    const button = layout[0].boards[0].elements.find(({ id }) => id === f.cta);
    if (button?.kind !== "button") throw new Error("Missing desktop button");
    delete button.targetBoardId;
    await f.saved(
      await f.post(f.path, {
        requestId: uuid(),
        baseVersion: snapshot.version,
        changes: [
          {
            field: "layout",
            revision: snapshot.native.layout.revision,
            value: layout,
          },
        ],
      }),
    );
  };
  await removeMobile(base);
  const ordinary = await f.inspect();
  const promote = f.promote(ordinary);
  promote.componentOp.nodeIdsByLayerId[f.copy] = f.mobile;
  await f.saved(await f.post(f.path, promote));
  const restored = await f.post(R.restoreVersion(f.id, 1), {});
  expect(restored.status, await restored.clone().text()).toBe(201);
  const after = await f.inspect();
  expect(after.native.layout.value[1].boards[0].id).toBe(f.mobile);
  expect(after.native.elements[f.mobile]?.value).toBeNull();
  expect(after.native.components).toBeUndefined();
  await removeMobile(after);
  const retired = await f.inspect();
  const reuse = f.promote(retired);
  reuse.componentOp.definitionId = uuid();
  reuse.componentOp.nodeIdsByLayerId = {
    [f.root]: uuid(),
    [f.copy]: f.mobile,
    [f.cta]: uuid(),
  };
  const refused = await f.post(f.path, reuse);
  expect(refused.status).toBe(400);
  expect(await errOf(refused)).toMatchObject({ details: { target: f.mobile } });
  expect((await f.inspect()).version).toBe(retired.version);
});

it("guards measured sibling labels and groups linked and ordinary roots in one receipt", async () => {
  const f = await portal();
  await f.saved(await f.post(f.path, f.promote(await f.inspect())));
  const head = await f.inspect();
  const label = uuid();
  const value = structuredClone(head.native.layout.value);
  value[0].boards[0].elements.push({
    id: label,
    kind: "text",
    parentId: f.group,
  });
  await f.saved(
    await f.post(f.path, {
      baseVersion: head.version,
      requestId: uuid(),
      changes: [
        { field: "layout", revision: head.native.layout.revision, value },
        {
          field: designElementField(label),
          revision: null,
          value: "Neighbour",
        },
      ],
    }),
  );
  const preview = await f.inspect();
  const wrapper = uuid();
  const command = (base: typeof preview) =>
    f.payload(base, {
      kind: "editMeasuredGeometry",
      ...f.revisions(base),
      boardId: f.desktop,
      edit: {
        kind: "group",
        rootIds: [f.root, label],
        wrapper: {
          id: wrapper,
          label: "Editable group",
          appearance: { padding: 0 },
        },
        patches: { [f.root]: { width: 110 }, [label]: {} },
      },
    });
  const rename = async (base: typeof preview, value: string) =>
    f.saved(
      await f.post(f.path, {
        baseVersion: base.version,
        requestId: uuid(),
        changes: [
          {
            field: designElementField(label),
            revision: base.native.elements[label].revision,
            value,
          },
        ],
      }),
    );
  const stale = command(preview);
  await rename(preview, "Measured changed");
  const current = await f.inspect();
  expect((await f.post(f.path, stale)).status).toBe(409);
  expect((await f.inspect()).version).toBe(current.version);
  const request = command(current);
  const result = await f.saved(await f.post(f.path, request));
  expect(await f.saved(await f.post(f.path, request))).toEqual(result);
  const grouped = await f.inspect();
  expect(grouped.native.layout.value[0].boards[0].elements).toEqual([
    { id: f.group, kind: "container" },
    { id: wrapper, kind: "container", parentId: f.group },
    { id: f.root, kind: "instance", parentId: wrapper },
    { id: label, kind: "text", parentId: wrapper },
  ]);
  expect(grouped.native.components?.value?.instances[f.root]).toMatchObject({
    ...current.native.components?.value?.instances[f.root],
    rootSize: { width: { mode: "fixed", px: 110 } },
  });
  expect(grouped.native.appearance?.[f.root]).toEqual(
    current.native.appearance?.[f.root],
  );
  await f.saved(
    await f.post(f.path, {
      baseVersion: grouped.version,
      requestId: uuid(),
      changes: [
        {
          field: designElementField(f.group),
          revision: grouped.native.elements[f.group].revision,
          value: "Later independent label",
        },
      ],
    }),
  );
  await f.saved(
    await f.post(`${f.path}/undo`, {
      version: result.version,
      requestId: uuid(),
    }),
  );
  const undone = await f.inspect();
  expect(undone.native.layout.value).toEqual(current.native.layout.value);
  expect(undone.native.elements[f.group].value).toBe("Later independent label");
  expect(undone.native.elements[wrapper].value).toBeNull();
  expect(undone.native.components?.value).toEqual(
    current.native.components?.value,
  );
});

it("protects a changed intrinsic label needed by measured Undo", async () => {
  const f = await portal();
  const base = await f.inspect();
  const grouped = await f.saved(
    await f.post(
      f.path,
      f.payload(base, {
        kind: "editMeasuredGeometry",
        ...f.revisions(base),
        boardId: f.desktop,
        edit: {
          kind: "group",
          rootIds: [f.copy],
          wrapper: {
            id: uuid(),
            label: "Group",
            placement: { mode: "free", x: 0, y: 0 },
            appearance: {},
          },
          patches: {
            [f.copy]: { placement: { mode: "free", x: 0, y: 0 }, width: 160 },
          },
        },
      }),
    ),
  );
  const head = await f.inspect();
  const changed = await f.saved(
    await f.post(f.path, {
      baseVersion: head.version,
      requestId: uuid(),
      changes: [
        {
          field: designElementField(f.copy),
          revision: head.native.elements[f.copy].revision,
          value: "A substantially longer intrinsic title",
        },
      ],
    }),
  );
  expect(
    (
      await f.post(`${f.path}/undo`, {
        version: grouped.version,
        requestId: uuid(),
      })
    ).status,
  ).toBe(409);
  expect((await f.inspect()).version).toBe(changed.version);
});

it("guards measured size without advancing the unchanged layout", async () => {
  const f = await portal();
  const base = await f.inspect();
  await f.saved(
    await f.post(
      f.path,
      f.payload(base, {
        kind: "editMeasuredGeometry",
        ...f.revisions(base),
        boardId: f.desktop,
        edit: {
          kind: "align",
          axis: "x",
          edge: "start",
          rootIds: [f.copy],
          patches: { [f.copy]: { width: 180 } },
        },
      }),
    ),
  );
  expect((await f.inspect()).native.layout).toEqual(base.native.layout);
});

it("accepts exactly 96 active layers and reports active and history limits", async () => {
  const f = await portal();
  const replace = async (count: number) => {
    const head = await f.inspect();
    const layout = structuredClone(head.native.layout.value);
    const board = layout[0].boards[0];
    const oldIds = board.elements.map(({ id }) => id);
    board.elements = Array.from({ length: count }, () => ({
      id: uuid(),
      kind: "text",
    }));
    await f.saved(
      await f.post(f.path, {
        baseVersion: head.version,
        requestId: uuid(),
        changes: [
          {
            field: "layout",
            revision: head.native.layout.revision,
            value: layout,
          },
          ...oldIds.flatMap((id) => [
            {
              field: designElementField(id),
              revision: head.native.elements[id].revision,
              value: null,
            },
            ...(head.native.appearance?.[id]?.value
              ? [
                  {
                    field: `appearance.${id}`,
                    revision: head.native.appearance[id].revision,
                    value: null,
                  },
                ]
              : []),
          ]),
          ...board.elements.map(({ id }) => ({
            field: designElementField(id),
            revision: null,
            value: "Layer",
          })),
        ],
      }),
    );
  };
  const group = async () => {
    const base = await f.inspect();
    const root = base.native.layout.value[0].boards[0].elements.find(
      ({ kind }) => kind === "text",
    )?.id;
    if (!root) throw new Error("Missing group member");
    return f.post(
      f.path,
      f.payload(base, {
        kind: "editMeasuredGeometry",
        ...f.revisions(base),
        boardId: f.desktop,
        edit: {
          kind: "group",
          rootIds: [root],
          wrapper: { id: uuid(), label: "Group", appearance: {} },
          patches: { [root]: {} },
        },
      }),
    );
  };
  await replace(95);
  await f.saved(await group());
  const active = await group();
  expect(active.status).toBe(400);
  expect(await errOf(active)).toMatchObject({
    details: { active: 97, limit: 96, target: f.desktop },
  });
  await replace(0);
  await replace(96);
  await replace(60); // Initial 4 + 95 + wrapper + 96 + 60 = 256 historical IDs.
  const before = await f.inspect();
  const exhausted = await group();
  expect(exhausted.status).toBe(400);
  expect((await f.inspect()).version).toBe(before.version);
});

it("resets content independently and checks duplicate, removal and detach dependencies", async () => {
  const f = await portal();
  await f.saved(await f.post(f.path, f.promote(await f.inspect())));
  const linked = await f.inspect();
  const apply = async (base: typeof linked, op: DesignComponentOp) => {
    const saved = await f.saved(await f.post(f.path, f.payload(base, op)));
    return f.inspect(saved.version);
  };
  const sized = await apply(linked, {
    kind: "setInstanceGeometry",
    ...f.revisions(linked),
    instanceId: f.root,
    rootSize: { width: { mode: "fixed", px: 290 } },
  });
  const changed = await apply(sized, {
    kind: "setOverride",
    componentsRevision: sized.native.components?.revision ?? null,
    instanceId: f.root,
    nodeId: f.main,
    values: { label: "Billing card", appearance: { radius: 0 } },
  });
  const adjusted = projectDesignComponents(changed.native).layer(f.root);
  expect(adjusted).toMatchObject({
    label: "Billing card",
    appearance: { width: 290, radius: 0 },
  });
  const reset = await apply(changed, {
    kind: "resetOverrides",
    componentsRevision: changed.native.components?.revision ?? null,
    instanceId: f.root,
    scope: { kind: "member", nodeId: f.main, keys: ["radius"] },
  });
  expect(projectDesignComponents(reset.native).layer(f.root)).toMatchObject({
    label: "Billing card",
    appearance: { width: 290, radius: 12 },
  });
  const [copy, child, button] = Array.from({ length: 3 }, uuid);
  const duplicate = await apply(reset, {
    kind: "duplicateInstance",
    ...f.revisions(reset),
    instanceId: f.root,
    boardId: f.desktop,
    parentId: f.group,
    layerIds: {
      [f.main]: copy,
      [f.text]: child,
      [f.action]: button,
    },
  });
  const expanded = projectDesignComponents(duplicate.native);
  expect(expanded.layer(copy)).toMatchObject({
    layer: { parentId: f.group },
    label: "Billing card",
    appearance: { width: 290 },
  });
  expect(expanded.layer(child)?.lineage?.instanceId).toBe(copy);
  const inUse = await f.post(
    f.path,
    f.payload(duplicate, {
      kind: "deleteDefinition",
      definitionId: f.definitionId,
      componentsRevision: duplicate.native.components?.revision ?? null,
    }),
  );
  expect(inUse.status).toBe(400);
  expect(await errOf(inUse)).toMatchObject({ details: { instanceCount: 2 } });

  const detached = await apply(duplicate, {
    kind: "detachInstances",
    ...f.revisions(duplicate),
    instanceIds: [copy],
  });
  const priorStyles = detached.native.styles;
  if (!priorStyles?.value) throw new Error("Missing card style");
  await f.saved(
    await f.post(f.path, {
      requestId: uuid(),
      baseVersion: detached.version,
      changes: [
        {
          field: "styles",
          revision: priorStyles.revision,
          value: {
            ...priorStyles.value,
            card: { ...priorStyles.value.card, radius: 18 },
          },
        },
      ],
    }),
  );
  const blockedUndo = await f.post(`${f.path}/undo`, {
    requestId: uuid(),
    version: detached.version,
  });
  expect(await errOf(blockedUndo)).toMatchObject({
    code: "version_conflict",
    details: { fields: [expect.objectContaining({ field: "styles" })] },
  });
  const head = await f.inspect();
  const projected = projectDesignComponents(head.native);
  expect(projected.layer(copy)?.appearance?.radius).toBe(12);
  expect(projected.layer(f.root)?.appearance?.radius).toBe(18);
  const removed = await apply(head, {
    kind: "removeInstances",
    ...f.revisions(head),
    instanceIds: [f.root],
    enclosure: { layerIds: [f.group] },
  });
  expect(projectDesignComponents(removed.native).board(f.desktop)).toEqual([]);
  expect(removed.native.elements[child]?.value).toBeNull();
  const deleted = await apply(removed, {
    kind: "deleteDefinition",
    definitionId: f.definitionId,
    componentsRevision: removed.native.components?.revision ?? null,
  });
  expect(deleted.native.components?.value?.definitions).toEqual({});
  expect(deleted.native.elements[f.main]?.value).toBeNull();
});

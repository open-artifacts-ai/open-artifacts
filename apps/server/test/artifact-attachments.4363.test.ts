// #4363 Slice 1: document attachments behind the `artifacts.attachments`
// runtime flag. Flag off: every attachment route 404s, attachTo and the MCP
// attach tools are refused, no attachment fields are returned and no read is
// inherited. Flag on: an upload with attachTo becomes an attachment-only page
// (out of the Library, folders and search unless asked for, promotable in one
// PATCH), readers of a live parent read it read-only (one hop; detach, trash,
// archive or promote end it), a Library page attached anywhere never gains a
// reader, and backlinks name only parents the caller can read.
import { env } from "cloudflare:workers";
import {
  type ArtifactSummary,
  type AttachmentItem,
  type AttachmentList,
  type GetArtifactResult,
  newId,
  type Page,
  R,
  type UploadCreated,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { insertFolder } from "./folder-fixtures.js";
import { api, errOf, login } from "./helpers.js";
import {
  close,
  connect,
  type ToolResult,
  textOf,
  tool,
} from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const E = (flags: string): Env =>
  ({
    ...(env as object),
    FEATURES: undefined,
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: flags,
  }) as unknown as Env;
const ON = E("folders.enabled=true,artifacts.attachments=true");
const OFF = E("folders.enabled=true");

type Who = { cookie: string; userId: string; email: string };
const person = async (name: string): Promise<Who> => {
  const email = `att-${name}-${tag}@x.com`;
  return { ...(await login(email, "member")), email };
};

const call = (
  who: string | null,
  path: string,
  init: { method?: string; body?: unknown } = {},
  e: Env = ON,
) => api(app, path, who, init, e);

async function page(
  who: Who,
  title: string,
  opts: { visibility?: string; folderId?: string } = {},
): Promise<string> {
  const r = await call(who.cookie, R.artifacts, {
    method: "POST",
    body: {
      title,
      format: "markdown",
      content: `# ${title}`,
      visibility: opts.visibility ?? "private",
      ...(opts.folderId ? { folderId: opts.folderId } : {}),
    },
  });
  expect(r.status, await r.clone().text()).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

async function share(owner: Who, id: string, to: Who, role = "viewer") {
  const r = await call(owner.cookie, R.shares(id), {
    method: "PUT",
    body: { email: to.email, role },
  });
  expect(r.status, await r.clone().text()).toBe(200);
}

/** Reserve with attachTo, then publish into the reservation: the attachment's id. */
async function upload(
  who: Who,
  parentId: string,
  title: string,
  label?: string,
  e: Env = ON,
): Promise<string> {
  const r = await call(
    who.cookie,
    R.uploads,
    {
      method: "POST",
      body: {
        path: "doc.md",
        attachTo: parentId,
        ...(label ? { label } : {}),
      },
    },
    e,
  );
  expect(r.status, await r.clone().text()).toBe(201);
  const up = (await r.json()) as UploadCreated;
  const p = await call(
    who.cookie,
    R.artifacts,
    {
      method: "POST",
      body: {
        id: up.artifactId,
        title,
        format: "markdown",
        content: `# ${title} body`,
      },
    },
    e,
  );
  expect(p.status, await p.clone().text()).toBe(201);
  return up.artifactId;
}

const attachments = async (who: string | null, id: string, e: Env = ON) => {
  const r = await call(who, R.artifactAttachments(id), {}, e);
  expect(r.status, await r.clone().text()).toBe(200);
  return ((await r.json()) as AttachmentList).items;
};

const detail = async (who: string | null, id: string, e: Env = ON) => {
  const r = await call(who, R.artifact(id), {}, e);
  return {
    status: r.status,
    body: r.status === 200 ? ((await r.json()) as ArtifactSummary) : null,
  };
};

/** Every page of the Library list, as ids. */
async function libraryIds(who: Who, query = "", e: Env = ON) {
  const out: string[] = [];
  let cursor: string | null = null;
  do {
    const r = await call(
      who.cookie,
      `${R.artifacts}?limit=100${query}${cursor ? `&cursor=${cursor}` : ""}`,
      {},
      e,
    );
    expect(r.status, await r.clone().text()).toBe(200);
    const p = (await r.json()) as Page<ArtifactSummary>;
    out.push(...p.items.map((i) => i.id));
    cursor = p.nextCursor;
  } while (cursor);
  return out;
}

const attachmentOnlyOf = async (id: string) =>
  (
    await env.DB.prepare(
      "select attachment_only as a from artifacts where id = ?",
    )
      .bind(id)
      .first<{ a: number }>()
  )?.a;

const linkCount = async (parentId: string) =>
  (
    await env.DB.prepare(
      "select count(*) as n from artifact_attachments where parent_artifact_id = ?",
    )
      .bind(parentId)
      .first<{ n: number }>()
  )?.n ?? 0;

const sc = <T>(r: ToolResult): T => {
  expect(r.isError, textOf(r)).toBeFalsy();
  return r.structuredContent as T;
};

let alice: Who;
let bob: Who;
let carol: Who;

beforeAll(async () => {
  resetFlagsMemoryCache();
  alice = await person("alice");
  bob = await person("bob");
  carol = await person("carol");
});

describe("artifacts.attachments off: fail closed", () => {
  it("404s every attachment route and refuses attachTo, promotion and the tools", async () => {
    const p = await page(alice, "off-parent");
    const l = await page(alice, "off-lib");
    expect(
      (await call(alice.cookie, R.artifactAttachments(p), {}, OFF)).status,
    ).toBe(404);
    expect(
      (
        await call(
          alice.cookie,
          R.artifactAttachments(p),
          { method: "POST", body: { artifactId: l } },
          OFF,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          alice.cookie,
          R.artifactAttachment(p, l),
          { method: "DELETE" },
          OFF,
        )
      ).status,
    ).toBe(404);
    expect(await linkCount(p)).toBe(0);

    const up = await call(
      alice.cookie,
      R.uploads,
      { method: "POST", body: { path: "a.md", attachTo: p } },
      OFF,
    );
    expect(up.status).toBe(404);
    const promote = await call(
      alice.cookie,
      R.artifact(l),
      { method: "PATCH", body: { attachmentOnly: false } },
      OFF,
    );
    expect(promote.status).toBe(400);

    const d = await detail(alice.cookie, p, OFF);
    expect(d.status).toBe(200);
    expect(d.body).not.toHaveProperty("attachmentOnly");
    expect(d.body).not.toHaveProperty("attachedTo");

    const pat = (await createPat(env as never, alice.userId, "att-off")).token;
    const client = await connect(pat, { env: OFF });
    try {
      for (const [name, args] of [
        ["attach_artifact", { parentId: p, artifactId: l }],
        ["detach_artifact", { parentId: p, artifactId: l }],
        ["create_upload", { path: "a.md", attachTo: p }],
      ] as const) {
        const r = await tool(client, name, args);
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toContain("artifacts.attachments is disabled");
      }
      const g = sc<GetArtifactResult>(
        await tool(client, "get_artifact", { id: p }),
      );
      expect(g).not.toHaveProperty("attachments");
      expect(g.artifact).not.toHaveProperty("attachmentOnly");
    } finally {
      await close(client);
    }
    expect(await linkCount(p)).toBe(0);
  });

  it("inherits no read and lists no attachment once the flag goes off", async () => {
    const p = await page(alice, "was-on-parent");
    await share(alice, p, bob);
    const a = await upload(alice, p, "was-on-attachment");
    expect((await detail(bob.cookie, a, ON)).status).toBe(200);
    // Off: the link row stays, but nothing reads through it.
    expect((await detail(bob.cookie, a, OFF)).status).toBe(404);
    expect(
      await libraryIds(alice, "&includeAttachments=true", OFF),
    ).not.toContain(a);
  });
});

describe("artifacts.attachments on", () => {
  it("an upload with attachTo is attachment-only, hidden from the Library and folders, listed on request and promotable", async () => {
    const f = (
      (await (
        await call(alice.cookie, R.folders, {
          method: "POST",
          body: { name: `att-folder-${tag}` },
        })
      ).json()) as { id: string }
    ).id;
    const p = await page(alice, "lib-parent", { folderId: f });
    const a = await upload(alice, p, `Hidden contract ${tag}`, "Contract");
    expect(await attachmentOnlyOf(a)).toBe(1);

    const items = await attachments(alice.cookie, p);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      artifactId: a,
      label: "Contract",
      position: 0,
      accessible: true,
      title: `Hidden contract ${tag}`,
      format: "markdown",
      visibility: "private",
      attachmentOnly: true,
    });

    const d = await detail(alice.cookie, a);
    expect(d.body?.attachmentOnly).toBe(true);
    expect(d.body?.attachedTo?.map((x) => x.id)).toEqual([p]);
    expect((await detail(alice.cookie, p)).body?.attachmentOnly).toBe(false);

    expect(await libraryIds(alice)).not.toContain(a);
    expect(await libraryIds(alice)).toContain(p);
    expect(await libraryIds(alice, "&includeAttachments=true")).toContain(a);

    // Folder children: the attachment lives in the uploader's space root,
    // the parent in the folder; neither grid shows the attachment.
    const children = await call(alice.cookie, `${R.artifacts}?folderId=${f}`);
    expect(children.status).toBe(200);
    const childIds = (
      (await children.json()) as Page<ArtifactSummary>
    ).items.map((i) => i.id);
    expect(childIds).toContain(p);
    expect(childIds).not.toContain(a);

    // Search: out by default, in on request.
    const q = encodeURIComponent(`Hidden contract ${tag}`);
    const hits = async (extra: string) =>
      (
        (await (
          await call(alice.cookie, `${R.search}?q=${q}${extra}`)
        ).json()) as Page<ArtifactSummary>
      ).items.map((i) => i.id);
    expect(await hits("")).not.toContain(a);
    expect(await hits("&includeAttachments=true")).toContain(a);

    // One click: PATCH attachmentOnly false puts it in the Library.
    const promote = await call(alice.cookie, R.artifact(a), {
      method: "PATCH",
      body: { attachmentOnly: false },
    });
    expect(promote.status, await promote.clone().text()).toBe(200);
    expect(await attachmentOnlyOf(a)).toBe(0);
    expect(await libraryIds(alice)).toContain(a);
    // Only false is accepted: a Library page is never hidden this way.
    const hide = await call(alice.cookie, R.artifact(a), {
      method: "PATCH",
      body: { attachmentOnly: true },
    });
    expect(hide.status).toBe(400);
  });

  it("readers of a shared parent read an attachment-only page read-only; detach, trash, archive and promote end it", async () => {
    const p = await page(alice, "shared-parent");
    await share(alice, p, bob);
    const a = await upload(alice, p, "inherited");

    // Bob reads it (metadata, versions, content), with every write off.
    const d = await detail(bob.cookie, a);
    expect(d.status).toBe(200);
    expect(d.body?.access).toBe("viewer");
    expect(
      Object.values(d.body?.can ?? { x: true }).every((v) => v === false),
    ).toBe(true);
    expect(d.body?.attachedTo?.map((x) => x.id)).toEqual([p]);
    expect((await call(bob.cookie, R.versions(a))).status).toBe(200);
    expect((await call(bob.cookie, R.contentUrl(a))).status).toBe(200);

    // ...and nothing else: edit, delete, share, comment, copy all refuse.
    for (const [path, init] of [
      [R.artifact(a), { method: "PATCH", body: { title: "mine now" } }],
      [R.artifact(a), { method: "DELETE" }],
      [
        R.shares(a),
        { method: "PUT", body: { email: carol.email, role: "viewer" } },
      ],
      [R.shares(a), {}],
      [
        R.comments(a),
        { method: "POST", body: { body: "hi", anchor: { kind: "note" } } },
      ],
      [R.comments(a), {}],
      [`${R.artifact(a)}/copy`, { method: "POST", body: {} }],
      [R.artifactAttachments(a), { method: "POST", body: { artifactId: p } }],
    ] as const) {
      const r = await call(bob.cookie, path, init as never);
      expect(
        [403, 404],
        `${init && "method" in init ? init.method : "GET"} ${path}`,
      ).toContain(r.status);
    }
    expect((await detail(alice.cookie, a)).body?.title).toBe("inherited");

    // The parent lists it as openable for Bob; Carol sees neither.
    expect((await attachments(bob.cookie, p))[0]).toMatchObject({
      artifactId: a,
      accessible: true,
    });
    expect((await detail(carol.cookie, a)).status).toBe(404);
    expect((await call(carol.cookie, R.artifactAttachments(p))).status).toBe(
      404,
    );

    // Bob cannot attach or detach on Alice's page (viewer only).
    const l = await page(bob, "bob-lib");
    expect(
      (
        await call(bob.cookie, R.artifactAttachments(p), {
          method: "POST",
          body: { artifactId: l },
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(bob.cookie, R.artifactAttachment(p, a), { method: "DELETE" }))
        .status,
    ).toBe(404);

    // Bob may not re-attach the inherited page to his own page: that would
    // widen who can read it (needs share on the attachment).
    const q = await page(bob, "bob-parent");
    const steal = await call(bob.cookie, R.artifactAttachments(q), {
      method: "POST",
      body: { artifactId: a },
    });
    expect(steal.status).toBe(404);
    expect(await linkCount(q)).toBe(0);

    // Detach: the link goes, the page stays, Bob's read ends at once.
    const del = await call(alice.cookie, R.artifactAttachment(p, a), {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    expect(
      (
        await call(alice.cookie, R.artifactAttachment(p, a), {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect((await detail(bob.cookie, a)).status).toBe(404);
    expect((await detail(alice.cookie, a)).status).toBe(200);

    // Re-attach (Alice owns it), then trash the parent: the read ends.
    const again = await call(alice.cookie, R.artifactAttachments(p), {
      method: "POST",
      body: { artifactId: a, label: "Again" },
    });
    expect(again.status, await again.clone().text()).toBe(201);
    expect((await detail(bob.cookie, a)).status).toBe(200);
    expect(
      (await call(alice.cookie, R.artifact(p), { method: "DELETE" })).status,
    ).toBe(204);
    expect((await detail(bob.cookie, a)).status).toBe(404);
    expect(
      (
        await call(alice.cookie, `${R.artifact(p)}/undelete`, {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    expect((await detail(bob.cookie, a)).status).toBe(200);

    // Archive the parent: the read ends while it is archived.
    expect(
      (
        await call(alice.cookie, R.artifact(p), {
          method: "PATCH",
          body: { archived: true },
        })
      ).status,
    ).toBe(200);
    expect((await detail(bob.cookie, a)).status).toBe(404);
    expect(
      (
        await call(alice.cookie, R.artifact(p), {
          method: "PATCH",
          body: { archived: false },
        })
      ).status,
    ).toBe(200);
    expect((await detail(bob.cookie, a)).status).toBe(200);

    // Promote: from then on only its own access counts.
    expect(
      (
        await call(alice.cookie, R.artifact(a), {
          method: "PATCH",
          body: { attachmentOnly: false },
        })
      ).status,
    ).toBe(200);
    expect((await detail(bob.cookie, a)).status).toBe(404);
    expect((await attachments(bob.cookie, p))[0]).toEqual({
      artifactId: a,
      label: "Again",
      position: 0,
      attachedAt: expect.any(String),
      accessible: false,
    });
  });

  it("a public parent lets a signed-out reader read its attachment-only page, read-only", async () => {
    const p = await page(alice, "public-parent", { visibility: "public" });
    const a = await upload(alice, p, "public-attachment");
    const d = await detail(null, a);
    expect(d.status).toBe(200);
    expect(d.body?.visibility).toBe("private");
    expect((await call(null, R.contentUrl(a))).status).toBe(200);
    expect((await attachments(null, p))[0]).toMatchObject({
      artifactId: a,
      accessible: true,
    });
    // Signed out: no write of any kind.
    const patch = await call(null, R.artifact(a), {
      method: "PATCH",
      body: { title: "x" },
    });
    expect([401, 404]).toContain(patch.status);
    // A signed-in stranger reads it the same way, and still writes nothing.
    const s = await detail(carol.cookie, a);
    expect(s.status).toBe(200);
    expect(Object.values(s.body?.can ?? {}).some(Boolean)).toBe(false);
  });

  it("a Library page attached to a shared or public parent gains no reader, and the parent shows only a stub", async () => {
    const l = await page(alice, `Private secret ${tag}`);
    const p = await page(alice, "stub-parent");
    await share(alice, p, bob);
    const pub = await page(alice, "stub-public", { visibility: "public" });
    for (const parent of [p, pub]) {
      const r = await call(alice.cookie, R.artifactAttachments(parent), {
        method: "POST",
        body: { artifactId: l, label: "Annex" },
      });
      expect(r.status, await r.clone().text()).toBe(201);
    }
    expect(await attachmentOnlyOf(l)).toBe(0);
    expect((await detail(bob.cookie, l)).status).toBe(404);
    expect((await detail(null, l)).status).toBe(404);
    expect((await call(bob.cookie, R.contentUrl(l))).status).toBe(404);

    const stub = {
      artifactId: l,
      label: "Annex",
      position: 0,
      accessible: false,
    };
    for (const [who, parent] of [
      [bob.cookie, p],
      [null, pub],
    ] as const) {
      const [item] = await attachments(who, parent);
      expect(item).toMatchObject(stub);
      expect(Object.keys(item as AttachmentItem).sort()).toEqual(
        ["accessible", "artifactId", "attachedAt", "label", "position"].sort(),
      );
      expect(JSON.stringify(item)).not.toContain("secret");
    }
    // The owner sees the full row, and that it is a Library page.
    expect((await attachments(alice.cookie, p))[0]).toMatchObject({
      accessible: true,
      attachmentOnly: false,
      title: `Private secret ${tag}`,
    });
    // Attaching again updates the label (200, no second row).
    const again = await call(alice.cookie, R.artifactAttachments(p), {
      method: "POST",
      body: { artifactId: l, label: "Annex B" },
    });
    expect(again.status).toBe(200);
    expect(((await again.json()) as AttachmentItem).label).toBe("Annex B");
    expect(await linkCount(p)).toBe(1);
  });

  it("backlinks name only parents the caller can read", async () => {
    const l = await page(alice, "backlinked");
    await share(alice, l, bob);
    const secret = await page(alice, `Hidden parent ${tag}`);
    const open = await page(alice, "open-parent");
    await share(alice, open, bob);
    for (const parent of [secret, open])
      expect(
        (
          await call(alice.cookie, R.artifactAttachments(parent), {
            method: "POST",
            body: { artifactId: l },
          })
        ).status,
      ).toBe(201);
    const mine = await detail(alice.cookie, l);
    expect(mine.body?.attachedTo?.map((x) => x.id).sort()).toEqual(
      [secret, open].sort(),
    );
    const bobs = await detail(bob.cookie, l);
    expect(bobs.status).toBe(200);
    expect(bobs.body?.attachedTo?.map((x) => x.id)).toEqual([open]);
    expect(JSON.stringify(bobs.body)).not.toContain(secret);
    expect(JSON.stringify(bobs.body)).not.toContain("Hidden parent");
  });

  it("inherited read is one hop: an attachment of an attachment stays closed", async () => {
    const p = await page(alice, "hop-parent");
    await share(alice, p, bob);
    const a1 = await upload(alice, p, "hop-1");
    const a2 = await upload(alice, a1, "hop-2");
    expect((await detail(bob.cookie, a1)).status).toBe(200);
    expect((await detail(bob.cookie, a2)).status).toBe(404);
    expect((await attachments(bob.cookie, a1))[0]).toMatchObject({
      artifactId: a2,
      accessible: false,
    });
    // A cycle grants nothing more and never loops.
    expect(
      (
        await call(alice.cookie, R.artifactAttachments(a2), {
          method: "POST",
          body: { artifactId: a1 },
        })
      ).status,
    ).toBe(201);
    expect((await detail(bob.cookie, a2)).status).toBe(404);
    expect((await detail(bob.cookie, a1)).status).toBe(200);
  });

  it("refuses self-attach, memory pages and pages the caller cannot read or edit", async () => {
    const p = await page(alice, "guard-parent");
    const self = await call(alice.cookie, R.artifactAttachments(p), {
      method: "POST",
      body: { artifactId: p },
    });
    expect(self.status).toBe(400);
    expect((await errOf(self)).details).toMatchObject({
      reason: "self_attach",
    });

    // A memory page (a page in Alice's sealed folder) neither attaches nor holds.
    const sealed = await insertFolder({
      spaceId: alice.userId,
      createdBy: alice.userId,
      kind: "sealed",
    });
    const m = await page(alice, "memory-item");
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(sealed, m)
      .run();
    for (const [parent, child] of [
      [p, m],
      [m, p],
    ]) {
      const r = await call(alice.cookie, R.artifactAttachments(parent), {
        method: "POST",
        body: { artifactId: child },
      });
      expect(r.status, `${parent}<-${child}`).toBe(403);
      expect((await errOf(r)).code).toBe("sealed_folder");
    }
    const up = await call(alice.cookie, R.uploads, {
      method: "POST",
      body: { path: "m.md", attachTo: m },
    });
    expect(up.status).toBe(403);

    // A page Alice cannot read, or a trashed one: 404.
    const carols = await page(carol, "carol-private");
    expect(
      (
        await call(alice.cookie, R.artifactAttachments(p), {
          method: "POST",
          body: { artifactId: carols },
        })
      ).status,
    ).toBe(404);
    const gone = await page(alice, "trashed-child");
    await call(alice.cookie, R.artifact(gone), { method: "DELETE" });
    expect(
      (
        await call(alice.cookie, R.artifactAttachments(p), {
          method: "POST",
          body: { artifactId: gone },
        })
      ).status,
    ).toBe(404);
    // attachTo on a page Bob cannot edit, with artifactId, or a label alone: refused.
    expect(
      (
        await call(bob.cookie, R.uploads, {
          method: "POST",
          body: { path: "x.md", attachTo: p },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(alice.cookie, R.uploads, {
          method: "POST",
          body: { path: "x.md", attachTo: p, artifactId: p },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(alice.cookie, R.uploads, {
          method: "POST",
          body: { path: "x.md", label: "orphan" },
        })
      ).status,
    ).toBe(400);
    expect(await linkCount(p)).toBe(0);
  });

  it("an upload whose parent became uneditable before publish is refused, and nothing is linked", async () => {
    const p = await page(alice, "revoked-parent");
    await share(alice, p, bob, "editor");
    const r = await call(bob.cookie, R.uploads, {
      method: "POST",
      body: { path: "doc.md", attachTo: p },
    });
    expect(r.status).toBe(201);
    const up = (await r.json()) as UploadCreated;
    await call(alice.cookie, R.share(p, bob.email), { method: "DELETE" });
    const pub = await call(bob.cookie, R.artifacts, {
      method: "POST",
      body: {
        id: up.artifactId,
        title: "late",
        format: "markdown",
        content: "x",
      },
    });
    expect(pub.status).toBe(404);
    expect(await linkCount(p)).toBe(0);
  });

  it("MCP: create_upload attachTo, get_artifact attachments and backlinks, attach_artifact and detach_artifact", async () => {
    const p = await page(alice, "mcp-parent");
    const l = await page(alice, "mcp-lib");
    const pat = (await createPat(env as never, alice.userId, "att-on")).token;
    const client = await connect(pat, { env: ON });
    try {
      const up = sc<UploadCreated>(
        await tool(client, "create_upload", {
          path: "notes.md",
          attachTo: p,
          label: "Notes",
        }),
      );
      sc(
        await tool(client, "publish_artifact", {
          id: up.artifactId,
          title: "mcp-attachment",
          format: "markdown",
          content: "# notes",
        }),
      );
      expect(await attachmentOnlyOf(up.artifactId)).toBe(1);

      const parent = sc<GetArtifactResult>(
        await tool(client, "get_artifact", { id: p }),
      );
      expect(parent.attachments?.map((i) => [i.artifactId, i.label])).toEqual([
        [up.artifactId, "Notes"],
      ]);
      expect(parent.artifact.attachmentOnly).toBe(false);
      const child = sc<GetArtifactResult>(
        await tool(client, "get_artifact", { id: up.artifactId }),
      );
      expect(child.artifact.attachmentOnly).toBe(true);
      expect(child.artifact.attachedTo?.map((x) => x.id)).toEqual([p]);

      const first = sc<{ created: boolean; accessible: boolean }>(
        await tool(client, "attach_artifact", {
          parentId: p,
          artifactId: l,
          label: "Lib",
        }),
      );
      expect(first).toMatchObject({ created: true, accessible: true });
      const second = sc<{ created: boolean; label: string }>(
        await tool(client, "attach_artifact", {
          parentId: p,
          artifactId: l,
          label: "Lib 2",
        }),
      );
      expect(second).toMatchObject({ created: false, label: "Lib 2" });
      const self = await tool(client, "attach_artifact", {
        parentId: p,
        artifactId: p,
      });
      expect(self.isError).toBe(true);
      expect(textOf(self)).toContain("bad_request");

      sc(await tool(client, "detach_artifact", { parentId: p, artifactId: l }));
      expect(await linkCount(p)).toBe(1);
      expect((await detail(alice.cookie, l)).status).toBe(200);
    } finally {
      await close(client);
    }
  });
});

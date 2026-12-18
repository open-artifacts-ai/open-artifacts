import { env } from "cloudflare:workers";
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import {
  type ArtifactSummary,
  type FolderProjectBackfillResult,
  type FolderProjectLink,
  type Member,
  newId,
  R,
  type SuggestFolderResult,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import type { AgentAttr } from "../src/services/agent-usage.js";
import { publish } from "../src/services/artifacts.js";
import { createDesign } from "../src/services/design.js";
import {
  makeFolder,
  suggestFolders,
  trashFolder,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { sha256Hex } from "../src/util/crypto.js";
import { daemon, hello, machine, up, waitFor } from "./bus/helpers.js";
import { api, errOf, login, requestCallerFor } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

// #4591 Slice 1: folders.project_links. The namespace that files a page is the
// bus link's PROVEN identity (agent.identity, set only from a verified link
// proof), never a request field.

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const base = env as unknown as Env;
const ON = {
  ...base,
  FLAG_OVERRIDES:
    "folders.enabled=true,folders.project_links=true,design.enabled=true",
} as Env;
const OFF = {
  ...base,
  FLAG_OVERRIDES:
    "folders.enabled=true,folders.project_links=false,design.enabled=true",
} as Env;

const agentFor = (namespace: string): AgentAttr => ({
  name: "Agent",
  version: null,
  identity: {
    identityId: `id-${tag}-${namespace}`,
    namespace,
    name: "Agent",
    kind: "claude-code",
  },
});

type U = { userId: string; cookie: string; member: Member };
const mk = async (prefix: string): Promise<U> => {
  const l = await login(`${prefix}-${tag}@x.com`);
  return { ...l, member: (await getUser(base, l.userId)) as Member };
};
let owner: U;
let other: U;
beforeAll(async () => {
  owner = await mk("pl-owner");
  other = await mk("pl-other");
});

const folder = async (u: U, name: string) =>
  (await makeFolder(ON, u.member, { name: `${name} ${newId().slice(0, 4)}` }))
    .id;
const put = (u: U, namespace: string, folderId: string, e: Env = ON) =>
  api(
    app,
    R.folderProjectLinks,
    u.cookie,
    { method: "PUT", body: { namespace, folderId } },
    e,
  );
const create = async (
  e: Env,
  agent: AgentAttr | null,
  extra: Record<string, unknown> = {},
) =>
  publish(
    e,
    owner.member,
    { title: "t", format: "html", content: "<p>x</p>", ...extra } as never,
    agent,
    undefined,
    "create",
  );
const folderOf = async (id: string) =>
  (
    await base.DB.prepare("select folder_id f from artifacts where id = ?")
      .bind(id)
      .first<{ f: string | null }>()
  )?.f ?? null;
const ns = (s: string) => `github.com/pl-${tag}/${s}`;

it("lists a nested destination with its root-first path for Studio", async () => {
  const namespace = ns("nested");
  const root = await makeFolder(ON, owner.member, { name: `Root ${newId()}` });
  const parent = await makeFolder(ON, owner.member, {
    name: "Parent",
    parentId: root.id,
  });
  const child = await makeFolder(ON, owner.member, {
    name: "Leaf",
    parentId: parent.id,
  });
  expect((await put(owner, namespace, child.id)).status).toBe(200);
  const list = await api(app, R.folderProjectLinks, owner.cookie, {}, ON);
  const { items } = (await list.json()) as { items: FolderProjectLink[] };
  expect(items.find((l) => l.namespace === namespace)).toMatchObject({
    folderName: "Leaf",
    folderParents: [root.name, parent.name],
  });
});

it("uses the verified MCP bus project for publishing and suggestions only while enabled", async () => {
  const namespace = ns("mcp");
  const target = await folder(owner, "MCP destination");
  expect((await put(owner, namespace, target)).status).toBe(200);
  const mach = await machine("Laptop", owner.userId);
  const d = await daemon(mach.token);
  d.send({ ...hello("h"), caps: [BUS_CAPS.link] } as never);
  await waitFor(d, "hello_ok");
  d.send(up("u", "ref", "ProjectAgent", namespace));
  await waitFor(d, "agent_ok");
  const proof = "p".repeat(11) + crypto.randomUUID().replaceAll("-", "");
  d.send({
    v: 1,
    id: "b",
    type: "link_bind",
    agent_ref: "ref",
    hash: await sha256Hex(proof),
  } as never);
  await waitFor(d, "link_bound");
  const { token } = await createPat(base, owner.userId, "project-links");
  const disabled = {
    ...base,
    FLAG_OVERRIDES: "folders.enabled=false,folders.project_links=true",
  };
  for (const e of [OFF, ON, disabled]) {
    const client = await connect(token, {
      env: e,
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    try {
      const design = await tool(client, "design_create", {
        requestId: crypto.randomUUID(),
        title: "Board",
        template: "blank",
        folderId: target,
      });
      if (e !== ON) {
        expect(design.isError).toBe(true);
        expect(textOf(design)).toContain(
          "Project filing for Designs is not enabled",
        );
      } else {
        expect(design.isError, textOf(design)).toBeFalsy();
        expect(await folderOf(design.structuredContent?.id as string)).toBe(
          target,
        );
      }
      const result = await tool(client, "suggest_folder", { title: "xyzzy" });
      if (e === disabled) {
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("Folders are not enabled");
        continue;
      }
      expect(result.isError, textOf(result)).toBeFalsy();
      const suggestions = (result.structuredContent as SuggestFolderResult)
        .suggestions;
      expect(suggestions[0]?.folder.id).toBe(e === ON ? target : undefined);
      const page = await tool(client, "publish_artifact", {
        title: "xyzzy",
        format: "html",
        content: "<p>project</p>",
      });
      expect(page.isError, textOf(page)).toBeFalsy();
      expect(await folderOf(page.structuredContent?.id as string)).toBe(
        e === ON ? target : null,
      );
    } finally {
      await close(client);
    }
  }
});

describe("flag off", () => {
  it("the routes 404 and a linked namespace does not file", async () => {
    const f = await folder(owner, "Off");
    const n = ns("off");
    expect((await put(owner, n, f)).status).toBe(200);
    for (const r of [
      await api(app, R.folderProjectLinks, owner.cookie, {}, OFF),
      await put(owner, n, f, OFF),
      await api(
        app,
        `${R.folderProjectLinks}?namespace=${encodeURIComponent(n)}`,
        owner.cookie,
        { method: "DELETE" },
        OFF,
      ),
      await api(
        app,
        R.folderProjectBackfill,
        owner.cookie,
        { method: "POST", body: { namespace: n } },
        OFF,
      ),
    ])
      expect(r.status).toBe(404);
    const a = await create(OFF, agentFor(n));
    expect(await folderOf(a.id)).toBeNull();
  });
});

describe("filing a new page", () => {
  it("files into the linked folder; N namespaces share one folder", async () => {
    const f = await folder(owner, "Shared");
    const [a, b] = [ns("n1"), ns("n2")];
    expect((await put(owner, a, f)).status).toBe(200);
    expect((await put(owner, b, f)).status).toBe(200);
    expect(await folderOf((await create(ON, agentFor(a))).id)).toBe(f);
    expect(await folderOf((await create(ON, agentFor(b))).id)).toBe(f);
    expect(
      await folderOf((await create(ON, agentFor(ns("none")))).id),
    ).toBeNull();
    const list = await api(app, R.folderProjectLinks, owner.cookie, {}, ON);
    const items = ((await list.json()) as { items: FolderProjectLink[] }).items;
    expect(items.filter((i) => i.folderId === f)).toHaveLength(2);
  });

  it("relinking moves a namespace to one folder only", async () => {
    const [f1, f2] = [await folder(owner, "A"), await folder(owner, "B")];
    const n = ns("relink");
    await put(owner, n, f1);
    const r = await put(owner, n, f2);
    expect(r.status).toBe(200);
    expect(((await r.json()) as FolderProjectLink).folderId).toBe(f2);
    const rows = await base.DB.prepare(
      "select count(*) c from folder_project_links where user_id = ? and namespace = ?",
    )
      .bind(owner.userId, n)
      .first<{ c: number }>();
    expect(rows?.c).toBe(1);
    expect(await folderOf((await create(ON, agentFor(n))).id)).toBe(f2);
  });

  it("prefers the project to autoFile, then falls back to ordinary matching without a link", async () => {
    const linked = await folder(owner, "Default");
    const match = await makeFolder(ON, owner.member, {
      name: "Quasar Directory",
    });
    const input = { title: "Quasar Directory report", autoFile: true };
    const n = ns("auto");
    await put(owner, n, linked);
    expect(await folderOf((await create(ON, agentFor(n), input)).id)).toBe(
      linked,
    );
    expect(await folderOf((await create(OFF, agentFor(n), input)).id)).toBe(
      match.id,
    );
    expect(
      await folderOf((await create(ON, agentFor(ns("no-default")), input)).id),
    ).toBe(match.id);
  });

  it("an explicit folderId or folderPath wins over the link", async () => {
    const [linked, explicit] = [
      await folder(owner, "Linked"),
      await folder(owner, "Explicit"),
    ];
    const n = ns("explicit");
    await put(owner, n, linked);
    expect(
      await folderOf(
        (await create(ON, agentFor(n), { folderId: explicit })).id,
      ),
    ).toBe(explicit);
    const row = await base.DB.prepare("select name from folders where id = ?")
      .bind(explicit)
      .first<{ name: string }>();
    expect(
      await folderOf(
        (await create(ON, agentFor(n), { folderPath: row?.name })).id,
      ),
    ).toBe(explicit);
  });

  it("a new version (id given) never moves the page", async () => {
    const [linked, elsewhere] = [
      await folder(owner, "L"),
      await folder(owner, "E"),
    ];
    const n = ns("v2");
    const unfiled = await create(ON, agentFor(ns("pre")));
    const filed = await create(ON, null, { folderId: elsewhere });
    await put(owner, n, linked);
    for (const [id, want] of [
      [unfiled.id, null],
      [filed.id, elsewhere],
    ] as const) {
      await publish(
        ON,
        owner.member,
        { id, content: "<p>v2</p>", format: "html" } as never,
        agentFor(n),
        undefined,
        "version",
      );
      expect(await folderOf(id)).toBe(want);
    }
  });

  it("a trashed linked folder falls back to Unfiled", async () => {
    const f = await folder(owner, "Doomed");
    const n = ns("trash");
    await put(owner, n, f);
    await trashFolder(ON, owner.member, f);
    expect(await folderOf((await create(ON, agentFor(n))).id)).toBeNull();
  });

  it("ignores a namespace the caller supplies; only the proven identity counts", async () => {
    const f = await folder(owner, "Forge");
    const n = ns("forge");
    await put(owner, n, f);
    // No proven identity (a person or token publish): a claimed namespace in the input does nothing.
    expect(
      await folderOf(
        (await create(ON, null, { namespace: n, agentNamespace: n })).id,
      ),
    ).toBeNull();
    // A different proven namespace wins over a claimed linked one.
    expect(
      await folderOf(
        (await create(ON, agentFor(ns("other")), { namespace: n })).id,
      ),
    ).toBeNull();
    // A REST publish with a PAT has no link identity either.
    const pat = (await createPat(base, owner.userId, "pl-pat")).token;
    const r = await api(
      app,
      R.artifacts,
      pat,
      {
        method: "POST",
        body: { title: "t", format: "html", content: "<p>x</p>", namespace: n },
      },
      ON,
    );
    // A strict parser may reject the unknown field before publication.
    if (r.status === 400) {
      expect((await errOf(r)).code).toBe("bad_request");
    } else {
      expect(r.status).toBe(201);
      const body = (await r.json()) as ArtifactSummary;
      expect(body.id).toBeTruthy();
      expect(await folderOf(body.id)).toBeNull();
    }
  });

  it("files a new Design (design_create) too", async () => {
    const f = await folder(owner, "Designs");
    const n = ns("design");
    await put(owner, n, f);
    const d = await createDesign(
      ON,
      requestCallerFor(callerOf(owner.member)),
      {
        requestId: crypto.randomUUID(),
        title: "D",
        template: "blank",
      } as never,
      agentFor(n),
    );
    expect(await folderOf(d.id)).toBe(f);
    const explicit = await makeFolder(ON, owner.member, {
      name: "Design overrides",
    });
    const input = {
      requestId: crypto.randomUUID(),
      title: "Board",
      template: "blank" as const,
      folderPath: explicit.name,
    };
    const run = (folderPath: string) =>
      createDesign(
        ON,
        requestCallerFor(callerOf(owner.member)),
        { ...input, folderPath },
        agentFor(n),
      );
    const first = await run(explicit.name);
    expect(await folderOf(first.id)).toBe(explicit.id);
    expect((await run(explicit.name)).id).toBe(first.id);
    await expect(run("Another destination")).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await folderOf(first.id)).toBe(explicit.id);
  });
});

describe("cross-user isolation", () => {
  it("cannot link to another user's folder", async () => {
    const theirs = await folder(other, "Theirs");
    const r = await put(owner, ns("x"), theirs);
    expect(r.status).toBe(404);
    const n = await base.DB.prepare(
      "select count(*) c from folder_project_links where user_id = ? and folder_id = ?",
    )
      .bind(owner.userId, theirs)
      .first<{ c: number }>();
    expect(n?.c).toBe(0);
  });

  it("a link made by someone else never files for me, and backfill reaches only my own pages", async () => {
    const theirs = await folder(other, "Theirs2");
    const n = ns("shared-ns");
    expect((await put(other, n, theirs)).status).toBe(200);
    expect(await folderOf((await create(ON, agentFor(n))).id)).toBeNull();
    const r = await api(
      app,
      R.folderProjectBackfill,
      owner.cookie,
      { method: "POST", body: { namespace: n } },
      ON,
    );
    expect(r.status).toBe(404);
    // And their list does not show it to me.
    const mine = (await (
      await api(app, R.folderProjectLinks, owner.cookie, {}, ON)
    ).json()) as { items: FolderProjectLink[] };
    expect(mine.items.some((i) => i.folderId === theirs)).toBe(false);
  });

  it("unlinking removes only my own link", async () => {
    const [mine, theirs] = [await folder(owner, "M"), await folder(other, "T")];
    const n = ns("unlink");
    await put(owner, n, mine);
    await put(other, n, theirs);
    const del = (u: U) =>
      api(
        app,
        `${R.folderProjectLinks}?namespace=${encodeURIComponent(n)}`,
        u.cookie,
        { method: "DELETE" },
        ON,
      );
    expect((await del(owner)).status).toBe(204);
    expect((await del(owner)).status).toBe(404);
    expect((await del(other)).status).toBe(204);
  });

  it("a token cannot write links (browser session only)", async () => {
    const f = await folder(owner, "Tok");
    const pat = (await createPat(base, owner.userId, "pl-w")).token;
    const r = await api(
      app,
      R.folderProjectLinks,
      pat,
      { method: "PUT", body: { namespace: ns("tok"), folderId: f } },
      ON,
    );
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("human_session_required");
  });
});

describe("backfill", () => {
  it("previews unlinked projects and rejects a stale destination after relink", async () => {
    const n = ns("stale");
    const a = await create(ON, agentFor(n));
    const list = await api(app, R.folderProjectLinks, owner.cookie, {}, ON);
    expect(
      ((await list.json()) as { unfiledCounts: Record<string, number> })
        .unfiledCounts[n],
    ).toBe(1);
    const first = await folder(owner, "First");
    await put(owner, n, first);
    await put(owner, n, await folder(owner, "Second"));
    const r = await api(
      app,
      R.folderProjectBackfill,
      owner.cookie,
      { method: "POST", body: { namespace: n, folderId: first } },
      ON,
    );
    expect(r.status).toBe(409);
    expect(await folderOf(a.id)).toBeNull();
  });

  it("moves only unfiled pages from the namespace; filed pages stay put", async () => {
    const [target, elsewhere] = [
      await folder(owner, "BF"),
      await folder(owner, "Keep"),
    ];
    const n = ns("bf");
    const a1 = await create(ON, agentFor(n));
    const a2 = await create(ON, agentFor(n));
    const filed = await create(ON, agentFor(n), { folderId: elsewhere });
    const otherNs = await create(ON, agentFor(ns("bf-other")));
    const byHand = await create(ON, null);
    const link = await put(owner, n, target);
    // Linking reports the preview count: a1 and a2 only.
    expect(((await link.json()) as FolderProjectLink).unfiledCount).toBe(2);
    const r = await api(
      app,
      R.folderProjectBackfill,
      owner.cookie,
      { method: "POST", body: { namespace: n } },
      ON,
    );
    expect(r.status).toBe(200);
    expect((await r.json()) as FolderProjectBackfillResult).toEqual({
      moved: 2,
      remaining: 0,
    });
    expect(await folderOf(a1.id)).toBe(target);
    expect(await folderOf(a2.id)).toBe(target);
    expect(await folderOf(filed.id)).toBe(elsewhere);
    expect(await folderOf(otherNs.id)).toBeNull();
    expect(await folderOf(byHand.id)).toBeNull();
  });

  it("refuses while the folder is shared (it would widen access)", async () => {
    const f = await folder(owner, "Shared BF");
    const n = ns("bf-shared");
    await create(ON, agentFor(n));
    await put(owner, n, f);
    await base.DB.prepare(
      `insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at)
       values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)`,
    )
      .bind(newId(), f, `someone-${tag}@x.com`, owner.userId, Date.now())
      .run();
    const r = await api(
      app,
      R.folderProjectBackfill,
      owner.cookie,
      { method: "POST", body: { namespace: n } },
      ON,
    );
    expect(r.status).toBe(409);
    expect((await errOf(r)).details).toEqual({ reason: "folder_shared" });
  });

  it("refuses a link whose folder was trashed", async () => {
    const f = await folder(owner, "BF trash");
    const n = ns("bf-trash");
    const a = await create(ON, agentFor(n));
    await put(owner, n, f);
    await trashFolder(ON, owner.member, f);
    const r = await api(
      app,
      R.folderProjectBackfill,
      owner.cookie,
      { method: "POST", body: { namespace: n } },
      ON,
    );
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await folderOf(a.id)).toBeNull();
  });
});

describe("suggest_folder ranking", () => {
  it("ranks the linked folder and its subfolders first when on, and ignores the link when off", async () => {
    const f = await folder(owner, "Zeta Project");
    const sub = (
      await makeFolder(ON, owner.member, { name: "Sub", parentId: f })
    ).id;
    // A folder whose name matches the title strongly, outside the link.
    const decoy = await folder(owner, "Roadmap");
    const n = ns("rank");
    await put(owner, n, f);
    const input = { title: "Roadmap notes" };
    const caller = callerOf(owner.member);
    const on = (await suggestFolders(
      ON,
      caller,
      { ...input, limit: 10 },
      {
        linkedNamespace: n,
      },
    )) as SuggestFolderResult;
    const ids = on.suggestions.map((s) => s.folder.id);
    expect(ids[0]).toBe(f);
    expect(ids).toContain(sub);
    expect(ids.indexOf(sub)).toBeLessThan(ids.indexOf(decoy));
    const off = await suggestFolders(OFF, caller, { ...input, limit: 10 });
    expect(off.suggestions.map((s) => s.folder.id)).not.toContain(f);
  });
});

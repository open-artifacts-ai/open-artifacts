// #1218: the memory guard's runtime check. A page in a sealed folder is a
// memory item; no general MCP tool and no token REST route may write it. A
// person's cookie session keeps delete, undelete and restore version. The
// folder decides: nothing else marks memory.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  memoryPredicate,
  refuseMemoryWrite,
} from "../src/auth/memory-guard-check.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { MEMORY_GUARD_TOOLS, memoryTargets } from "../src/mcp/memory-guard.js";
import { publish } from "../src/services/artifacts.js";
import {
  createSealedFolder,
  createSealedPage,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
type Member = NonNullable<Awaited<ReturnType<typeof getUser>>>;
const mk = async (p: string) => {
  const email = `${p}-${tag}@x.com`;
  const l = await login(email, "member");
  return { ...l, email, member: (await getUser(E, l.userId)) as Member };
};

let owner: Awaited<ReturnType<typeof mk>>;
let stranger: Awaited<ReturnType<typeof mk>>;
let ownerPat: string;
let strangerPat: string;
let root: string;
let mem: string; // the owner's memory page
let normal: string; // a normal page titled "memory"
let own2: string;
let doomed: string; // the owner's normal page that carries a secondary target
let client: Awaited<ReturnType<typeof connect>>;

const THREAD = newId();
const page = async (u: typeof owner, title: string) =>
  (
    await publish(
      E,
      u.member,
      { title, format: "markdown", content: "x" } as never,
      null,
      undefined,
      "create",
    )
  ).id;

beforeAll(async () => {
  owner = await mk("mg-owner");
  stranger = await mk("mg-stranger");
  ownerPat = (await createPat(E, owner.userId, "mg")).token;
  strangerPat = (await createPat(E, stranger.userId, "mg")).token;
  root = (await createSealedFolder(E, owner.userId, null, "Memory")).id;
  mem = (
    await createSealedPage(E, owner.member, root, {
      title: "memory item",
      format: "markdown",
      content: "remember",
    } as never)
  ).id;
  normal = await page(owner, "memory");
  own2 = await page(owner, "ordinary");
  doomed = await page(owner, "doomed");
  client = await connect(ownerPat);
});
afterAll(async () => {
  await close(client);
});

const isErr = (r: { isError?: boolean }, code: string, text: string) => {
  expect(r.isError, text).toBe(true);
  expect(text).toContain(code);
};

describe("the predicate", () => {
  it("only the folder decides", async () => {
    expect(await memoryPredicate.isMemoryArtifact(E, mem)).toBe(true);
    expect(await memoryPredicate.isMemoryArtifact(E, normal)).toBe(false);
    expect(await memoryPredicate.isMemoryArtifact(E, "nope")).toBe(false);
  });
  it("isMemoryFolder is true for root and project folders, false for normal", async () => {
    const project = (await createSealedFolder(E, owner.userId, root, "proj"))
      .id;
    expect(await memoryPredicate.isMemoryFolder(E, root)).toBe(true);
    expect(await memoryPredicate.isMemoryFolder(E, project)).toBe(true);
    const normalFolder = await E.DB.prepare(
      "select id from folders where space_id = ? and kind = 'normal' limit 1",
    )
      .bind(owner.userId)
      .first<{ id: string }>();
    if (normalFolder)
      expect(await memoryPredicate.isMemoryFolder(E, normalFolder.id)).toBe(
        false,
      );
  });
});

describe("refuseMemoryWrite fed by memoryTargets", () => {
  const withTargets = Object.entries(MEMORY_GUARD_TOOLS).filter(
    ([, e]) => "targets" in e,
  ) as [string, { targets: readonly string[] }][];

  it("covers at least one tool", () => {
    expect(withTargets.length).toBeGreaterThan(0);
  });

  it.each(withTargets)(
    "%s: memory_folder at every target path",
    async (name, entry) => {
      for (const path of entry.targets) {
        // Build a nested input for the dotted path.
        const input: Record<string, unknown> = {};
        let o = input;
        const parts = path.split(".");
        parts.forEach((k, i) => {
          if (i === parts.length - 1) o[k] = mem;
          else o = o[k] = {} as Record<string, unknown>;
        });
        const ids = memoryTargets("tool", name, { input });
        expect(ids, `${name} ${path}`).toEqual([mem]);
        await expect(
          refuseMemoryWrite(E, owner.userId, ids),
        ).rejects.toMatchObject({ code: "memory_folder" });
        await expect(
          refuseMemoryWrite(E, stranger.userId, ids),
        ).rejects.toMatchObject({ code: "not_found" });
      }
    },
  );

  it("a normal page and no ids pass", async () => {
    await refuseMemoryWrite(E, owner.userId, [normal]);
    await refuseMemoryWrite(E, owner.userId, []);
    await refuseMemoryWrite(E, null, [normal]);
  });
});

describe("MCP over a PAT", () => {
  it("refuses a write of the owner's memory item with memory_folder", async () => {
    const trashed = (
      await createSealedPage(E, owner.member, root, {
        title: "to trash",
        format: "markdown",
        content: "x",
      } as never)
    ).id;
    await E.DB.prepare("update artifacts set deleted_at = ? where id = ?")
      .bind(Date.now(), trashed)
      .run();
    const calls: [string, Record<string, unknown>][] = [
      ["publish_artifact", { id: mem, content: "new", format: "markdown" }],
      ["delete_artifact", { id: mem }],
      ["restore_version", { id: mem, version: 1 }],
      ["undelete_artifact", { id: trashed }],
      ["create_upload", { artifactId: mem, path: "a.txt", size: 1 }],
      [
        "add_comment",
        {
          id: own2,
          body: "hi",
          ask: {
            question: "q?",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
            to: [{ key: "me" }],
            replaces: { artifactId: mem, threadId: THREAD, commentId: "c" },
          },
        },
      ],
      [
        "place_ask",
        {
          id: own2,
          key: "k",
          homeArtifactId: mem,
          threadId: THREAD,
          commentId: "c",
        },
      ],
      ["artifact_data_set", { id: mem, collection: "c", docId: "d", data: {} }],
    ];
    for (const [name, args] of calls) {
      const r = await tool(client, name, args);
      isErr(r, "memory_folder", `${name}: ${textOf(r)}`);
    }
  });

  it("the same calls on a normal page behave as before (no memory_folder)", async () => {
    for (const [name, args] of [
      ["publish_artifact", { id: normal, content: "new", format: "markdown" }],
      ["restore_version", { id: normal, version: 1 }],
      [
        "artifact_data_set",
        { id: normal, collection: "c", docId: "d", data: {} },
      ],
    ] as [string, Record<string, unknown>][]) {
      const r = await tool(client, name, args);
      expect(textOf(r), name).not.toContain("memory_folder");
    }
    const del = await tool(client, "delete_artifact", { id: doomed });
    expect(del.isError ?? false).toBe(false);
  });

  it("read tools on the owner's memory id are allowed", async () => {
    for (const [name, args] of [
      ["get_artifact", { id: mem }],
      ["list_versions", { id: mem }],
      ["list_comments", { id: mem }],
    ] as [string, Record<string, unknown>][]) {
      const r = await tool(client, name, args);
      expect(r.isError ?? false, `${name}: ${textOf(r)}`).toBe(false);
    }
  });

  it("a stranger gets not_found on a memory id, primary or secondary", async () => {
    const c = await connect(strangerPat);
    try {
      const prim = await tool(c, "delete_artifact", { id: mem });
      expect(prim.isError).toBe(true);
      expect(textOf(prim)).not.toContain("memory_folder");
      const mine = await page(stranger, "theirs");
      const sec = await tool(c, "place_ask", {
        id: mine,
        key: "k",
        homeArtifactId: mem,
        threadId: THREAD,
        commentId: "c",
      });
      expect(textOf(sec)).not.toContain("memory_folder");
    } finally {
      await close(c);
    }
  });
});

describe("REST", () => {
  const body = { content: "x", format: "markdown" };
  it("a PAT is refused with memory_folder on each write route", async () => {
    const trashed = (
      await createSealedPage(E, owner.member, root, {
        title: "trashed rest",
        format: "markdown",
        content: "x",
      } as never)
    ).id;
    await E.DB.prepare("update artifacts set deleted_at = ? where id = ?")
      .bind(Date.now(), trashed)
      .run();
    const reqs: [string, string, unknown?][] = [
      ["DELETE", R.artifact(mem)],
      ["POST", R.versions(mem), body],
      ["POST", R.restoreDeleted(trashed)],
      ["POST", R.restoreVersion(mem, 1)],
      ["POST", R.uploads, { artifactId: mem, path: "a.txt", size: 1 }],
      [
        "PUT",
        R.askSlot(own2, "k"),
        { homeArtifactId: mem, threadId: THREAD, commentId: "c" },
      ],
    ];
    for (const [method, path, b] of reqs) {
      const r = await api(app, path, ownerPat, {
        method,
        ...(b === undefined ? {} : { body: b }),
      });
      expect(r.status, `${method} ${path}`).toBe(403);
      expect((await errOf(r)).code, `${method} ${path}`).toBe("memory_folder");
    }
  });

  it("a session cookie keeps delete, undelete and restore version; share and visibility stay refused", async () => {
    const own = await createSealedPage(E, owner.member, root, {
      title: "session item",
      format: "markdown",
      content: "v1",
    } as never);
    const v1 = await api(app, R.versions(own.id), owner.cookie);
    expect(v1.status).toBe(200);
    const restore = await api(app, R.restoreVersion(own.id, 1), owner.cookie, {
      method: "POST",
    });
    expect(restore.status).toBeLessThan(300);
    const del = await api(app, R.artifact(own.id), owner.cookie, {
      method: "DELETE",
    });
    expect(del.status).toBeLessThan(300);
    const undel = await api(app, R.restoreDeleted(own.id), owner.cookie, {
      method: "POST",
    });
    expect(undel.status).toBeLessThan(300);
    const share = await api(app, R.shares(own.id), owner.cookie, {
      method: "PUT",
      body: { email: stranger.email, role: "viewer" },
    });
    expect(share.status).toBe(403);
    expect((await errOf(share)).code).toBe("sealed_folder");
    const vis = await api(app, R.artifact(own.id), owner.cookie, {
      method: "PATCH",
      body: { visibility: "team" },
    });
    expect(vis.status).toBe(403);
    expect((await errOf(vis)).code).toBe("sealed_folder");
  });

  it("a GET with a PAT on a memory id is allowed", async () => {
    const r = await api(app, R.artifact(mem), ownerPat);
    expect(r.status).toBe(200);
  });

  it("a non-JSON body on a body-target route does not throw from the guard", async () => {
    const r = await app.fetch(
      new Request(`http://app.localhost${R.uploads}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerPat}`,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: "{not json",
      }),
      E as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    expect(r.status).toBe(400);
    expect((await errOf(r)).code).not.toBe("memory_folder");
  });
});

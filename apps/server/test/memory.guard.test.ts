// #1218: the memory guard's runtime check. A page in a sealed folder is a
// memory item; no general MCP tool and no token REST route may write it. A
// person's cookie session keeps delete, undelete and restore version. The
// folder decides: nothing else marks memory.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { authorize, callerOf, withAccessCache } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { MEMORY_GUARD_TOOLS, memoryTargets } from "../src/mcp/memory-guard.js";
import {
  memoryPredicate,
  refuseMemoryWrite,
  withMemoryShapeGuard,
} from "../src/page-reads/index.js";
import { allocateVersion } from "../src/page-reads/version-writes.js";
import { publish, publishSettings } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import {
  createSealedFolder,
  createSealedPage,
  makeFolder,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, fetchAndWait, login } from "./helpers.js";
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
  const plain = await makeFolder(E, owner.member, { name: "plain pages" });
  await E.DB.prepare("update artifacts set folder_id = ? where id = ?")
    .bind(plain.id, normal)
    .run();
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
    const normalFolder = await makeFolder(E, owner.member, { name: "plain" });
    expect(await memoryPredicate.isMemoryFolder(E, normalFolder.id)).toBe(
      false,
    );
  });
});

describe("refuseMemoryWrite fed by memoryTargets", () => {
  const withTargets = Object.entries(MEMORY_GUARD_TOOLS).filter(
    ([, e]) => "targets" in e,
  ) as [string, { targets: readonly string[]; thread?: { page: string } }][];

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
        // #4333: a thread write's own page alone names nothing to guard.
        if (entry.thread?.page === path) {
          expect(ids, `${name} ${path}`).toEqual([]);
          continue;
        }
        expect(ids, `${name} ${path}`).toEqual([mem]);
        await expect(
          refuseMemoryWrite(E, owner.userId, ids),
        ).rejects.toMatchObject({ code: "memory_folder" });
        // A stranger is left to the route or tool's own authorization.
        await expect(
          refuseMemoryWrite(E, stranger.userId, ids),
        ).resolves.toBeUndefined();
      }
    },
  );

  it("a resolved primary target costs no extra D1 query; an unresolved id costs one", async () => {
    let d1 = 0;
    const countedEnv = {
      ...E,
      DB: new Proxy(E.DB, {
        get(t, k) {
          const v = Reflect.get(t, k, t);
          if (typeof v !== "function") return v;
          if (k === "prepare")
            return (q: string) => {
              d1++;
              return v.call(t, q);
            };
          return v.bind(t);
        },
      }),
    } as unknown as Env;
    const who = callerOf(owner.member);
    await withAccessCache(async () => {
      await authorize(E, who, normal, "publish", { prefetch: true });
      await authorize(E, who, mem, "publish", { prefetch: true });
      d1 = 0;
      await refuseMemoryWrite(countedEnv, owner.userId, [normal]);
      expect(d1).toBe(0);
      await expect(
        refuseMemoryWrite(countedEnv, owner.userId, [mem]),
      ).rejects.toMatchObject({ code: "memory_folder" });
      expect(d1).toBe(0);
      // An id the gate never resolved is asked of D1, once for all of them.
      await refuseMemoryWrite(countedEnv, owner.userId, [normal, own2, doomed]);
      expect(d1).toBe(1);
    });
  });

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
      ["create_comment_picture", { id: mem, type: "image/png", bytes: 1 }],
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

  it("refuses general write tools targeting sealed memory folders with memory_folder (never sealed_folder)", async () => {
    const plainFolder = await makeFolder(E, owner.member, {
      name: "plain-move-src",
    });
    const folderCalls: [string, Record<string, unknown>][] = [
      ["create_folder", { name: "sub", parentId: root }],
      ["rename_folder", { id: root, name: "Renamed Memory" }],
      ["trash_folder", { id: root }],
      ["restore_folder", { id: root }],
      ["move_artifact_folder", { id: own2, folderId: root }],
      ["move_folder", { id: plainFolder.id, parentId: root }],
      [
        "publish_artifact",
        {
          title: "Sneak into memory",
          format: "markdown",
          content: "nope",
          folderId: root,
        },
      ],
    ];
    for (const [name, args] of folderCalls) {
      const r = await tool(client, name, args);
      const t = textOf(r);
      isErr(r, "memory_folder", `${name}: ${t}`);
      expect(t, name).toContain("use the memory tools to change memory");
      expect(t, name).not.toContain("sealed_folder");
    }
    // Stranger targeting the owner's sealed folder gets zero memory_folder oracle.
    const sc = await connect(strangerPat);
    try {
      const a = await tool(sc, "rename_folder", { id: root, name: "x" });
      const b = await tool(sc, "rename_folder", { id: newId(), name: "x" });
      expect(textOf(a)).not.toContain("memory_folder");
      expect(textOf(a)).toBe(textOf(b));
    } finally {
      await close(sc);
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
      expect(r.isError ?? false, `${name}: ${textOf(r)}`).toBe(false);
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

  it("a stranger gets not_found on a primary target", async () => {
    const c = await connect(strangerPat);
    try {
      const prim = await tool(c, "delete_artifact", { id: mem });
      isErr(prim, "not_found", textOf(prim));
      expect(textOf(prim)).not.toContain("memory_folder");
    } finally {
      await close(c);
    }
  });

  it("a secondary target gives a stranger the same answer for a memory id and a fresh id", async () => {
    const c = await connect(strangerPat);
    try {
      const mine = await page(stranger, "theirs");
      const ask = (id: string) => ({
        id: mine,
        ask: {
          key: "k",
          replaces: { artifactId: id, threadId: THREAD, commentId: "c" },
        },
        text: "t",
      });
      const calls: [string, (id: string) => Record<string, unknown>][] = [
        ["add_comment", ask],
        [
          "withdraw_ask",
          (id) => ({
            id: mine,
            threadId: THREAD,
            commentId: "c",
            replacedBy: { artifactId: id, threadId: THREAD, commentId: "c" },
          }),
        ],
        [
          "place_ask",
          (id) => ({
            id: mine,
            key: "k",
            homeArtifactId: id,
            threadId: THREAD,
            commentId: "c",
          }),
        ],
      ];
      for (const [name, args] of calls) {
        const a = await tool(c, name, args(mem));
        const b = await tool(c, name, args(newId()));
        expect(textOf(a), name).not.toContain("memory_folder");
        expect(textOf(a), name).toBe(textOf(b));
        expect(a.isError, name).toBe(b.isError);
      }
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
      [
        "POST",
        R.artifacts,
        {
          title: "sneak into sealed memory folder",
          format: "markdown",
          content: "nope",
          folderId: root,
        },
      ],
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
    // Stranger targeting the owner's sealed folderId on POST /api/v1/artifacts gets zero memory_folder oracle.
    const strangerSealed = await api(app, R.artifacts, strangerPat, {
      method: "POST",
      body: {
        title: "stranger probe",
        format: "markdown",
        content: "x",
        folderId: root,
      },
    });
    expect((await errOf(strangerSealed)).code).not.toBe("memory_folder");
    // Large (> 32 KiB) valid inline publish over PAT still passes the body-target guard cleanly.
    const bigOk = await api(app, R.artifacts, ownerPat, {
      method: "POST",
      body: {
        title: "large pat publish",
        format: "markdown",
        content: "a".repeat(48 * 1024),
      },
    });
    expect(bigOk.status, await bigOk.clone().text()).toBe(201);
  });

  it("a session cookie keeps delete, undelete and restore version; share and visibility stay refused", async () => {
    const own = await createSealedPage(E, owner.member, root, {
      title: "session item",
      format: "markdown",
      entry: "memory.md",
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

  it("a stranger's REST secondary targets answer the same for a memory id and a fresh id", async () => {
    const mine = await page(stranger, "theirs rest");
    const reqs: [string, string, (id: string) => unknown][] = [
      ["POST", R.uploads, (id) => ({ artifactId: id, path: "a.txt", size: 1 })],
      [
        "PUT",
        R.askSlot(mine, "k"),
        (id) => ({ homeArtifactId: id, threadId: THREAD, commentId: "c" }),
      ],
    ];
    for (const [method, path, mkBody] of reqs) {
      const a = await api(app, path, strangerPat, {
        method,
        body: mkBody(mem),
      });
      const b = await api(app, path, strangerPat, {
        method,
        body: mkBody(newId()),
      });
      expect(a.status, path).toBe(b.status);
      expect(await a.text(), path).toBe(await b.text());
    }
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

// Review of #3888: the guard reads a body-target route's body once, with the
// route's own cap, and shares it with the handler.
describe("REST body targets: one bounded read", () => {
  const CAP = 32 * 1024;
  const slotPath = () => R.askSlot(own2, "bounded");
  const slotBody = (home: string) => ({
    homeArtifactId: home,
    threadId: THREAD,
    commentId: "c",
  });
  const raw = (
    path: string,
    pat: string,
    method: string,
    body: BodyInit,
    headers: Record<string, string> = {},
  ) =>
    fetchAndWait(
      app,
      new Request(`http://app.localhost${path}`, {
        method,
        headers: {
          authorization: `Bearer ${pat}`,
          "x-oa-request": "1",
          "content-type": "application/json",
          ...headers,
        },
        body,
        // @ts-expect-error workerd and Node need it for a stream body
        duplex: "half",
      }),
    );
  /** A stream of `n` 1 KiB chunks, counting how many were pulled. */
  const stream = (n: number) => {
    const state = { pulled: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (state.pulled >= n) return ctl.close();
        state.pulled++;
        ctl.enqueue(new Uint8Array(1024).fill(32));
      },
    });
    return { body, state };
  };
  const slotRows = async () =>
    (
      await E.DB.prepare(
        "select count(*) n from artifact_ask_slots where artifact_id in (?, ?)",
      )
        .bind(own2, mem)
        .first<{ n: number }>()
    )?.n;

  it("a stream with no Content-Length over the cap gets the route's 413, read only up to the cap", async () => {
    const { body, state } = stream(4096); // 4 MiB offered
    const r = await raw(slotPath(), ownerPat, "PUT", body);
    expect(r.status).toBe(413);
    expect((await errOf(r)).code).toBe("too_large");
    // The guard stopped at the cap (plus a chunk or two of read-ahead).
    expect(state.pulled).toBeLessThan(CAP / 1024 + 8);
    expect(await slotRows()).toBe(0);
  });

  it("an oversized body is 413 for each body-target route", async () => {
    const big = JSON.stringify({ pad: "x".repeat(CAP + 1) });
    for (const [m, p] of [
      ["PUT", slotPath()],
      ["POST", R.uploads],
    ] as const) {
      const r = await raw(p, ownerPat, m, big);
      expect(r.status, p).toBe(413);
    }
  });

  it("a declared Content-Length over the cap is 413 without reading the body", async () => {
    const { body, state } = stream(4);
    const r = await raw(slotPath(), ownerPat, "PUT", body, {
      "content-length": String(CAP + 1),
    });
    expect(r.status).toBe(413);
    expect(state.pulled).toBeLessThan(4);
  });

  it("malformed JSON keeps the route's 400", async () => {
    for (const [m, p] of [
      ["PUT", slotPath()],
      ["POST", R.uploads],
    ] as const) {
      const r = await raw(p, ownerPat, m, "{nope");
      expect(r.status, p).toBe(400);
      expect((await errOf(r)).code, p).toBe("bad_request");
    }
  });

  it("alternate encodings: a form body is the route's 400; JSON under another content type is read and guarded", async () => {
    const form = new URLSearchParams({ homeArtifactId: mem }).toString();
    const f = await raw(slotPath(), ownerPat, "PUT", form, {
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(f.status).toBe(400);
    const text = JSON.stringify(slotBody(mem));
    for (const type of ["text/plain", "application/vnd.api+json"]) {
      const r = await raw(slotPath(), ownerPat, "PUT", text, {
        "content-type": type,
      });
      expect(r.status, type).toBe(403);
      expect((await errOf(r)).code, type).toBe("memory_folder");
    }
    expect(await slotRows()).toBe(0);
  });

  it("a refusal writes no slot row; the same PAT request for an ordinary page does", async () => {
    // A real ask on the memory page and on an ordinary one, posted as the
    // owner (the comments route drops `ask` from a person's REST post, so the
    // service call stands in for the owner's own session here).
    const ask = async (id: string) => {
      const t = await addThread(
        E,
        { id, format: "markdown", currentVersion: 1 } as never,
        { kind: "user", id: owner.userId, typed: true },
        { userId: owner.userId, short: "v1", owner: true, moderator: true },
        {
          anchor: { kind: "note" },
          body: "Keep this?",
          ask: {
            question: "Keep this?",
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
            to: [{ key: owner.userId }],
          },
        },
        { moderator: true },
      );
      return {
        threadId: t.id,
        commentId: t.comments[t.comments.length - 1]?.id ?? "",
      };
    };
    const { threadId, commentId } = await ask(mem);
    expect(commentId).not.toBe("");
    // The control: an ordinary page's ask, the same PAT PUT, writes a row.
    const o = await ask(own2);
    const before = await slotRows();
    const okPut = await api(app, R.askSlot(own2, "control"), ownerPat, {
      method: "PUT",
      body: {
        homeArtifactId: own2,
        threadId: o.threadId,
        commentId: o.commentId,
      },
    });
    expect(okPut.status, await okPut.clone().text()).toBe(200);
    expect(await slotRows()).toBe((before ?? 0) + 1);
    const withMem = await slotRows();
    const r = await api(app, R.askSlot(own2, "refused"), ownerPat, {
      method: "PUT",
      body: { homeArtifactId: mem, threadId, commentId },
    });
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("memory_folder");
    expect(await slotRows()).toBe(withMem);
    const row = await E.DB.prepare(
      "select count(*) n from artifact_ask_slots where slot_key = 'refused'",
    ).first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("withdraw: replacedBy.artifactId on a memory page is memory_folder; an ordinary id gets the handler's answer", async () => {
    const body = (artifactId: string) => ({
      replacedBy: { artifactId, threadId: THREAD, commentId: "c" },
    });
    const path = R.commentWithdraw(own2, THREAD, "c");
    const r = await api(app, path, ownerPat, {
      method: "POST",
      body: body(mem),
    });
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("memory_folder");
    const ctl = await api(app, path, ownerPat, {
      method: "POST",
      body: body(own2),
    });
    expect((await errOf(ctl)).code).not.toBe("memory_folder");
  });

  it("sites PUT: body.artifactId on a memory page is memory_folder; an ordinary id gets the handler's answer", async () => {
    // Binding a site is an org policy (sites.manage): an owner-role member.
    const boss = await login(`mg-boss-${tag}@x.com`, "owner");
    const bossPat = (await createPat(E, boss.userId, "mg")).token;
    const bossMember = (await getUser(E, boss.userId)) as Member;
    const bossRoot = (await createSealedFolder(E, boss.userId, null, "Memory"))
      .id;
    const bossMem = (
      await createSealedPage(E, bossMember, bossRoot, {
        title: "boss memory",
        format: "markdown",
        entry: "memory.md",
        content: "x",
      } as never)
    ).id;
    const bossPage = await page({ ...boss, member: bossMember } as never, "p");
    const path = R.site("memory-guard.example.com");
    const r = await api(app, path, bossPat, {
      method: "PUT",
      body: { artifactId: bossMem, mode: "single" },
    });
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("memory_folder");
    const ctl = await api(app, path, bossPat, {
      method: "PUT",
      body: { artifactId: bossPage, mode: "single" },
    });
    expect((await errOf(ctl)).code).not.toBe("memory_folder");
  });

  it("a valid request's body is still read by the handler: an ordinary upload is created", async () => {
    const r = await api(app, R.uploads, ownerPat, {
      method: "POST",
      body: { artifactId: own2, path: "a.txt", size: 1 },
    });
    expect(r.status).toBe(201);
  });

  it("a stranger still gets the route's own answer for a body target, with the body shared", async () => {
    const r = await api(app, slotPath(), strangerPat, {
      method: "PUT",
      body: slotBody(mem),
    });
    expect((await errOf(r)).code).not.toBe("memory_folder");
  });
});

// Review of #3888, security item 1: a page in a sealed folder stays one
// markdown memory.md on every write, whoever writes (the owner's cookie
// session included).
describe("a memory page stays one markdown memory.md", () => {
  let page1: string;
  const versionsPath = () => R.versions(page1);
  const edit = (body: object, auth: string = owner.cookie) =>
    api(app, versionsPath(), auth, { method: "POST", body });
  const current = async () =>
    (
      await E.DB.prepare("select current_version v from artifacts where id = ?")
        .bind(page1)
        .first<{ v: number }>()
    )?.v;
  const refused = async (r: Response) => {
    expect(r.status, await r.clone().text()).toBe(403);
    const e = await errOf(r);
    expect(e.code).toBe("memory_folder");
    expect(e.message).toContain("memory.md");
  };

  beforeAll(async () => {
    page1 = (
      await createSealedPage(E, owner.member, root, {
        title: "shape",
        format: "markdown",
        entry: "memory.md",
        content: "one",
      } as never)
    ).id;
  });

  it("the owner's valid markdown edit through the cookie session succeeds", async () => {
    const r = await edit({
      format: "markdown",
      entry: "memory.md",
      content: "two",
    });
    expect(r.status, await r.clone().text()).toBe(201);
    expect(await current()).toBe(2);
    const f = await api(
      app,
      R.versionFile(page1, 2, "memory.md"),
      owner.cookie,
    );
    expect(await f.text()).toBe("two");
  });

  it("an HTML version, a markdown version named otherwise, and a multi-file version are refused", async () => {
    const v = await current();
    await refused(
      await edit({ format: "html", content: "<p>x</p>", entry: "index.html" }),
    );
    await refused(
      await edit({ format: "markdown", entry: "README.md", content: "x" }),
    );
    await refused(
      await edit({
        entry: "memory.md",
        files: { "memory.md": "x", "extra.md": "y" },
      }),
    );
    await refused(
      await edit({
        entry: "memory.md",
        files: { "memory.md": "x" },
        format: "code",
      }),
    );
    expect(await current()).toBe(v);
  });

  it("an edits publish keeps the one file and is allowed", async () => {
    const r = await edit({
      edits: [{ old: "two", new: "three" }],
    });
    expect([200, 201], await r.clone().text()).toContain(r.status);
  });

  it("a version that turns a capability on is refused, with the cookie and with the PAT's service call", async () => {
    const v = await current();
    await refused(
      await edit({
        format: "markdown",
        entry: "memory.md",
        content: "x",
        capabilities: { db: true },
      }),
    );
    expect(await current()).toBe(v);
  });

  it("a settings-only publish or PATCH that turns a capability on is refused; a title change passes", async () => {
    for (const capabilities of [
      { db: true },
      { viewer: true },
      { storage: true },
    ]) {
      await expect(
        publishSettings(E, owner.member, { id: page1, capabilities } as never),
      ).rejects.toMatchObject({ code: "memory_folder" });
      await refused(
        await api(app, R.artifact(page1), owner.cookie, {
          method: "PATCH",
          body: { capabilities },
        }),
      );
    }
    const ok = await api(app, R.artifact(page1), owner.cookie, {
      method: "PATCH",
      body: { title: "shape renamed", capabilities: { db: false } },
    });
    expect(ok.status, await ok.clone().text()).toBe(200);
    const row = await E.DB.prepare(
      "select capabilities c from artifacts where id = ?",
    )
      .bind(page1)
      .first<{ c: string }>();
    expect(JSON.parse(row?.c ?? "{}")).not.toMatchObject({ db: true });
  });

  it("the SQL guard alone writes no version for a non-markdown shape or a capability on at write time", async () => {
    // The statements a race would reach after the service's pre-check passed.
    const write = async (format: "html" | "markdown", entry: string) => {
      const res = await E.DB.batch<{ current_version: number }>(
        allocateVersion(E.DB, {
          id: page1,
          now: Date.now(),
          agent: null,
          userId: owner.userId,
          format,
          entry,
          manifest: "[]",
          language: null,
          message: "race",
          ...withMemoryShapeGuard(true, format, entry),
        }),
      );
      return res[0]?.results[0]?.current_version;
    };
    const v = await current();
    expect(await write("html", "index.html")).toBeUndefined();
    expect(await write("markdown", "README.md")).toBeUndefined();
    await E.DB.prepare(
      "update artifacts set capabilities = json_patch(capabilities, '{\"storage\":true}') where id = ?",
    )
      .bind(page1)
      .run();
    expect(await write("markdown", "memory.md")).toBeUndefined();
    await E.DB.prepare(
      "update artifacts set capabilities = json_patch(capabilities, '{\"storage\":false}') where id = ?",
    )
      .bind(page1)
      .run();
    expect(await current()).toBe(v);
    expect(await write("markdown", "memory.md")).toBe((v ?? 0) + 1);
  });

  it("restore: a valid old memory.md version passes; an artificially inserted HTML or multi-file one is refused", async () => {
    const ok = await api(app, R.restoreVersion(page1, 1), owner.cookie, {
      method: "POST",
    });
    expect(ok.status, await ok.clone().text()).toBe(201);
    const entry = (path: string) => ({
      path,
      key: `x/${path}`,
      size: 1,
      contentType: "text/plain",
    });
    const rows: [number, string, string, string[]][] = [
      [900, "html", "index.html", ["index.html"]],
      [901, "markdown", "memory.md", ["memory.md", "extra.md"]],
      [902, "markdown", "README.md", ["README.md"]],
    ];
    for (const [v, format, ent, paths] of rows)
      await E.DB.prepare(
        "insert into versions (artifact_id, version, entry, manifest, format, created_by, created_at) values (?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(
          page1,
          v,
          ent,
          JSON.stringify(paths.map(entry)),
          format,
          owner.userId,
          Date.now(),
        )
        .run();
    const before = await current();
    for (const [v] of rows)
      await refused(
        await api(app, R.restoreVersion(page1, v), owner.cookie, {
          method: "POST",
        }),
      );
    expect(await current()).toBe(before);
  });

  it("an ordinary page is unaffected: HTML versions and capabilities still work", async () => {
    const r = await api(app, R.versions(own2), owner.cookie, {
      method: "POST",
      body: {
        format: "html",
        content: "<p>ok</p>",
        capabilities: { db: true },
      },
    });
    expect(r.status, await r.clone().text()).toBe(201);
  });

  it("Codex v3 Finding 8: REST POST /api/v1/artifacts and MCP publish_artifact targeting owner sealed Memory folder via folderPath return memory_folder (and zero oracle for strangers)", async () => {
    const proj = await createSealedFolder(E, owner.userId, root, "proj-path");
    expect(proj.id).toBeTruthy();

    // REST PAT targeting root sealed folder via folderPath (exact & case-insensitive) -> 403 memory_folder
    for (const folderPath of ["Memory", "memory", "Memory/proj-path"]) {
      const res = await fetchAndWait(
        app,
        new Request(`http://app.test${R.artifacts}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerPat}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            title: "via folderPath",
            format: "markdown",
            content: "blocked",
            folderPath,
          }),
        }),
      );
      expect(res.status, folderPath).toBe(403);
      expect((await errOf(res)).code, folderPath).toBe("memory_folder");
    }

    // MCP publish_artifact targeting owner sealed folder via folderPath -> memory_folder
    const mcpRes = await tool(client, "publish_artifact", {
      title: "via mcp folderPath",
      format: "markdown",
      content: "blocked",
      folderPath: "Memory/proj-path",
    });
    isErr(mcpRes, "memory_folder", textOf(mcpRes));

    // Stranger (who has no sealed Memory folder) gets 404 not_found, never a memory_folder oracle!
    const strangerRes = await fetchAndWait(
      app,
      new Request(`http://app.test${R.artifacts}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${strangerPat}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "stranger probe",
          format: "markdown",
          content: "probe",
          folderPath: "Memory",
        }),
      }),
    );
    expect(strangerRes.status).toBe(404);
    expect((await errOf(strangerRes)).code).toBe("not_found");
  });
});

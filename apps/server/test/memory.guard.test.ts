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
        // A stranger is left to the route or tool's own authorization.
        await expect(
          refuseMemoryWrite(E, stranger.userId, ids),
        ).resolves.toBeUndefined();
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
  const versionOf = async (id: string) =>
    (
      await E.DB.prepare("select updated_at u from artifacts where id = ?")
        .bind(id)
        .first<{ u: number }>()
    )?.u;

  it("a stream with no Content-Length over the cap gets the route's 413, read only up to the cap", async () => {
    const { body, state } = stream(4096); // 4 MiB offered
    const r = await raw(slotPath(), ownerPat, "PUT", body);
    expect(r.status).toBe(413);
    expect((await errOf(r)).code).toBe("too_large");
    // The guard stopped at the cap (plus a chunk or two of read-ahead).
    expect(state.pulled).toBeLessThan(CAP / 1024 + 8);
    expect(await slotRows()).toBe(0);
  });

  it("an oversized declared length is 413 for each body-target route", async () => {
    const big = JSON.stringify({ pad: "x".repeat(CAP + 1) });
    for (const [m, p] of [
      ["PUT", slotPath()],
      ["POST", R.uploads],
    ] as const) {
      const r = await raw(p, ownerPat, m, big);
      expect(r.status, p).toBe(413);
    }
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

  it("a refusal leaves the primary and the secondary target unchanged", async () => {
    const before = [await versionOf(own2), await versionOf(mem)];
    const r = await api(app, slotPath(), ownerPat, {
      method: "PUT",
      body: slotBody(mem),
    });
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("memory_folder");
    expect([await versionOf(own2), await versionOf(mem)]).toEqual(before);
    expect(await slotRows()).toBe(0);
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

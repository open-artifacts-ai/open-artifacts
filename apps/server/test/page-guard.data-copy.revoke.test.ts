import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { type Member, newId, R } from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { authorize, callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { publish } from "../src/services/artifacts.js";
import { addThread, listComments } from "../src/services/comments.js";
import { copyArtifact } from "../src/services/copy.js";
import { recheckAccess } from "../src/services/page-reads.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { raced } from "./db-race.js";
import { api, login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

// The page's data store, a copy of a page, and the recheck itself (#3898, round
// 2): content that is fetched after authorize() is released only after a
// recheck made after the fetch, and the recheck sees the caller as they are now.
// A hook runs inside the statement named, so there is no sleep.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
const SECRET = "SECRET-after-revoke";
// The recheck's own statement, and the access statement (the one that joins shares).
const RECHECK = /select 1 as ok from artifacts a where a\.id = \?/;
const ACCESS = /left join "shares"/;

type U = { userId: string; member: Member; email: string; cookie: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  return {
    userId: l.userId,
    cookie: l.cookie,
    email,
    member: (await getUser(E, l.userId)) as Member,
  };
}
const notFound = (e: unknown) => {
  expect(e).toBeInstanceOf(ApiError);
  expect((e as ApiError).code).toBe("not_found");
};
const revoke = (id: string, u: U) =>
  E.DB.prepare("delete from shares where artifact_id = ? and email = ?")
    .bind(id, u.email)
    .run()
    .then(() => undefined);

describe("the page's data store: REST and MCP reads recheck after the store answers", () => {
  let client: Client | null = null;
  afterEach(async () => {
    if (client) await close(client);
    client = null;
  });

  async function page() {
    const owner = await mk(`pd-owner-${newId().slice(0, 4)}`);
    const reader = await mk(`pd-reader-${newId().slice(0, 4)}`);
    const id = (
      await publish(
        E,
        owner.member,
        {
          title: "d",
          format: "html",
          content: "<p>x</p>",
          capabilities: { db: true, viewer: true, storage: true },
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "viewer",
    });
    const put = async (v: string) =>
      expect(
        (
          await api(app, R.dataDoc(id, "c", "d1"), owner.cookie, {
            method: "PUT",
            body: { v },
          })
        ).status,
      ).toBe(200);
    await put("before");
    return { id, owner, reader, put };
  }

  it("REST: a revoke and a write after the check, before the read: 404, no words", async () => {
    const { id, reader, put } = await page();
    let fired = false;
    const e2 = raced(E, ACCESS, "after", async () => {
      fired = true;
      await revoke(id, reader);
      await put(SECRET);
    });
    const res = await api(app, R.dataDoc(id, "c", "d1"), reader.cookie, {}, e2);
    expect(fired).toBe(true);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(SECRET);
  });

  it("REST: a revoke between the read and the release: 404, the fetched words are dropped", async () => {
    const { id, reader } = await page();
    const e2 = raced(E, RECHECK, "before", () => revoke(id, reader));
    const res = await api(app, R.dataDoc(id, "c", "d1"), reader.cookie, {}, e2);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("before");
  });

  it("REST control: access kept, the write after the check is served", async () => {
    const { id, reader, put } = await page();
    let fired = false;
    const e2 = raced(E, ACCESS, "after", async () => {
      fired = true;
      await put(SECRET);
    });
    const res = await api(app, R.dataDoc(id, "c", "d1"), reader.cookie, {}, e2);
    expect(fired).toBe(true);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(SECRET);
  });

  it("REST: list, count and query recheck too", async () => {
    const { id, reader } = await page();
    const hit = async (res: Response) => {
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("before");
    };
    await hit(
      await api(
        app,
        R.dataCollection(id, "c"),
        reader.cookie,
        {},
        raced(E, RECHECK, "before", () => revoke(id, reader)),
      ),
    );
  });

  async function asReader(reader: U, e: Env) {
    const { token } = await createPat(
      E,
      reader.userId,
      `pd-${newId().slice(0, 4)}`,
    );
    client = await connect(token, { env: e });
    return client;
  }

  it("MCP artifact_data_get / list / query: a revoke and a write between the read and the release: an error, no words", async () => {
    const { id, reader, put } = await page();
    let fired = false;
    const c = await asReader(
      reader,
      raced(E, ACCESS, "after", async () => {
        fired = true;
        await revoke(id, reader);
        await put(SECRET);
      }),
    );
    const r = await tool(c, "artifact_data_get", {
      id,
      collection: "c",
      docId: "d1",
    });
    expect(fired).toBe(true);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r)).not.toContain("before");
  });

  for (const [name, args] of [
    ["artifact_data_list", { collection: "c" }],
    ["artifact_data_query", { collection: "c", query: {} }],
  ] as const) {
    it(`MCP ${name}: a revoke between the read and the release is an error; access kept, the write is served`, async () => {
      const a = await page();
      const c = await asReader(
        a.reader,
        raced(E, RECHECK, "before", () => revoke(a.id, a.reader)),
      );
      const r = await tool(c, name, { id: a.id, ...args });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain("before");
      await close(c);
      client = null;

      const b = await page();
      const c2 = await asReader(
        b.reader,
        raced(E, ACCESS, "after", () => b.put(SECRET)),
      );
      const ok = await tool(c2, name, { id: b.id, ...args });
      expect(ok.isError, textOf(ok)).toBeFalsy();
      expect(JSON.stringify(ok)).toContain(SECRET);
    });
  }
});

describe("copyArtifact: a revoke in the middle copies nothing", () => {
  async function source() {
    const owner = await mk(`cp-owner-${newId().slice(0, 4)}`);
    const copier = await mk(`cp-copier-${newId().slice(0, 4)}`);
    const id = (
      await publish(
        E,
        owner.member,
        {
          title: "doc",
          format: "html",
          content: "<p>x</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await putShare(E, owner.member, id, {
      email: copier.email,
      role: "viewer",
    });
    const say = (body: string) =>
      addThread(
        E,
        { id, format: "html", currentVersion: 1 } as never,
        { kind: "user", id: owner.userId, typed: true } as never,
        { userId: owner.userId, short: null, moderator: true } as never,
        { anchor: { kind: "note" }, body },
        { moderator: true },
      ).then(() => undefined);
    await say("first words");
    const copies = async () =>
      (
        await E.DB.prepare(
          "select count(*) as n from artifacts where copied_from_id = ?",
        )
          .bind(id)
          .first<{ n: number }>()
      )?.n;
    return { id, owner, copier, say, copies };
  }

  it("control: access kept, a comment added mid-copy is copied", async () => {
    const { id, copier, say } = await source();
    const e2 = raced(E, /from versions v\b/, "before", () => say(SECRET));
    const copy = await copyArtifact(
      e2,
      copier.member,
      id,
      { copyComments: true } as never,
      null,
    );
    const p = await authorize(
      E,
      callerOf(copier.member),
      copy.id,
      "comments.read",
    );
    const out = JSON.stringify(
      await listComments(E, p, "all", {
        userId: copier.userId,
        short: null,
        moderator: true,
      } as never),
    );
    expect(out).toContain(SECRET);
  });

  it("a revoke before the versions row is read: not found, nothing copied", async () => {
    const { id, copier, say, copies } = await source();
    const e2 = raced(E, /from versions v\b/, "before", async () => {
      await revoke(id, copier);
      await say(SECRET);
    });
    notFound(
      await copyArtifact(
        e2,
        copier.member,
        id,
        { copyComments: true } as never,
        null,
      ).catch((e: unknown) => e),
    );
    expect(await copies()).toBe(0);
  });

  it("no comments asked: a revoke after the source is read, before the commit, is caught by the last recheck", async () => {
    const { id, copier, copies } = await source();
    let rechecks = 0;
    const e2 = raced(E, RECHECK, "before", async () => {
      rechecks++;
      await revoke(id, copier);
    });
    notFound(
      await copyArtifact(e2, copier.member, id, {} as never, null).catch(
        (e: unknown) => e,
      ),
    );
    expect(rechecks).toBe(1);
    expect(await copies()).toBe(0);
  });

  it("a revoke after the sources are read, before the commit: not found, nothing copied", async () => {
    const { id, copier, say, copies } = await source();
    // The last recheck is the statement the hook sits before.
    let rechecks = 0;
    const e2 = raced(E, RECHECK, "before", async () => {
      rechecks++;
      await revoke(id, copier);
      await say(SECRET);
    });
    notFound(
      await copyArtifact(
        e2,
        copier.member,
        id,
        { copyComments: true } as never,
        null,
      ).catch((e: unknown) => e),
    );
    expect(rechecks).toBe(1);
    expect(await copies()).toBe(0);
  });
});

describe("recheckAccess sees the caller as they are now", () => {
  async function teamPage() {
    const owner = await mk(`rc-owner-${newId().slice(0, 4)}`);
    const member = await mk(`rc-member-${newId().slice(0, 4)}`);
    const id = (
      await publish(
        E,
        owner.member,
        { title: "t", format: "html", content: "<p>x</p>" } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await E.DB.prepare("update artifacts set visibility = 'team' where id = ?")
      .bind(id)
      .run();
    return { id, member };
  }

  it("control: nothing changed, the recheck passes", async () => {
    const { id, member } = await teamPage();
    const proof = await authorize(
      E,
      callerOf(member.member),
      id,
      "comments.read",
    );
    await expect(
      recheckAccess(E, proof, "comments.read"),
    ).resolves.toBeUndefined();
  });

  it("a demotion to guest after authorize: the recheck refuses, as a fresh authorize does", async () => {
    const { id, member } = await teamPage();
    const proof = await authorize(
      E,
      callerOf(member.member),
      id,
      "comments.read",
    );
    await E.DB.prepare("update users set role = 'guest' where id = ?")
      .bind(member.userId)
      .run();
    const fresh = callerOf((await getUser(E, member.userId)) as Member);
    notFound(
      await authorize(E, fresh, id, "comments.read").catch((e: unknown) => e),
    );
    notFound(
      await recheckAccess(E, proof, "comments.read").catch((e: unknown) => e),
    );
  });
});

describe("GET content-url: whether a version exists is read under the guard", () => {
  it("a revoke and a new version after the check: no URL for the version that only came into being after access ended", async () => {
    const owner = await mk(`cu-owner-${newId().slice(0, 4)}`);
    const reader = await mk(`cu-reader-${newId().slice(0, 4)}`);
    const id = (
      await publish(
        E,
        owner.member,
        { title: "c", format: "html", content: "<p>v1</p>" } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "viewer",
    });
    const ok = await api(app, R.contentUrl(id, 1), reader.cookie);
    expect(ok.status).toBe(200);
    const e2 = raced(E, /from versions v\b/, "before", async () => {
      await revoke(id, reader);
      await publish(
        E,
        owner.member,
        { id, format: "html", content: "<p>v2 secret</p>" } as never,
        null,
        undefined,
        "any",
      );
    });
    const res = await api(app, R.contentUrl(id, 2), reader.cookie, {}, e2);
    expect(res.status).toBe(404);
  });
});

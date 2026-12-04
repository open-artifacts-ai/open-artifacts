import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { type BusNotice, type Member, newId } from "@oa/shared";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { authorize, callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { listHeld } from "../src/services/agent-requests.js";
import { publish } from "../src/services/artifacts.js";
import {
  installDelivery,
  type NoticeDelivery,
} from "../src/services/bus-delivery.js";
import { getChatPicture, listChat } from "../src/services/chat.js";
import { getPicture } from "../src/services/comment-pictures.js";
import {
  addThread,
  artifactAgents,
  type CommentViewer,
  type CommentWho,
  editComment,
  listComments,
  listThread,
} from "../src/services/comments.js";
import { editDoc } from "../src/services/doc-edit.js";
import { DOC_SWITCH } from "../src/services/doc-switch.js";
import { follow } from "../src/services/follows.js";
import {
  docMarkdownFor,
  thumbnailFor,
  versionFileFor,
} from "../src/services/page-reads.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { raced } from "./db-race.js";
import { login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

// A revoke between the stages of one read releases nothing that stage would
// have shown: the version manifest and the held items are selected under the
// guard in their own statement, and the words fetched from the Durable Object
// are released only after a recheck made after the fetch (#3898).

const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

class FakeBus implements NoticeDelivery {
  async deliver(_e: Env, _u: string, _n: BusNotice) {
    return "delivered" as const;
  }
}
let prev: NoticeDelivery;
beforeAll(() => {
  prev = installDelivery(new FakeBus());
});
afterAll(() => installDelivery(prev));
beforeEach(async () => {
  await E.DB.prepare(
    "delete from counters where key like 'notice:mention:%'",
  ).run();
});

type U = { userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  return {
    userId: l.userId,
    member: (await getUser(E, l.userId)) as Member,
    email,
  };
}
let owner: U;
let editor: U;
let reader: U;
beforeAll(async () => {
  owner = await mk("pg-owner");
  editor = await mk("pg-editor");
  reader = await mk("pg-reader");
});

const view = (u: U): CommentViewer => ({
  userId: u.userId,
  short: null,
  moderator: true,
});
const typed = (u: U): CommentWho => ({
  kind: "user",
  id: u.userId,
  typed: true,
});
const revoke = (id: string, u: U) =>
  E.DB.prepare("delete from shares where artifact_id = ? and email = ?")
    .bind(id, u.email)
    .run()
    .then(() => undefined);
const newPage = async (content: string) =>
  (
    await publish(
      E,
      owner.member,
      { title: "doc", format: "html", content } as never,
      null,
      undefined,
      "create",
    )
  ).id;

describe("versionFileFor: the manifest is selected under the guard", () => {
  const as = (id: string) =>
    authorize(E, callerOf(reader.member), id, "version.file");
  const text = async (r: { body: R2ObjectBody }) => await r.body.text();

  it("serves the version while access holds", async () => {
    const id = await newPage("<p>v1</p>");
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "viewer",
    });
    const proof = await as(id);
    const got = await versionFileFor(E, proof, 1, "index.html");
    expect(await text(got)).toBe("<p>v1</p>");
  });

  it("a revoke and a new version after authorize: the new version is not served", async () => {
    const id = await newPage("<p>v1</p>");
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "viewer",
    });
    const proof = await as(id);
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
    const err = await versionFileFor(e2, proof, 2, "index.html").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("not_found");
    // The version exists: the owner reads it, so the refusal is the guard's.
    const ownerProof = await authorize(
      E,
      callerOf(owner.member),
      id,
      "version.file",
    );
    expect(
      await text(await versionFileFor(E, ownerProof, 2, "index.html")),
    ).toBe("<p>v2 secret</p>");
  });
});

describe("listHeld: items under the guard, words rechecked after the fetch", () => {
  /** A page the reader may open, with a held mention of the reader's agent by the editor. */
  async function held() {
    const id = await newPage("<p>x</p>");
    await putShare(E, owner.member, id, {
      email: editor.email,
      role: "editor",
    });
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "viewer",
    });
    await follow(E, reader.userId, { namespace: "ns-r", name: "Claude" }, id);
    const key = (await artifactAgents(E, id, editor.userId)).find((x) =>
      x.name.startsWith("Claude"),
    )?.key as string;
    await addThread(
      E,
      { id, format: "html", currentVersion: 1 } as never,
      typed(editor),
      view(editor),
      { anchor: { kind: "note" }, body: "first words", mentions: [{ key }] },
      { moderator: true },
    );
    return id;
  }
  const mine = async (e: Env, id: string) =>
    (await listHeld(e, reader.userId)).requests.filter(
      (r) => r.artifact.id === id,
    );
  const itemRow = (id: string) =>
    E.DB.prepare(
      `select i.thread_id, i.comment_id from held_request_items i
         join held_requests r on r.id = i.request_id where r.artifact_id = ?`,
    )
      .bind(id)
      .first<{ thread_id: string; comment_id: string }>();

  it("lists the request with its current words while access holds", async () => {
    const id = await held();
    const got = await mine(E, id);
    expect(got).toHaveLength(1);
    expect(got[0]?.items[0]?.body).toBe("first words");
  });

  it("a revoke after the requests statement: no item is selected", async () => {
    const id = await held();
    const e2 = raced(E, /select r\.id, r\.sender_id/, "after", () =>
      revoke(id, reader),
    );
    expect(await mine(e2, id)).toEqual([]);
  });

  it("a revoke and an edit after the items statement: the new words are not returned", async () => {
    const id = await held();
    const row = await itemRow(id);
    expect(row).toBeTruthy();
    const e2 = raced(E, /select i\.id, i\.request_id/, "after", async () => {
      await revoke(id, reader);
      await editComment(
        E,
        id,
        row?.thread_id as string,
        row?.comment_id as string,
        typed(editor),
        view(editor),
        "edited secret words",
      );
    });
    const out = (await listHeld(e2, reader.userId)).requests.filter(
      (r) => r.artifact.id === id,
    );
    expect(out).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("edited secret words");
  });

  it("a restriction made after the items statement hides the request (the receiver is reloaded)", async () => {
    const id = await held();
    // The reader reads through the team now, not a share: a restriction ends it.
    await E.DB.prepare("update artifacts set visibility = 'team' where id = ?")
      .bind(id)
      .run();
    await E.DB.prepare("delete from shares where artifact_id = ? and email = ?")
      .bind(id, reader.email)
      .run();
    expect(await mine(E, id)).toHaveLength(1);
    const e2 = raced(E, /select i\.id, i\.request_id/, "after", async () => {
      await E.DB.prepare("update users set restricted_manual = 1 where id = ?")
        .bind(reader.userId)
        .run();
    });
    try {
      expect(await mine(e2, id)).toEqual([]);
    } finally {
      await E.DB.prepare("update users set restricted_manual = 0 where id = ?")
        .bind(reader.userId)
        .run();
    }
  });

  it("an edit alone (access kept) is shown: the recheck omits only what access no longer allows", async () => {
    const id = await held();
    const row = await itemRow(id);
    const e2 = raced(E, /select i\.id, i\.request_id/, "after", async () => {
      await editComment(
        E,
        id,
        row?.thread_id as string,
        row?.comment_id as string,
        typed(editor),
        view(editor),
        "edited words",
      );
    });
    const got = await mine(e2, id);
    expect(got).toHaveLength(1);
    expect(got[0]?.items[0]?.body).toBe("edited words");
  });
});

// -- Mutable content fetched from a store after authorize() is released only
// after a recheck made AFTER the fetch (recheckAccess, built into the
// wrappers). `RECHECK` is the recheck's own statement: a hook "before" it runs
// after the store was read and before anything is released.
const RECHECK = /select 1 as ok from artifacts a where a\.id = \?/;
const EDITED = "edited secret words";
const notFound = (e: unknown) => {
  expect(e).toBeInstanceOf(ApiError);
  expect((e as ApiError).code).toBe("not_found");
};

/** A page the reader may comment on and read, with one comment by the owner. */
async function commented() {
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
  await putShare(E, owner.member, id, { email: reader.email, role: "viewer" });
  const t = await addThread(
    E,
    { id, format: "html", currentVersion: 1 } as never,
    typed(owner),
    view(owner),
    { anchor: { kind: "note" }, body: "first words" },
    { moderator: true },
  );
  const commentId = t.comments[0]?.id as string;
  const edit = async () => {
    await editComment(
      E,
      id,
      t.id,
      commentId,
      typed(owner),
      view(owner),
      EDITED,
    );
  };
  return { id, threadId: t.id, edit };
}

describe("ordinary comment reads (REST list and thread): revoke, then edit", () => {
  const proofOf = (id: string) =>
    authorize(E, callerOf(reader.member), id, "comments.read");
  const list = (e: Env, p: Awaited<ReturnType<typeof proofOf>>) =>
    listComments(e, p, "all", view(reader));
  const thread = (e: Env, p: Awaited<ReturnType<typeof proofOf>>, t: string) =>
    listThread(e, p, view(reader), t);

  it("control: access kept, an edit after authorize is shown (list and thread)", async () => {
    const { id, threadId, edit } = await commented();
    const p = await proofOf(id);
    await edit();
    expect(JSON.stringify(await list(E, p))).toContain(EDITED);
    expect(JSON.stringify(await thread(E, p, threadId))).toContain(EDITED);
  });

  it("a revoke and an edit after authorize: nothing is returned (list and thread)", async () => {
    const { id, threadId, edit } = await commented();
    const p = await proofOf(id);
    await revoke(id, reader);
    await edit();
    notFound(await list(E, p).catch((e: unknown) => e));
    notFound(await thread(E, p, threadId).catch((e: unknown) => e));
  });

  it("a revoke between the fetch and the release: the fetched threads are dropped", async () => {
    const { id, threadId, edit } = await commented();
    const p = await proofOf(id);
    const hook = () =>
      raced(E, RECHECK, "before", async () => {
        await revoke(id, reader);
        await edit();
      });
    notFound(await list(hook(), p).catch((e: unknown) => e));
    // The hook fires once per env: a fresh one for the thread read.
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "viewer",
    });
    const p2 = await proofOf(id);
    notFound(await thread(hook(), p2, threadId).catch((e: unknown) => e));
  });

  it("control: an edit between the fetch and the release, access kept, is released", async () => {
    const { id, edit } = await commented();
    const p = await proofOf(id);
    const e2 = raced(E, RECHECK, "before", edit);
    const out = await list(e2, p);
    expect(out.threads).toHaveLength(1);
  });
});

describe("MCP list_comments: revoke, then edit", () => {
  let client: Client | null = null;
  afterEach(async () => {
    if (client) await close(client);
    client = null;
  });
  const asReader = async (e: Env) => {
    const { token } = await createPat(
      E,
      reader.userId,
      `pg-${newId().slice(0, 4)}`,
    );
    client = await connect(token, { env: e });
    return client;
  };

  it("a revoke and an edit between the fetch and the release: an error, no words", async () => {
    const { id, edit } = await commented();
    const c = await asReader(
      raced(E, RECHECK, "before", async () => {
        await revoke(id, reader);
        await edit();
      }),
    );
    const r = await tool(c, "list_comments", { id });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain(EDITED);
    expect(JSON.stringify(r)).not.toContain("first words");
  });

  it("control: access kept, the same hook with an edit only returns the page's threads", async () => {
    const { id, edit } = await commented();
    const c = await asReader(raced(E, RECHECK, "before", edit));
    const r = await tool(c, "list_comments", { id });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(JSON.stringify(r)).toContain("first words");
  });
});

describe("the current document (MCP get_artifact, docMarkdownFor): revoke, then edit", () => {
  const savedPlan = (env as { PLAN?: string }).PLAN;
  let client: Client | null = null;
  beforeAll(() => {
    (env as { PLAN?: string }).PLAN = "paid";
    DOC_SWITCH.creation = true;
  });
  afterAll(() => {
    (env as { PLAN?: string }).PLAN = savedPlan;
    DOC_SWITCH.creation = false;
  });
  afterEach(async () => {
    if (client) await close(client);
    client = null;
  });
  const REPLACE = [{ op: "replace", quote: "Friday", with: "Monday" }];
  async function doc() {
    const id = (
      await publish(
        E,
        owner.member,
        {
          title: "doc",
          format: "doc",
          content: "# Plan\n\nShip it on Friday.\n",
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
    const edit = () =>
      editDoc(E, owner.member, null, id, { ops: REPLACE } as never);
    return { id, edit };
  }
  const asReader = async (e: Env) => {
    const { token } = await createPat(
      E,
      reader.userId,
      `pgd-${newId().slice(0, 4)}`,
    );
    client = await connect(token, { env: e });
    return client;
  };

  it("control: access kept, the unsaved edit is returned", async () => {
    const { id, edit } = await doc();
    await edit();
    const c = await asReader(E);
    const r = await tool(c, "get_artifact", { id, includeContent: true });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(JSON.stringify(r)).toContain("Monday");
  });

  it("a revoke and an unsaved edit after authorize: docMarkdownFor returns nothing", async () => {
    const { id, edit } = await doc();
    const p = await authorize(E, callerOf(reader.member), id, "view");
    await revoke(id, reader);
    await edit();
    const err = await docMarkdownFor(E, p, "fallback").catch((e: unknown) => e);
    notFound(err);
  });

  it("MCP: a revoke and an unsaved edit between the room read and the release: an error, no words", async () => {
    const { id, edit } = await doc();
    const c = await asReader(
      raced(E, RECHECK, "before", async () => {
        await revoke(id, reader);
        await edit();
      }),
    );
    const r = await tool(c, "get_artifact", { id, includeContent: true });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain("Monday");
    expect(JSON.stringify(r)).not.toContain("Friday");
  });
});

describe("the thumbnail (a replaceable R2 key): revoke, then replace", () => {
  const key = (id: string) => `thumbs/${id}.webp`;
  async function withThumb() {
    const id = await newPage("<p>t</p>");
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "viewer",
    });
    await E.DB.prepare("update artifacts set has_thumbnail = 1 where id = ?")
      .bind(id)
      .run();
    await E.FILES.put(key(id), "old thumbnail");
    const replace = () =>
      E.FILES.put(key(id), "new secret thumbnail").then(() => undefined);
    const proof = () =>
      authorize(E, callerOf(reader.member), id, "thumbnail.read");
    return { id, replace, proof };
  }
  const bytes = async (b: R2ObjectBody) => await b.text();

  it("control: access kept, the replaced thumbnail is served", async () => {
    const { replace, proof } = await withThumb();
    const p = await proof();
    await replace();
    expect(await bytes(await thumbnailFor(E, p))).toBe("new secret thumbnail");
  });

  it("a revoke and a replace after authorize: not served", async () => {
    const { id, replace, proof } = await withThumb();
    const p = await proof();
    await revoke(id, reader);
    await replace();
    notFound(await thumbnailFor(E, p).catch((e: unknown) => e));
  });

  it("a revoke between the fetch and the release: the fetched object is dropped", async () => {
    const { id, proof } = await withThumb();
    const p = await proof();
    const e2 = raced(E, RECHECK, "before", () => revoke(id, reader));
    notFound(await thumbnailFor(e2, p).catch((e: unknown) => e));
  });
});

describe("pictures (the D1 row carries the guard): revoke, then read", () => {
  async function withPicture(table: "comment_pictures" | "chat_pictures") {
    const { id } = await commented();
    const pid = newId();
    const r2 = `pics/${pid}`;
    await E.FILES.put(r2, "picture bytes");
    if (table === "comment_pictures")
      await E.DB.prepare(
        `insert into comment_pictures (id, artifact_id, user_id, type, r2_key, bytes, w, h, comment_id, thread_id, created_at, received_at)
         values (?, ?, ?, 'image/png', ?, 13, 1, 1, 'c-attached', 't-attached', 1, 1)`,
      )
        .bind(pid, id, owner.userId, r2)
        .run();
    else {
      const mid = newId();
      await E.DB.prepare(
        `insert into chat_messages (id, artifact_id, seq, author_kind, author_ref, author_name, text, in_reply_to, done, suggested_by_page, created_at)
         values (?, ?, 1, 'user', ?, 'o', 'chat words', null, 0, 0, 1)`,
      )
        .bind(mid, id, owner.userId)
        .run();
      await E.DB.prepare(
        `insert into chat_pictures (id, artifact_id, message_id, user_id, type, r2_key, bytes, w, h, position, created_at, received_at)
         values (?, ?, ?, ?, 'image/png', ?, 13, 1, 1, 0, 1, 1)`,
      )
        .bind(pid, id, mid, owner.userId, r2)
        .run();
    }
    const proof = () =>
      authorize(E, callerOf(reader.member), id, "comments.read");
    return { id, pid, proof };
  }
  const ROW = /from comment_pictures p/;
  const CHAT_ROW = /from chat_pictures p join chat_messages m/;

  it("control: access kept, the picture is served", async () => {
    const { pid, proof } = await withPicture("comment_pictures");
    const hit = await getPicture(
      E,
      await proof(),
      pid,
      reader.userId,
      "browser",
    );
    expect(await new Response(hit.body).text()).toBe("picture bytes");
  });

  it("a revoke before the row statement: no row, not found", async () => {
    const { id, pid, proof } = await withPicture("comment_pictures");
    const p = await proof();
    const e2 = raced(E, ROW, "before", () => revoke(id, reader));
    notFound(
      await getPicture(e2, p, pid, reader.userId, "browser").catch(
        (e: unknown) => e,
      ),
    );
  });

  it("a revoke between the bytes and the release: dropped", async () => {
    const { id, pid, proof } = await withPicture("comment_pictures");
    const p = await proof();
    const e2 = raced(E, RECHECK, "before", () => revoke(id, reader));
    notFound(
      await getPicture(e2, p, pid, reader.userId, "browser").catch(
        (e: unknown) => e,
      ),
    );
  });

  it("chat: the picture row and the conversation are read under the guard", async () => {
    const { id, pid, proof } = await withPicture("chat_pictures");
    const p = await proof();
    const ok = await getChatPicture(E, p, pid);
    expect(await new Response(ok.body).text()).toBe("picture bytes");
    expect((await listChat(E, p)).messages.map((m) => m.text)).toEqual([
      "chat words",
    ]);
    const e2 = raced(E, CHAT_ROW, "before", () => revoke(id, reader));
    notFound(await getChatPicture(e2, p, pid).catch((e: unknown) => e));
    const e3 = raced(
      E,
      /from chat_messages m/,
      "before",
      async () => undefined,
    );
    await revoke(id, reader);
    notFound(await listChat(e3, p).catch((e: unknown) => e));
  });
});

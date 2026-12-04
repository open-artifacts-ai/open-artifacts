import { env } from "cloudflare:workers";
import { type BusNotice, type Member, newId } from "@oa/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authorize, callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { listHeld } from "../src/services/agent-requests.js";
import { publish } from "../src/services/artifacts.js";
import {
  installDelivery,
  type NoticeDelivery,
} from "../src/services/bus-delivery.js";
import {
  addThread,
  artifactAgents,
  type CommentViewer,
  type CommentWho,
  editComment,
} from "../src/services/comments.js";
import { follow } from "../src/services/follows.js";
import { versionFileFor } from "../src/services/page-reads.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { raced } from "./db-race.js";
import { login } from "./helpers.js";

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
    const got = await versionFileFor(
      E,
      callerOf(reader.member),
      proof,
      1,
      "index.html",
    );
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
    const err = await versionFileFor(
      e2,
      callerOf(reader.member),
      proof,
      2,
      "index.html",
    ).catch((e: unknown) => e);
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
      await text(
        await versionFileFor(
          E,
          callerOf(owner.member),
          ownerProof,
          2,
          "index.html",
        ),
      ),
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

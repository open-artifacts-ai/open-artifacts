import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { publish, softDelete } from "../src/services/artifacts.js";
import { follow, following } from "../src/services/follows.js";
import { readableTitles } from "../src/services/page-reads.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

// Readers moved onto the page guard: what they release follows the reader's
// access now, in the statement that reads it.

const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
type U = { userId: string; member: Member; email: string };
const mk = async (prefix: string): Promise<U> => {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email);
  return {
    userId: l.userId,
    member: (await getUser(E, l.userId)) as Member,
    email,
  };
};
let owner: U;
let reader: U;
let page: string;
let hidden: string;
let trashed: string;
const addr = { namespace: "github.com/acme/app", name: "a" };

const make = async (title: string) =>
  (
    await publish(
      E,
      owner.member,
      { title, format: "markdown", content: "x" } as never,
      null,
      undefined,
      "create",
    )
  ).id;

beforeAll(async () => {
  owner = await mk("pr-owner");
  reader = await mk("pr-reader");
  page = await make("Shared page");
  hidden = await make("Hidden page");
  trashed = await make("Trashed page");
  await putShare(E, owner.member, page, {
    email: reader.email,
    role: "viewer",
  });
  await putShare(E, owner.member, trashed, {
    email: reader.email,
    role: "viewer",
  });
  await softDelete(E, owner.member, trashed);
});

describe("readableTitles", () => {
  it("names only the pages the caller can read now", async () => {
    const t = await readableTitles(E, callerOf(reader.member), [
      page,
      hidden,
      trashed,
      newId(),
    ]);
    expect([...t.entries()]).toEqual([[page, "Shared page"]]);
    const mine = await readableTitles(E, callerOf(owner.member), [
      page,
      hidden,
    ]);
    expect(mine.get(hidden)).toBe("Hidden page");
    const anon = await readableTitles(E, { kind: "anonymous" }, [page, hidden]);
    expect(anon.size).toBe(0);
  });
});

describe("following() lists only pages the member can read now", () => {
  it("a follow whose access lapsed is left out, and returns with the access", async () => {
    await follow(E, reader.userId, addr, page);
    expect(
      (await following(E, reader.userId, addr)).map((x) => x.artifactId),
    ).toEqual([page]);
    await E.DB.prepare(
      "delete from shares where artifact_id = ?1 and email = ?2",
    )
      .bind(page, reader.email)
      .run();
    expect(await following(E, reader.userId, addr)).toEqual([]);
    await putShare(E, owner.member, page, {
      email: reader.email,
      role: "viewer",
    });
    expect(
      (await following(E, reader.userId, addr)).map((x) => x.artifactId),
    ).toEqual([page]);
  });
});

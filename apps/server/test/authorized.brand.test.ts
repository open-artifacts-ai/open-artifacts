import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Access,
  type Authorized,
  authorize,
  authorizedPage,
  callerOf,
} from "../src/auth/authz.js";
import { publish } from "../src/services/artifacts.js";
import {
  docMarkdownFor,
  threadFor,
  threadsFor,
  thumbnailFor,
  versionFileFor,
} from "../src/services/page-reads.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";
import { readerOf } from "./page-access.js";

// The proof a reader takes is required and names one action and one page. This
// file is covered by typecheck: every @ts-expect-error line must stay an error.

declare const plain: Access;
declare const viewProof: Authorized<"view">;
declare const commentsProof: Authorized<"comments.read">;

// Type-level only: never called.
function negativeChecks() {
  // An ordinary access record is not a proof.
  // @ts-expect-error a plain Access is not Authorized
  threadsFor(env, plain, "all");
  // @ts-expect-error a plain Access is not Authorized
  docMarkdownFor(env, plain, "");
  // @ts-expect-error a plain Access is not Authorized
  thumbnailFor(env, plain);
  // An object literal is not a proof either.
  // @ts-expect-error no brand
  threadFor(env, { artifact: { id: "x" } }, "t");
  // The wrong action.
  // @ts-expect-error a "view" proof cannot read threads
  threadsFor(env, viewProof, "all");
  // @ts-expect-error a "comments.read" proof cannot read the doc
  docMarkdownFor(env, commentsProof, "");
  // @ts-expect-error a "comments.read" proof cannot read a version file
  versionFileFor(env, callerOf(null), commentsProof, 1, "index.html");
  // A proof for page X reading page Y: there is no page id parameter to pass.
  // @ts-expect-error the reader takes no page id
  threadFor(env, commentsProof, "t", "another-page");
  // @ts-expect-error the brand cannot be written by hand
  const forged: Authorized<"view"> = { ...plain, pageId: "x" };
  return forged;
}

describe("Authorized proofs", () => {
  it("the negative type checks above are compiled by typecheck", () => {
    expect(typeof negativeChecks).toBe("function");
  });

  let owner: Member;
  let id: string;
  beforeAll(async () => {
    const { userId } = await login(
      `brand-${newId().slice(0, 6)}@x.com`,
      "owner",
    );
    owner = (await getUser(env, userId)) as Member;
    id = (
      await publish(
        env,
        owner,
        { title: "brand", format: "html", content: "<p>x</p>" } as never,
        null,
        undefined,
        "create",
      )
    ).id;
  });

  it("authorize() mints a proof for one action and one page", async () => {
    const p = await authorize(env, callerOf(owner), id, "comments.read");
    expect(authorizedPage(p, "comments.read")).toBe(id);
    expect(() => authorizedPage(p as never, "view" as never)).toThrow(
      /not authorized for "view"/,
    );
  });

  it("a cast or a copy without the brand is refused at run time", async () => {
    const forged = {
      artifact: { id },
    } as unknown as Authorized<"comments.read">;
    expect(() => authorizedPage(forged, "comments.read")).toThrow(
      /not authorized/,
    );
    await expect(threadsFor(env, forged, "all")).rejects.toThrow(
      /not authorized/,
    );
  });

  it("the page a proof names does not change when the access record is edited", async () => {
    const p = await readerOf(id);
    const moved = { ...p, artifact: { ...p.artifact, id: newId() } };
    expect(authorizedPage(moved, "comments.read")).toBe(id);
  });
});

// #4510: a create can no longer carry `shape: "signoff"`, but asks stored by an
// older release still read, take votes and feed the decision projections. This
// helper stores one the way that release did: a plain ask, then its shape set
// in the Durable Object.
import { runInDurableObject } from "cloudflare:test";
import type { Env } from "../src/env.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { addThread as createThread } from "../src/services/comments.js";

type AddThread = typeof createThread;

export async function storeSignoff(
  env: Env,
  artifactId: string,
  commentId: string,
  action?: string,
): Promise<void> {
  await runInDurableObject(
    runtimeStub(
      env,
      artifactId,
    ) as unknown as DurableObjectStub<ArtifactRuntime>,
    (_i, state) => {
      state.storage.sql.exec(
        "update comment_asks set shape = 'signoff', signoff_action = ? where comment_id = ?",
        action ?? null,
        commentId,
      );
    },
  );
}

/** addThread, except an ask carrying shape "signoff" is stored as a historical sign-off. */
export const addThread: AddThread = async (e, art, who, view, input, opts) => {
  const ask = input.ask as
    | (Record<string, unknown> & { shape?: string; signoffAction?: string })
    | undefined;
  if (ask?.shape !== "signoff")
    return createThread(e, art, who, view, input, opts);
  const { shape: _shape, signoffAction, ...plain } = ask;
  const thread = await createThread(
    e,
    art,
    who,
    view,
    { ...input, ask: plain as never },
    opts,
  );
  const root = thread.comments[0];
  if (root) await storeSignoff(e, art.id, root.id, signoffAction);
  return thread;
};

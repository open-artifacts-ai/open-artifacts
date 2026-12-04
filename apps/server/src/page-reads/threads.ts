import type { Env } from "../env.js";
import type {
  LatestActivity,
  StoredActor,
  StoredList,
  StoredThread,
} from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import type { CommentStatus } from "../services/comment-rules.js";
import { recheck } from "./guard.js";
import { type PageProof, pageOf } from "./proof.js";
import { storeCall } from "./store-call.js";

// Comment threads live in the page's runtime Durable Object, outside D1, so
// no statement can hold both the check and the words. The rule instead: the
// read takes the proof (the page comes from it, never from a separate id),
// fetches, shapes the response (`present`), then rechecks the caller as they
// are NOW, and only then returns. Every path out of here passes the recheck.
//
// `present` is the caller's shaping of the stored threads (threadViews: names,
// pictures, held facts). It runs BEFORE the recheck, so whatever it reads is
// released under the same check. When the comments family moves, threadViews
// moves in here and `present` goes away.

/** The page's threads (comments.read), released after the recheck. */
export async function readCommentThreads<T>(
  env: Env,
  proof: PageProof<"comments.read">,
  q: { status: CommentStatus | "all"; since?: LatestActivity },
  present: (page: StoredList) => Promise<T>,
): Promise<T> {
  const page = pageOf(proof, "comments.read");
  const r = await storeCall(() =>
    runtimeStub(env, page).commentsList(q.status, q.since),
  );
  const out = await present(r);
  await recheck(env, page, proof.caller);
  return out;
}

/**
 * Resolve or reopen a thread (comments.write), and return the stored thread
 * the way the read returns it: the write runs under the write proof, and the
 * thread it hands back (every other person's comments in it) is released only
 * after the same recheck as readCommentThreads. If the caller lost access
 * meanwhile, the write stands and the answer is not_found, with no words.
 */
export async function setThreadStatus<T>(
  env: Env,
  proof: PageProof<"comments.write">,
  a: {
    threadId: string;
    status: CommentStatus;
    actor: StoredActor;
    rate?: string;
  },
  present: (thread: StoredThread) => Promise<T>,
): Promise<T> {
  const page = pageOf(proof, "comments.write");
  const t = await storeCall(() => runtimeStub(env, page).commentsStatus(a));
  const out = await present(t);
  await recheck(env, page, proof.caller);
  return out;
}

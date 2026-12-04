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
// fetches, rechecks the caller as they are NOW, and only then hands the
// stored content to anyone.
//
// `present` is the caller's shaping of the stored threads (threadViews: names,
// pictures, held facts), outside the module until the comments family moves
// in. It gets the stored content only AFTER the first recheck, so code outside
// the module never holds content the caller could not read at that moment
// (attack round 3, S1: a `present` that kept its argument and returned nothing
// used to see it before any recheck). Its result is released only after a
// second recheck, so whatever it reads (names, pictures, held facts) passes
// the same check.

/** Recheck, shape, recheck: the order every store release here keeps. */
async function release<S, T>(
  env: Env,
  page: string,
  proof: PageProof<"comments.read"> | PageProof<"comments.write">,
  stored: S,
  present: (stored: S) => Promise<T>,
): Promise<T> {
  await recheck(env, page, proof.caller);
  const out = await present(stored);
  await recheck(env, page, proof.caller);
  return out;
}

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
  return release(env, page, proof, r, present);
}

/**
 * Resolve or reopen a thread (comments.write), and return the stored thread
 * the way the read returns it: the write runs under the write proof, and the
 * thread it hands back (every other person's comments in it) is released only
 * after the same rechecks as readCommentThreads. If the caller lost access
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
  return release(env, page, proof, t, present);
}

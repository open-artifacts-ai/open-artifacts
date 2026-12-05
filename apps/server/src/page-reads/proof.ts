import { authorize } from "../auth/authz.js";
import type { PolicyAction } from "../auth/policy.js";
import type { Env } from "../env.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";

// The proof that authorize() passed one action on one page, for one caller.
// Only authorizePage mints it. The page, the action and the caller travel
// inside it, so a reader that takes a proof has no separate page id or caller
// to get wrong (block 1, finding 2; attack round 2, b11 and b16). The caller
// is the request's own (RequestCaller), never a literal (attack round 3, S2).

type Authorized = Awaited<ReturnType<typeof authorize>>;

declare const minted: unique symbol;

/**
 * What authorize() returned (the level and the row, which the caller may
 * read), plus the page, the action and the caller it was decided for. The
 * `minted` key exists only in the type: an object literal does not compile,
 * and a cast fails at run time in pageOf (the WeakSet below).
 */
export type PageProof<A extends PolicyAction = PolicyAction> = Readonly<
  Authorized & { page: string; action: A; caller: RequestCaller }
> & { readonly [minted]: A };

const proofs = new WeakSet<object>();

/** authorize(), and a proof of it. Refuses exactly as authorize() does. */
export async function authorizePage<A extends PolicyAction>(
  env: Env,
  who: RequestCaller,
  artifactId: string,
  action: A,
  opts: Parameters<typeof authorize>[4] = {},
): Promise<PageProof<A>> {
  requestCallerOf(who);
  const r = await authorize(env, who, artifactId, action, opts);
  const proof = Object.freeze({
    ...r,
    page: r.artifact.id,
    action,
    caller: who,
  }) as unknown as PageProof<A>;
  proofs.add(proof);
  return proof;
}

/** The page a proof names, after checking authorizePage minted it for `action`. */
export function pageOf<A extends PolicyAction>(
  proof: PageProof<A>,
  action: A,
): string {
  if (!proofs.has(proof) || proof.action !== action)
    throw new Error(`no proof of "${action}"`);
  return proof.page;
}

/** The caller a proof was minted for, after the same check as pageOf. */
export function callerOfProof<A extends PolicyAction>(
  proof: PageProof<A>,
  action: A,
): RequestCaller {
  pageOf(proof, action);
  return proof.caller;
}

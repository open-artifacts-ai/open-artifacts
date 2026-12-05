import type { Caller } from "../auth/authz.js";

// The caller of THIS request, as the auth step decided it. Every list and
// every proof in the module starts from one, never from a Caller literal: a
// list that took a bare Caller let any file widen it (`{ ...m, role: "owner" }`,
// attack round 3, S2).
//
// Minted only by the request's auth step: the REST session middleware
// (http/middleware.ts) and the MCP session (mcp/server.ts) import
// mintRequestCaller, and the page-reads lint refuses any other file outside
// the module that imports this file. The brand makes a literal fail to
// compile; the WeakSet makes a cast or a copy fail at run time.

declare const requestMinted: unique symbol;

/** A Caller minted by the request's auth step (or the module). */
export type RequestCaller = Caller & { readonly [requestMinted]: true };

const minted = new WeakSet<object>();

/**
 * Brand `c` as this request's caller. Only for the code that authenticated
 * the request (session middleware, MCP session) and for tests.
 */
export function mintRequestCaller(c: Caller): RequestCaller {
  // A frozen copy, the member too (its cap and plan symbols come along), so
  // nobody can raise the role of a minted caller in place.
  const out = Object.freeze(
    c.kind === "user" ? { ...c, user: Object.freeze({ ...c.user }) } : { ...c },
  ) as RequestCaller;
  minted.add(out);
  return out;
}

/** `c` itself, after checking it was minted; a forged one throws (a 500, never a read). */
export function requestCallerOf(c: RequestCaller): RequestCaller {
  if (!c || typeof c !== "object" || !minted.has(c))
    throw new Error("caller not minted by the request");
  return c;
}

import type { Authorized } from "../src/auth/authz.js";

/**
 * A test's stand-in for the Access that authorize() returns, for the readers
 * that take one (threads, version files): only the page id is read. The
 * guard itself is covered by page-can.parity.test.ts and the route tests.
 */
export const readerOf = (id: string) =>
  ({ artifact: { id } }) as unknown as Authorized<"comments.read">;

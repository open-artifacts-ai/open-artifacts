import { env } from "cloudflare:workers";
import type { Member } from "@oa/shared";
import { eq } from "drizzle-orm";
import { type Authorized, authorize, callerOf } from "../src/auth/authz.js";
import { getDb } from "../src/db/client.js";
import { artifacts } from "../src/db/schema.js";
import { getUser } from "../src/services/users.js";

/**
 * The proof a reader takes, minted the way production mints it: authorize()
 * for "comments.read" as the page's owner. A test that checks what a caller
 * may read passes that caller to authorize itself; this is for tests of what
 * a reader returns once access is decided.
 */
export async function readerOf(
  id: string,
): Promise<Authorized<"comments.read">> {
  const [row] = await getDb(env)
    .select({ ownerId: artifacts.ownerId })
    .from(artifacts)
    .where(eq(artifacts.id, id));
  if (!row) throw new Error(`readerOf: no page ${id}`);
  const owner = (await getUser(env, row.ownerId)) as Member;
  return authorize(env, callerOf(owner), id, "comments.read");
}

import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { testHooksOn } from "../test-hooks/on.js";

/**
 * T19 cleanup only. The authorized hook selects the test account, never an
 * id from the request. Include trash and sealed pages just as erasure does.
 * The window counts the whole personal space before limiting the ids.
 */
export async function personalPagesForTestPurge(
  env: Env,
  userId: string,
  limit: number,
) {
  if (!testHooksOn(env)) throw new Error("Test hooks disabled");
  const { results } = await stmt(
    env.DB,
    `select id, count(*) over () as total
     from artifacts where space_id = ? order by id limit ?`,
  )
    .bind(userId, limit)
    .all<{ id: string; total: number }>();
  return results;
}

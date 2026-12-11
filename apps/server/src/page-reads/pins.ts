import { MAX_PINS_PER_FOLDER } from "@oa/shared";
import { and, count, eq, isNull, ne, sql } from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import { artifacts, userArtifactPins } from "../db/schema.js";
import type { Env } from "../env.js";
import { listFilterSql } from "./authz-sql.js";
import { pageDb } from "./db.js";

// #3929 Library pins. A pin is one person's bookmark on a page that shows in
// their own lists (listFilterSql "all"): it never grants or widens access.
// The pin keys on the page, so the folder it counts against is wherever the
// page lives now (a moved page carries its pin to the new folder).

export type PinResult =
  | { kind: "pinned"; pinnedAt: number }
  | { kind: "not_found" }
  | { kind: "archived" }
  | { kind: "limit"; folderId: string | null };

/** The caller's pin on `artifactId`, if any (their own row; no page data). */
async function ownPin(
  env: Env,
  userId: string,
  artifactId: string,
): Promise<number | null> {
  const row = await pageDb(env)
    .select({ at: userArtifactPins.createdAt })
    .from(userArtifactPins)
    .where(
      and(
        eq(userArtifactPins.userId, userId),
        eq(userArtifactPins.artifactId, artifactId),
      ),
    )
    .get();
  return row?.at ?? null;
}

/**
 * Pins `artifactId` for `caller`. Idempotent: a page already pinned answers
 * its pin and never counts against the cap. Otherwise the page must show in
 * the caller's lists, live and not archived; the insert and the cap check
 * are one statement, so concurrent pins cannot pass MAX_PINS_PER_FOLDER for
 * one folder (or the Library root, folder_id null). The cap counts only pins
 * the caller can still see in that folder (the same predicate as the list),
 * so a page whose access went never holds a hidden slot.
 */
export async function pinPage(
  env: Env,
  caller: Caller,
  artifactId: string,
  now: number,
): Promise<PinResult> {
  if (caller.kind !== "user") return { kind: "not_found" };
  const me = caller.user.id;
  const existing = await ownPin(env, me, artifactId);
  if (existing !== null) return { kind: "pinned", pinnedAt: existing };
  const db = pageDb(env);
  const page = await db
    .select({ folderId: artifacts.folderId, archived: artifacts.archived })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.id, artifactId),
        isNull(artifacts.deletedAt),
        listFilterSql(caller, "all"),
      ),
    )
    .get();
  if (!page) return { kind: "not_found" };
  if (page.archived === 1) return { kind: "archived" };
  const folderId = page.folderId ?? null;
  const inFolder = folderId
    ? eq(artifacts.folderId, folderId)
    : isNull(artifacts.folderId);
  const held = db
    .select({ n: count() })
    .from(userArtifactPins)
    .innerJoin(artifacts, eq(artifacts.id, userArtifactPins.artifactId))
    .where(
      and(
        eq(userArtifactPins.userId, me),
        ne(userArtifactPins.artifactId, artifactId),
        inFolder,
        eq(artifacts.archived, 0),
        listFilterSql(caller, "all"),
      ),
    );
  await db.run(
    sql`insert into ${userArtifactPins} (user_id, artifact_id, created_at)
      select ${me}, ${artifactId}, ${now}
      where (${held}) < ${MAX_PINS_PER_FOLDER}
      on conflict (user_id, artifact_id) do nothing`,
  );
  const at = await ownPin(env, me, artifactId);
  return at === null
    ? { kind: "limit", folderId }
    : { kind: "pinned", pinnedAt: at };
}

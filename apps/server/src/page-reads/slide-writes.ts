import type { Format } from "@oa/shared";
import { eq, type SQL, sql } from "drizzle-orm";
import { artifacts } from "../db/schema.js";

/** #3828: marks the chat column to be pinned in SQL (coalesce(chat, comments)). */
export const PIN_CHAT = Symbol("pin-chat");
/**
 * The pin itself, run in the same UPDATE as the comments change: only a chat
 * still unset on a page whose STORED comments are on (an on-to-off change)
 * takes its effective value (on). An off-to-off update leaves chat unset, so
 * it keeps following comments. SET reads the row's old values.
 */
export const PIN_CHAT_SQL =
  "chat = case when chat is null and comments = 1 then 1 else chat end";

export const slidesFilterConditions = (
  format?: Format,
  slidesEnabled = true,
  designEnabled = true,
): SQL[] =>
  format === "doc"
    ? [eq(artifacts.doc, 1)]
    : format === "design"
      ? designEnabled
        ? [
            eq(artifacts.nativeDesign, 1),
            eq(artifacts.doc, 0),
            eq(artifacts.slides, 0),
          ]
        : [sql`0`]
      : format === "slides"
        ? slidesEnabled
          ? [eq(artifacts.slides, 1)]
          : [sql`0`]
        : format
          ? [
              eq(artifacts.format, format),
              eq(artifacts.doc, 0),
              eq(artifacts.slides, 0),
              eq(artifacts.nativeDesign, 0),
            ]
          : slidesEnabled
            ? []
            : [eq(artifacts.slides, 0)];
/** Runs immediately after inserting a version, before its index job. */
export const clearPreviousSlidesBodyStmt = (db: D1Database, id: string) =>
  db
    .prepare(
      `update artifact_search set body = ''
       where changes() = 1 and body <> '' and rowid = (
         select a.rowid from artifacts a
         where a.id = ? and (
           a.slides = 1 or exists (
             select 1 from versions v where v.artifact_id = a.id
               and v.version = a.current_version - 1 and v.slides = 1
           )
         )
       )`,
    )
    .bind(id);

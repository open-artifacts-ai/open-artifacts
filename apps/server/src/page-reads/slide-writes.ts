import type { Format } from "@oa/shared";
import { eq, type SQL, sql } from "drizzle-orm";
import { artifacts } from "../db/schema.js";

export const slidesFilterConditions = (
  format?: Format,
  designEnabled = true,
  unifyMarkdown = false,
): SQL[] =>
  format === "doc"
    ? unifyMarkdown
      ? [
          sql`(${artifacts.doc} = 1 or (${artifacts.format} = 'markdown' and ${artifacts.doc} = 0 and ${artifacts.slides} = 0 and ${artifacts.nativeDesign} = 0))`,
        ]
      : [eq(artifacts.doc, 1)]
    : format === "markdown" && unifyMarkdown
      ? [
          sql`(${artifacts.doc} = 1 or (${artifacts.format} = 'markdown' and ${artifacts.doc} = 0 and ${artifacts.slides} = 0 and ${artifacts.nativeDesign} = 0))`,
        ]
      : format === "design"
        ? designEnabled
          ? [
              eq(artifacts.nativeDesign, 1),
              eq(artifacts.doc, 0),
              eq(artifacts.slides, 0),
            ]
          : [sql`0`]
        : format === "slides"
          ? [eq(artifacts.slides, 1)]
          : format
            ? [
                eq(artifacts.format, format),
                eq(artifacts.doc, 0),
                eq(artifacts.slides, 0),
                eq(artifacts.nativeDesign, 0),
              ]
            : [];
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

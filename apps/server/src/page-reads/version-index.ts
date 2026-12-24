import {
  DesignSourceSchema,
  projectDesignComponents,
  SLIDES_MANIFEST_PATH,
} from "@oa/shared";
import {
  decodeVersionFormat,
  VERSION_FORMAT_STORAGE,
  type VersionFormatStorage,
} from "../db/artifact-format.js";
import type { Env } from "../env.js";
import type { ManifestEntry } from "../services/manifest.js";
import {
  extractText,
  INDEX_INPUT_BYTES,
  stripMarks,
} from "../services/search.js";
import { consumeSlidesManifest } from "../services/slides.js";
import { imageThumbnail } from "../services/thumbs.js";

/**
 * The FTS5 table (migration 0000; kept out of schema.ts so drizzle-kit leaves
 * it alone). Rows use rowid = artifacts.rowid.
 */

const unmarkSql = (col: string) =>
  `replace(replace(${col}, char(2), ''), char(3), '')`;
/** The FTS title/description columns, as selected from artifacts. */
const UNMARKED = `${unmarkSql("title")}, ${unmarkSql("description")}`;
type IndexRow = VersionFormatStorage & {
  rid: number;
  cv: number;
  entry: string;
  manifest: string;
  text_indexed: number;
};

/** Binds (id, version): `version` is still the live current version of `id`. */
const CURRENT =
  "exists (select 1 from artifacts where id = ? and current_version = ? and deleted_at is null)";

export async function indexPageVersion(
  env: Pick<Env, "DB" | "FILES">,
  artifactId: string,
  version: number,
): Promise<void> {
  // page-read-ok: system FTS indexing job
  const row = await env.DB.prepare(
    `select a.rowid as rid, ${VERSION_FORMAT_STORAGE}, a.current_version as cv,
            v.entry, v.manifest, v.text_indexed
     from artifacts a join versions v on v.artifact_id = a.id and v.version = ?
     where a.id = ? and a.deleted_at is null`,
  )
    .bind(version, artifactId)
    .first<IndexRow>();
  if (!row || row.cv !== version) return;
  let body = "";
  let linkText: string | undefined;
  const format = decodeVersionFormat(row);
  const pdf = format === "pdf";
  const files = JSON.parse(row.manifest) as ManifestEntry[];
  const entry = files.find((e) => e.path === row.entry);
  let missingSlidesManifest = false;
  if (format === "slides") {
    const textEntry = files.find((file) => file.path === SLIDES_MANIFEST_PATH);
    // page-read-ok: system FTS indexing job
    const obj = textEntry ? await env.FILES.get(textEntry.key) : null;
    if (!obj) {
      console.warn(
        JSON.stringify({
          evt: "slides_index_missing_manifest",
          artifactId,
          version,
        }),
      );
      // Mark permanently failed below so the daily lost-job sweep does not keep
      // requeueing a missing manifest and starving later repairs.
      missingSlidesManifest = true;
    } else {
      const deck = await consumeSlidesManifest(obj);
      body = stripMarks(
        deck.slides
          .flatMap(({ title, text, alt }) => [title, text, ...alt])
          .join("\n"),
      );
    }
  } else if (format === "image") {
    // Title and description only: the bytes are never read as text. The
    // thumbnail comes from the image itself (bounded, best-effort).
    if (entry) await imageThumbnail(env, artifactId, version, entry);
  } else if (format === "design") {
    // Design entry is generated, bounded JSON. Search the text displayed on
    // the boards without indexing renderer markup, revisions or token names.
    const obj =
      entry && entry.size <= INDEX_INPUT_BYTES
        ? await env.FILES.get(entry.key)
        : null;
    if (!obj) throw new Error("Design source missing from index input");
    const { fields, native } = DesignSourceSchema.parse(await obj.json());
    const projection = native && projectDesignComponents(native);
    const labels =
      native && projection
        ? native.layout.value.flatMap(({ boards }) =>
            boards.flatMap(({ id }) =>
              projection
                .board(id)
                .filter(
                  ({ layer: { kind } }) =>
                    kind !== "container" &&
                    kind !== "rectangle" &&
                    kind !== "ellipse",
                )
                .map(({ label }) => label),
            ),
          )
        : [
            fields["welcome.heading.title"].value,
            fields["welcome.action.label"].value,
            fields["review.heading.title"].value,
            fields["review.action.label"].value,
          ];
    body = await extractText("code", labels.join("\n"));
  } else if (pdf) {
    if (row.text_indexed === 1) {
      // page-read-ok: system FTS indexing job
      const old = await env.DB.prepare(
        "select body from artifact_search where rowid = ?",
      )
        .bind(row.rid)
        .first<{ body: string | null }>();
      body = old?.body ?? "";
    }
  } else {
    // Only the first INDEX_INPUT_BYTES are read: ask R2 for no more.
    // page-read-ok: system FTS indexing job
    const obj = entry
      ? await env.FILES.get(
          entry.key,
          entry.size > INDEX_INPUT_BYTES
            ? { range: { offset: 0, length: INDEX_INPUT_BYTES } }
            : undefined,
        )
      : null;
    if (obj) {
      // #5718: keep raw HTML for link extraction before stripping tags when knowledge.graph is on.
      if (
        format === "html" &&
        ("FLAG_OVERRIDES" in env || "QUONFIG" in env || "ENVIRONMENT" in env)
      ) {
        const { knowledgeGraphEnabled } = await import(
          "../services/knowledge-graph.js"
        );
        if (await knowledgeGraphEnabled(env as Env)) {
          linkText = await obj.text();
          body = await extractText(format, linkText);
        } else {
          body = await extractText(format, obj.body);
        }
      } else {
        body = await extractText(format, obj.body);
      }
    }
  }
  const guard = [artifactId, version] as const;
  // page-read-ok: system FTS indexing job
  await env.DB.batch([
    ...(missingSlidesManifest
      ? []
      : [
          // One FTS write instead of delete + insert (#248: each bills a row), and
          // none when the row already holds this text and title/description.
          env.DB.prepare(
            `insert or replace into artifact_search (rowid, artifact_id, title, description, body)
             select a.rid, a.id, a.t, a.d, ?1 from (
               select rowid as rid, id, ${unmarkSql("title")} as t, ${unmarkSql("description")} as d
               from artifacts where id = ?2 and current_version = ?3 and deleted_at is null
             ) a
             where not exists (select 1 from artifact_search s
               where s.rowid = a.rid and s.body = ?1 and s.title is a.t and s.description is a.d)`,
          ).bind(body, ...guard),
        ]),
    // pdf: text_indexed stays 1 only if its contributed text survived.
    env.DB.prepare(
      `update versions set text_indexed = ?, index_failed = ? where artifact_id = ? and version = ? and ${CURRENT}`,
    ).bind(
      missingSlidesManifest ? 0 : pdf ? (body ? 1 : 0) : 1,
      missingSlidesManifest ? 1 : 0,
      ...guard,
      ...guard,
    ),
  ]);
  // #5718 Knowledge Graph Slice 1: extract backlinks & deterministic entities
  // behind `knowledge.graph`. Zero DB queries when off.
  if ("FLAG_OVERRIDES" in env || "QUONFIG" in env || "ENVIRONMENT" in env) {
    const { maybeIndexArtifactGraph } = await import(
      "../services/knowledge-graph.js"
    );
    await maybeIndexArtifactGraph(env as Env, artifactId, {
      bodyText: body,
      linkText,
      version,
    });
  }
}

/**
 * Gives a live artifact without an FTS row one with title/description and an
 * empty body (searchable by title before its body is indexed). A no-op when a
 * row exists; joins the publish/undelete batch.
 */
// page-read-ok: system FTS indexing job

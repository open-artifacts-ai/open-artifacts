import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { getPlatformProxy } from "wrangler";

it("preserves the populated latest schema and every FK descendant when adding Slides", async () => {
  const root = mkdtempSync(join(tmpdir(), "oa-slides-migration-"));
  const migrations = join(import.meta.dirname, "../../migrations");
  writeFileSync(
    join(root, "wrangler.json"),
    JSON.stringify({
      name: "slides-0083-rehearsal",
      compatibility_date: "2026-01-01",
      d1_databases: [
        {
          binding: "DB",
          database_name: "rehearsal",
          database_id: "00000000-0000-0000-0000-000000000083",
        },
      ],
    }),
  );
  const platform = await getPlatformProxy<{ DB: D1Database }>({
    configPath: join(root, "wrangler.json"),
    persist: { path: join(root, "state") },
  });
  const db = platform.env.DB;
  const query = async (sql: string) =>
    (await db.prepare(sql).all<Record<string, unknown>>()).results;
  const apply = async (text: string) => {
    const stmts = text
      .split("--> statement-breakpoint")
      .filter((s) => s.replace(/^--.*$/gm, "").trim());
    await db.batch(stmts.map((sql) => db.prepare(sql)));
  };
  try {
    const names = readdirSync(migrations)
      .filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < "0083_slides_format.sql")
      .sort();
    for (const name of names.filter((n) => n.endsWith(".sql")))
      await apply(readFileSync(join(migrations, name), "utf8"));
    const seeds = [
      "insert into users (id,email,name,role,created_at) values ('owner','owner@example.test','Owner','member',1)",
      "insert into notification_prefs (user_id,interrupt,paused_until,updated_at) values ('owner','mentions',12345,1)",
      ...["html", "markdown", "code", "pdf", "image"].flatMap((format, i) => [
        `insert into artifacts (rowid,id,owner_id,title,format,current_version,created_at,updated_at,comments,comment_access,archived,copied_from_id,doc) values (${50 * (i + 1)},'${format}','owner','Title','${format}',1,1,1,0,'signed-in',1,'source',${format === "markdown" ? 1 : 0})`,
        `insert into versions (rowid,artifact_id,version,entry,created_by,created_at,format,agent_identity,doc_save) values (${50 * (i + 1)},'${format}',1,'entry','owner',1,${format === "html" ? "null" : `'${format}'`},'{"namespace":"local"}','{"kind":"named"}')`,
        `insert into artifact_search (rowid,artifact_id,title,body) values (${50 * (i + 1)},'${format}','Title','migrationterm')`,
      ]),
      "insert into shares (artifact_id,email,role,created_by,created_at,can_comment,share_id) values ('html','owner@example.test','viewer','owner',1,0,'stable-share')",
      "insert into follows (user_id,artifact_id,namespace,agent_name,created_at) values ('owner','html','local','agent',1)",
      "insert into artifact_asks (artifact_id,thread_id,comment_id,addressee,open,question,asker,held) values ('html','thread','comment','owner',1,'Question','Owner',1)",
      "insert into version_contributors (artifact_id,version,kind,key,user_id) values ('html',1,'person','owner','owner')",
      "insert into inbox_items (id,user_id,kind,level,key,artifact_id,actor,excerpt,created_at) values ('inbox','owner','mention','needs_you','key','html','{}','Mention',1)",
      "insert into agent_listens (id,owner_id,member_id,scope,artifact_id,until,created_via,created_at) values ('listen','owner','owner','page','html',100,'session',1)",
      "insert into held_requests (id,receiver_id,sender_id,artifact_id,created_at,last_at) values ('held','owner','owner','html',1,2)",
      "insert into held_request_items (id,request_id,thread_id,comment_id,agent_key,way,created_at,expires_at) values ('held-item','held','thread','comment','agent','ask',1,100)",
      "insert into listed_deliveries (id,receiver_id,sender_id,artifact_id,comment_id,agent_key,created_at) values ('listed','owner','owner','html','comment','agent',1)",
    ];
    seeds.push(
      "update artifacts set chat=1, chat_agent='role:deck', chat_agent_name='Deck agent' where id='html'",
      "insert into chat_messages (id,artifact_id,seq,author_kind,author_ref,author_name,text,data,in_reply_to,done,suggested_by_page,created_at,notice_outcome,read_at,delivered_at) values ('chat','html',1,'agent','agent','Agent','Kept chat','{\"keep\":true}','reply',1,1,1,'delivered',2,3)",
      "insert into sites (host,artifact_id,mode,robots_index,created_by,created_at,updated_at) values ('deck.example.test','html','single',0,'owner',1,2)",
      "insert into chat_pictures (id,artifact_id,user_id,type,r2_key,bytes,w,h,created_at) values ('picture','html','owner','image/png','kept',17,2,3,1)",
      "insert into folders (id,space_id,name,depth,created_by,created_at,updated_at) values ('folder','owner','Kept folder',1,'owner',1,2)",
      "insert into folder_paths (folder_id,ancestor_id,distance) values ('folder','folder',0)",
      "update artifacts set folder_id='folder' where id='html'",
      "insert into share_rows (id,resource_kind,resource_id,grantee_kind,grantee_id,role,created_by,created_at) values ('folder-share','folder','folder','email','reader@example.test','editor','owner',1)",
      "insert into user_words (artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords) values ('html','thread','comment','comment','owner','2026-12-05','Kept words','Public words',1,'[\"kept\"]','[\"public\"]')",
      "insert into user_word_vectors (vector_id,artifact_id,comment_id,user_id,kind,at,model) values ('vector','html','comment','owner','comment','2026-12-05','test')",
    );
    await db.batch(seeds.map((s) => db.prepare(s)));
    const tables = (
      await query(
        "select name from sqlite_master where type='table' and name not like 'sqlite_%' and name not like '_cf_%'",
      )
    ).map((r) => String(r.name));
    const snapshot = async (): Promise<
      Record<string, Record<string, unknown>[]>
    > =>
      Object.fromEntries(
        await Promise.all(
          tables.map(async (n) => {
            let rows: Record<string, unknown>[];
            try {
              rows = await query(
                `select rowid as _rid, * from "${n}" order by rowid`,
              );
            } catch (e) {
              if (!String(e).includes("no such column: rowid")) throw e;
              rows = (await query(`select * from "${n}"`)).sort((a, b) =>
                JSON.stringify(a).localeCompare(JSON.stringify(b)),
              );
            }
            return [n, rows] as const;
          }),
        ),
      );
    const before = await snapshot();
    assert.equal(before.legacy_viewer_comments?.length, 1);
    const schema = await query(
      "select type,name,tbl_name,sql from sqlite_master where sql is not null order by type,name",
    );
    for (const table of ["artifacts", "versions"])
      for (const row of before[table] ?? []) row.slides = 0;
    await apply(
      readFileSync(join(migrations, "0083_slides_format.sql"), "utf8"),
    );
    assert.deepEqual(await snapshot(), before);
    const afterSchema = await query(
      "select type,name,tbl_name,sql from sqlite_master where sql is not null order by type,name",
    );
    assert.deepEqual(
      afterSchema.map((row) =>
        row.type === "table" &&
        ["artifacts", "versions"].includes(String(row.name))
          ? {
              ...row,
              sql: String(row.sql).replace(
                /, `slides` integer DEFAULT 0 NOT NULL/,
                "",
              ),
            }
          : row,
      ),
      schema,
    );
    assert.deepEqual(await query("pragma foreign_key_check"), []);
    assert.deepEqual(await query("pragma quick_check"), [
      { quick_check: "ok" },
    ]);
    assert.equal(
      (
        await query(
          "select rowid from artifact_search where artifact_search match 'migrationterm'",
        )
      ).length,
      5,
    );
    await query("update artifacts set slides=1 where id='html'");
    assert.equal(
      (await query("select format from versions where artifact_id='html'"))[0]
        ?.format,
      null,
    );
    await query(
      "insert into versions (artifact_id,version,entry,created_by,created_at,format,slides) values ('html',2,'deck.html','owner',2,'html',1)",
    );
    await assert.rejects(
      query("update artifacts set format='zip' where id='html'"),
      /CHECK constraint/,
    );
    await apply(
      readFileSync(join(migrations, "0084_presenter_notes.sql"), "utf8"),
    );
    assert.deepEqual(
      await query(
        "select version, presenter_notes from versions where artifact_id='html' order by version",
      ),
      [
        { version: 1, presenter_notes: null },
        { version: 2, presenter_notes: null },
      ],
    );
    await query(
      "update versions set presenter_notes='{\"cover\":\"private\"}' where artifact_id='html' and version=2",
    );
    assert.deepEqual(
      await query(
        "select presenter_notes from versions where artifact_id='html' and version=2",
      ),
      [{ presenter_notes: '{"cover":"private"}' }],
    );
    assert.deepEqual(await query("pragma foreign_key_check"), []);
  } finally {
    await platform.dispose();
  }
}, 60_000);

it("applies the complete clean migration chain and rejects duplicate raw ALTERs", () => {
  const db = new DatabaseSync(":memory:") as DatabaseSync & { close(): void };
  const migrations = join(import.meta.dirname, "../../migrations");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    for (const name of readdirSync(migrations)
      .filter((n) => /^\d{4}_.*\.sql$/.test(n))
      .sort())
      db.exec(readFileSync(join(migrations, name), "utf8"));
    for (const table of ["artifacts", "versions"]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Record<
        string,
        unknown
      >[];
      assert.ok(
        columns.some(
          (column) =>
            column.name === "slides" &&
            column.notnull === 1 &&
            column.dflt_value === "0",
        ),
      );
    }
    assert.ok(
      db
        .prepare("PRAGMA table_info(versions)")
        .all()
        .some((column) => {
          const c = column as Record<string, unknown>;
          return c.name === "presenter_notes" && c.notnull === 0;
        }),
    );
    for (const name of ["0083_slides_format.sql", "0084_presenter_notes.sql"])
      assert.throws(
        () => db.exec(readFileSync(join(migrations, name), "utf8")),
        /duplicate column name/,
      );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});

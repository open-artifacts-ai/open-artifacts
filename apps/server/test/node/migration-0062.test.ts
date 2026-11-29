import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { closeDb } from "../../scripts/migration-seed.ts";

const dir = join(import.meta.dirname, "../../migrations");
const target = "0062_design_native.sql";
const files = readdirSync(dir)
  .filter((file) => /^\d{4}_.*\.sql$/.test(file))
  .sort();
const migration = (file: string) => readFileSync(join(dir, file), "utf8");

// D1 does not authorize integrity_check. Inspect the same migration in SQLite.
it("preserves the post-0061 schema except for native Design support", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const file of files.filter((file) => file < target)) {
      db.exec(migration(file));
    }
    const schema = db.prepare(
      "select name, sql from sqlite_schema order by name",
    );
    const schemaRows = () =>
      schema.all() as { name: string; sql: string | null }[];
    const before = schemaRows();
    db.exec(migration(target));
    expect(
      schemaRows().filter(({ name }) => !name.includes("design_requests")),
    ).toEqual(
      before.map((row) =>
        row.name === "artifacts" || row.name === "versions"
          ? {
              ...row,
              sql: String(row.sql).replace(
                "'pdf', 'image')",
                "'pdf', 'image', 'design')",
              ),
            }
          : row,
      ),
    );
    expect(db.prepare("pragma integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  } finally {
    closeDb(db);
  }
});

it.each(["fresh install", "upgrade from 0061"])(
  "preserves the Design migration contract on %s",
  async (scenario) => {
    const scratch = mkdtempSync(join(tmpdir(), "oa-mig0062-"));
    const configPath = join(scratch, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "oa-mig0062",
        compatibility_date: "2026-01-01",
        d1_databases: [
          {
            binding: "DB",
            database_name: "oa-mig0062",
            database_id: "00000000-0000-0000-0000-000000000062",
          },
        ],
      }),
    );
    const proxy = await getPlatformProxy<{ DB: D1Database }>({
      configPath,
      persist: false,
    });
    const { DB } = proxy.env;
    const prepare = (sql: string) => DB.prepare(sql);
    const apply = (file: string) =>
      DB.batch(
        migration(file)
          .split("--> statement-breakpoint")
          .filter((sql) => sql.replace(/^--.*$/gm, "").trim())
          .map(prepare),
      );
    try {
      for (const file of files) {
        if (scenario === "fresh install" || file < target) await apply(file);
      }
      await DB.batch(
        [
          "insert into users (id, email, name, role, created_at) values ('owner', 'owner@example.test', 'Owner', 'member', 1)",
          "insert into users (id, email, name, role, created_at) values ('friend', 'friend@example.test', 'Friend', 'member', 1)",
          "insert into spaces (id, kind, name, created_at) values ('shared', 'shared', 'Shared', 1)",
          "insert into space_members (space_id, user_id, role, source, created_at) values ('shared', 'friend', 'viewer', 'manual', 1)",
          "insert into artifacts (rowid, id, owner_id, title, format, current_version, created_at, updated_at, comment_access, archived, space_id) values (42, 'old', 'owner', 'Old document', 'html', 1, 1, 1, 'signed-in', 1, 'shared')",
          "insert into versions (rowid, artifact_id, version, entry, format, created_by, created_at) values (47, 'old', 1, 'design/index.html', 'html', 'owner', 1)",
          "insert into shares (artifact_id, email, role, created_by, created_at, share_id) values ('old', 'friend@example.test', 'editor', 'owner', 1, 'share-history')",
          "insert into follows (user_id, artifact_id, namespace, agent_name, created_at) values ('owner', 'old', 'team', 'agent', 1)",
          "insert into shares (artifact_id, email, role, created_by, created_at, can_comment) values ('old', 'owner@example.test', 'viewer', 'owner', 1, 0)",
          "insert into artifacts (id, owner_id, title, format, doc, current_version, created_at, updated_at) values ('doc', 'owner', 'Collaborative Doc', 'markdown', 1, 1, 1, 1)",
          "insert into versions (artifact_id, version, entry, format, created_by, created_at, doc_save) values ('doc', 1, 'doc.md', 'markdown', 'owner', 1, 'edit')",
          "insert into version_contributors (artifact_id, version, user_id, key, kind) values ('doc', 1, 'owner', 'owner', 'person')",
          "insert into artifact_search (rowid, artifact_id, title, body) values (42, 'old', 'Old document', 'indexed text')",
          "insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, held) values ('old', 't1', 'c1', 'agent', 1, 1)",
          "insert into inbox_items (id, user_id, kind, level, key, artifact_id, actor, excerpt, created_at) values ('in1', 'owner', 'mention', 'needs_you', 'k1', 'old', 'Agent', 'Ping', 1)",
          "insert into agent_listens (id, owner_id, member_id, scope, artifact_id, until, created_via, created_at) values ('listen', 'owner', 'friend', 'page', 'old', 99, 'manual', 1)",
          "insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at) values ('hold', 'owner', 'friend', 'old', 1, 1)",
          "insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, created_at, expires_at) values ('item', 'hold', 't1', 'c1', 'agent', 'ask', 1, 99)",
          "insert into listed_deliveries (id, receiver_id, sender_id, artifact_id, comment_id, agent_key, created_at) values ('delivery', 'owner', 'friend', 'old', 'c2', 'agent', 1)",
        ].map(prepare),
      );

      const tables = [
        "versions",
        "shares",
        "follows",
        "legacy_viewer_comments",
        "version_contributors",
        "artifact_asks",
        "inbox_items",
        "agent_listens",
        "held_requests",
        "held_request_items",
        "listed_deliveries",
      ];
      const snapshot = () =>
        DB.batch([
          prepare("select rowid, * from artifacts order by rowid"),
          prepare(
            "select * from space_members order by space_id, user_id, source",
          ),
          prepare(
            "select a.id from artifact_search s join artifacts a on a.rowid = s.rowid where artifact_search match 'indexed'",
          ),
          ...tables.map((table) =>
            prepare(`select rowid, * from ${table} order by rowid`),
          ),
        ]).then((rows) => rows.map(({ results }) => results));
      const before = await snapshot();
      expect(before.map((rows) => rows.length)).toEqual([
        2, 1, 1, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1,
      ]);
      if (scenario === "upgrade from 0061") {
        await apply(target);
        expect(await snapshot()).toEqual(before);
      }
      expect((await prepare("pragma foreign_key_check").all()).results).toEqual(
        [],
      );

      await DB.batch(
        [
          "insert into artifacts (id, owner_id, title, format, created_at, updated_at) values ('new', 'owner', 'New Design', 'design', 1, 1)",
          "insert into versions (artifact_id, version, entry, format, created_by, created_at) values ('new', 1, 'design/project.json', 'design', 'owner', 1)",
          "insert into artifacts (id, owner_id, title, format, created_at, updated_at, space_id, archived) values ('archived-design', 'owner', 'Archived Design', 'design', 1, 1, 'shared', 1)",
          "insert into shares (artifact_id, email, role, created_by, created_at) values ('new', 'friend@example.test', 'viewer', 'owner', 1)",
          "insert into design_requests (artifact_id, actor, request_id, version, fingerprint, inverse) values ('new', 'owner', 'r1', 1, 'fingerprint', '[]')",
        ].map(prepare),
      );
      expect(
        await prepare("select space_id from artifacts where id = 'new'").first(
          "space_id",
        ),
      ).toBe("owner");
      expect(
        (
          await prepare(
            "select id, archived, space_id from artifacts order by id",
          ).all()
        ).results,
      ).toEqual([
        { id: "archived-design", archived: 1, space_id: "shared" },
        { id: "doc", archived: 0, space_id: "owner" },
        { id: "new", archived: 0, space_id: "owner" },
        { id: "old", archived: 1, space_id: "shared" },
      ]);
      expect(
        await prepare(
          "select can_comment from legacy_viewer_comments where artifact_id = 'new'",
        ).first("can_comment"),
      ).toBe(1);
      await expect(
        prepare("update artifacts set space_id = null where id = 'new'").run(),
      ).rejects.toThrow(/space_id cannot be null/);
      for (const table of ["artifacts", "versions"]) {
        await expect(
          prepare(`update ${table} set format = 'unknown'`).run(),
        ).rejects.toThrow(/CHECK constraint failed/);
      }
      await prepare("delete from artifacts where id = 'new'").run();
      for (const table of [
        "versions",
        "shares",
        "legacy_viewer_comments",
        "design_requests",
      ]) {
        expect(
          await prepare(
            `select * from ${table} where artifact_id = 'new'`,
          ).first(),
        ).toBeNull();
      }
    } finally {
      await proxy.dispose();
    }
  },
  60_000,
);

import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { closeDb } from "../../scripts/migration-seed.ts";

const dir = join(import.meta.dirname, "../../migrations");
const target = "0088_design_native.sql";
const files = readdirSync(dir)
  .filter((file) => /^\d{4}_.*\.sql$/.test(file))
  .sort();
const migration = (file: string) => readFileSync(join(dir, file), "utf8");

// D1 does not authorize integrity_check. Inspect the same migration in SQLite.
it("preserves the preceding schema except for native Design support", () => {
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
    const after = schemaRows();
    const oldNames = new Set(before.map(({ name }) => name));
    expect(
      after.filter(({ name }) => !oldNames.has(name)).map(({ name }) => name),
    ).toEqual([
      "artifacts_native_design_insert",
      "artifacts_native_design_update",
      "design_requests",
      "design_requests_version",
      "sqlite_autoindex_design_requests_1",
      "versions_native_design_insert",
      "versions_native_design_update",
    ]);
    expect(
      after
        .filter(({ name }) => oldNames.has(name))
        .map((row) =>
          row.name === "artifacts" || row.name === "versions"
            ? {
                ...row,
                sql: row.sql?.replace(
                  ", native_design INTEGER NOT NULL DEFAULT 0",
                  "",
                ),
              }
            : row,
        ),
    ).toEqual(before);
    expect(db.prepare("pragma integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  } finally {
    closeDb(db);
  }
});

it.each(["fresh install", "upgrade from 0087"])(
  "preserves the Design migration contract on %s",
  async (scenario) => {
    const scratch = mkdtempSync(join(tmpdir(), "oa-mig0088-"));
    const configPath = join(scratch, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "oa-mig0088",
        compatibility_date: "2026-01-01",
        d1_databases: [
          {
            binding: "DB",
            database_name: "oa-mig0088",
            database_id: "00000000-0000-0000-0000-000000000088",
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
          "insert into versions (rowid, artifact_id, version, entry, format, created_by, created_at) values (47, 'old', 1, 'design/index.html', null, 'owner', 1)",
          "insert into shares (artifact_id, email, role, created_by, created_at, share_id) values ('old', 'friend@example.test', 'editor', 'owner', 1, 'share-history')",
          "insert into follows (user_id, artifact_id, namespace, agent_name, created_at) values ('owner', 'old', 'team', 'agent', 1)",
          "insert into shares (artifact_id, email, role, created_by, created_at, can_comment) values ('old', 'owner@example.test', 'viewer', 'owner', 1, 0)",
          "insert into artifacts (id, owner_id, title, format, doc, current_version, created_at, updated_at) values ('doc', 'owner', 'Collaborative Doc', 'markdown', 1, 1, 1, 1)",
          "update artifacts set copied_from_id = 'doc' where id = 'old'",
          "insert into versions (artifact_id, version, entry, format, created_by, created_at, doc_save) values ('doc', 1, 'doc.md', 'markdown', 'owner', 1, 'edit')",
          "insert into version_contributors (artifact_id, version, user_id, key, kind) values ('doc', 1, 'owner', 'owner', 'person')",
          "insert into artifact_search (rowid, artifact_id, title, body) values (42, 'old', 'Old document', 'indexed text')",
          "insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, held) values ('old', 't1', 'c1', 'agent', 1, 1)",
          "insert into inbox_items (id, user_id, kind, level, key, artifact_id, actor, excerpt, created_at) values ('in1', 'owner', 'mention', 'needs_you', 'k1', 'old', 'Agent', 'Ping', 1)",
          "insert into agent_listens (id, owner_id, member_id, scope, artifact_id, until, created_via, created_at) values ('listen', 'owner', 'friend', 'page', 'old', 99, 'manual', 1)",
          "insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at) values ('hold', 'owner', 'friend', 'old', 1, 1)",
          "insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, created_at, expires_at) values ('item', 'hold', 't1', 'c1', 'agent', 'ask', 1, 99)",
          "insert into uploads (id, artifact_id, user_id, r2_key, size, content_type, path, created_at, consumed, received_at) values ('legacy-upload', 'old', 'owner', 'files/old/legacy', 3, 'text/plain', 'legacy.txt', 1, 0, -1)",
          "insert into listed_deliveries (id, receiver_id, sender_id, artifact_id, comment_id, agent_key, created_at) values ('delivery', 'owner', 'friend', 'old', 'c2', 'agent', 1)",
          "insert into github_repos (repo, visibility, installation_id, added_by, created_at, updated_at) values ('fixture/repo', 'private', 12, 'owner', 1, 1)",
          "insert into github_repo_access (repo, user_id, granted_by, created_at) values ('fixture/repo', 'friend', 'owner', 1)",
          "insert into github_follows (user_id, repo, target_kind, pr_number, target_id, namespace, agent_name, created_at) values ('owner', 'fixture/repo', 'pr', 4, 'p4', 'team', 'agent', 1)",
          "insert into github_prs (repo, pr_number, head_sha, updated_at) values ('fixture/repo', 4, 'head', 1)",
          "insert into github_branch_heads (repo, ref_hash, head_sha, updated_at) values ('fixture/repo', 'ref', 'head', 1)",
          "insert into github_deliveries (delivery_id, body_sha256, received_at) values ('delivery-1', 'digest', 1)",
          "insert into github_events (id, delivery_id, repo, kind, pr_number, insider, received_at) values ('event-1', 'delivery-1', 'fixture/repo', 'pr_opened', 4, 1, 1)",
          "insert into github_app_config (id, app_id, app_slug, permissions_ok, permissions_checked_at, connected_by, created_at, updated_at) values ('default', '1234', 'fixture', 1, 1, 'owner', 1, 1)",
          "insert into github_read_cache (cache_key, repo, kind, etag, payload_json, fetched_at, expires_at) values ('pr4', 'fixture/repo', 'pr', 'etag', '{}', 1, 100)",
          ...(scenario === "upgrade from 0087"
            ? [
                "update artifacts set chat_agent_name = 'Fixture Agent' where id = 'old'",
              ]
            : []),
          "insert into user_words_copy_origins (artifact_id, imported_through) values ('old', 7)",
          "insert into user_words (id, artifact_id, thread_id, comment_id, kind, user_id, at, text, guest_text, eligible, keywords, guest_keywords) values (65, 'old', 't1', 'c1', 'decision', 'owner', '2026-12-04', 'Recorded words', 'Recorded words', 1, '[\"recorded\"]', '[\"recorded\"]')",
          "insert into user_word_vectors (vector_id, artifact_id, comment_id, user_id, kind, at, model) values ('vector1', 'old', 'c1', 'owner', 'decision', '2026-12-04', 'fixture')",
          "insert into user_word_vector_deletes (vector_id) values ('retired-vector')",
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
        "github_repos",
        "github_repo_access",
        "github_follows",
        "github_prs",
        "github_branch_heads",
        "github_deliveries",
        "github_events",
        "github_app_config",
        "github_read_cache",
      ];
      const snapshot = () =>
        DB.batch<Record<string, unknown>>([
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
          prepare(
            "select rowid, * from user_words_copy_origins order by artifact_id",
          ),
          prepare("select rowid, * from user_words order by id"),
          prepare(
            "select * from user_words_search order by entry_id, guest, term",
          ),
          prepare("select rowid, * from user_word_vectors order by vector_id"),
          prepare("select * from user_word_vector_deletes order by vector_id"),
          prepare(
            "select * from user_words_embed_queue order by artifact_id, comment_id, user_id, kind",
          ),
        ]).then((rows) =>
          rows.map(({ results }) =>
            results.map(
              ({
                native_design,
                attachment_only,
                linked_agent_identity,
                linked_agent_user_id,
                linked_agent_updated_at,
                import_key,
                ask_state,
                ask_was,
                ask_final,
                held_owners,
                done_at,
                // #5679: 0140 drops the retired Page Chat columns from artifacts.
                chat: _chat,
                chat_agent: _chatAgent,
                chat_agent_name: _chatAgentName,
                ...row
              }) => {
                if (native_design !== undefined) expect(native_design).toBe(0);
                // #4363: 0094 adds attachment_only (default 0) to every row.
                if (attachment_only !== undefined)
                  expect(attachment_only).toBe(0);
                // #4286: 0095 adds nullable linked_agent_* override columns.
                if (linked_agent_identity !== undefined)
                  expect(linked_agent_identity).toBeNull();
                if (linked_agent_user_id !== undefined)
                  expect(linked_agent_user_id).toBeNull();
                if (linked_agent_updated_at !== undefined)
                  expect(linked_agent_updated_at).toBeNull();
                // #4263: 0099 adds import_key (null) to every row.
                if (import_key !== undefined) expect(import_key).toBeNull();
                // #4549: 0102 adds the nullable ask-state columns to user_words.
                for (const col of [ask_state, ask_was, ask_final])
                  if (col !== undefined) expect(col).toBeNull();
                // H-1: 0122 adds nullable held_owners to user_words.
                if (held_owners !== undefined) expect(held_owners).toBeNull();
                // #4789: 0112 keeps this unread mention open.
                if (done_at !== undefined) expect(done_at).toBeNull();
                return row;
              },
            ),
          ),
        );
      const before = await snapshot();
      expect(before.map((rows) => rows.length)).toEqual([
        2, 1, 1, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
        1, 2, 1, 1, 1,
      ]);
      if (scenario === "upgrade from 0087") {
        for (const file of files.filter((file) => file >= target))
          await apply(file);
        expect(await snapshot()).toEqual(before);
      }
      expect(
        await prepare(
          "select id, r2_key, consumed, received_at from uploads where id = 'legacy-upload'",
        ).first(),
      ).toEqual({
        id: "legacy-upload",
        r2_key: "files/old/legacy",
        consumed: 0,
        received_at: -1,
      });
      expect((await prepare("pragma foreign_key_check").all()).results).toEqual(
        [],
      );

      await DB.batch(
        [
          "insert into artifacts (id, owner_id, title, format, native_design, current_version, created_at, updated_at) values ('new', 'owner', 'New Design', 'html', 1, 1, 1, 1)",
          "insert into versions (artifact_id, version, entry, format, native_design, created_by, created_at) values ('new', 1, 'design/project.json', 'html', 1, 'owner', 1)",
          "insert into artifacts (id, owner_id, title, format, native_design, created_at, updated_at, space_id, archived) values ('archived-design', 'owner', 'Archived Design', 'html', 1, 1, 1, 'shared', 1)",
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
      // Model the previous server's allocateVersion SQL, which omitted the
      // discriminator for both an ordinary publish and a restore batch.
      const legacyWrite = (id: string, format: string) =>
        DB.batch([
          prepare(
            "update artifacts set current_version = current_version + 1, updated_at = ?, last_agent_name = ?, last_agent_version = ?, format = ? where id = ? and deleted_at is null returning current_version",
          ).bind(2, null, null, format, id),
          prepare(
            "insert into versions (artifact_id, version, entry, manifest, language, message, agent_name, agent_version, agent_via, agent_identity, created_by, created_at, format) select id, current_version, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? from artifacts where id = ? and deleted_at is null",
          ).bind(
            "index.html",
            "[]",
            null,
            "legacy write",
            null,
            null,
            null,
            null,
            "owner",
            2,
            format,
            id,
          ),
        ]);
      await legacyWrite("old", "markdown");
      await expect(legacyWrite("new", "html")).rejects.toThrow(
        /invalid native Design version/,
      );
      await expect(legacyWrite("new", "markdown")).rejects.toThrow(
        /invalid native Design artifact update/,
      );
      expect(
        await prepare(
          "select current_version, format, native_design from artifacts where id = 'new'",
        ).first(),
      ).toEqual({
        current_version: 1,
        format: "html",
        native_design: 1,
      });
      expect(
        await prepare(
          "select version, entry, format, native_design from versions where artifact_id = 'new'",
        )
          .all()
          .then(({ results }) => results),
      ).toEqual([
        {
          version: 1,
          entry: "design/project.json",
          format: "html",
          native_design: 1,
        },
      ]);
      expect(
        await prepare(
          "select version from design_requests where artifact_id = 'new'",
        ).first("version"),
      ).toBe(1);

      for (const invalid of [
        "update artifacts set native_design = 0 where id = 'new'",
        "update artifacts set doc = 1 where id = 'new'",
        "update artifacts set slides = 1 where id = 'new'",
        "update artifacts set native_design = 1 where id = 'old'",
        "update versions set format = null where artifact_id = 'new'",
        "update versions set slides = 1 where artifact_id = 'new'",
        "update versions set artifact_id = 'old' where artifact_id = 'new'",
        "update versions set artifact_id = 'missing' where artifact_id = 'new'",
        "update versions set native_design = 0 where artifact_id = 'new'",
        "insert into versions (artifact_id, version, entry, native_design, format, created_by, created_at) values ('old', 3, 'design/project.json', 1, 'html', 'owner', 1)",
        "insert into artifacts (id, owner_id, title, format, native_design, created_at, updated_at) values ('bad', 'owner', 'Bad', 'html', 2, 1, 1)",
      ]) {
        await expect(prepare(invalid).run()).rejects.toThrow(
          /invalid native Design/,
        );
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

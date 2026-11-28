import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";

const dir = join(import.meta.dirname, "../../migrations");
const target = "0057_design_native.sql";

it("widens both D1 format constraints while preserving rowids and dependent rows", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "oa-mig0057-"));
  const configPath = join(scratch, "wrangler.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      name: "oa-mig0057",
      compatibility_date: "2026-01-01",
      d1_databases: [
        {
          binding: "DB",
          database_name: "oa-mig0057",
          database_id: "00000000-0000-0000-0000-000000000057",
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
      readFileSync(join(dir, file), "utf8")
        .split("--> statement-breakpoint")
        .filter((sql) => sql.replace(/^--.*$/gm, "").trim())
        .map(prepare),
    );
  try {
    for (const file of readdirSync(dir).sort()) {
      if (/^\d{4}_.*\.sql$/.test(file) && file < target) await apply(file);
    }
    await DB.batch(
      [
        "insert into users (id, email, name, role, created_at) values ('owner', 'owner@example.test', 'Owner', 'member', 1)",
        "insert into artifacts (rowid, id, owner_id, title, format, current_version, created_at, updated_at, comment_access) values (42, 'old', 'owner', 'Old document', 'html', 1, 1, 1, 'signed-in')",
        "insert into versions (rowid, artifact_id, version, entry, format, created_by, created_at) values (47, 'old', 1, 'design/index.html', 'html', 'owner', 1)",
        "insert into shares (artifact_id, email, role, created_by, created_at) values ('old', 'friend@example.test', 'editor', 'owner', 1)",
        "insert into follows (user_id, artifact_id, namespace, agent_name, created_at) values ('owner', 'old', 'team', 'agent', 1)",
        "insert into shares (artifact_id, email, role, created_by, created_at, can_comment) values ('old', 'owner@example.test', 'viewer', 'owner', 1, 0)",
        "insert into artifacts (id, owner_id, title, format, doc, current_version, created_at, updated_at) values ('doc', 'owner', 'Collaborative Doc', 'markdown', 1, 1, 1, 1)",
        "insert into versions (artifact_id, version, entry, format, created_by, created_at, doc_save) values ('doc', 1, 'doc.md', 'markdown', 'owner', 1, 'edit')",
        "insert into version_contributors (artifact_id, version, user_id, key, kind) values ('doc', 1, 'owner', 'owner', 'person')",
        "insert into artifact_search (rowid, artifact_id, title, body) values (42, 'old', 'Old document', 'indexed text')",
      ].map(prepare),
    );

    const tables = [
      "versions",
      "shares",
      "follows",
      "legacy_viewer_comments",
      "version_contributors",
    ];
    const snapshot = () =>
      DB.batch([
        prepare("select rowid, * from artifacts order by rowid"),
        prepare(
          "select a.id from artifact_search s join artifacts a on a.rowid = s.rowid where artifact_search match 'indexed'",
        ),
        ...tables.map((table) =>
          prepare(`select rowid, * from ${table} order by rowid`),
        ),
      ]).then((rows) => rows.map(({ results }) => results));
    const before = await snapshot();
    expect(before.map((rows) => rows.length)).toEqual([2, 1, 2, 2, 1, 1, 1]);
    await apply(target);
    expect(await snapshot()).toEqual(before);
    expect((await prepare("pragma foreign_key_check").all()).results).toEqual(
      [],
    );

    await DB.batch(
      [
        "insert into artifacts (id, owner_id, title, format, created_at, updated_at) values ('new', 'owner', 'New Design', 'design', 1, 1)",
        "insert into versions (artifact_id, version, entry, format, created_by, created_at) values ('new', 1, 'design/project.json', 'design', 'owner', 1)",
      ].map(prepare),
    );
    expect(
      await prepare("select space_id from artifacts where id = 'new'").first(
        "space_id",
      ),
    ).toBe("owner");
    for (const table of ["artifacts", "versions"]) {
      await expect(
        prepare(`update ${table} set format = 'unknown'`).run(),
      ).rejects.toThrow(/CHECK constraint failed/);
    }
  } finally {
    await proxy.dispose();
  }
}, 60_000);

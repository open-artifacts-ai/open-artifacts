import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";

it.each([false, true])(
  "queues only existing threads with agent updates, populated=%s",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    try {
      const migration = (name: string) =>
        readFileSync(join(__dirname, "../../migrations", name), "utf8");
      db.exec(`PRAGMA foreign_keys = OFF;
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('name','Test');`);
      db.exec(migration("0043_inbox_items.sql"));
      db.exec(migration("0112_inbox_done.sql"));
      if (populated) {
        const insert = db.prepare(`INSERT INTO inbox_items
        (id, user_id, key, kind, level, artifact_id, thread_id, actor, excerpt, created_at, read_at, done_at)
        VALUES (?, 'user', ?, ?, 'update', ?, ?, ?, 'text', 1, 2, 3)`);
        const add = (
          id: string,
          kind: string,
          page: string,
          thread: string | null,
          actor: string,
        ) => insert.run(id, id, kind, page, thread, actor);
        const agent = JSON.stringify({
          kind: "user",
          ref: "user",
          agent: { name: "Agent" },
        });
        add("a", "comment", "a", "t", agent);
        add("b", "reply", "a", "t", agent);
        add("c", "mention", "b", "t", agent);
        add("d", "comment", "a", "human", '{"kind":"user","ref":"other"}');
        add("e", "decision", "b", "other", agent);
        add("f", "share", "b", null, agent);
        add("g", "reply", "a", null, agent);
      }
      const rows = () =>
        db.prepare("SELECT rowid, * FROM inbox_items ORDER BY rowid").all();
      const before = rows();
      db.exec(migration("0117_inbox_agent_threads.sql"));
      expect(rows()).toEqual(before);
      expect(
        db
          .prepare("SELECT * FROM inbox_agent_threads ORDER BY artifact_id")
          .all(),
      ).toEqual(
        populated
          ? [
              { artifact_id: "a", thread_id: "t", people: null },
              { artifact_id: "b", thread_id: "t", people: null },
            ]
          : [],
      );
      expect(db.prepare("SELECT key FROM settings ORDER BY key").all()).toEqual(
        populated
          ? [{ key: "inbox_threads_backfill" }, { key: "name" }]
          : [{ key: "name" }],
      );
    } finally {
      closeDb(db);
    }
  },
);

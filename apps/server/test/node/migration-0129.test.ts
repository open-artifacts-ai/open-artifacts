import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";
import {
  applyMigration,
  D1_MIGRATIONS,
  seedRelease,
} from "../../scripts/migration-timing.ts";

const directory = join(import.meta.dirname, "../../migrations");
const target = "0129_drop_assistant_watches.sql";

it.each([false, true])(
  "drops retired assistant watch tables and sweeps assistant_watch ask_effects (populated=%s)",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    const apply = (file: string) =>
      applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
    const rows = (sql: string) =>
      db.prepare(sql).all() as Record<string, unknown>[];
    try {
      db.exec(D1_MIGRATIONS);
      for (const file of readdirSync(directory)
        .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
        .sort())
        apply(file);
      db.exec("pragma foreign_keys = on");

      if (populated) {
        const seeded = seedRelease(db, 0.002);
        expect(seeded.rows.assistant_watches).toBeGreaterThan(0);
        expect(seeded.rows.assistant_watch_events).toBeGreaterThan(0);

        const actor = db
          .prepare("select id from users order by id limit 1")
          .get() as { id: string };
        const page = db
          .prepare("select id from artifacts order by id limit 1")
          .get() as { id: string };

        db.prepare(
          `insert into ask_effects (
            id, ask_ref, kind, actor_id, ask_artifact_id, target_artifact_id,
            confirm_option_id, cancel_option_id, require_unedited, payload_json,
            status, result_json, expires_at, created_at, decided_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', ?, null, null, 1, null)`,
        ).run(
          "effect_watch_pending",
          "system:watch:pending",
          "assistant_watch",
          actor.id,
          page.id,
          page.id,
          "approve_watch",
          "cancel_watch",
          "pending",
        );
        db.prepare(
          `insert into ask_effects (
            id, ask_ref, kind, actor_id, ask_artifact_id, target_artifact_id,
            confirm_option_id, cancel_option_id, require_unedited, payload_json,
            status, result_json, expires_at, created_at, decided_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', ?, null, null, 2, 3)`,
        ).run(
          "effect_watch_committed",
          "system:watch:committed",
          "assistant_watch",
          actor.id,
          page.id,
          page.id,
          "approve_watch",
          "cancel_watch",
          "committed",
        );
        db.prepare(
          `insert into ask_effects (
            id, ask_ref, kind, actor_id, ask_artifact_id, target_artifact_id,
            confirm_option_id, cancel_option_id, require_unedited, payload_json,
            status, result_json, expires_at, created_at, decided_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', ?, null, null, 4, null)`,
        ).run(
          "effect_memory_keep",
          "system:memory:keep",
          "assistant_memory_forget",
          actor.id,
          page.id,
          page.id,
          "approve_once",
          "cancel",
          "pending",
        );
      }

      const beforeWatchSchema = rows(
        "select name from sqlite_master where tbl_name in ('assistant_watches','assistant_watch_events') order by name",
      );
      expect(beforeWatchSchema.map((r) => r.name)).toContain(
        "assistant_watches",
      );
      expect(beforeWatchSchema.map((r) => r.name)).toContain(
        "assistant_watch_events",
      );
      expect(beforeWatchSchema.map((r) => r.name)).toContain(
        "assistant_watches_source",
      );
      expect(beforeWatchSchema.map((r) => r.name)).toContain(
        "assistant_watch_pending",
      );

      const beforeOtherEffects = rows(
        "select * from ask_effects where kind <> 'assistant_watch' order by id",
      );
      const beforeWatchEffects = rows(
        "select id from ask_effects where kind = 'assistant_watch' order by id",
      );
      if (populated) {
        expect(beforeOtherEffects.length).toBeGreaterThan(0);
        expect(beforeWatchEffects).toHaveLength(2);
      } else {
        expect(beforeOtherEffects).toEqual([]);
        expect(beforeWatchEffects).toEqual([]);
      }

      apply(target);

      expect(
        rows(
          "select name from sqlite_master where tbl_name in ('assistant_watches','assistant_watch_events') or name in ('assistant_watches','assistant_watch_events','assistant_watches_source','assistant_watch_pending')",
        ),
      ).toEqual([]);
      expect(
        rows("select id from ask_effects where kind = 'assistant_watch'"),
      ).toEqual([]);
      expect(rows("select * from ask_effects order by id")).toEqual(
        beforeOtherEffects,
      );
      expect(rows("pragma foreign_key_check")).toEqual([]);
      expect(rows("pragma integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      closeDb(db);
    }
  },
);

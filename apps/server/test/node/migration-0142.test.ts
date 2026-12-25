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
const target = "0142_backfill_legacy_ask_effects.sql";

it.each([false, true])(
  "backfills pre-v0.495 legacy ask bindings into ask_effects without clobbering existing rows (populated=%s)",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    const apply = (file: string) =>
      applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
    const rows = (sql: string, ...args: (string | number | null)[]) =>
      db.prepare(sql).all(...args) as Record<string, unknown>[];
    try {
      db.exec(D1_MIGRATIONS);
      for (const file of readdirSync(directory)
        .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
        .sort())
        apply(file);
      db.exec("pragma foreign_keys = on");

      let actorId = "";
      let hostId = "";
      let targetId = "";
      if (populated) {
        const seeded = seedRelease(db, 0.002);
        expect(seeded.rows.folder_move_confirms).toBeGreaterThan(0);
        expect(seeded.rows.memory_always_on_proposals).toBeGreaterThan(0);

        actorId = (
          db.prepare("select id from users order by id limit 1").get() as {
            id: string;
          }
        ).id;
        const pages = db
          .prepare("select id from artifacts order by id limit 2")
          .all() as { id: string }[];
        hostId = pages[0].id;
        targetId = pages[1]?.id ?? pages[0].id;

        // Live legacy folder move binding
        db.prepare(
          `insert into folder_move_confirms
            (id, comment_id, ask_artifact_id, thread_id, actor_id, action, item_id, destination_id,
             confirm_token, preview_body, preview_question, status, created_at, expires_at)
           values (?, ?, ?, ?, ?, 'artifact.move_folder', ?, null, 'tok-live', 'preview', 'Move?', 'pending', 100, 200)`,
        ).run(
          "fmc_live_0142",
          "c_fmc_live",
          hostId,
          "t_fmc_live",
          actorId,
          targetId,
        );

        // Orphaned legacy folder move binding (item_id does not exist in artifacts)
        db.prepare(
          `insert into folder_move_confirms
            (id, comment_id, ask_artifact_id, thread_id, actor_id, action, item_id, destination_id,
             confirm_token, preview_body, preview_question, status, created_at, expires_at)
           values (?, ?, ?, ?, ?, 'artifact.move_folder', 'missing-target-0142', null, 'tok-orphan', 'preview', 'Move?', 'pending', 100, 200)`,
        ).run(
          "fmc_orphan_0142",
          "c_fmc_orphan",
          hostId,
          "t_fmc_orphan",
          actorId,
        );

        // Live legacy memory always-on proposal
        db.prepare(
          `insert into memory_always_on_proposals
            (id, user_id, artifact_id, version, title, proposed_summary, prior_summary,
             ask_artifact_id, thread_id, comment_id, status, created_at)
           values (?, ?, ?, 1, 'Rule 0142', 'sum', null, ?, 't_mem_live', 'c_mem_live', 'pending', 101)`,
        ).run("mem_live_0142", actorId, targetId, hostId);

        // Already-migrated memory proposal: ask_effects must stay intact
        db.prepare(
          `insert into memory_always_on_proposals
            (id, user_id, artifact_id, version, title, proposed_summary, prior_summary,
             ask_artifact_id, thread_id, comment_id, status, created_at)
           values (?, ?, ?, 1, 'Existing 0142', 'sum', null, ?, 't_mem_kept', 'c_mem_kept', 'pending', 102)`,
        ).run("mem_kept_0142", actorId, targetId, hostId);
        db.prepare(
          `insert into ask_effects
            (id, ask_ref, kind, actor_id, ask_artifact_id, target_artifact_id,
             confirm_option_id, cancel_option_id, payload_json, status, result_json, created_at, decided_at)
           values (?, ?, 'memory_always_on', ?, ?, ?, ?, ?, ?, 'committed', ?, 102, 150)`,
        ).run(
          "mem_kept_0142",
          `artifact:${hostId}:t_mem_kept:c_mem_kept`,
          actorId,
          hostId,
          targetId,
          "confirm_memory_always_on_mem_kept_0142",
          "reject_memory_always_on_mem_kept_0142",
          JSON.stringify({
            askArtifactId: hostId,
            threadId: "t_mem_kept",
            commentId: "c_mem_kept",
            artifactId: targetId,
            version: 1,
            title: "Existing 0142",
            proposedSummary: "sum",
            priorSummary: null,
            discardedArtifact: null,
            revertedVersion: null,
            discard: 0,
          }),
          JSON.stringify({
            optionId: "confirm_memory_always_on_mem_kept_0142",
            result: { memoryAlwaysOn: { alwaysOn: true } },
          }),
        );

        // Pre-v0.495 signing confirmation event without ask_effects row
        db.prepare(
          `insert into signature_requests
            (id, artifact_id, owner_id, version, content_hash, title, consent_text_version, status, created_at, updated_at)
           values (?, ?, ?, 1, 'hash-0142', 'Contract', 'v1', 'pending', 103, 103)`,
        ).run("sig_0142", hostId, actorId);
        db.prepare(
          `insert into signature_events
            (id, request_id, event_type, actor_id, actor_kind, metadata_json, created_at)
           values (?, ?, 'request.confirmation_requested', ?, 'system', ?, 103)`,
        ).run(
          "c_sig_0142",
          "sig_0142",
          actorId,
          JSON.stringify({ threadId: "t_sig_0142" }),
        );
      }

      apply(target);

      if (!populated) {
        expect(rows("select * from ask_effects")).toEqual([]);
      } else {
        expect(
          rows(
            "select id, ask_ref, kind, actor_id, ask_artifact_id, target_artifact_id, status from ask_effects where id = ?",
            "fmc_live_0142",
          ),
        ).toEqual([
          {
            id: "fmc_live_0142",
            ask_ref: `artifact:${hostId}:t_fmc_live:c_fmc_live`,
            kind: "folder_move",
            actor_id: actorId,
            ask_artifact_id: hostId,
            target_artifact_id: targetId,
            status: "pending",
          },
        ]);
        expect(
          rows("select id from ask_effects where id = ?", "fmc_orphan_0142"),
        ).toEqual([]);
        expect(
          rows(
            "select id, ask_ref, kind, actor_id, ask_artifact_id, target_artifact_id, status from ask_effects where id = ?",
            "mem_live_0142",
          ),
        ).toEqual([
          {
            id: "mem_live_0142",
            ask_ref: `artifact:${hostId}:t_mem_live:c_mem_live`,
            kind: "memory_always_on",
            actor_id: actorId,
            ask_artifact_id: hostId,
            target_artifact_id: targetId,
            status: "pending",
          },
        ]);
        expect(
          rows(
            "select status, result_json, decided_at from ask_effects where id = ?",
            "mem_kept_0142",
          ),
        ).toEqual([
          {
            status: "committed",
            result_json: JSON.stringify({
              optionId: "confirm_memory_always_on_mem_kept_0142",
              result: { memoryAlwaysOn: { alwaysOn: true } },
            }),
            decided_at: 150,
          },
        ]);
        expect(
          rows(
            "select id, ask_ref, kind, actor_id, ask_artifact_id, confirm_option_id, cancel_option_id, status from ask_effects where id = ?",
            "sig_0142",
          ),
        ).toEqual([
          {
            id: "sig_0142",
            ask_ref: `artifact:${hostId}:t_sig_0142:c_sig_0142`,
            kind: "signing_send_invites",
            actor_id: actorId,
            ask_artifact_id: hostId,
            confirm_option_id: "send_signing_invites_sig_0142",
            cancel_option_id: "keep_unsent",
            status: "pending",
          },
        ]);
        // Every remaining valid legacy row has been backfilled.
        expect(
          rows(
            `select l.id from legacy_ask_effects l
              where l.ask_artifact_id is not null and l.thread_id is not null and l.comment_id is not null
                and exists (select 1 from users u where u.id = l.actor_id)
                and exists (select 1 from artifacts a where a.id = l.ask_artifact_id)
                and (l.target_artifact_id is null or exists (select 1 from artifacts a where a.id = l.target_artifact_id))
                and not exists (
                  select 1 from ask_effects e
                   where e.id = l.id
                      or e.ask_ref = 'artifact:' || l.ask_artifact_id || ':' || l.thread_id || ':' || l.comment_id
                )`,
          ),
        ).toEqual([]);
      }

      expect(rows("pragma foreign_key_check")).toEqual([]);
      expect(rows("pragma integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      closeDb(db);
    }
  },
);

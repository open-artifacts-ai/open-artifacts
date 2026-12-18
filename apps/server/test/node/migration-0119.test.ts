import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";

const directory = join(import.meta.dirname, "../../migrations");
const migration = (file: string) => readFileSync(join(directory, file), "utf8");
const ledger = "0119_agent_comment_activity.sql";

it.each([false, true])(
  "indexes verified activity without changing versions or restarting an in-flight replay (populated=%s)",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const file of readdirSync(directory)
        .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < ledger)
        .sort())
        db.exec(migration(file));
      if (populated)
        db.exec(`
      insert into users(id,email,name,role,created_at) values('u','u@example.org','User','member',1);
      insert into artifacts(id,owner_id,title,format,created_at,updated_at)
        values('page','u','Page','markdown',1,1);
      insert into versions(artifact_id,version,entry,created_by,created_at,agent_identity)
        values('page',1,'i.md','u',1,null),('page',2,'i.md','u',2,'invalid'),('page',3,'i.md','u',3,'{"identityId":"a"}');
      insert or replace into settings(key,value) values('user_words_backfill','{"artifactId":"page","after":20}');
    `);
      const versions = () =>
        db.prepare("select * from versions order by version").all();
      const before = versions();
      db.exec(migration(ledger));
      expect(versions()).toEqual(before);
      expect(
        db
          .prepare(
            "select value from settings where key='agent_comment_backfill'",
          )
          .get(),
      ).toEqual(populated ? { value: "" } : undefined);
      if (!populated) return;
      expect(
        db
          .prepare("select value from settings where key='user_words_backfill'")
          .get(),
      ).toEqual({ value: '{"artifactId":"page","after":20}' });
      expect(
        db
          .prepare(`select version from versions indexed by agent_version_recent where created_by='u'
      and json_valid(agent_identity) and json_extract(agent_identity,'$.identityId')='a'`)
          .all(),
      ).toEqual([{ version: 3 }]);
      db.exec(
        "insert into agent_comment_activity values('page','thread','comment','u','a',5)",
      );
      db.exec("delete from artifacts where id='page'");
      expect(db.prepare("select * from agent_comment_activity").all()).toEqual(
        [],
      );
    } finally {
      closeDb(db);
    }
  },
);

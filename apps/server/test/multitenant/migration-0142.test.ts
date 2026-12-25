import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { getPrefs, putPrefs } from "../../src/services/notification-prefs.js";
import { tenant } from "./fixture.js";

const target = "0142_backfill_notification_interrupt.sql";
const bindings = env as unknown as SharedEnv & {
  DEDICATED: D1Database;
  TEST_MIGRATIONS: D1Migration[];
};

async function previousInstall(hosted: boolean) {
  if (!hosted) {
    const { DEDICATED: DB, TEST_MIGRATIONS: steps } = bindings;
    await applyD1Migrations(
      DB,
      steps.filter((m) => m.name < target),
    );
    return {
      e: { ...env, DB } as Env,
      upgrade: () =>
        applyD1Migrations(
          DB,
          steps.filter((m) => m.name <= target),
        ),
    };
  }
  const config = tenant("i3687upgrade");
  const db = bindings.WORKSPACE_DB.getByName(config.installId);
  await runInDurableObject(db, async (_, { storage }) => {
    await storage.deleteAll();
    migrate(
      storage,
      migrations.filter((m) => m.name < target),
    );
  });
  return {
    e: withTenantEnv(bindings, config),
    upgrade: () =>
      runInDurableObject(db, (_, { storage }) =>
        migrate(
          storage,
          migrations.filter((m) => m.name <= target),
        ),
      ),
  };
}

it.each([false, true])(
  "backfills the notification level on upgrade (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    const db = e.DB;
    for (const [id, old] of [
      ["off3687", 0],
      ["on3687", 1],
    ] as const) {
      await db
        .prepare(
          "insert into users(id,email,name,role,created_at) values(?1,?2,'U','member',1)",
        )
        .bind(id, `${id}@example.org`)
        .run();
      await db
        .prepare(
          "insert into notification_prefs(user_id,needs_you_browser,updated_at) values(?1,?2,1)",
        )
        .bind(id, old)
        .run();
    }

    await upgrade();

    const { results } = await db
      .prepare(
        "select user_id, interrupt from notification_prefs order by user_id",
      )
      .all();
    expect(results).toEqual([
      { user_id: "off3687", interrupt: "none" },
      { user_id: "on3687", interrupt: "mentions" },
    ]);

    // The upgraded install reads and saves without the old switch.
    expect((await getPrefs(e, "off3687")).interrupt).toBe("none");
    const off = await getPrefs(e, "off3687");
    await expect(
      putPrefs(e, "off3687", { ...off, timeZone: "Nowhere/Nope" }),
    ).rejects.toThrow(/Unknown time zone/);
    await putPrefs(e, "off3687", {
      ...off,
      interrupt: "everything",
      needsYou: { inApp: true, browser: true },
    });
    expect(
      await db
        .prepare(
          "select needs_you_browser, interrupt from notification_prefs where user_id = 'off3687'",
        )
        .first(),
    ).toEqual({ needs_you_browser: 0, interrupt: "everything" });
  },
);

import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { tenant } from "./fixture.js";

const target = "0142_telemetry_errors.sql";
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
  const config = tenant("i1132err0142");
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
  "adds api_error_counts cleanly on upgrade (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    const db = e.DB;

    await upgrade();

    const upsert =
      "INSERT INTO api_error_counts (bucket_hour, error_code, count, last_seen_at) VALUES (?1, ?2, 1, ?3) ON CONFLICT(bucket_hour, error_code) DO UPDATE SET count = count + 1, last_seen_at = max(api_error_counts.last_seen_at, excluded.last_seen_at)";
    await db
      .prepare(upsert)
      .bind(490000, "validation_error", 1_764_000_100_000)
      .run();
    await db
      .prepare(upsert)
      .bind(490000, "validation_error", 1_764_000_250_000)
      .run();
    const row = await db
      .prepare(
        "select bucket_hour, error_code, count, last_seen_at from api_error_counts where bucket_hour = 490000 and error_code = 'validation_error'",
      )
      .first();
    expect(row).toEqual({
      bucket_hour: 490000,
      error_code: "validation_error",
      count: 2,
      last_seen_at: 1_764_000_250_000,
    });
  },
);

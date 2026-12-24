import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import { getMemoryDistillReceipt } from "../../src/ai/memory-distill.js";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { tenant } from "./fixture.js";

const target = "0136_memory_distill_receipts.sql";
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
  const config = tenant("i5643receipt");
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
  "an upgraded install stores and scopes distill receipts per owner (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    await e.DB.prepare(
      "insert into users(id,email,name,role,created_at) values('a','a@example.org','A','member',1),('b','b@example.org','B','member',1)",
    ).run();
    await upgrade();
    const now = Date.now();
    await e.DB.prepare(
      `insert into memory_distill_receipts
         (owner_id, receipt_id, payload_hash, status, input_tokens, output_tokens, result_json, created_at, updated_at, expires_at)
       values ('a', 'rcpt-12345', ?, 'completed', 50, 20, '{"batchId":null,"staged":[],"skipped":[],"pending":0}', ?, ?, ?)`,
    )
      .bind("0".repeat(64), now, now, now + 60_000)
      .run();
    expect(await getMemoryDistillReceipt(e, "a", "rcpt-12345")).toMatchObject({
      receiptId: "rcpt-12345",
      status: "completed",
      inputTokens: 50,
      outputTokens: 20,
    });
    expect(await getMemoryDistillReceipt(e, "b", "rcpt-12345")).toBeNull();
  },
);

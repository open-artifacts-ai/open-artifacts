import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { beforeAll } from "vitest";

beforeAll(async () => {
  const e = env as unknown as {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  };
  await applyD1Migrations(e.DB, e.TEST_MIGRATIONS);
  // #2580: the domain join stops at a seat limit, members + 10 by default.
  // Test files share one D1 and add many members by the join, so they get a
  // limit nothing reaches; seat-limit.2580.test.ts clears it to test it.
  await e.DB.prepare(
    "insert into settings (key, value) values ('login.seat_limit', '1000000') on conflict (key) do nothing",
  ).run();
});

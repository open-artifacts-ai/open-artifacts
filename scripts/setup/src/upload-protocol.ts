import { randomUUID } from "node:crypto";
import { jsonArray } from "./steps/secrets.ts";

type Wrangler = (args: string[]) => Promise<string>;
type Protocol = { protocol: string; epoch: string };
const key = "upload_rollback_epoch";
const empty = "idle:initial";
const epochPattern = /^(?:idle:initial|(?:idle|busy):[0-9a-f-]{36})$/;

async function d1<T>(
  wrangler: Wrangler,
  name: string,
  sql: string,
): Promise<T[]> {
  const response = await wrangler([
    "d1",
    "execute",
    name,
    "--remote",
    "--json",
    "--command",
    sql,
  ]);
  const [probe] = jsonArray<{ success: boolean; results?: T[] }>(
    response,
    "upload protocol coordination",
  );
  if (!probe?.success || !Array.isArray(probe.results))
    throw new Error(
      "Upload protocol coordination response was not acknowledged.",
    );
  return probe.results;
}

export async function readUploadProtocol(wrangler: Wrangler, name: string) {
  const [row] = await d1<Protocol>(
    wrangler,
    name,
    `SELECT coalesce((SELECT value FROM settings WHERE key = 'upload_protocol'), '1') AS protocol,
       coalesce((SELECT value FROM settings WHERE key = '${key}'), '${empty}') AS epoch`,
  );
  if (
    !row ||
    !epochPattern.test(row.epoch) ||
    !["1", "2"].includes(row.protocol)
  )
    throw new Error(
      "Unrecognized persisted upload protocol or rollback epoch.",
    );
  return row;
}

export async function claimUploadRollback(wrangler: Wrangler, name: string) {
  const lease = `busy:${randomUUID()}`;
  const [row] = await d1<{ value: string }>(
    wrangler,
    name,
    `INSERT INTO settings (key, value)
     SELECT '${key}', '${lease}'
     WHERE coalesce((SELECT value FROM settings WHERE key = 'upload_protocol'), '1') = '1'
     ON CONFLICT (key) DO UPDATE SET value = excluded.value
       WHERE substr(settings.value, 1, 5) = 'idle:'
     RETURNING value`,
  );
  return row?.value === lease ? lease : undefined;
}

export async function releaseUploadRollback(
  wrangler: Wrangler,
  name: string,
  lease: string,
) {
  if (!epochPattern.test(lease) || !lease.startsWith("busy:"))
    throw new Error("Invalid rollback lease.");
  const idle = lease.replace("busy:", "idle:");
  const [row] = await d1<{ value: string }>(
    wrangler,
    name,
    `UPDATE settings SET value = '${idle}' WHERE key = '${key}' AND value = '${lease}'
     AND coalesce((SELECT value FROM settings WHERE key = 'upload_protocol'), '1') = '1'
     RETURNING value`,
  );
  if (row?.value !== idle)
    throw new Error("Could not confirm release of the rollback lease.");
}

export async function enableUploadProtocol(
  wrangler: Wrangler,
  name: string,
  expected: string,
  recover: boolean,
) {
  if (!epochPattern.test(expected) || expected.startsWith("busy:") !== recover)
    throw new Error(
      "Invalid activation epoch. Recovery requires the exact busy epoch and proof that its remote mutation drained.",
    );
  // Activation is irreversible. Any existing busy epoch can remain as the
  // recovery record because active protocol prevents future rollback claims.
  const [row] = await d1<{ value: string }>(
    wrangler,
    name,
    `INSERT INTO settings (key, value)
     SELECT 'upload_protocol', '2'
     WHERE coalesce((SELECT value FROM settings WHERE key = '${key}'), '${empty}') = '${expected}'
     ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE settings.value = '1'
     RETURNING value`,
  );
  return row?.value === "2";
}

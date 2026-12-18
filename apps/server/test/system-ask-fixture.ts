import { newId } from "@oa/shared";
import { insertSystemAsks } from "../src/db/system-asks.js";
import type { Env } from "../src/env.js";
import { REQUEST_TTL_MS } from "../src/services/stream-key-approval.js";
import { streamBinding } from "../src/services/system-ask-bindings.js";
import { machine } from "./bus/helpers.js";

/** A real pending request, with no automatic push, so the test drives delivery. */
export async function pendingStreamAsk(env: Env, userId: string, now: number) {
  const { id: machineId } = await machine("Private laptop", userId);
  const r = {
    id: newId(),
    machineId,
    streamName: "private-stream",
    createdAt: now,
    expiresAt: now + REQUEST_TTL_MS,
  };
  const row = streamBinding(userId, r);
  await env.DB.batch([
    env.DB.prepare(`insert into stream_key_requests
     (id,user_id,machine_id,stream_name,label,user_code,poll_hash,created_at,expires_at)
     values (?,?,?,?,'Private label',?,?,?,?)`).bind(
      r.id,
      userId,
      machineId,
      r.streamName,
      newId(),
      newId(),
      now,
      r.expiresAt,
    ),
    insertSystemAsks(env, [row]),
  ]);
  return { row, machineId, href: `/bus/stream-keys/approve/${r.id}` };
}

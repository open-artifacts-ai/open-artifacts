import type { Member, Share } from "@oa/shared";
import { sharingGate } from "../auth/broker-transport.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { xShareSummary } from "../page-reads/index.js";
import { seconds, sharingEnabled, signedPost } from "./xshare-transport.js";

type Outbound = {
  grant_id: string;
  recipient: string;
  sender: string;
  artifact: string;
  rev: number;
  event: "grant" | "revoke";
  attempts: number;
  accepted_origin: string | null;
  since_s: number;
};

export async function deliveryStates(env: Env, user: Member, artifact: string) {
  const states = new Map<string, NonNullable<Share["delivery"]>>();
  if (!(await sharingEnabled(env, user))) return states;
  const rows = await stmt(
    env.DB,
    "select recipient,accepted_origin,since_s from xshare_out where artifact=? and event='grant'",
  )
    .bind(artifact)
    .all<Outbound>();
  const now = seconds();
  for (const r of rows.results) {
    states.set(
      r.recipient,
      r.accepted_origin
        ? { state: "accepted", origin: r.accepted_origin }
        : { state: now - r.since_s >= 86400 ? "waiting" : "sent" },
    );
  }
  return states;
}

function safeTitle(value: string) {
  // Truncate only on codepoint boundaries. No direction controls or line breaks.
  let title = "";
  for (const c of value.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, " ")) {
    if (new TextEncoder().encode(title + c).length > 512) break;
    title += c;
  }
  return title || "Untitled";
}

async function send(env: Env, r: Outbound) {
  const { grant_id: grant, recipient: aud, artifact, sender, rev } = r;
  const page =
    r.event === "grant" ? await xShareSummary(env, grant, rev) : null;
  if (r.event === "grant" && !page) return false;
  const res = await signedPost(env, (common) => {
    const note = {
      ...common,
      type: "ShareNote" as const,
      grant,
      aud,
      artifact,
      sender,
      rev,
    };
    return page
      ? {
          ...note,
          event: "grant",
          title: safeTitle(page.title),
          role: page.role,
        }
      : { ...note, event: "revoke", title: "", role: null };
  });
  await res.body?.cancel();
  return res.status === 202;
}

/** Neutral resubmission. Never expose a downstream receipt or retry count.
 * Claim a short lease first, and never overwrite a concurrent revision. */
export async function drainSharing(env: Env, limit = 20) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)
    throw new RangeError("invalid sharing frame limit");
  if (!sharingGate()) return;
  try {
    if (!(await sharingEnabled(env))) return;
    const now = seconds();
    await stmt(env.DB, "delete from xshare_seen where expires_s<?")
      .bind(now)
      .run();
    const due = await stmt(
      env.DB,
      `update xshare_out set next_s=?1+45 where grant_id in
    (select grant_id from xshare_out where next_s<=?1 order by next_s limit ?2)
     returning *`,
    )
      .bind(now, limit)
      .all<Outbound>();
    for (const row of due.results) {
      const ok = await send(env, row).catch(() => false);
      const attempts = row.attempts + 1;
      const delay = ok
        ? ([60, 300, 1800][attempts - 1] ?? 86400)
        : Math.min(1800, 60 * 2 ** Math.min(5, row.attempts)) +
          Math.floor(Math.random() * 31);
      // Keep terminal IDs after their delivery window. Refresh live grants
      // daily even after acceptance so a confirmed change of home can reroute.
      await stmt(
        env.DB,
        `update xshare_out set next_s=?1, attempts=?2
     where grant_id=?3 and rev=?4 and next_s=?5`,
      )
        .bind(
          ok && row.event === "revoke" && attempts >= 34
            ? Number.MAX_SAFE_INTEGER
            : now + delay,
          attempts,
          row.grant_id,
          row.rev,
          now + 45,
        )
        .run();
    }
  } catch {
    // Failures leave the durable rows eligible for the next platform tick.
  }
}

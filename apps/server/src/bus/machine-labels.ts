import type { AuditEvent } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";

/**
 * Hydrates `display.credLabel` from `bus_machines` for machine-authenticated
 * audit events (#3995). Kept in a leaf module to avoid circular imports with
 * `services/audit.ts`.
 */
export async function hydrateMachineCredLabels(
  env: Env,
  events: AuditEvent[],
): Promise<AuditEvent[]> {
  const ids = new Set<string>();
  for (const e of events) {
    if (e.actor.cred?.kind === "machine" && e.actor.cred.id) {
      ids.add(e.actor.cred.id);
    }
  }
  if (ids.size === 0) return events;
  const all = [...ids];
  const labels = new Map<string, string>();
  for (let i = 0; i < all.length; i += 80) {
    const batch = all.slice(i, i + 80);
    const qs = batch.map(() => "?").join(", ");
    const { results } = await stmt(
      env.DB,
      `select id, label from bus_machines where id in (${qs})`,
    )
      .bind(...batch)
      .all<{ id: string; label: string }>();
    for (const row of results) {
      labels.set(row.id, row.label);
    }
  }
  if (labels.size === 0) return events;
  return events.map((e) => {
    if (e.actor.cred?.kind !== "machine" || !e.actor.cred.id) return e;
    const lbl = labels.get(e.actor.cred.id);
    if (!lbl) return e;
    return { ...e, display: { ...e.display, credLabel: lbl } };
  });
}

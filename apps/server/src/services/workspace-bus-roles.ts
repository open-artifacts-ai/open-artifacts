import type { BusRole } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";

/**
 * Persists a member's explicit (non-auto-named) bus roles into D1 so workspace-wide
 * handle uniqueness checks (#6108) stay bounded without per-keystroke hub fanout.
 */
export async function syncWorkspaceBusRolesForUser(
  env: Env,
  userId: string,
  roles: readonly BusRole[],
  now = Date.now(),
): Promise<void> {
  const explicit = roles.filter(
    (r) => !r.autoName && typeof r.id === "string" && r.name.trim().length > 0,
  );
  const stmts: D1PreparedStatement[] = [
    stmt(env.DB, `delete from workspace_bus_roles where user_id = ?1`).bind(
      userId,
    ),
    ...explicit.map((r) => {
      const clean = r.name.trim();
      return stmt(
        env.DB,
        `insert into workspace_bus_roles (
           user_id, role_id, role_name, role_name_lower, updated_at
         ) values (?1, ?2, ?3, ?4, ?5)
         on conflict (user_id, role_id) do update set
           role_name = excluded.role_name,
           role_name_lower = excluded.role_name_lower,
           updated_at = excluded.updated_at`,
      ).bind(userId, r.id, clean, clean.toLowerCase(), now);
    }),
    stmt(
      env.DB,
      `insert into workspace_bus_role_sync (user_id, synced_at)
       values (?1, ?2)
       on conflict (user_id) do update set synced_at = excluded.synced_at`,
    ).bind(userId, now),
  ];
  await env.DB.batch(stmts);
}

/**
 * Marks a member's cached bus role snapshot stale so the next uniqueness check
 * must re-read their hub rather than trusting potentially outdated D1 rows.
 */
export async function invalidateWorkspaceBusRoleSync(
  env: Env,
  userId: string,
): Promise<void> {
  await stmt(env.DB, `delete from workspace_bus_role_sync where user_id = ?1`)
    .bind(userId)
    .run();
}

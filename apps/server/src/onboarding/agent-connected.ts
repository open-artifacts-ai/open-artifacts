import { PERSONAL_TOKEN_SQL } from "../auth/desktop-token.js";

// #5090: NULL preserves older grants until a handshake, probe or Memory request.
// Only a matching app's successful /mcp initialize can verify a
// Desktop setup. Its token must still belong to that member and be live.
// UNION ALL lets SQLite push a single member's id into both indexed reads.
export const CONNECTED_AGENTS = `select user_id as id from agent_grants
  where artifacts_connected is not 0
  union all
  select t.user_id as id from tokens t
  where t.revoked_at is null and (
    (t.last_used_at is not null and ${PERSONAL_TOKEN_SQL})
    or exists (select 1 from desktop_connections c
      where c.token_id = t.id and c.user_id = t.user_id
        and c.state = 'verified' and c.client <> 'memory')
  )`;

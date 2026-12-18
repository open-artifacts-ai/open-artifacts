// Predicates for a tokens row aliased as t. Older sign-ins have no
// desktop_client. The Desktop exchange either bound a machine or recorded a
// credential-less PKCE token.create. A personal token's create has a session
// credential, even when its creator picked the same label. Never trust t.label.
const LEGACY_DESKTOP = `(
    exists (select 1 from bus_machines b where b.desktop_token_id=t.id and b.user_id=t.user_id)
    or exists (select 1 from audit_events a
      where a.target_type='token' and a.target_id=t.id and a.action='token.create'
        and a.actor_kind='user' and a.actor_id=t.user_id and a.actor_cred_kind is null
        and json_valid(a.detail) and json_extract(a.detail,'$.scope')='full'
        and json_extract(a.detail,'$.label')='Open Artifacts Desktop')
)`;

export const DESKTOP_TOKEN_SQL = `(t.desktop_client = 'desktop' or
  (t.desktop_client is null and ${LEGACY_DESKTOP}))`;

// Both Desktop and iOS use their own sign-in tokens for account reads.
export const PERSONAL_TOKEN_SQL = `(t.desktop_client is null and not ${LEGACY_DESKTOP})`;

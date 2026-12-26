# Shared hosted Worker

Build with `pnpm --filter @oa/server gen` and use `src/multitenant/index.ts` as the shared fetch entry. Self-hosting continues to use `src/index.ts` with native D1 and R2. This module adds no route, scheduled handler, deployment or dispatch configuration.

## Binding contract

- Dispatch must resolve the host and supply `ctx.props.TENANT = { installId, vars }`. Use the canonical hosted install ID and the install's full string configuration, including its own distinct session and content signing secrets. Invocation gates remain sibling props. Never derive identity from request headers.
- Bind `WORKSPACE_DB` to the SQLite-backed `WorkspaceDbDO`. Bind the six existing namespaces to this entry's SQLite-backed exports. Names are physical `<installId>:<name>` and the logical name is available via `objectName`. Each object persists only its physical name for routing on wake.
- Provide a private `TENANT_CONFIG` service binding. On object startup, GET `https://config.internal/workspaces/<installId>` must return the matching `TenantConfig` as JSON. Alarms renew this configuration every minute. An optional `configVersion` (number or string) invalidates cached bindings. An optional `serving: false` stops alarm work while allowing teardown RPCs. Omit it for legacy serving behavior. Call `DirectorySync.stop()` to discard the token and cancel sync on retirement. Missing or mismatched configuration fails closed.
- Share `FILES` under `<installId>/`. The app sees dedicated keys. Copy this prefix separately when moving a workspace. Provision all existing recall metadata indexes plus a string index on `installId` before writing vectors. Physical vector IDs use the 13-byte install prefix, leaving 51 bytes for logical IDs.
- The adapter only forwards the bindings in `SharedEnv`. OAuth uses workspace SQL. Account-wide analytics credentials are excluded.
- For native iPhone push, bind `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_BUNDLE_ID` on the shared Worker. Workspace variables cannot supply them. If any binding is missing or `mobile.apns_push` is off, `/api/v1/me/push/apns` returns 404.

## Semantic recall

Hosted installs require both `AI` and `RECALL_INDEX` and the internal Quonfig flag `memory.semantic_recall` (default `false`). Target the install by `install.host`. Cron, health and searches use the same anonymous flag context. While off, searches, embeddings and ordinary reconciliation make zero AI or Vectorize calls.

Each install has **512 embedding inputs per UTC day**. Set `RECALL_DAILY_LIMIT` in the install's trusted string variables to lower it. Zero disables semantic recall, larger integers clamp to 512 and malformed values fail closed. Empty or unset uses 512. The tenant's `counters` row `recall:embeddings` reserves each input before dispatch, including retries. A batch of 16 documents costs 16 inputs. A search across notes and decisions shares one query embedding. Each user gets up to 10 queries per UTC minute and 64 per UTC day across both MCP tools. Queries collectively leave a quarter of the daily budget for indexing, rounded down.

At the cap, `/healthz`, `memory_search` and `list_user_decisions` with a query report `recall: "keyword"` for that install until 00:00 UTC. Pending work resumes on the next eligible tick. The Workers AI allowance pause still applies independently. Self-hosted installs opt in by binding both resources, default to 512 inputs per day with a configurable `RECALL_DAILY_LIMIT` that can exceed 512, and can disable recall with `FLAG_OVERRIDES=memory.semantic_recall=false`.

### Library search

`search.semantic_library` (default `false`) adds matches by meaning to Library search, `search_artifacts` and the assistant's page search. It needs only the `AI` binding (no `RECALL_INDEX` Vectorize index) and uses the same vector ledger as Memory recall and is otherwise separate: its own flag, encoder (384 dimensions, match floor 0.59), counters (`lib:*`) and pause (`library:paused_until`). Its vectors (`b:`) live in the workspace database only, never in the shared index, which is Memory's size.

Pages indexed by the former encoder (`l:` vectors in the shared index) are re-embedded on the indexer's runs, up to 1,000 queued per run, spending the import quota. Until a page has its new vector, keywords still find it. The old index entries go through the removal queue.

Each install may embed **3,072 pages per UTC day**. Imports and backfill may use 2,560 of them, so 512 stay for edits. Searches get 384 embeddings a day, and each person 10 a minute and 64 a day. Set `LIBRARY_DAILY_LIMIT` to lower the page limit. Zero stops indexing, larger integers clamp to 3,072 on hosted installs, and malformed values stop indexing. Over any limit, past 350 ms, or on any error, search answers from keywords. An install holds vectors for at most 10,000 pages.

One vector covers a page: its title, description, a sample of its headings and its opening. The cron tick writes it, so a change is searchable by meaning after about two minutes. An edited, trashed or sealed page leaves search by meaning at once. Results are read under the caller's access before ranking, and access is checked again before they are returned.

A platform inventory must accept the former `l:` IDs next to `m:` and `w:`. `purgeTenantRecall` removes all three.

A failed or malformed pause read falls back to keywords. Decision search ranks keys and revisions. After fusion or fallback it reloads the member and MCP credential, then reads the surviving text under current page and comment permissions. A result that loses access during the lookup disappears from that response.

### Erasing vectors

Migration 0118 registers known legacy IDs. Each new upsert records its physical ID and holds a writer lease in tenant SQL before dispatch. The ledger contains identifiers and mutation state only. It survives deletion of the source rows. Forgetting a note, hard deletion and member erasure queue removals, and cron picks up expiry and retries. The privileged drain runs even with the flag off, a pause, no AI binding or an exhausted budget. With no pending work it makes zero index calls.

Keep the original index bound for cleanup. Each pass handles up to 20 IDs. It waits for the upsert to settle, issues the scoped delete, retains the receipt through [Vectorize processing](https://developers.cloudflare.com/vectorize/reference/client-api/) and checks absence by ID. An interrupted writer has a 30-minute recovery window. A forgotten note disappears from reads immediately. Hard purge and member erasure can require a retry while confirmation is outstanding.

The shared platform adapter owns workspace destruction, including retained shared state after promotion. Its private entry points come from `src/multitenant/index.ts`.

1. For a pre-0118 index, reconcile physical IDs that lost all SQL evidence before the upgrade. Pass trusted inventory pages of up to 1,000 IDs from one install to `reconcileTenantRecall(base, installId, physicalIds)`. The Worker binding cannot enumerate the index. Other installs' IDs are rejected.
2. Before destroying workspace SQL, call `purgeTenantRecall(base, installId)`. The first call fences writes and starts cleanup. Retry on `false` or error with the same database and index. Keep routing disabled throughout destruction.
3. Only a `true` result permits the adapter to erase SQL and mark the install deleted. The fence stays in place until SQL is destroyed. Verify the adapter and the guarded app version on staging before enabling hosted recall.

An unbound workspace can finish if its only records are speculative note IDs from migration 0118 and it has no history of indexing those notes. The old writer stored a cursor before its first upsert. A cursor, an inventory match, a word mapping, or an unidentified pending ID requires the original binding for cleanup. An empty cursor still counts.

## Database portability

The generator embeds the ordered D1 migration files. Each database checks its migration history and atomically applies pending files on startup. A divergent history stops startup.

`exportSnapshot()` returns ordered table data including rowids, sequences and migration history. `importSnapshot(data)` requires a fresh workspace at the same schema version. Restore uses the destination schema and triggers and checks foreign keys before commit. Both methods are private database RPCs. The snapshot must fit in memory and one RPC. R2, vectors and other objects' local state are separate. Dedicated transfer tooling and host cutover are outside this module.

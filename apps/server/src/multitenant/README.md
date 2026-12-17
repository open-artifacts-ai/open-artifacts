# Shared hosted Worker

Build with `pnpm --filter @oa/server gen` and use `src/multitenant/index.ts` as the shared fetch entry. Self-hosting continues to use `src/index.ts` with native D1 and R2. This module adds no route, scheduled handler, deployment or dispatch configuration.

## Binding contract

- Dispatch must resolve the host and supply `ctx.props.TENANT = { installId, vars }`. Use the canonical hosted install ID and the install's full string configuration, including its own distinct session and content signing secrets. Invocation gates remain sibling props. Never derive identity from request headers.
- Bind `WORKSPACE_DB` to the SQLite-backed `WorkspaceDbDO`. Bind the six existing namespaces to this entry's SQLite-backed exports. Names are physical `<installId>:<name>` and the logical name is available via `objectName`. Each object persists only its physical name for routing on wake.
- Provide a private `TENANT_CONFIG` service binding. On object startup, GET `https://config.internal/workspaces/<installId>` must return the matching `TenantConfig` as JSON. Configuration lives for that object incarnation. Plan eviction on credential rotation. Missing or mismatched configuration fails closed.
- Share `FILES` under `<installId>/`. The app sees dedicated keys. Copy this prefix separately when moving a workspace. Provision all existing recall metadata indexes plus a string index on `installId` before writing vectors. Physical vector IDs use the 13-byte install prefix, leaving 51 bytes for logical IDs.
- The adapter only forwards the bindings in `SharedEnv`. OAuth uses workspace SQL. Account-wide analytics credentials are excluded.

## Semantic recall

Hosted installs require both `AI` and `RECALL_INDEX` and the internal Quonfig flag `memory.semantic_recall` (default `false`). Target the install, for example by `install.host`. Cron, health and searches use the same anonymous flag context. While off, even vector reconciliation and cleanup skip the bindings. The separate `memory.enabled` flag still controls access to the Memory tools.

Each install has **512 embedding inputs per UTC day**. Set `RECALL_DAILY_LIMIT` in the install's trusted string variables to lower it. Zero disables semantic recall, larger integers clamp to 512 and malformed values fail closed. Empty or unset uses 512. The tenant's `counters` row `recall:embeddings` reserves each input before dispatch, including retries. A batch of 16 documents costs 16 inputs. A search across notes and decisions shares one query embedding.

At the cap, `/healthz`, `memory_search` and `list_user_decisions` with a query report `recall: "keyword"` for that install until 00:00 UTC. Pending work resumes on the next eligible tick. The Workers AI allowance pause still applies independently. Self-hosted installs opt in by binding both resources, have no hosted cap, and can disable recall with `FLAG_OVERRIDES=memory.semantic_recall=false`.

## Database portability

The generator embeds the ordered D1 migration files. Each database checks its migration history and atomically applies pending files on startup. A divergent history stops startup.

`exportSnapshot()` returns ordered table data including rowids, sequences and migration history. `importSnapshot(data)` requires a fresh workspace at the same schema version. Restore uses the destination schema and triggers and checks foreign keys before commit. Both methods are private database RPCs. The snapshot must fit in memory and one RPC. R2, vectors and other objects' local state are separate. Dedicated transfer tooling and host cutover are outside this module.

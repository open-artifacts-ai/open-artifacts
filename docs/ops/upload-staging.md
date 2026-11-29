# Upload staging rollout

The staged upload protocol is opt-in for an existing database. Apply migration 0063 through the guarded migration path and serve the compatible Worker before enabling it. The setting `upload_protocol = 2` is a one-way compatibility boundary. An upload already signed under the legacy protocol can still complete through the compatible Worker when its slot remains valid.

## Activation

1. Verify the served Worker version supports the staged protocol and the rollback floor. Test legacy upload, publish, expired-upload cleanup and an isolated hard purge on that release.
2. Positively establish that previously served incompatible HTTP and scheduled invocations have drained or have lost mutation access before activation. A deployment status or elapsed delay alone does not prove it. Do not activate if the operator cannot verify the drain. Keep ordinary legacy admission enabled in that case.
3. On the verified installation database, explicitly set `upload_protocol` to `2` in `settings`. For a new installation with a proven empty database and no prior Worker, the drain requirement is vacuous. Legacy slot inserts are rejected by D1 once this commits. The activation statement, after that operator proof, is:
   ```sql
   INSERT INTO settings (key, value) VALUES ('upload_protocol', '2')
   ON CONFLICT (key) DO UPDATE SET value = excluded.value;
   ```
4. Verify staged admission, exact checksum, prepared publication and fixed-version retrieval on an isolated test artifact. Monitor `upload_stage_retire`, `upload_marker_gc`, and quota refusal. Use the hosted delayed-stream and 10 ms CPU-kill checks on an authorized isolated target before enabling production.

The runtime reads D1 for the protocol mode. It does not need a Cloudflare API token or a bucket lifecycle rule. Hosted and self-hosted schedulers run bounded cleanup. A tiny, late durable initialization marker is the only artifact that may outlive its associated staging debit. It cannot receive raw bytes after the owning intent was fenced. Cursor-based cleanup finds these markers without deleting committed payloads.

## Rollback

Automatic setup rollback refuses an active staged protocol because a saved Worker version ID alone does not prove upload compatibility. Forward-deploy a known compatible image. A compatible rollback-floor build with `UPLOAD_STAGE_COMPAT_ONLY=1` checks the persisted protocol before unsupported upload and publication mutations, expiry and hard purge, and makes zero destructive R2 calls on those paths when staging is active. Fixed-version reads remain supported.

Do not force an older pre-floor binary while mutation or schedule access is enabled. Database triggers cannot undo a legacy R2 deletion that occurred before its database transaction. Keep the persisted protocol unchanged when fixing or replacing a compatible Worker.

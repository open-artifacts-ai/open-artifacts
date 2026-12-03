# Upload staging rollout

The staged upload protocol is opt-in for an existing database. Apply migration 0068 through the guarded migration path and serve the compatible Worker before enabling it. The setting `upload_protocol = 2` is a one-way compatibility boundary. An upload already signed under the legacy protocol can still complete through the compatible Worker when its slot remains valid.

## Activation

1. Run setup with `--activate-upload-staging --json` to record the persisted activation epoch. This read does not enable staging.
2. Verify that the serving Worker supports staging and the rollback floor. Test legacy upload, publish, expiry and an isolated purge. Positively establish that every incompatible HTTP, scheduled, setup rollback or other mutation invocation has drained or lost mutation access. A serving-version observation and elapsed time do not certify that drain.
3. Run setup with `--activate-upload-staging --upload-drain-epoch <observed-epoch> --upload-compatible-version <attested-worker-version-id> --upload-drained`. The tool checks the serving version and atomically enables only for the attested epoch. A concurrent rollback claim changes the epoch. If activation refuses, repeat the proof using a fresh observation. Keep ordinary legacy admission enabled if the proof cannot be established. On a new installation with a proven empty database and no prior invocation, that part of the drain proof is vacuous. Do not bypass the epoch protocol with direct SQL.
4. Verify staged admission, exact checksum, prepared publication and fixed-version retrieval on an isolated test artifact. Monitor `upload_stage_retire`, `upload_marker_gc`, and quota refusal. Use the hosted delayed-stream and 10 ms CPU-kill checks on an authorized isolated target before enabling production.

The runtime reads D1 for the protocol mode. It does not need a Cloudflare API token or a bucket lifecycle rule. Hosted and self-hosted schedulers run bounded cleanup. A tiny, late durable initialization marker is the only artifact that may outlive its associated staging debit. It cannot receive raw bytes after the owning intent was fenced. Cursor-based cleanup finds these markers without deleting committed payloads.

## Rollback

Automatic setup rollback refuses an active staged protocol because a saved Worker version ID alone does not prove upload compatibility. In legacy mode, setup first acquires one persistent D1 rollback epoch before calling the remote mutation. A successful acknowledgement releases it and advances the proof epoch. An interrupted or ambiguous rollback leaves one busy epoch and refuses further rollback and ordinary activation. It has no time-based takeover.

To recover, stop or revoke mutation access from the interrupted setup process, confirm its remote operation settled, and verify that the serving Worker is staging-compatible and incompatible invocations are drained. Read the current busy epoch with `--activate-upload-staging --json`. Provide the usual proof and the exact busy epoch with both `--activate-upload-staging` and `--recover-upload-rollback` to activate atomically. Use just `--recover-upload-rollback` with the same proof to release the busy epoch and keep legacy mode. If remote quiescence cannot be established, leave the busy epoch in place. Forward-deploy a known compatible image. A compatible rollback-floor build with `UPLOAD_STAGE_COMPAT_ONLY=1` checks the persisted protocol before unsupported upload-backed publication mutations, expiry and hard purge, and makes zero destructive R2 calls on those paths when staging is active. Fixed-version reads remain supported.

Do not force an older pre-floor binary while mutation or schedule access is enabled. Database triggers cannot undo a legacy R2 deletion that occurred before its database transaction. Keep the persisted protocol unchanged when fixing or replacing a compatible Worker.

Activation is irreversible: there is no supported switch back from protocol 2 to protocol 1. The compatibility floor permits ordinary inline and existing-file publication; it refuses publication that consumes upload intents. Cleanup and purge still require a staging-compatible Worker.

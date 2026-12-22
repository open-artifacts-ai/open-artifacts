# Hosted contract v1

[`hosted.v1.json`](hosted.v1.json) describes the server at the commit that
contains it. It carries public identifiers and request classifications only.
Keep binding values, secrets, SQL, test pacing, exemptions and proof policy
out of this file.

## Updating the contract

1. Change the source of the behavior and add tests. For a new rate limit,
   add a stable ID to `RATE_PREFIX` and its scope, binding and routes to
   `RATE_LIMITS` in [rate-keys.ts](../packages/shared/src/rate-keys.ts).
   Use `RATE_PREFIX.example + ip` at the limiter. Keep the ID when spelling
   changes, since changing a prefix starts a new bucket. The generator also
   maintains the typed literals still needed by older source readers.
2. Run `pnpm generate-hosted-contract` and review the diff. The generator
   sorts keys and sets, uses no timestamps and validates the result with
   [the v1 schema](../packages/shared/src/hosted-contract.ts).
3. Run `pnpm check-hosted-contract`. For each named addition, change or
   removal, include the exact reported string in a **new**
   `contracts/changes/<short-name>.json` file. Describe compatibility and
   the tests that cover it. Use separate files for different dispositions.
4. Run the check again and commit the source, generated file, tests and
   disposition together. CI compares the tested tree with the PR or merge
   group base. Local checks use the merge base with `origin/main`.

A new interactive route could have this disposition.

```json
{
  "compatibility": "additive",
  "tests": "Example route tests cover browser access, token denial and anonymous denial.",
  "changes": ["add routes POST /api/v1/example"]
}
```

Use `additive` for additions, `compatible` for other changes supported by
current readers, and `breaking` when a reader must change first. Ship reader
support before merging a breaking change. Old dispositions cannot cover a
later PR. Missing, stale, duplicate and wildcard entries fail the check.

## Sources and interpretation

- The [policy tables](../apps/server/src/auth/route-policy-table.ts) give
  app, content, OAuth provider and tool access rules. Include a route in
  `INTERACTIVE_ROUTES` when the entire operation requires an interactive
  session. The exported rule describes the access gate. Handlers can apply
  additional checks on a particular request.
- [Hook refusals](../packages/shared/src/hosted/test-hooks.ts) supply the
  refusal codes. The [Worker template](../apps/server/wrangler.template.jsonc)
  supplies binding names, types and Durable Object class introductions.
  An unbound class can be introduced before a later version binds it.
  `upgrade.minimumFrom` comes from the [upgrade guard](../scripts/setup/src/version-guard.ts).
- Each [server migration](../apps/server/migrations) has its filename and
  first-line review marker. `unmarked` means the file has no review marker.
  The existing frozen and additive migration checks still decide SQL safety.

## Reading a proposed commit

Fetch only the regular JSON file at the exact commit. Reject symlinks,
unknown versions, extra fields, unknown scopes and data over 256 KiB. Use a
trusted, pinned copy of `parseHostedContract` from `@oa/shared/hosted-contract`.
Never execute a candidate's scripts,
import its schema or install its dependencies to read the contract. Compare
entries by ID and meaning. The literal `${installKey}:` represents an
install-scoped prefix and must never be evaluated as code.

## The cloud verdict gate

The `hosted-contract-gate` job runs
[hosted-contract-gate.ts](../scripts/ci/hosted-contract-gate.ts) on pull
requests and again on the merge queue's commit. A tree that changes the
contract, a disposition or a generator source needs a version 1 verdict from the
trusted cloud reader:

```json
{"schemaVersion":1,"publicCommitSha":"<40 hex>","contractBlobSha":"<40 hex>","cloudPolicyRevision":"sha256:<64 hex>","pinnedVersion":{"tag":"v1.2.3","sha":"<40 hex>"},"verdict":"pass","needsFullPinEvidence":false,"changeCount":1,"reviewCount":0,"reasons":[],"omittedReasons":0}
```

| Field | Value |
| --- | --- |
| `schemaVersion` | `1` |
| `publicCommitSha` | pull request head, or merge group head |
| `contractBlobSha` | `git rev-parse <tested tree>:contracts/hosted.v1.json`; `null` only on an `error` with no verified blob |
| `cloudPolicyRevision` | `sha256:` digest of the cloud policy that ran |
| `pinnedVersion` | release `tag` and commit `sha` of the cloud's pin |
| `verdict` | `pass`, `review_required` or `error` |
| `needsFullPinEvidence` | `true` when the contract alone cannot settle the change |
| `changeCount`, `reviewCount` | non-negative integers |
| `reasons` | at most 20 |
| `omittedReasons` | count of reasons past that limit |

A reason is `{"code":"sql_tree_changed"}`, one of the failure codes
`baseline_unreadable`, `contract_unreadable` or `contract_invalid`, or
`change_needs_review` or `change_needs_full_pin` with a contract `table`, a
`kind` (`add`, `remove` or `change`) and a `key` of at most 128 identifier
characters.

The verdict is one line of JSON with the fields in the order above, at most
8 KiB, in a file outside the checkout. Unknown fields, any other byte layout and
counts, codes or flags that contradict each other are malformed:

- `error` has exactly one failure reason, zero counts and
  `needsFullPinEvidence`.
- Other verdicts name a blob and have no failure reason.
- `review_required` means `reviewCount` is above zero, as does a
  `change_needs_review` reason. `reviewCount` never exceeds `changeCount`.
- `sql_tree_changed` or `change_needs_full_pin` requires
  `needsFullPinEvidence`, which without them requires `omittedReasons`.

The gate verifies only a `pass` with `needsFullPinEvidence` false whose commit,
blob, policy revision, pin tag and pin SHA all match what it computes and what
the trusted side supplies. A pull request behind a contract change on main must
rebase, because the tested tree's blob differs from its head's.

The job only observes today: nothing supplies verdicts yet, so it reports what
it would withhold and passes. Set `HOSTED_CONTRACT_GATE_MODE: enforce` in
ci.yml once a trusted source sets these for both events:

- `HOSTED_VERDICT_FILE`: path of the verdict file
- `HOSTED_CLOUD_POLICY_REVISION`: the current `sha256:` policy revision
- `HOSTED_PINNED_VERSION`: the pin's tag
- `HOSTED_PINNED_SHA`: the pin's commit

The job is part of the required `test` check, so enforcing blocks merges.

## Provisioning

Inventory `topology` and `error.intermediateVersion` on `do_step_required`
are optional. A missing topology needs a lookup before choosing an upgrade
path. Verify a proposed hop against the signed release, minimum version and
live classes. Never extract a version from a message.

At admission and again under the worker's lease before each transition,
call [`authorizeStagingFixtureJob`](../packages/provisioning-contract/src/staging-fixtures.ts)
with fresh trusted facts from the environment, registry, create job and
install. A registered test reservation must have expired. Only a retained
dedicated install can advance versions. Only an expired disposable fixture
has a ten-minute deletion grace. Retiring roles keep seven days. Failed
creates with resources require managed purge. Discard requires proof that
nothing was allocated. Ordinary scheduler authority is unchanged.

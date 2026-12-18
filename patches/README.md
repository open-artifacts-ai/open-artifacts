# Canonical OAuth provider maintenance extension

Owner: Open Artifacts server maintainers. Base: MIT-licensed
`@cloudflare/workers-oauth-provider@1.2.3`, unchanged package version and license.
The tracked patch changes shipped canonical JavaScript and declarations together;
it does not edit installed packages or replace the provider.

The application uses the canonical authorization server and resource servers.
Both `/mcp` and `/memory/mcp` retain their resource audience, issuer and runtime
flag policy. Request-private helpers JOIN the original canonical store rather
than creating a second writer. Domain services keep their original raw bindings.
The authorization server, resource validator, OA response work, registration
tracking, store branches and captured `waitUntil` tasks retain the same owned
request lifetime. Errors and unknown effects remain visible through completion.

The fixed main522 rebase also composes its deterministic refresh successor
hook into both canonical JavaScript and declarations. The active patch remains
workers-oauth-provider-1.2.3.patch; main's smaller successor-only patch is
subsumed, not installed as a second provider. TokenEndpointStore retains main's
D1 current/previous arbitration and tombstone refusal. Managed fresh grant
reads join that same request store so both digest rechecks and its verified
parent identity see current rotation state. An accepted convergence is positive
only inside the original live mutation, with the committed parent/successor
pair and unchanged non-rotation grant fields; an id or settled call alone does
not certify callback or lifetime changes. The canonical writer still observes
the store's actual writes and rejects uncertain or suppressed effects.

`listUserGrantsPage` reads exactly one underlying store page, preserving empty
filtered continuations. The fixed-target store API has no raw SQL callback.
D1 and KV are separate phases in dual mode; tombstones remain authoritative,
duplicate records are allowed, and cursors bind target/mode/copy generation.
Page end, a local empty result or a settled method is not global completion.

Private canonical lifecycle hooks receive fixed identities/digests, never tokens,
secrets, request bodies, decrypted payloads, raw bindings, SQL or callbacks.
Code/replay revocation, refresh, client registration/update and late renewal
retain two-target ownership through their actual effects and flush. Verified
issuance identity is checked before minting; mutable public callback props cannot
replace the saved server-bound user, issuance time or session epoch.
Dormant token exchange remains disabled outside the enrolled writer inventory.

Consent stages finite replacement membership with count/digest/cursor checkpoints
and an immutable seal before effects. Prepared issuance consumes its stable ID
only on the original live capability; background cleanup cannot recover or mint
a reply. Original-owned positive outcomes authorize terminal checkpoints and
exact reference handoff. Unknown effects are retained without replay, age-based
inference or a fresh tracker treated as proof of no effect. Retirement and GC
use their distinct user/client purpose, generation, authority and consumer guards.

Unmanaged public helpers retain their existing behavior. The internal managed
path adds ownership evidence, not universal recovery of every unknown outcome.
Fixed maintenance children meter physical statements before the canonical retry
layer, preserve every started branch and report pending/error explicitly.
Parent admission and positive completion remain separate from SDK method return;
the 47/48/50 work/final/recovery limits are not increased by this patch.

Upgrade/rebase check: perform a clean frozen-lock install, prove the patch
applies to the official pinned JS and declaration bytes, and preserve its MIT
license. Run `apps/server/test/oauth-maintenance-page.test.ts` and the receipt,
store and ordinary router suites: these import the installed canonical APIs and
exercise code/refresh, callback identity, renewal, DCR tracking, queued updates,
resource-specific consent and verified bearer checks. Rebase JS and declaration
changes together before changing the provider version. Historical CI failures
and retained evidence remain attributable to their exact heads; later green
execution does not establish a historical failure's cause.

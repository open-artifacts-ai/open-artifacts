# Canonical OAuth provider maintenance extension

Owner: Open Artifacts server maintainers. Base: MIT-licensed
`@cloudflare/workers-oauth-provider@1.2.3`, unchanged package version and license.
The patch changes the shipped canonical JavaScript and its public declaration
together. It does not modify installed packages or replace the provider.

`listUserGrantsPage` reads exactly one underlying store page. It preserves an
empty filtered page's continuation. Existing `listUserGrants`, `revokeGrant`,
`deleteClient` and access-token validation retain their unmanaged behavior. A page's
end is **not** revocation completion, a concurrency fence or permission to ACK
outbox/registration work. Those integration requirements remain open.

The consent implementation also calls an optional, private canonical-store
`oauthAuthorizationIntent` seam before its first mutation and after its
existing replacement-grant work settles. It supplies only canonical user,
client and stable new/old grant identities, never code/token or KV payloads.
Only the inactive receipt adapter currently installs this fixed-domain seam;
ordinary calls preserve their existing write/revocation behavior. This does
not activate all-writer fencing or unknown recovery. Verify the installed
JavaScript using `apps/server/test/oauth-receipts.test.ts` as well as the page
test before any future activation.

Managed consent also records fixed per-effect progress for the new grant,
each two-record replacement token page, and the final replacement-grant
delete. The private store callback reserves before page/branch work and
checkpoints only after the original mutation/flush promises settle. Public
unmanaged revocation retains its prior implementation. The managed path
stops with retained ownership on failure; it is not arbitrary write replay,
an all-writer generation fence, or an activation-ready invocation lifecycle.

The managed selector now stages a versioned replacement manifest rather
than passing the complete ID array into a receipt row. Canonical key pages
preserve metadata-first matching and bounded legacy reads; member inserts
and an owned count/digest/cursor checkpoint precede a seal required by the
first effect. The managed caller currently drives these bounded phases
directly. Resumable child-invocation execution, all-writer generations and
unknown-outcome recovery are still required before HTTP activation.

The fixed prepared producer consumes the sealed stable grant ID once. Its
redirect/code stays on the original live server capability; no background
executor can recover or mint that material. Canonical token-page and final
grant effects can now be advanced individually, with the exact effect and
durable member progress checkpointed together. The receipt-owned close first
blocks new admissions, drains the enrolled writer set, and requires positive
owned outcomes before reconciliation. These primitives are still inactive:
every HTTP/DCR/renewal writer and checker, legitimate generation reopen,
shared/concurrent closer participation and the parent invocation ledger must
be integrated before claiming the full lifecycle or enabling them.

An optional request-private `oauthWriterLifecycle` now enrolls the SDK's real
code/replay-revocation, refresh, revocation, client create/update/DCR and late
registration-renewal call paths. Fixed identities/digests describe each method
and mutation before storage; no callback, record payload, token or SQL escapes
the canonical SDK. The inactive server adapter retains two-target ownership
through actual method, store-branch, flush, registration tracking and captured
`waitUntil` completion. Consent JOINs its existing receipt instead of claiming
again. A queued nonproducer can retry; a terminal attempt does not permanently
block a later legitimate request. Decrypted issuance identity is checked before
minting, and callback props cannot replace its server-bound identity fields.
The bearer checker is conditional on this private request enrollment; ordinary
serve paths do not yet construct that request adapter. Destructive retirement,
all-writer unknown recovery, user retirement and parent50 remain unfinished.

The server supplies a fixed-target page implementation on its OAuth store;
there is no raw SQL callback. D1 and KV are separate phases in dual mode, with
tombstones still authoritative and duplicate records permitted. Cursors bind
target, mode, rollback and copy-generation markers, and are not access tokens.

Upgrade/rebase check: perform a clean frozen-lock install, verify pnpm applies
this tracked patch to the pinned base, and run
`apps/server/test/oauth-maintenance-page.test.ts`. The first test imports the
actual patched helper through the normal server adapter; missing JS/type/API
patches cannot silently pass. Rebase the source and declaration patch together
before changing the provider version. Also run the receipt and effect suites:
their real SDK code/refresh, renewal, DCR/tracking, sequential queued updates,
retirement handoff and verified-bearer checks exercise these installed hooks.
Preserve its original MIT license.

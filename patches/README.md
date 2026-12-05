# Canonical OAuth provider maintenance extension

Owner: Open Artifacts server maintainers. Base: MIT-licensed
`@cloudflare/workers-oauth-provider@1.2.3`, unchanged package version and license.
The patch changes the shipped canonical JavaScript and its public declaration
together. It does not modify installed packages or replace the provider.

`listUserGrantsPage` reads exactly one underlying store page. It preserves an
empty filtered page's continuation. Existing `listUserGrants`, `revokeGrant`,
`deleteClient`, issuance and access-token validation remain unchanged. A page's
end is **not** revocation completion, a concurrency fence or permission to ACK
outbox/registration work. Those integration requirements remain open.

The server supplies a fixed-target page implementation on its OAuth store;
there is no raw SQL callback. D1 and KV are separate phases in dual mode, with
tombstones still authoritative and duplicate records permitted. Cursors bind
target, mode, rollback and copy-generation markers, and are not access tokens.

Upgrade/rebase check: perform a clean frozen-lock install, verify pnpm applies
this tracked patch to the pinned base, and run
`apps/server/test/oauth-maintenance-page.test.ts`. The first test imports the
actual patched helper through the normal server adapter; missing JS/type/API
patches cannot silently pass. Rebase the source and declaration patch together
before changing the provider version. Preserve its original MIT license.

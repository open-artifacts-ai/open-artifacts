// GENERATED once from the page-reads scanner at the spike's head, then kept
// by hand: it only shrinks (docs/design/page-reads.md, "Migration order").
// - "not yet moved": a file that still reads page-linked data, or touches a
//   page store, itself. Its count is exact: a new hit fails the lint, and a
//   hit that moves into src/page-reads/ must lower the count (a stale count
//   fails too). The entry goes when its last hit moves.
// - "prose": copy that names a table word in plain language; no SQL.
// - "declaration": declares the bindings; reads nothing.
// Writers and system jobs that never return content to a caller get their
// own entries, with a reason each, when their family moves (none yet).

export type AllowTag = "not yet moved" | "prose" | "declaration";
export type AllowEntry = { tag: AllowTag; hits: number; reason?: string };

export const ALLOW: Readonly<Record<string, AllowEntry>> = {
  "auth/authz.ts": { tag: "not yet moved", hits: 2 },
  "auth/policy.ts": {
    tag: "prose",
    hits: 2,
    reason: 'the read action named "versions" (a PolicyAction string), not SQL',
  },
  "auth/route-policy-table.ts": {
    tag: "prose",
    hits: 4,
    reason: 'route policy notes and the "versions" action, not SQL',
  },
  "billing/caps.ts": { tag: "not yet moved", hits: 1 },
  "billing/creators.ts": { tag: "not yet moved", hits: 1 },
  "bus/approve-page.ts": {
    tag: "prose",
    hits: 1,
    reason: "page copy for the bus approval screen",
  },
  "bus/hub.ts": { tag: "not yet moved", hits: 5 },
  "content/app.ts": { tag: "not yet moved", hits: 4 },
  "cron.ts": { tag: "not yet moved", hits: 1 },
  "db/retry.ts": {
    tag: "prose",
    hits: 3,
    reason:
      'the R2 bucket label "FILES" in retry logs; the calls get the bucket from their callers',
  },
  "db/share-role.ts": { tag: "not yet moved", hits: 1 },
  "docs/room.ts": { tag: "not yet moved", hits: 6 },
  "docs/versions.ts": { tag: "not yet moved", hits: 7 },
  "env.ts": {
    tag: "declaration",
    hits: 3,
    reason:
      "declares the Worker bindings (FILES, ARTIFACT_RUNTIME, DOC_ROOM); reads nothing",
  },
  "mcp/consent-template.ts": {
    tag: "prose",
    hits: 1,
    reason: "OAuth consent page copy",
  },
  "mcp/instructions.ts": {
    tag: "prose",
    hits: 8,
    reason: "MCP server instructions (copy)",
  },
  "mcp/llms.ts": { tag: "prose", hits: 1, reason: "llms.txt copy" },
  "mcp/memory-guard.ts": {
    tag: "prose",
    hits: 2,
    reason: "exemption reasons in the memory route guard (copy)",
  },
  "mcp/server.ts": { tag: "not yet moved", hits: 3 },
  "mcp/skill-template.ts": { tag: "prose", hits: 8, reason: "skill copy" },
  "mcp/skill.generated.ts": {
    tag: "prose",
    hits: 14,
    reason: "generated skill copy",
  },
  "mcp/tool-defs.ts": {
    tag: "prose",
    hits: 6,
    reason: "MCP tool descriptions (copy)",
  },
  "mcp/tools/artifacts.ts": { tag: "not yet moved", hits: 2 },
  "mcp/tools/data.ts": { tag: "not yet moved", hits: 2 },
  "mcp/upgrade-template.ts": {
    tag: "prose",
    hits: 1,
    reason: "upgrade guide copy",
  },
  "mcp/upgrade.generated.ts": {
    tag: "prose",
    hits: 1,
    reason: "generated upgrade guide copy",
  },
  "routes/artifacts.ts": { tag: "not yet moved", hits: 1 },
  "routes/comment-pictures.ts": { tag: "not yet moved", hits: 2 },
  "routes/shell.ts": { tag: "not yet moved", hits: 2 },
  "runtime/do.ts": { tag: "not yet moved", hits: 5 },
  "runtime/presence.ts": { tag: "not yet moved", hits: 2 },
  "runtime/revoke.ts": { tag: "not yet moved", hits: 7 },
  "runtime/routes.ts": { tag: "not yet moved", hits: 5 },
  "runtime/user-words.ts": { tag: "not yet moved", hits: 3 },
  "services/agent-requests.ts": { tag: "not yet moved", hits: 51 },
  "services/agent-usage.ts": { tag: "not yet moved", hits: 1 },
  "services/analytics.ts": { tag: "not yet moved", hits: 2 },
  "services/artifacts.ts": { tag: "not yet moved", hits: 58 },
  "services/ask-slots-cache.ts": { tag: "not yet moved", hits: 2 },
  "services/ask-slots.ts": { tag: "not yet moved", hits: 5 },
  "services/ask-waiting.ts": { tag: "not yet moved", hits: 1 },
  "services/asks.ts": { tag: "not yet moved", hits: 12 },
  "services/audit.ts": { tag: "not yet moved", hits: 10 },
  "services/bus.ts": { tag: "not yet moved", hits: 3 },
  "services/chat.ts": { tag: "not yet moved", hits: 11 },
  "services/comment-agents.ts": { tag: "not yet moved", hits: 1 },
  "services/comment-anchor.ts": { tag: "not yet moved", hits: 7 },
  "services/comment-element.ts": { tag: "not yet moved", hits: 3 },
  "services/comment-email.ts": { tag: "not yet moved", hits: 5 },
  "services/comment-pictures.ts": { tag: "not yet moved", hits: 28 },
  "services/comments.ts": { tag: "not yet moved", hits: 6 },
  "services/copy.ts": { tag: "not yet moved", hits: 24 },
  "services/doc-edit.ts": { tag: "not yet moved", hits: 3 },
  "services/doc-format.ts": {
    tag: "prose",
    hits: 3,
    reason: "refusal messages about docs (copy)",
  },
  "services/email-move.ts": { tag: "not yet moved", hits: 1 },
  "services/first-comment-scan.ts": { tag: "not yet moved", hits: 3 },
  "services/follows.ts": { tag: "not yet moved", hits: 17 },
  "services/github.ts": { tag: "not yet moved", hits: 2 },
  "services/identity.ts": { tag: "not yet moved", hits: 2 },
  "services/inbox-items.ts": { tag: "not yet moved", hits: 20 },
  "services/inbox-later.ts": { tag: "not yet moved", hits: 4 },
  "services/inbox-mutes.ts": { tag: "not yet moved", hits: 7 },
  "services/inbox.ts": { tag: "not yet moved", hits: 10 },
  "services/manifest.ts": { tag: "not yet moved", hits: 5 },
  "services/members.ts": { tag: "not yet moved", hits: 12 },
  "services/mention-candidates.ts": { tag: "not yet moved", hits: 3 },
  "services/notices.ts": { tag: "not yet moved", hits: 3 },
  "services/onboarding.ts": { tag: "not yet moved", hits: 9 },
  "services/push.ts": { tag: "not yet moved", hits: 22 },
  "services/search.ts": { tag: "not yet moved", hits: 20 },
  "services/shares.ts": { tag: "not yet moved", hits: 1 },
  "services/sites.ts": { tag: "not yet moved", hits: 1 },
  "services/spaces.ts": { tag: "not yet moved", hits: 16 },
  "services/thumbs.ts": { tag: "not yet moved", hits: 8 },
  "services/trash.ts": { tag: "not yet moved", hits: 1 },
  "services/uploads.ts": { tag: "not yet moved", hits: 7 },
  "services/user-word-recall.ts": { tag: "not yet moved", hits: 15 },
  "services/user-words.ts": { tag: "not yet moved", hits: 9 },
  "site/app.ts": { tag: "not yet moved", hits: 2 },
  "site/hub-data.ts": { tag: "not yet moved", hits: 5 },
  "site/hub.ts": { tag: "not yet moved", hits: 3 },
  "test-hooks/index.ts": { tag: "not yet moved", hits: 1 },
};

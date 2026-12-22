import {
  ForgetMemoryInputSchema,
  LoadMemoryInputSchema,
  MemoryOnlySearchInputSchema,
  MemoryReadInputSchema,
  SaveMemoryInputSchema,
  StageMemoryProposalsInputSchema,
} from "@oa/shared";
import type { MEMORY_TOOL_NAMES } from "./tool-defs.js";

export const MEMORY_TOOL_DEFS = {
  load_memory: {
    title: "Load Memory",
    description:
      "At session start, call once for the active project. Load your owner's private sealed notes on /memory/mcp: L0 always-on global rules, L1 global index (titles, summaries, provenance sources), and full project memory (including the project's own always-on rules, which also load into session instructions when your verified bus namespace exactly matches the project key). When `project` is omitted and the caller has a verified bus session, `project` defaults to the session's namespace (e.g. `github.com/org/repo`). Pass `project` explicitly to override or to query a different project. A short name like `open-artifacts` resolves to the full key when unambiguous.",
    inputSchema: LoadMemoryInputSchema,
    annotations: {
      title: "Load Memory",
      // #4216: usage counters are read-path telemetry; keep readOnlyHint true so MCP clients auto-allow reads without nagging.
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  save_memory: {
    title: "Save Memory",
    description:
      "From the first durable decision, preference or convention, offer to save a concise private sealed markdown note on /memory/mcp. On `similar_exists`, update the matching note instead of duplicating it. Save in global or project scope. When `project` is omitted and the caller has a verified bus session, `project` defaults to the session's namespace; pass `project` explicitly to override. A short name like `open-artifacts` resolves to the full key when unambiguous. Supports optional `sources` provenance pointers and optional `ttl` (seconds). Setting `alwaysOn: true` (disables project auto-default: pass `project` to put the rule in a project, where it loads only in that project's sessions) creates a pending tap-confirm Ask card for the owner rather than silently activating the rule. Enforces `expectedVersion` (`version_conflict`), close-match detection (`similar_exists`), and hard size caps (`too_large`, `memory_full`).",
    inputSchema: SaveMemoryInputSchema,
    annotations: {
      title: "Save Memory",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  forget_memory: {
    title: "Forget Memory",
    description:
      "Move a memory item to Trash (restorable for 30 days). Requires `expectedVersion` to prevent deleting an item updated elsewhere.",
    inputSchema: ForgetMemoryInputSchema,
    annotations: {
      title: "Forget Memory",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  memory_search: {
    title: "Search Memory",
    description:
      "Before asking the user, starting work or creating resources, ask a natural-language question. /memory/mcp searches only your owner's private sealed Memory folder (global and project memory notes) by meaning and keywords. Only the `memory` scope is available on this connection; it never reaches shared pages, team workspaces, threads or decisions (use /mcp for those, even without /memory/mcp). `recall` is `hybrid` when meaning search worked and `keyword` when it fell back to keywords. Returns ranked snippets and exact pointers to pass to `memory_read`.",
    inputSchema: MemoryOnlySearchInputSchema,
    annotations: {
      title: "Search Memory",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  memory_read: {
    title: "Read Memory",
    description:
      "Read verbatim content of a private memory item from your owner's sealed Memory folder (global or project scope). Strictly private to Memory; never reaches shared pages or team workspaces.",
    inputSchema: MemoryReadInputSchema,
    annotations: {
      title: "Read Memory",
      // #4216: usage counters are read-path telemetry; keep readOnlyHint true so MCP clients auto-allow reads without nagging.
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
} satisfies Record<(typeof MEMORY_TOOL_NAMES)[number], unknown>;

/** #5643: registered only while onboarding.context_bootstrap is on. */
export const STAGE_MEMORY_PROPOSALS_DEF = {
  title: "Stage Memory Proposals",
  description:
    'Put up to 15 short, distilled memory candidates in your owner\'s private review queue. Nothing is saved: the owner approves, edits or dismisses each one in the browser, and always-on rules need their explicit confirmation. Use after a local context scan instead of many `save_memory` calls. Send distilled notes, never transcripts, file contents, passwords, keys or tokens (anything that looks like a credential is masked). `scope: "project"` needs `project`. Candidates already saved, or already waiting, come back in `skipped`. At most 15 wait at a time. Do not retry skipped ones.',
  inputSchema: StageMemoryProposalsInputSchema,
  annotations: {
    title: "Stage Memory Proposals",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

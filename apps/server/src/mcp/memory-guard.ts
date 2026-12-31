// #1218: the memory guard's classification, and only that. Every MCP write
// tool and every REST write route that can touch an artifact is classified as
// either "targets": the fields that name an artifact id, or "exempt": a
// reason no memory item can be written through it. memoryTargets() turns a
// call into the artifact ids it names. No imports (like write-tools.ts), so
// Node can load it.
//
// Wired in src/page-reads/memory-guard-check.ts (memoryPredicate, refuseMemoryWrite),
// called from enforceToolPolicy (src/mcp/server.ts) and enforcePolicy
// (src/auth/route-policy.ts). Memory lives only in a sealed folder, and that
// folder's kind is the one marker: no tag, column, table, title prefix, KV key
// or reserved space stands in for it.
//
// Read tools are classified once, by READ_TOOLS in write-tools.ts, and GET
// and HEAD routes by their method; neither appears here.
//
// Share, visibility and move entries: folders slice 1's sealed-folder rule
// also refuses them for every caller (a sealed folder and everything in it is
// never shared, never public or team, never moved out). This table is the
// memory-specific layer on top: it names every write, whoever the caller is.
// A person in the dashboard (interactive session) may make every session
// write to a memory item: new versions, comments, data, storage, ask-slots,
// doc ops, thumbnails, delete, undelete and restore version (open question
// 5). The runtime check, not this table, carries that carve-out.
//
// #4333: a memory item's comment thread is not memory content. Entries marked
// `thread` (comment, reply, reaction, edit of one's own comment, resolve,
// withdraw of one's own ask) let the page whose thread is written be the
// caller's own memory item, so the owner's agents can answer @mentions and
// asks on it. Nothing else changes: the page still resolves only for its
// owner (authz), and a call that also names a second page (a cross-page ask
// replace) is guarded on every target, the thread page included, so no card
// links memory and another page. An ask placed in one of the page's
// `[data-oa-ask]` slots (`ask.slot`) is page content, as with place_ask, so
// such a call is guarded on the thread page too.

/**
 * #4333: a write to one page's comment thread only. `page` is the target that
 * names that page (`id`, `param.id`); `crossPage` the targets that may name a
 * second page. When none names a page other than `page`, memoryTargets leaves
 * the thread page out; otherwise every target is guarded. `slot` is the field
 * that places the ask in a `[data-oa-ask]` slot of the thread page: a slot is
 * page content (like place_ask), so a call naming one guards the thread page.
 */
export type MemoryThreadWrite = {
  readonly page: string;
  readonly crossPage: readonly string[];
  readonly slot?: string;
};

/** A call names these artifact/folder ids (and optional folder paths), or can never write a memory item. */
export type MemoryGuardEntry =
  | {
      readonly targets: readonly string[];
      readonly folderPaths?: readonly string[];
      readonly spaceField?: string;
      readonly thread?: MemoryThreadWrite;
    }
  | { readonly exempt: string };

const THREAD_TOOL: MemoryThreadWrite = { page: "id", crossPage: [] };
const THREAD_ROUTE: MemoryThreadWrite = { page: "param.id", crossPage: [] };
/** A REST comment or reply post, whose ask may name a slot (`body.ask.slot`). */
const THREAD_ROUTE_ASK: MemoryThreadWrite = {
  ...THREAD_ROUTE,
  slot: "body.ask.slot",
};

/**
 * Implemented in src/page-reads/memory-guard-check.ts. It reads only the folder's
 * kind: never a tag, column, title prefix, KV key or reserved space.
 */
export type MemoryPredicate = {
  isMemoryArtifact(env: unknown, id: string): Promise<boolean>;
  isMemoryFolder(env: unknown, id: string): Promise<boolean>;
};

/** MCP write tools. `targets` are input field paths (dotted for nested
 * fields) holding an artifact id. */
export const MEMORY_GUARD_TOOLS: Readonly<Record<string, MemoryGuardEntry>> = {
  // A new artifact when `id` is absent; an update (or settings change) when given.
  // `folderId` or `folderPath` may name a sealed memory folder.
  publish_artifact: {
    targets: ["id", "folderId"],
    folderPaths: ["folderPath"],
    spaceField: "spaceId",
  },
  // Design creates can name an explicit folder, just like publishing.
  design_create: {
    targets: ["folderId"],
    folderPaths: ["folderPath"],
    spaceField: "spaceId",
  },
  design_apply: { targets: ["id"] },
  design_undo: { targets: ["id"] },
  request_signatures: { targets: ["id"] },
  withdraw_signature_request: { targets: ["id"] },
  create_upload: { targets: ["artifactId", "attachTo"] },
  // #4263: the target was checked when the upload was created; this only appends bytes to it.
  append_upload_chunk: {
    exempt:
      "appends bytes to an upload create_upload already authorized and guarded; names no artifact",
  },
  // #4363: the link row on the parent; neither page may be a memory item.
  attach_artifact: { targets: ["parentId", "artifactId"] },
  detach_artifact: { targets: ["parentId", "artifactId"] },
  restore_version: { targets: ["id"] },
  edit_doc: { targets: ["id"] },
  // Also refused by the sealed-folder rule for every caller; this table is the
  // memory layer on top.
  share_artifact: { targets: ["id"] },
  // Also refused by the sealed-folder rule for every caller; this table is the
  // memory layer on top.
  unshare_artifact: { targets: ["id"] },
  // Also refused by the sealed-folder rule for every caller; this table is the
  // memory layer on top.
  set_visibility: { targets: ["id"] },
  delete_artifact: { targets: ["id"] },
  undelete_artifact: { targets: ["id"] },
  artifact_data_set: { targets: ["id"] },
  artifact_data_update: { targets: ["id"] },
  artifact_data_delete: { targets: ["id"] },
  // As for POST /pictures, reserving storage is not a thread-only write.
  create_comment_picture: { targets: ["id"] },
  // `ask.replaces.artifactId` is a second artifact: the cross-page replace
  // withdraws the card there, which writes to it. Thread write (#4333) on
  // `id` unless that second page is named, or `ask.slot` places the ask in a
  // slot of `id` (page content, as place_ask).
  add_comment: {
    targets: ["id", "ask.replaces.artifactId"],
    thread: {
      page: "id",
      crossPage: ["ask.replaces.artifactId"],
      slot: "ask.slot",
    },
  },
  resolve_comment: { targets: ["id"], thread: THREAD_TOOL },
  // `replacedBy.artifactId` is only read (checkCrossReplace), but its
  // reference is persisted on the withdrawn card, so it is a target too.
  withdraw_ask: {
    targets: ["id", "replacedBy.artifactId"],
    thread: { page: "id", crossPage: ["replacedBy.artifactId"] },
  },
  edit_comment: { targets: ["id"], thread: THREAD_TOOL },
  react_to_comment: { targets: ["id"], thread: THREAD_TOOL },
  // `id` is the page that shows the slot, `homeArtifactId` the page of the ask.
  place_ask: { targets: ["id", "homeArtifactId"] },
  remove_ask_slot: { targets: ["id"] },
  // Folder tools target the folder id (`isMemoryFolder`): a sealed Memory
  // folder is never renamed, trashed or restored, and nothing is made in it.
  // A new folder targets the parent it goes in.
  create_folder: { targets: ["parentId"] },
  rename_folder: { targets: ["id"] },
  trash_folder: { targets: ["id"] },
  restore_folder: { targets: ["id"] },
  move_artifact_folder: { targets: ["id", "folderId", "askArtifactId"] },
  move_artifacts_folder: { targets: ["ids", "folderId", "askArtifactId"] },
  move_folder: { targets: ["id", "parentId", "askArtifactId"] },
  bus_role_propose: {
    exempt: "proposes a bus role for the caller's own hub; names no artifact",
  },
  manage_connectors: {
    exempt:
      "manages personal connectors or zero-secret browser handoffs; names no artifact",
  },
  propose_instance_change: {
    exempt:
      "updates personal prefs or stages a passkey SystemAsk for workspace config; names no artifact",
  },
  // #5718 Knowledge Graph Slice 1: neither artifact may be a sealed memory item.
  link_artifacts: { targets: ["sourceArtifactId", "targetArtifactId"] },
  tag_entity: { targets: ["artifactId"] },
  // #6135: dedicated private memory write tools unified onto /mcp; each enforces
  // sealed memory scope, ownership, and live credential guards internally.
  save_memory: {
    exempt:
      "dedicated private memory write tool; enforces sealed memory rules and credential guards internally",
  },
  forget_memory: {
    exempt:
      "dedicated private memory trash tool; enforces sealed memory rules and credential guards internally",
  },
  stage_memory_proposals: {
    exempt:
      "stages distilled memory proposals for owner review; writes no artifact",
  },
};

const ID = ["param.id"] as const;
const SIGNED_PUT =
  "signed reservation PUT; the POST that reserves it is guarded";
const BULK_MEMBER =
  "bulk, names no artifact id; the sealed-folder rule (folders slice 1) must leave sealed folders out";
const READ_SHAPED = "read-shaped POST; writes nothing";

/**
 * Preference routes that can name a page but only for a person in a browser: a
 * token or an OAuth grant is refused (404 or 403) before the body is read, so
 * the memory guard, which covers the MCP endpoint and token REST, never sees
 * them. Each is pinned by test/memory-guard.session-only.1218.test.ts, which
 * sends a PAT; if one becomes token-reachable that test fails and the route
 * must become a target instead. [route key, where the refusal is].
 */
export const SESSION_ONLY_ROUTES: readonly (readonly [string, string])[] = [
  ["POST /api/v1/me/inbox/mutes", "routes/me.ts, interactiveSession, 404"],
  ["DELETE /api/v1/me/inbox/mutes", "routes/me.ts, interactiveSession, 404"],
  [
    "DELETE /api/v1/me/inbox/mutes/:kind/:id",
    "routes/me.ts, interactiveSession, 404",
  ],
  ["POST /api/v1/me/agent-listens", "routes/agent-requests.ts member(), 403"],
];

/**
 * REST write routes (not GET or HEAD) that can touch an artifact. Targets read
 * `param.<name>` from the route path and `body.<field>` from the JSON body.
 */
export const MEMORY_GUARD_ROUTES: Readonly<Record<string, MemoryGuardEntry>> = {
  // Create mode: an existing id is refused as not_reserved, and `folderId` or
  // `folderPath` may name a sealed Memory folder — token-authenticated REST
  // calls targeting the owner's sealed memory folder must be refused with
  // `memory_folder` (matching MCP `publish_artifact`).
  "POST /api/v1/artifacts": {
    targets: ["body.folderId"],
    folderPaths: ["body.folderPath"],
    spaceField: "body.spaceId",
  },
  "POST /api/v1/design": {
    targets: ["body.folderId"],
    folderPaths: ["body.folderPath"],
    spaceField: "body.spaceId",
  },
  // #5643: a proposal is not an artifact. Approving one needs the owner's browser.
  "POST /api/v1/memory/proposals": {
    exempt: "Stages text for the owner's review, never an artifact",
  },
  "POST /api/v1/memory/proposals/distill": {
    exempt: "Stages text for the owner's review, never an artifact",
  },
  "POST /api/v1/memory/proposals/review": {
    exempt: "The owner's browser session only; :id fields are proposals",
  },
  "PATCH /api/v1/memory/proposals/:id": {
    exempt: "The owner's browser session only; :id is a proposal",
  },
  "PATCH /api/v1/ai/github-reads": {
    exempt:
      "Only changes the signed-in member’s personal Assistant GitHub grant",
  },
  "POST /api/v1/ai/connectors": { exempt: "Personal connector settings only" },
  "POST /api/v1/ai/connectors/test": {
    exempt: "Personal connector settings only",
  },
  "POST /api/v1/ai/connectors/oauth/start": {
    exempt: "Personal connector settings only",
  },
  "PATCH /api/v1/ai/connectors/:id": {
    exempt: "Personal connector settings only",
  },
  "PUT /api/v1/ai/connectors/:id/assistants/:assistantKey": {
    exempt: "Personal connector settings only",
  },
  "POST /api/v1/ai/connectors/:id/refresh": {
    exempt: "Personal connector settings only",
  },
  "DELETE /api/v1/ai/connectors/:id": {
    exempt: "Personal connector settings only",
  },
  "POST /api/v1/ai/connectors/handoffs/:token/complete": {
    exempt: "Zero-secret browser handoff for personal connector setup only",
  },
  "DELETE /api/v1/ai/connectors/handoffs/:token": {
    exempt: "Cancels the caller's own staged connector handoff only",
  },
  "POST /api/v1/ai/connectors/local/:id/call": {
    exempt: "Personal local stdio MCP connector relay only; names no artifact",
  },
  // #5211: Hosted AI "Draft with AI" may target a folderId/spaceId in the body;
  // never allow drafting directly into a sealed Memory folder.
  "POST /api/v1/ai/draft": {
    targets: ["body.folderId"],
    spaceField: "body.spaceId",
  },
  "POST /api/v1/artifacts/:id/design": { targets: ID },
  "POST /api/v1/artifacts/:id/design/undo": { targets: ID },
  // Settings, visibility and sharing changes: also refused by the sealed-folder
  // rule for every caller; this table is the memory layer on top.
  "PATCH /api/v1/artifacts/:id": { targets: ID },
  "DELETE /api/v1/artifacts/:id": { targets: ID },
  "POST /api/v1/artifacts/:id/undelete": { targets: ID },
  // Move: also refused by the sealed-folder rule for every caller; this table
  // is the memory layer on top.
  "POST /api/v1/artifacts/:id/move": { targets: ID },
  "POST /api/v1/artifacts/:id/folder": { targets: ID },
  "POST /api/v1/artifacts/:id/transfer": { targets: ID },
  // #4478: the owner's Always-on toggle on a memory row; the handler already
  // refuses every token, so a token naming a memory item is refused here too.
  "POST /api/v1/artifacts/:id/memory-always-on": { targets: ID },
  // The source is the named artifact; a copy out of memory is a write of it.
  "POST /api/v1/artifacts/:id/copy": { targets: ID },
  "POST /api/v1/artifacts/:id/versions": { targets: ID },
  "POST /api/v1/artifacts/:id/inline-edit": { targets: ID },
  "POST /api/v1/artifacts/:id/inline-edit/source": { targets: ID },
  "POST /api/v1/artifacts/:id/slides/edit": { targets: ID },
  "POST /api/v1/artifacts/:id/presentation": { targets: ID },
  "POST /api/v1/artifacts/:id/versions/:v/restore": { targets: ID },
  "PUT /api/v1/artifacts/:id/versions/:v/text": { targets: ID },
  "PUT /api/v1/artifacts/:id/thumbnail": { targets: ID },
  // Share: also refused by the sealed-folder rule for every caller; this table
  // is the memory layer on top.
  "PUT /api/v1/artifacts/:id/shares": { targets: ID },
  // Same note as the shares PUT above.
  "DELETE /api/v1/artifacts/:id/shares/:email": { targets: ID },
  "POST /api/v1/artifacts/:id/pictures": { targets: ID },
  "PUT /api/v1/artifacts/:id/pictures/:pictureId": { exempt: SIGNED_PUT },
  // Body-targeted: `artifactId` is the artifact the upload is for.
  "POST /api/v1/uploads": { targets: ["body.artifactId", "body.attachTo"] },
  "PUT /api/v1/uploads/:uploadId": { exempt: SIGNED_PUT },
  "POST /api/v1/artifacts/:id/data/:col/query": { exempt: READ_SHAPED },
  "POST /api/v1/artifacts/:id/pdf": { exempt: READ_SHAPED },
  // #3929: the caller's own pin row only; the page is never written, and the
  // handler refuses every token (a person in a browser only).
  "POST /api/v1/artifacts/:id/pin": {
    exempt:
      "writes the caller's own pin row, never the page; browser sessions only",
  },
  "DELETE /api/v1/artifacts/:id/pin": {
    exempt:
      "drops the caller's own pin row, never the page; browser sessions only",
  },
  // #5718 Knowledge Graph Slice 1 REST writes.
  "POST /api/v1/artifacts/:id/links": {
    targets: ["param.id", "body.targetArtifactId"],
  },
  "DELETE /api/v1/artifacts/:id/links/:targetId": {
    targets: ["param.id", "param.targetId"],
  },
  "POST /api/v1/artifacts/:id/entities": { targets: ID },
  "PATCH /api/v1/artifacts/:id/entities/:entityId": { targets: ID },
  "DELETE /api/v1/artifacts/:id/entities/:entityId": { targets: ID },
  // #4363: the link row on the parent; neither page may be a memory item.
  "POST /api/v1/artifacts/:id/attachments": {
    targets: ["param.id", "body.artifactId"],
  },
  "DELETE /api/v1/artifacts/:id/attachments/:attachedId": {
    targets: ["param.id", "param.attachedId"],
  },
  // #4286: relinking the linked agent override on an artifact; never on a sealed memory item.
  "PUT /api/v1/artifacts/:id/linked-agent": { targets: ID },
  // #5034: both operations use the artifact's runtime, scoped to this page.
  "POST /api/v1/artifacts/:id/agent-actions": { targets: ID },
  "POST /api/v1/artifacts/:id/agent-actions/:runId/cancel": { targets: ID },
  // #5211: Hosted AI "Ask Agent" on an artifact; token-authenticated calls never target sealed memory.
  "POST /api/v1/artifacts/:id/ai/ask": { targets: ID },
  "PUT /api/v1/artifacts/:id/data/:col/:doc": { targets: ID },
  "PATCH /api/v1/artifacts/:id/data/:col/:doc": { targets: ID },
  "DELETE /api/v1/artifacts/:id/data/:col/:doc": { targets: ID },
  "PUT /api/v1/artifacts/:id/data": { targets: ID },
  "POST /api/v1/artifacts/:id/doc/images": { targets: ID },
  "POST /api/v1/artifacts/:id/doc/ops": { targets: ID },
  "POST /api/v1/artifacts/:id/doc/versions": { targets: ID },
  "POST /api/v1/artifacts/:id/doc/versions/:v/restore": { targets: ID },
  "PUT /api/v1/artifacts/:id/storage/:key": { targets: ID },
  "DELETE /api/v1/artifacts/:id/storage/:key": { targets: ID },
  "POST /api/v1/artifacts/:id/streams/:name/action": {
    exempt:
      "forwards an allowlisted action to a live telemetry stream producer; writes nothing to any artifact",
  },
  // `param.id` is the page that shows the slot, `body.homeArtifactId` the page
  // of the ask: the same two ids as MCP place_ask.
  "PUT /api/v1/artifacts/:id/ask-slots/:key": {
    targets: ["param.id", "body.homeArtifactId"],
  },
  "DELETE /api/v1/artifacts/:id/ask-slots/:key": { targets: ID },
  // The REST comment bodies take no `ask` (MCP only), so no nested target.
  // Thread writes (#4333), as their MCP twins.
  "POST /api/v1/artifacts/:id/comments": {
    targets: ID,
    thread: THREAD_ROUTE_ASK,
  },
  // #4005: Legal E-Signing on Open Artifacts.
  "POST /api/v1/artifacts/:id/signatures": { targets: ID },
  "POST /api/v1/artifacts/:id/signatures/:requestId/sign": { targets: ID },
  "POST /api/v1/artifacts/:id/signatures/:requestId/decline": { targets: ID },
  "POST /api/v1/artifacts/:id/signatures/:requestId/withdraw": { targets: ID },
  "PATCH /api/v1/artifacts/:id/comments/:threadId": {
    targets: ID,
    thread: THREAD_ROUTE,
  },
  "POST /api/v1/artifacts/:id/comments/:threadId/replies": {
    targets: ID,
    thread: THREAD_ROUTE_ASK,
  },
  "PATCH /api/v1/artifacts/:id/comments/:threadId/comments/:commentId": {
    targets: ID,
    thread: THREAD_ROUTE,
  },
  "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/answer": {
    targets: ID,
  },
  "DELETE /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/answer":
    {
      targets: ID,
    },
  "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/answer/challenge":
    {
      exempt:
        "passkey challenge for a pick; stores nothing on the artifact, the answer POST is guarded",
    },
  "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/ask/decider":
    { targets: ID },
  "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/withdraw":
    {
      targets: ["param.id", "body.replacedBy.artifactId"],
      thread: { page: "param.id", crossPage: ["body.replacedBy.artifactId"] },
    },
  "POST /api/v1/artifacts/:id/comments/:threadId/:commentId/reactions": {
    targets: ID,
    thread: THREAD_ROUTE,
  },
  "POST /api/v1/artifacts/:id/mention-candidates": { exempt: READ_SHAPED },
  "DELETE /api/v1/artifacts/:id/comments/:threadId/agents/:key": {
    targets: ID,
  },
  "PUT /api/v1/artifacts/:id/comments/:threadId/agents/:key": {
    targets: ID,
  },
  "DELETE /api/v1/artifacts/:id/comments/:threadId/comments/:commentId": {
    targets: ID,
  },
  // Bulk member routes: they name a member, not an artifact id, yet can move or
  // delete that member's artifacts. Until folders slice 1, nothing here keeps a
  // memory item out of them; the sealed-folder SQL in transferPersonal and the
  // erase path must leave sealed folders out (folders share-row design).
  "POST /api/v1/members/:id/transfer": {
    exempt: `${BULK_MEMBER}; rewrites owner and space of personal artifacts`,
  },
  "POST /api/v1/members/:id/erase": {
    exempt: `${BULK_MEMBER}; deletes the member's personal artifacts`,
  },
  "DELETE /api/v1/members/:id": {
    exempt: `${BULK_MEMBER}; only drops the member's shares on others' pages`,
  },
  // Custom-domain sites (#3313): the host serves `artifactId` publicly, so
  // binding a memory page would publish it. A person in a browser only; no MCP
  // tool binds a site.
  "PUT /api/v1/sites/:host": { targets: ["body.artifactId"] },
  "DELETE /api/v1/sites/:host": {
    exempt: "unbinds a host; writes nothing to any artifact",
  },
  ...Object.fromEntries(
    SESSION_ONLY_ROUTES.map(([key, ref]) => [
      key,
      {
        exempt: `interactive session only; token and grant requests are refused (${ref})`,
      },
    ]),
  ),
};

/** Walk a dotted path through plain objects; undefined when it breaks. */
function valueAt(root: unknown, path: string): unknown {
  let v = root;
  for (const k of path.split(".")) {
    if (typeof v !== "object" || v === null || !Object.hasOwn(v, k))
      return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}

export type MemoryCallArgs = {
  /** Route path params (kind "route"). */
  params?: Readonly<Record<string, unknown>>;
  /** Parsed JSON body (kind "route"). */
  body?: Readonly<Record<string, unknown>> | null;
  /** Tool input (kind "tool"). */
  input?: Readonly<Record<string, unknown>> | null;
};

/**
 * The artifact ids a call names that the guard checks, in target order,
 * without duplicates. Absent or non-string fields are skipped (an optional
 * `id` names nothing when it is missing). An exempt entry names none; a
 * thread write (#4333) leaves out its thread page unless the call also names
 * a second page. An unclassified name throws, so a caller cannot treat a new
 * tool or route as harmless.
 */
export function memoryTargets(
  kind: "tool" | "route",
  name: string,
  args: MemoryCallArgs,
): string[] {
  const table = kind === "tool" ? MEMORY_GUARD_TOOLS : MEMORY_GUARD_ROUTES;
  const entry = Object.hasOwn(table, name) ? table[name] : undefined;
  if (!entry) throw new Error(`memory guard: unclassified ${kind} ${name}`);
  if ("exempt" in entry) return [];
  const named = (t: string): string | undefined => {
    let v: unknown;
    if (kind === "tool") v = valueAt(args.input, t);
    else if (t.startsWith("param.")) v = args.params?.[t.slice(6)];
    else if (t.startsWith("body.")) v = valueAt(args.body, t.slice(5));
    return typeof v === "string" && v !== "" ? v : undefined;
  };
  // A thread write on one page names nothing to guard; a cross-page one
  // (a second page other than the thread page), or one that places its ask in
  // a slot of the page, is guarded on every target.
  let threadPage: string | undefined;
  if (entry.thread) {
    const page = named(entry.thread.page);
    const cross = entry.thread.crossPage.some((t) => {
      const v = named(t);
      return v !== undefined && v !== page;
    });
    const slotted =
      entry.thread.slot !== undefined && named(entry.thread.slot) !== undefined;
    if (!cross && !slotted) threadPage = page;
  }
  const ids = new Set<string>();
  for (const t of entry.targets) {
    const values = kind === "tool" ? valueAt(args.input, t) : named(t);
    for (const v of Array.isArray(values) ? values : [values]) {
      if (typeof v === "string" && v && v !== threadPage) ids.add(v);
    }
  }
  return [...ids];
}

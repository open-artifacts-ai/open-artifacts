import {
  hasSecret,
  isSameMemory,
  MEMORY_LIMITS,
  MEMORY_PROPOSAL_LIMITS,
  type Member,
  type MemoryCloseMatch,
  type MemoryProposal,
  type MemoryProposalDraft,
  type MemoryProposalEdit,
  type MemoryProposalReviewResult,
  type MemoryProposalStatus,
  type MemoryProposalsOutput,
  maskSecrets,
  newId,
  type ReviewMemoryProposalsInput,
  type ReviewMemoryProposalsOutput,
  type SkippedMemoryProposal,
  type StageMemoryProposalsOutput,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError, logWarn } from "../log.js";
import type { MemoryWriteGuard } from "../mcp/memory-auth.js";
import {
  deletePendingMemoryAlwaysOnProposal,
  findPendingMemoryAlwaysOnProposal,
  liveMemoryMemberGuard,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  mayCreateMemory,
  memoryCloseMatches,
  memoryItemForAlwaysOnToggle,
  recordMemoryAlwaysOnProposal,
  saveMemoryCore,
} from "../page-reads/index.js";
import { executeMemoryDecision } from "./memory-always-on.js";
import { getUser } from "./users.js";

/**
 * Batched private memory proposals (#5643). Every statement names owner_id, so
 * another member's proposal reads as missing. Staging never writes a memory;
 * only approveOne does, through the ordinary save path.
 */

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

type Row = {
  id: string;
  batchId: string;
  source: MemoryProposal["source"];
  title: string;
  summary: string;
  body: string;
  scope: MemoryProposal["scope"];
  project: string | null;
  cadence: MemoryProposal["cadence"];
  provenance: string;
  redactionCount: number;
  status: MemoryProposalStatus;
  artifactId: string | null;
  createdAt: number;
  updatedAt: number;
};

const COLS = `id, batch_id as batchId, source, title, summary, body, scope,
  project_key as project, cadence, provenance_json as provenance,
  redaction_count as redactionCount, status, approved_artifact_id as artifactId,
  created_at as createdAt, updated_at as updatedAt`;

/** Ends the owner's open batch once nothing in it waits. Last in every batch that decides a proposal. */
const closeBatch = (env: Env, ownerId: string, now: number) =>
  env.DB.prepare(
    `update memory_proposal_batches set status = 'resolved', updated_at = ?2, resolved_at = ?2
      where owner_id = ?1 and status = 'pending' and not exists (
        select 1 from memory_proposals p
         where p.batch_id = memory_proposal_batches.id and p.status = 'pending')`,
  ).bind(ownerId, now);

const utf8 = (s: string) => new TextEncoder().encode(s).length;
const iso = (ms: number) => new Date(ms).toISOString();

const output = (r: Row): MemoryProposal => ({
  id: r.id,
  batchId: r.batchId,
  source: r.source,
  title: r.title,
  summary: r.summary,
  body: r.body,
  scope: r.scope,
  project: r.project,
  cadence: r.cadence,
  provenance: JSON.parse(r.provenance),
  redactionCount: r.redactionCount,
  status: r.status,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
});

const notFound = () => new ApiError("not_found", "Not found");
const STALE = { reason: "stale_edit" } as const;
const decided = () =>
  new ApiError("conflict", "This proposal was already decided.", STALE);
const changed = () =>
  new ApiError(
    "conflict",
    "This proposal changed in another tab. Reload and try again.",
    STALE,
  );

async function rowsOf(env: Env, ownerId: string, ids: string[]) {
  const { results } = await env.DB.prepare(
    `select ${COLS} from memory_proposals
      where owner_id = ?1 and id in (select value from json_each(?2))`,
  )
    .bind(ownerId, JSON.stringify(ids))
    .all<Row>();
  return new Map(results.map((r) => [r.id, r]));
}

export async function pendingMemoryProposals(
  env: Env,
  ownerId: string,
): Promise<number> {
  const row = await env.DB.prepare(
    `select count(*) as n from memory_proposals where owner_id = ?1 and status = 'pending'`,
  )
    .bind(ownerId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** The caller's own waiting proposals, oldest first. */
export async function listMemoryProposals(
  env: Env,
  ownerId: string,
): Promise<MemoryProposalsOutput> {
  const [batches, proposals] = await env.DB.batch([
    env.DB.prepare(
      `select id, created_at as createdAt, updated_at as updatedAt
         from memory_proposal_batches where owner_id = ?1 and status = 'pending'`,
    ).bind(ownerId),
    env.DB.prepare(
      `select ${COLS} from memory_proposals
        where owner_id = ?1 and status = 'pending' order by created_at, rowid`,
    ).bind(ownerId),
  ]);
  const rows = (proposals as D1Result<Row>).results;
  return {
    batches: (
      batches as D1Result<{ id: string; createdAt: number; updatedAt: number }>
    ).results.map((b) => ({
      id: b.id,
      createdAt: iso(b.createdAt),
      updatedAt: iso(b.updatedAt),
      proposals: rows.filter((r) => r.batchId === b.id).map(output),
    })),
  };
}

function checkBytes(i: { title: string; summary: string; body: string }) {
  const bytes = utf8(i.title) + utf8(i.summary) + utf8(i.body);
  if (bytes > MEMORY_LIMITS.itemBytes)
    throw new ApiError(
      "too_large",
      `"${i.title}" is ${bytes} bytes; the limit is ${MEMORY_LIMITS.itemBytes}. Shorten it or split it.`,
      { bytes, limit: MEMORY_LIMITS.itemBytes },
    );
}

/** The saved memory this item repeats, if any. */
async function savedDuplicate(
  env: Env,
  ownerId: string,
  item: { title: string; summary: string; project: string | null },
): Promise<MemoryCloseMatch | undefined> {
  // closeMatches ORs the words, so one shared word is a "match". Good for a
  // hint, too loose to drop a proposal: keep only near-identical ones.
  const near = await memoryCloseMatches(env, ownerId, item);
  return near.find((m) => isSameMemory(item, m));
}

/** Stage requests a member's agents may make in a minute. */
const STAGES_PER_MIN = 10;

/**
 * Adds candidates to the owner's one open batch. Masks credentials, skips what
 * is saved or waiting already, and never holds more than 15.
 */
export async function stageMemoryProposals(
  env: Env,
  owner: Member,
  drafts: MemoryProposalDraft[],
  opts: {
    source: MemoryProposal["source"];
    writeGuard?: MemoryWriteGuard;
    onStaged?: () => void;
  },
): Promise<StageMemoryProposalsOutput> {
  // As for save_memory: who may not create a memory may not stage one.
  mayCreateMemory(owner);
  const now = Date.now();
  if (
    opts.source === "agent" &&
    (await takeAll(env, [
      [`prefs:memory-stage:${owner.id}`, STAGES_PER_MIN, iso(now).slice(0, 16)],
    ])) !== -1
  )
    throw new ApiError(
      "rate_limited",
      "Too many proposal requests. Wait a moment and try again.",
    );

  const items = drafts.map((d, index) => {
    const title = maskSecrets(d.title);
    const summary = maskSecrets(d.summary);
    const body = maskSecrets(d.body);
    const item = {
      index,
      id: newId(),
      // A marker can be longer than what it replaced.
      title: title.text.slice(0, MEMORY_LIMITS.titleMax).trim(),
      summary: summary.text.slice(0, MEMORY_LIMITS.summaryMax).trim(),
      body: body.text,
      scope: d.scope,
      project: d.project ?? null,
      cadence: d.cadence,
      provenance: JSON.stringify(d.provenance ?? {}),
      redactionCount:
        (d.redactionCount ?? 0) + title.count + summary.count + body.count,
    };
    checkBytes(item);
    return item;
  });

  const waiting = (await listMemoryProposals(env, owner.id)).batches.flatMap(
    (b) => b.proposals,
  );
  const sameScope = (a: { project: string | null }) => (b: typeof a) =>
    a.project === b.project;
  const skipped: SkippedMemoryProposal[] = [];
  const fresh: typeof items = [];
  for (const item of items) {
    const skip = (
      reason: SkippedMemoryProposal["reason"],
      match?: MemoryCloseMatch,
    ) =>
      skipped.push({
        index: item.index,
        title: item.title,
        reason,
        ...(match ? { match } : {}),
      });
    if (
      [...waiting, ...fresh]
        .filter(sameScope(item))
        .some((w) => isSameMemory(item, w))
    ) {
      skip("duplicate_proposal");
      continue;
    }
    const saved = await savedDuplicate(env, owner.id, item);
    if (saved) skip("duplicate_memory", saved);
    else if (waiting.length + fresh.length >= MEMORY_PROPOSAL_LIMITS.batchItems)
      skip("batch_full");
    else fresh.push(item);
  }

  const staged: typeof fresh = [];
  if (fresh.length) {
    // Membership, plan and credential, checked again in the batch itself (#3895).
    const live = liveMemoryMemberGuard(env, owner.id, opts.writeGuard, {
      requireCreate: true,
    });
    await live.beforeCommit?.();
    const guard = ` and (${live.sql})`;
    const guardParams = live.params;
    const results = await env.DB.batch([
      env.DB.prepare(
        `insert into memory_proposal_batches (id, owner_id, created_at, updated_at)
         select ?, ?, ?, ? where not exists (
           select 1 from memory_proposal_batches where owner_id = ? and status = 'pending')${guard}`,
      ).bind(newId(), owner.id, now, now, owner.id, ...guardParams),
      // The cap is counted in SQL, so two scans at once can never pass it.
      ...fresh.map((i) =>
        env.DB.prepare(
          `insert into memory_proposals (id, batch_id, owner_id, source, title, summary, body,
             scope, project_key, cadence, provenance_json, redaction_count, created_at, updated_at)
           select ?, b.id, b.owner_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             from memory_proposal_batches b
            where b.owner_id = ? and b.status = 'pending'
              and (select count(*) from memory_proposals p
                    where p.owner_id = b.owner_id and p.status = 'pending') < ${MEMORY_PROPOSAL_LIMITS.batchItems}
              and not exists (select 1 from memory_proposals p
                    where p.owner_id = b.owner_id and p.status = 'pending'
                      and p.title = ? and p.summary = ? and p.project_key is ?)${guard}`,
        ).bind(
          i.id,
          opts.source,
          i.title,
          i.summary,
          i.body,
          i.scope,
          i.project,
          i.cadence,
          i.provenance,
          i.redactionCount,
          now,
          now,
          owner.id,
          i.title,
          i.summary,
          i.project,
          ...guardParams,
        ),
      ),
      env.DB.prepare(
        `update memory_proposal_batches set updated_at = ? where owner_id = ? and status = 'pending'${guard}`,
      ).bind(now, owner.id, ...guardParams),
    ]);
    const lost: typeof fresh = [];
    fresh.forEach((item, n) => {
      const wrote = (results[n + 1]?.meta?.changes ?? 0) > 0;
      (wrote ? staged : lost).push(item);
    });
    if (staged.length) opts.onStaged?.();
    if (lost.length) {
      const ok = await env.DB.prepare(`select 1 as ok where (${live.sql})`)
        .bind(...guardParams)
        .first();
      if (!ok) {
        // A plan change says so; anything else is the credential or membership.
        const user = await getUser(env, owner.id);
        if (user && canConnect(user)) mayCreateMemory(user);
        throw new ApiError(
          "unauthorized",
          "Your memory write credential or membership is no longer valid.",
        );
      }
      // Another scan won the race for the slot or the title.
      const full =
        (await pendingMemoryProposals(env, owner.id)) >=
        MEMORY_PROPOSAL_LIMITS.batchItems;
      for (const i of lost)
        skipped.push({
          index: i.index,
          title: i.title,
          reason: full ? "batch_full" : "duplicate_proposal",
        });
      skipped.sort((a, b) => a.index - b.index);
    }
  }
  const open = await env.DB.prepare(
    `select b.id as id, (select count(*) from memory_proposals p
        where p.batch_id = b.id and p.status = 'pending') as n
       from memory_proposal_batches b where b.owner_id = ?1 and b.status = 'pending'`,
  )
    .bind(owner.id)
    .first<{ id: string; n: number }>();
  return {
    batchId: open?.id ?? null,
    staged: staged.map(({ id, title, redactionCount }) => ({
      id,
      title,
      redactionCount,
    })),
    skipped,
    pending: open?.n ?? 0,
  };
}

/** `row` with the owner's edits, checked. Nothing is written. */
function merged(row: Row, e: MemoryProposalEdit): Row {
  const scope = e.scope ?? (e.project ? "project" : row.scope);
  if (scope === "global" && e.project)
    throw new ApiError("bad_request", "A global memory has no project.");
  const project = scope === "project" ? (e.project ?? row.project) : null;
  if (scope === "project" && !project)
    throw new ApiError("bad_request", "Choose the project for this memory.");
  const next = {
    ...row,
    title: e.title ?? row.title,
    summary: e.summary ?? row.summary,
    body: e.body ?? row.body,
    scope,
    project,
    cadence: e.cadence ?? row.cadence,
  };
  if ([e.title, e.summary, e.body].some((t) => t !== undefined && hasSecret(t)))
    throw new ApiError(
      "bad_request",
      "This text looks like it holds a password, key or token. Remove it, then save.",
      { reason: "secret" },
    );
  checkBytes(next);
  return next;
}

async function storeEdit(env: Env, ownerId: string, row: Row, next: Row) {
  const saved = await env.DB.prepare(
    `update memory_proposals set title = ?4, summary = ?5, body = ?6, scope = ?7,
        project_key = ?8, cadence = ?9, updated_at = max(?10, updated_at + 1)
      where id = ?1 and owner_id = ?2 and status = 'pending' and updated_at = ?3
      returning ${COLS}`,
  )
    .bind(
      row.id,
      ownerId,
      row.updatedAt,
      next.title,
      next.summary,
      next.body,
      next.scope,
      next.project,
      next.cadence,
      Date.now(),
    )
    .first<Row>();
  if (saved) return saved;
  const now = (await rowsOf(env, ownerId, [row.id])).get(row.id);
  if (!now) throw notFound();
  if (now.status !== "pending") throw decided();
  throw changed();
}

export async function editMemoryProposal(
  env: Env,
  owner: Pick<Member, "id">,
  id: string,
  edit: MemoryProposalEdit,
): Promise<MemoryProposal> {
  const row = (await rowsOf(env, owner.id, [id])).get(id);
  if (!row) throw notFound();
  if (row.status !== "pending") throw decided();
  return output(await storeEdit(env, owner.id, row, merged(row, edit)));
}

/** What a proposal decided earlier answers, read live, so a retry is safe. */
async function settledResult(
  env: Env,
  owner: Member,
  row: Row,
): Promise<MemoryProposalReviewResult> {
  if (row.status !== "approved" || !row.artifactId)
    return { id: row.id, outcome: "dismissed", status: "dismissed" };
  const item = await memoryItemForAlwaysOnToggle(env, owner.id, row.artifactId);
  const alwaysOn = item?.alwaysOn === true;
  return {
    id: row.id,
    outcome:
      row.cadence === "alwaysOn" && !alwaysOn
        ? "saved_without_always_on"
        : "saved",
    status: "approved",
    artifactId: row.artifactId,
    alwaysOn,
  };
}

/**
 * Turns on a rule whose exact text the owner just confirmed in the review.
 * Same record and budget as the Ask card, with no second card to answer.
 */
async function activate(
  env: Env,
  owner: Member,
  item: { artifactId: string; version: number; title: string; summary: string },
  ctx: Ctx,
): Promise<{ code: string; message: string } | undefined> {
  const id = newId();
  try {
    await recordMemoryAlwaysOnProposal(env, {
      id,
      userId: owner.id,
      artifactId: item.artifactId,
      version: item.version,
      title: item.title,
      proposedSummary: item.summary,
      priorSummary: null,
      askArtifactId: item.artifactId,
      threadId: `memory-review-${id}`,
      commentId: `memory-review-${id}`,
      createdAt: Date.now(),
    });
    const bound = await findPendingMemoryAlwaysOnProposal(
      env,
      owner.id,
      item.artifactId,
    );
    if (bound?.id !== id) throw decided();
    await executeMemoryDecision(
      env,
      owner,
      bound,
      MEMORY_ALWAYS_ON_CONFIRM_PREFIX + id,
      ctx,
    );
  } catch (e) {
    await deletePendingMemoryAlwaysOnProposal(env, id, owner.id).catch((err) =>
      logWarn("memory_proposal_unbind_failed", err),
    );
    if (e instanceof ApiError) return { code: e.code, message: e.message };
    logError("memory_proposal_always_on_failed", e);
    return {
      code: "internal",
      message:
        "Saved, but it could not be made always-on. Try again in Memory.",
    };
  }
  return undefined;
}

type ApproveItem = Extract<
  ReviewMemoryProposalsInput,
  { action: "approve" }
>["items"][number];

async function approveOne(
  env: Env,
  owner: Member,
  row: Row,
  item: ApproveItem,
  ctx: Ctx,
): Promise<MemoryProposalReviewResult> {
  if (
    item.expectedUpdatedAt !== undefined &&
    Date.parse(item.expectedUpdatedAt) !== row.updatedAt
  )
    throw changed();
  // Edits land only with the save, so a refused one leaves the proposal as shown.
  const p = item.edits ? merged(row, item.edits) : row;
  if (!item.confirmNew) {
    const match = await savedDuplicate(env, owner.id, p);
    if (match)
      throw new ApiError(
        "similar_exists",
        `You already have this memory: "${match.title}".`,
        { closeMatches: [match] },
      );
  }
  const alwaysOn = p.cadence === "alwaysOn";
  let saved: Awaited<ReturnType<typeof saveMemoryCore>>;
  try {
    saved = await saveMemoryCore(
      env,
      owner,
      {
        title: p.title,
        summary: p.summary,
        body: p.body,
        ...(p.project ? { project: p.project } : {}),
        ...(alwaysOn ? { alwaysOn: true } : {}),
        // Checked above, on near-identical items only.
        confirmNew: true,
      },
      null,
      ctx,
      {
        // The item, its folder and the decision land in one batch, and only
        // while this exact text still waits: a retry or a second tab saves nothing.
        writeGuard: {
          sql: `exists (select 1 from memory_proposals mp where mp.id = ? and mp.owner_id = ? and mp.status = 'pending' and mp.updated_at = ?)`,
          params: [p.id, owner.id, p.updatedAt],
        },
        onCreate: ({ id, now, written }) => [
          env.DB.prepare(
            `update memory_proposals set status = 'approved', approved_artifact_id = ?,
                title = ?, scope = ?, project_key = ?, cadence = ?, summary = '', body = '', provenance_json = '{}', updated_at = ?, resolved_at = ?
              where id = ? and owner_id = ? and status = 'pending' and (${written.sql})`,
          ).bind(
            id,
            p.title,
            p.scope,
            p.project,
            p.cadence,
            now,
            now,
            p.id,
            owner.id,
            ...written.params,
          ),
          closeBatch(env, owner.id, now),
        ],
      },
    );
  } catch (e) {
    // The guard cannot say which half failed. If the proposal moved, say that.
    const now = (await rowsOf(env, owner.id, [p.id])).get(p.id);
    if (now?.status === "approved") return settledResult(env, owner, now);
    if (now?.status === "dismissed") throw decided();
    if (now && now.updatedAt !== p.updatedAt) throw changed();
    throw e;
  }
  const { id: artifactId, version } = saved.output;
  const alwaysOnError = alwaysOn
    ? await activate(
        env,
        owner,
        { artifactId, version, title: p.title, summary: p.summary },
        ctx,
      )
    : undefined;
  return {
    id: p.id,
    outcome: alwaysOnError ? "saved_without_always_on" : "saved",
    status: "approved",
    artifactId,
    alwaysOn: alwaysOn && !alwaysOnError,
    ...(alwaysOnError ? { alwaysOnError } : {}),
  };
}

async function dismiss(env: Env, ownerId: string, ids: string[]) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `update memory_proposals set status = 'dismissed', summary = '', body = '',
          provenance_json = '{}', updated_at = ?3, resolved_at = ?3
        where owner_id = ?1 and status = 'pending' and id in (select value from json_each(?2))`,
    ).bind(ownerId, JSON.stringify(ids), now),
    closeBatch(env, ownerId, now),
  ]);
}

/** The owner's decision, from a signed-in browser only (the route checks). */
export async function reviewMemoryProposals(
  env: Env,
  owner: Member,
  input: ReviewMemoryProposalsInput,
  ctx?: Ctx,
): Promise<ReviewMemoryProposalsOutput> {
  let ids: string[];
  if (input.action === "dismiss_all") {
    const batch = await env.DB.prepare(
      `select 1 from memory_proposal_batches where id = ?1 and owner_id = ?2`,
    )
      .bind(input.batchId, owner.id)
      .first();
    if (!batch) throw notFound();
    const { results } = await env.DB.prepare(
      `select id from memory_proposals where batch_id = ?1 and owner_id = ?2 and status = 'pending'`,
    )
      .bind(input.batchId, owner.id)
      .all<{ id: string }>();
    ids = results.map((r) => r.id);
  } else
    ids = input.action === "dismiss" ? input.ids : input.items.map((i) => i.id);

  const rows = await rowsOf(env, owner.id, ids);
  // All or nothing on unknown ids: a wrong one never half-applies a review.
  if (ids.some((id) => !rows.has(id))) throw notFound();
  const results: MemoryProposalReviewResult[] = [];

  if (input.action !== "approve") {
    if (ids.length) await dismiss(env, owner.id, ids);
    const now = await rowsOf(env, owner.id, ids);
    for (const id of ids)
      results.push(await settledResult(env, owner, now.get(id) as Row));
    return { results, pending: await pendingMemoryProposals(env, owner.id) };
  }

  // Refuse the whole request before the first save, not halfway through.
  const unconfirmed = input.items.filter((i) => {
    const row = rows.get(i.id) as Row;
    if (row.status !== "pending") return false;
    const next = i.edits ? merged(row, i.edits) : row;
    return next.cadence === "alwaysOn" && i.confirmAlwaysOn !== true;
  });
  if (unconfirmed.length)
    throw new ApiError(
      "bad_request",
      "Confirm each always-on memory: it loads in every session.",
      { reason: "confirm_always_on", ids: unconfirmed.map((i) => i.id) },
    );
  for (const item of input.items) {
    const row = rows.get(item.id) as Row;
    try {
      if (row.status === "dismissed") throw decided();
      results.push(
        row.status === "approved"
          ? await settledResult(env, owner, row)
          : await approveOne(env, owner, row, item, ctx),
      );
    } catch (e) {
      if (!(e instanceof ApiError))
        logError("memory_proposal_approve_failed", e);
      const reason =
        e instanceof ApiError &&
        (e.details as { reason?: unknown } | undefined)?.reason;
      results.push({
        id: item.id,
        outcome:
          reason === STALE.reason
            ? "stale_edit"
            : e instanceof ApiError && e.code === "similar_exists"
              ? "similar_exists"
              : "failed",
        status: "failed",
        error:
          e instanceof ApiError
            ? {
                code: e.code,
                message: e.message,
                ...(e.details !== undefined ? { details: e.details } : {}),
              }
            : {
                code: "internal",
                message: "Could not save this memory. Try again.",
              },
      });
    }
  }
  return { results, pending: await pendingMemoryProposals(env, owner.id) };
}

import { LIMITS, planOf } from "@oa/shared";
import { requireFreeStorage } from "../billing/caps.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import { sha256Sink } from "../util/digest.js";

const cells = 2000;
const memberSlots = LIMITS.filesPerVersion;
const memberBytes = LIMITS.publishBytes * 4;
const admissionStarts = memberSlots + 100;
const markerBytes = 36;

export const stagedUploadPrefix = (artifactId: string) =>
  `upload-durable/v1/${artifactId}/`;

export async function stagingActive(
  env: Env,
  readOnly = false,
): Promise<boolean> {
  const version = await env.DB.prepare(
    "select value from settings where key = 'upload_protocol'",
  ).first<string>("value");
  if (
    version &&
    version !== "1" &&
    (version !== "2" || (env.UPLOAD_STAGE_COMPAT_ONLY === "1" && !readOnly))
  )
    throw new ApiError(
      "conflict",
      "This Worker can read published versions. Install a staging-compatible version to change uploads.",
    );
  return version === "2";
}

export const stageUnavailable = () =>
  new ApiError(
    "rate_limited",
    "Upload staging is full. Retry after pending uploads finish or expire.",
  );

export interface StagedUpload {
  id: string;
  created_at: number;
  user_id: string;
  artifact_id: string;
  size: number;
  content_type: string;
  expected_sha256: string | null;
  received_at: number | null;
  consumed: number;
  stage_cell: number;
  stage_revision: number;
  stage_phase: string;
  stage_attempt: string | null;
  stage_etag: string | null;
  durable_key: string;
}

const stageKey = (row: StagedUpload, role: "envelope" | "verifier") =>
  `upload-stage/v1/${row.user_id}/${row.stage_cell}/${role}`;
const select = (env: Env, id: string) =>
  env.DB.prepare(
    "select * from uploads where id = ? and durable_key is not null",
  )
    .bind(id)
    .first<StagedUpload>();

const room = `and (select coalesce(sum(stage_charge), 0) from uploads
  where stage_cell is not null and user_id = ?1) + ?2 <= ${memberBytes}`;

export async function admitStage(
  env: Env,
  fields: {
    id: string;
    artifactId: string;
    userId: string;
    size: number;
    type: string;
    path: string;
    digest: string | null;
    now: number;
    reserve: boolean;
  },
): Promise<boolean> {
  const { id, artifactId, userId, size, type, path, digest, now, reserve } =
    fields;
  const rate = env.DB.prepare(
    `insert into upload_admission_rate (member_id, minute, starts)
     values (?1, ?2, 1)
     on conflict(member_id) do update set minute = excluded.minute,
       starts = case when minute = excluded.minute then starts + 1 else 1 end
     where minute < excluded.minute or (
       minute = excluded.minute and starts < ?3
     )`,
  ).bind(userId, Math.floor(now / 60000), admissionStarts);
  const insert = env.DB.prepare(
    `with recursive numbers(cell) as (
       select 0 union all select cell + 1 from numbers where cell + 1 < ${cells}
     )
     insert into uploads (id, artifact_id, user_id, r2_key, size, content_type, path,
       created_at, expected_sha256, stage_cell, stage_phase, stage_charge, durable_key)
     select ?3, ?4, ?1, ?5, ?6, ?7, ?8, ?9, ?10, cell, 'open', ?2, ?11
     from numbers
     where changes() = 1
       and exists (select 1 from settings where key = 'upload_protocol' and value = '2')
       and not exists (select 1 from upload_purge_fences where artifact_id = ?4)
       and (?12 = 1 or exists (select 1 from artifacts where id = ?4 and deleted_at is null)
         or (not exists (select 1 from artifacts where id = ?4)
           and exists (select 1 from reserved_artifacts where id = ?4 and user_id = ?1)))
       and (select count(*) from uploads where stage_cell is not null and user_id = ?1) < ${memberSlots}
       and (select count(*) from uploads where stage_cell is not null and artifact_id = ?4) < ${memberSlots}
       ${room}
       and not exists (select 1 from uploads where stage_cell = cell and user_id = ?1)
     limit 1 returning id`,
  ).bind(
    userId,
    size * 2,
    id,
    artifactId,
    `upload-row/${id}`,
    size,
    type,
    path,
    now,
    digest,
    stagedUploadPrefix(artifactId) + id,
    reserve ? 1 : 0,
  );
  const statements = [rate, insert];
  if (reserve)
    statements.push(
      env.DB.prepare(
        `insert into reserved_artifacts (id, user_id, created_at)
       select ?, ?, ? where exists (select 1 from uploads where id = ?)`,
      ).bind(artifactId, userId, now, id),
    );
  const result = await env.DB.batch(statements);
  return Boolean(result[1]?.results.length);
}

function owned(row: StagedUpload, current: StagedUpload | null): boolean {
  return (
    current?.stage_cell === row.stage_cell &&
    current.stage_revision === row.stage_revision &&
    current.stage_attempt === row.stage_attempt &&
    current.stage_phase === row.stage_phase &&
    current.consumed === row.consumed
  );
}

const ownedNow = async (env: Env, row: StagedUpload) =>
  owned(row, await select(env, row.id));

const refused = () =>
  new ApiError(
    "conflict",
    "This upload attempt has closed. Create a new upload.",
  );

function marker(row: StagedUpload, kind: string) {
  return {
    customMetadata: { kind, lease: row.id, attempt: row.stage_attempt ?? "" },
  };
}

function matches(obj: R2Object | null, row: StagedUpload, kind: string) {
  return (
    obj?.customMetadata?.kind === kind &&
    obj.customMetadata.lease === row.id &&
    obj.customMetadata.attempt === (row.stage_attempt ?? "")
  );
}

async function replaceMarker(
  env: Env,
  key: string,
  row: StagedUpload,
  kind: "ready" | "idle",
  allowExisting = true,
): Promise<R2Object | null> {
  const prior = await env.FILES.head(key);
  if (!(await ownedNow(env, row))) return null;
  if (kind === "idle" && matches(prior, row, kind)) return prior;
  if (!allowExisting && prior) return null;
  if (kind === "ready" && prior && prior.customMetadata?.kind !== "idle")
    return null;
  return env.FILES.put(key, crypto.randomUUID(), {
    ...marker(row, kind),
    onlyIf: prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: "*" },
  });
}

async function rawRange(env: Env, row: StagedUpload, rawLength: number) {
  if (!row.stage_etag || !row.stage_attempt) throw refused();
  const key = stageKey(row, "envelope");
  const onlyIf = { etagMatches: row.stage_etag };
  const prefix = await env.FILES.get(key, {
    onlyIf,
    range: { offset: 0, length: markerBytes },
  });
  if (
    !prefix ||
    !("body" in prefix) ||
    !matches(prefix, row, "envelope") ||
    (await prefix.text()) !== row.stage_attempt
  )
    throw refused();
  const raw = await env.FILES.get(key, {
    onlyIf,
    range: { offset: markerBytes, length: rawLength },
  });
  if (
    !raw ||
    !("body" in raw) ||
    !matches(raw, row, "envelope") ||
    raw.size !== rawLength + markerBytes
  )
    throw refused();
  return raw.body;
}

async function writeEnvelope(
  env: Env,
  req: Request,
  row: StagedUpload,
  len: number,
  ready: R2Object,
) {
  const framed = new FixedLengthStream(len + markerBytes);
  const abort = new AbortController();
  const produce = async () => {
    const writer = framed.writable.getWriter();
    try {
      await writer.write(new TextEncoder().encode(row.stage_attempt ?? ""));
    } finally {
      writer.releaseLock();
    }
    await req.body?.pipeTo(framed.writable, { signal: abort.signal });
  };
  const put = env.FILES.put(stageKey(row, "envelope"), framed.readable, {
    ...marker(row, "envelope"),
    onlyIf: { etagMatches: ready.etag },
  });
  // A failed condition can leave the producer waiting for an R2 reader.
  try {
    const [stored] = await Promise.all([
      put.then((object) => {
        if (!object) throw refused();
        return object;
      }),
      produce(),
    ]);
    if (stored.size !== len + markerBytes) throw refused();
    return stored;
  } catch (error) {
    abort.abort(error);
    void framed.readable.cancel().catch(() => {});
    throw error;
  }
}

async function resetAttempt(env: Env, row: StagedUpload) {
  const reset = await env.DB.prepare(
    `update uploads set stage_phase = 'reset', stage_revision = stage_revision + 1
     where id = ? and stage_attempt = ? and stage_phase = 'writing' and consumed = 0
     returning *`,
  )
    .bind(row.id, row.stage_attempt)
    .first<StagedUpload>();
  if (!reset) return;
  if (
    !(await replaceMarker(env, stageKey(reset, "envelope"), reset, "idle")) ||
    !(await replaceMarker(env, stageKey(reset, "verifier"), reset, "idle"))
  )
    return;
  await env.DB.prepare(
    `update uploads set stage_phase = 'open', stage_attempt = null, stage_etag = null,
       received_at = null, stage_charge = 2 * size, stage_revision = stage_revision + 1
     where id = ? and stage_attempt = ? and stage_phase = 'reset' and consumed = 0`,
  )
    .bind(row.id, row.stage_attempt)
    .run();
}

export async function putStaged(
  env: Env,
  id: string,
  userId: string,
  req: Request,
  len: number,
  now: number,
) {
  const attempt = crypto.randomUUID();
  let row: StagedUpload | null;
  try {
    row = await env.DB.prepare(
      `update uploads as slot set stage_attempt = ?2, stage_phase = 'writing', received_at = -1,
         stage_charge = 2 * ?3, stage_revision = stage_revision + 1
       where user_id = ?1 and id = ?4 and consumed = 0 and stage_cell is not null
         and stage_phase = 'open' and (stage_charge = 2 * ?3 or (size = 0 and stage_charge = 0))
         and not exists (select 1 from upload_purge_fences where artifact_id = slot.artifact_id)
         and (select coalesce(sum(u.stage_charge), 0) from uploads u
              where u.stage_cell is not null and u.user_id = ?1)
              + (2 * ?3 - slot.stage_charge) <= ${memberBytes}
       returning *`,
    )
      .bind(userId, attempt, len, id)
      .first<StagedUpload>();
  } catch (error) {
    row = await select(env, id);
    if (
      row?.stage_attempt !== attempt ||
      row.stage_phase !== "writing" ||
      row.consumed !== 0
    )
      throw error;
  }
  if (!row) {
    const previous = await select(env, id);
    if (previous?.consumed === 0 && previous.stage_phase === "open")
      throw stageUnavailable();
    throw refused();
  }
  let digest = row.expected_sha256;
  try {
    const ready = await replaceMarker(
      env,
      stageKey(row, "envelope"),
      row,
      "ready",
    );
    if (!ready) throw refused();
    const staged = await writeEnvelope(env, req, row, len, ready);
    row.stage_etag = staged.etag;
    if (digest) {
      const verifier = stageKey(row, "verifier");
      const verifierReady = await replaceMarker(env, verifier, row, "ready");
      if (!verifierReady) throw refused();
      const body = await rawRange(env, row, len);
      const verified = await env.FILES.put(verifier, body, {
        ...marker(row, "verified"),
        sha256: digest,
        onlyIf: { etagMatches: verifierReady.etag },
      });
      if (
        verified?.size !== len ||
        !(await replaceMarker(env, verifier, row, "idle"))
      )
        throw refused();
    } else if (planOf(env.PLAN) === "paid") {
      const sink = sha256Sink();
      await (await rawRange(env, row, len)).pipeTo(sink.writable);
      digest = await sink.hex();
    }
    await requireFreeStorage(env, len);
  } catch (error) {
    await resetAttempt(env, row).catch((e) => logWarn("upload_stage_reset", e));
    if (
      row.expected_sha256 &&
      error instanceof Error &&
      /\(10037\)$/.test(error.message)
    )
      throw new ApiError(
        "bad_request",
        "Upload SHA-256 does not match the declared checksum. Send the original bytes or create a new upload with their checksum.",
      );
    throw error;
  }

  const preparing = await env.DB.prepare(
    `update uploads set stage_phase = 'preparing', stage_etag = ?, digest = ?, size = ?,
       stage_revision = stage_revision + 1
     where id = ? and stage_attempt = ? and stage_phase = 'writing' and consumed = 0
     returning *`,
  )
    .bind(row.stage_etag, digest, len, id, attempt)
    .first<StagedUpload>();
  if (!preparing) throw refused();
  const destination = await replaceMarker(
    env,
    preparing.durable_key,
    preparing,
    "ready",
    false,
  );
  if (!destination || !(await ownedNow(env, preparing))) throw refused();
  const raw = await rawRange(env, preparing, len);
  let copied: R2Object | null;
  try {
    copied = await env.FILES.put(preparing.durable_key, raw, {
      ...marker(preparing, "payload"),
      httpMetadata: { contentType: preparing.content_type },
      onlyIf: { etagMatches: destination.etag },
      ...(digest ? { sha256: digest } : {}),
    });
  } catch (error) {
    copied = await env.FILES.head(preparing.durable_key);
    if (!matches(copied, preparing, "payload")) throw error;
  }
  if (!matches(copied, preparing, "payload") || copied?.size !== len)
    throw refused();
  // Close raw staging writes before a ready intent can be consumed and its
  // member cell reused. Conditional marker writes fence delayed old PUTs.
  if (
    !(await replaceMarker(
      env,
      stageKey(preparing, "envelope"),
      preparing,
      "idle",
    )) ||
    !(await replaceMarker(
      env,
      stageKey(preparing, "verifier"),
      preparing,
      "idle",
    ))
  )
    throw refused();
  try {
    const result = await env.DB.prepare(
      `update uploads set received_at = ?, stage_phase = 'ready', stage_revision = stage_revision + 1
       where id = ? and stage_attempt = ? and stage_phase = 'preparing' and consumed = 0`,
    )
      .bind(now, id, attempt)
      .run();
    if (!result.meta.changes) throw refused();
  } catch (error) {
    const current = await select(env, id);
    if (current?.stage_attempt !== attempt || current.stage_phase !== "ready")
      throw error;
  }
}

async function retireStage(env: Env, row: StagedUpload): Promise<boolean> {
  if (![1, 2].includes(row.consumed)) return false;
  if (
    !(await replaceMarker(env, stageKey(row, "envelope"), row, "idle")) ||
    !(await replaceMarker(env, stageKey(row, "verifier"), row, "idle"))
  )
    return false;
  if (row.consumed === 2) {
    // Only a copy matching the old ready ETag can contain payload. Once the
    // destination is fenced, deleting it cannot enable that precondition.
    if (!(await replaceMarker(env, row.durable_key, row, "idle"))) return false;
    await env.FILES.delete(row.durable_key);
  }
  const release = env.DB.prepare(
    `update uploads set stage_cell = null, stage_charge = 0,
      stage_phase = case consumed when 1 then 'published' else 'released' end,
      stage_revision = stage_revision + 1
     where id = ?1 and stage_cell = ?2 and consumed = ?3 and stage_revision = ?4`,
  ).bind(row.id, row.stage_cell, row.consumed, row.stage_revision);
  if (row.consumed === 1) return Boolean((await release.run()).meta.changes);
  // The trigger authorizes deletion only after release. Commit both writes
  // together so a failed DELETE cannot leave an uncharged expired row.
  const [, removed] = await env.DB.batch([
    release,
    env.DB.prepare(
      `delete from uploads where id = ?1 and consumed = 2 and stage_phase = 'released'
       and stage_cell is null and stage_revision = ?2 and changes() = 1`,
    ).bind(row.id, row.stage_revision + 1),
  ]);
  return Boolean(removed?.meta.changes);
}

async function counter(env: Env, key: string) {
  return env.DB.prepare("select value from settings where key = ?")
    .bind(key)
    .first<string>("value");
}

async function setCounter(env: Env, key: string, value: string) {
  await env.DB.prepare(
    "insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
  )
    .bind(key, value)
    .run();
}

const expiryCutoff = (now: number) => now - LIMITS.uploadTtlHours * 3_600_000;
const putCutoff = (now: number) => now - LIMITS.uploadUrlTtlSec * 1_000;

export async function sweepStaging(
  env: Env,
  now: number,
  member?: string,
  options?: { reconcileMarkers: boolean },
): Promise<number> {
  if (!(await stagingActive(env))) return 0;
  return reclaimStages(env, now, member, options);
}

// Callers must have observed the active (one-way) protocol.
export async function reclaimStages(
  env: Env,
  now: number,
  member?: string,
  options?: { reconcileMarkers?: boolean; nightly?: boolean },
): Promise<number> {
  const cursorKey = "upload_stage_cursor";
  const retireLimit = options?.nightly ? 1 : 3;
  const scanLimit = 32;
  const { results } = await env.DB.prepare(
    `select * from uploads where stage_cell is not null
       ${
         member
           ? "and user_id = ?1 and (consumed in (1, 2) or created_at < case when stage_phase = 'ready' then ?2 else ?3 end)"
           : "and id > coalesce((select value from settings where key = ?4), '')"
       }
       order by ${member ? "stage_cell" : "id"} limit ?5`,
  )
    .bind(
      member ?? null,
      expiryCutoff(now),
      putCutoff(now),
      member ? null : cursorKey,
      member ? retireLimit : scanLimit,
    )
    .all<StagedUpload>();
  let removed = 0;
  let visited = "";
  let attempted = 0;
  for (const result of results) {
    if (attempted >= retireLimit) break;
    visited = result.id;
    if (
      !member &&
      result.consumed === 0 &&
      result.created_at >=
        (result.stage_phase === "ready" ? expiryCutoff(now) : putCutoff(now))
    )
      continue;
    attempted++;
    try {
      const row =
        result.consumed !== 0
          ? result
          : await env.DB.prepare(
              `update uploads set consumed = 2, stage_revision = stage_revision + 1
         where id = ? and consumed = 0 and stage_revision = ? returning *`,
            )
              .bind(result.id, result.stage_revision)
              .first<StagedUpload>();
      if (row && (await retireStage(env, row))) removed++;
    } catch (error) {
      logWarn("upload_stage_retire", error);
    }
  }
  // Live rows count toward the scan budget and advance the cursor too.
  // An empty page wraps; no eligible retirement never resets progress.
  if (!member) await setCounter(env, cursorKey, visited);
  // Bound cleanup of rows released by an earlier binary.
  await env.DB.prepare(
    `delete from uploads where id in (
       select id from uploads where stage_phase = 'released' and consumed = 2
         and stage_cell is null limit 100
     )`,
  ).run();
  if (options?.reconcileMarkers) await sweepUploadMarkers(env, true);
  return removed;
}

export async function retirePublishedStages(env: Env, ids: string[]) {
  // Scheduled retirement is the backstop. Keep one publish from moving a
  // maximum-count batch through its R2 cleanup budget in the request itself.
  if (!ids.length || !(await stagingActive(env))) return;
  const { results } = await env.DB.prepare(
    `select * from uploads where consumed = 1 and stage_cell is not null
       and id in (select value from json_each(?)) limit 2`,
  )
    .bind(JSON.stringify(ids))
    .all<StagedUpload>();
  for (const row of results) await retireStage(env, row);
}

export async function journalLegacy(
  env: Env,
  cutoff: number,
  artifactId?: string,
) {
  const pending = `durable_key is null and received_at = -1 and consumed in (0, 2)
    and ${artifactId ? "artifact_id = ?" : "created_at < ?"}`;
  const args = [artifactId ?? cutoff];
  const { results } = await env.DB.prepare(
    `select id from uploads where ${pending} order by created_at, id limit 100`,
  )
    .bind(...args)
    .all<{ id: string }>();
  if (results.length) {
    const selected = `${pending} and id in (select value from json_each(?))`;
    const bind = [...args, JSON.stringify(results.map(({ id }) => id))];
    await env.DB.batch([
      env.DB.prepare(`update uploads set consumed = 2 where ${selected}`).bind(
        ...bind,
      ),
      env.DB.prepare(`insert or ignore into upload_legacy_gc(r2_key)
        select r2_key from uploads where ${selected} and consumed = 2`).bind(
        ...bind,
      ),
      env.DB.prepare(`delete from uploads where ${selected} and consumed = 2
        and exists (select 1 from upload_legacy_gc g where g.r2_key = uploads.r2_key)`).bind(
        ...bind,
      ),
    ]);
  }
  return (
    !artifactId ||
    !(await env.DB.prepare(`select 1 from uploads where ${pending} limit 1`)
      .bind(...args)
      .first())
  );
}

export async function sweepLegacyJournal(env: Env, active = false) {
  if (!active) await stagingActive(env);
  const key = "upload_legacy_gc_cursor";
  const { results } = await env.DB.prepare(
    `with page as materialized (
       select r2_key from upload_legacy_gc
       where r2_key > coalesce((select value from settings where key = ?), '')
       order by r2_key limit 100
     )
     select r2_key from page
     union all
     select r2_key from (
       select r2_key from upload_legacy_gc
       order by r2_key limit (case when exists (select 1 from page) then 0 else 100 end)
     )`,
  )
    .bind(key)
    .all<{ r2_key: string }>();
  if (!results.length) return;
  await setCounter(env, key, results.at(-1)?.r2_key ?? "");
  await env.FILES.delete(results.map((item) => item.r2_key));
}

export async function sweepUploadMarkers(env: Env, protocolChecked = false) {
  if (!protocolChecked && !(await stagingActive(env))) return;
  const key = "upload_marker_gc_cursor";
  const cursor = (await counter(env, key)) ?? undefined;
  const page = await env.FILES.list({
    prefix: "upload-durable/v1/",
    startAfter: cursor || undefined,
    limit: 100,
    include: ["customMetadata"],
  });
  let candidates = 0;
  let last = "";
  for (const obj of page.objects) {
    last = obj.key;
    if (
      obj.size !== markerBytes ||
      !["ready", "idle"].includes(obj.customMetadata?.kind ?? "")
    )
      continue;
    candidates++;
    try {
      const owner = await env.DB.prepare(
        "select 1 from uploads where durable_key = ?",
      )
        .bind(obj.key)
        .first();
      if (!owner) {
        // A used ID cannot be recreated. Fence the observed marker rather
        // than deleting on a listing read, and ignore full payloads.
        const retired = await env.FILES.put(obj.key, crypto.randomUUID(), {
          customMetadata: { kind: "idle" },
          onlyIf: { etagMatches: obj.etag },
        });
        if (retired) await env.FILES.delete(obj.key);
      }
    } catch (error) {
      logWarn("upload_marker_retire", error);
    }
    if (candidates >= 3) break;
  }
  await setCounter(env, key, page.truncated || candidates >= 3 ? last : "");
  if (candidates) logWarn("upload_marker_gc", undefined, { candidates });
}

export async function fencePurge(env: Env, id: string, cutoff: number) {
  await env.DB.prepare(
    `insert or ignore into upload_purge_fences (artifact_id)
     select id from artifacts where id = ? and deleted_at < ?`,
  )
    .bind(id, cutoff)
    .run();
  return Boolean(
    await env.DB.prepare(
      "select 1 from upload_purge_fences f join artifacts a on a.id = f.artifact_id where a.id = ? and a.deleted_at is not null and (a.deleted_at < ? or f.purge_now = 1)",
    )
      .bind(id, cutoff)
      .first(),
  );
}

export async function preparePurgeStages(env: Env, id: string) {
  const { results } = await env.DB.prepare(
    `update uploads set consumed = case consumed when 0 then 2 else consumed end,
       stage_revision = stage_revision + 1
     where id in (select id from uploads indexed by uploads_stage_artifact_idx
       where artifact_id = ? and stage_cell is not null limit 3)
     returning *`,
  )
    .bind(id)
    .all<StagedUpload>();
  for (const row of results) await retireStage(env, row);
  return !(await env.DB.prepare(
    "select 1 from uploads where artifact_id = ? and stage_cell is not null limit 1",
  )
    .bind(id)
    .first());
}

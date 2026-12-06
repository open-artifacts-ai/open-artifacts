import { expirePending } from "../directory/store.js";
import type { Env } from "../env.js";
import type { AuthorizationMaintenanceStage } from "../mcp/oauth-receipts.js";
import { kickSync } from "../services/directory.js";
import { checkGithubAppPermissions } from "../services/github-app.js";
import {
  claimMaintenanceDay,
  type DailyClaim,
  type MaintenanceReport,
  type MaintenanceRequest,
} from "../services/maintenance.js";
import { maintenanceUnit } from "../services/maintenance-budget.js";
import { checkLatestRelease } from "../services/release.js";
import { directoryMode } from "../services/spaces.js";

const CURSOR = "cron_maintenance_cursor";
const STAGES: readonly AuthorizationMaintenanceStage[] = [
  "receipt",
  "manifest",
  "effects",
  "receipt-close",
  "client-admit",
  "client-close",
  "client-effects",
  "writer-recovery",
  "writer-gc",
  "retirement-handoff",
  "retirement-gc",
  "user-close",
  "user-effects",
  "user-terminal",
  "user-gc",
];
type Cursor = {
  v: 1;
  day: string;
  mask: number;
  stage: number;
  inline: number;
  demandAfter: string;
  reopenAfter: string;
};
export type DailyMaintenanceResult = {
  claim: DailyClaim | null;
  successful: boolean;
  errors: unknown[];
  children: MaintenanceReport[];
  checkpointed: boolean;
};

/** A fixed call through the existing environment-local binding, never a self-tail. */
export async function runFixedMaintenanceChild(
  env: Env,
  request: MaintenanceRequest,
): Promise<MaintenanceReport> {
  if (!env.DIRECTORY_SYNC)
    throw new Error("maintenance_unavailable: DIRECTORY_SYNC binding missing");
  const report = await env.DIRECTORY_SYNC.get(
    env.DIRECTORY_SYNC.idFromName("install"),
  ).maintenance(request);
  if (
    report.boundary !== request.job ||
    typeof report.invocation !== "string" ||
    report.held !== 0 ||
    report.census.statements > 50
  )
    throw new Error("maintenance_child_invalid_result");
  return report;
}

/** One scheduled parent's owned day, fixed children, fair targets and advisory cursor. */
export async function runDailyMaintenance(
  env: Env,
  at: number,
): Promise<DailyMaintenanceResult> {
  const result: DailyMaintenanceResult = {
    claim: null,
    successful: false,
    errors: [],
    children: [],
    checkpointed: false,
  };
  const claim = await claimMaintenanceDay(
    env,
    at,
    Date.now(),
    env.HOSTED === "1",
  );
  result.claim = claim;
  if (!claim) return result;
  const snapshot = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(CURSOR)
    .first<string>("value");
  const old: Cursor =
    snapshot === null
      ? {
          v: 1,
          day: claim.day,
          mask: 0,
          stage: 0,
          inline: 0,
          demandAfter: "",
          reopenAfter: "",
        }
      : JSON.parse(snapshot);
  if (
    !old ||
    Object.keys(old).sort().join(",") !==
      "day,demandAfter,inline,mask,reopenAfter,stage,v" ||
    old.v !== 1 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(old.day) ||
    !Number.isSafeInteger(old.mask) ||
    old.mask < 0 ||
    old.mask > 15 ||
    !Number.isSafeInteger(old.stage) ||
    old.stage < 0 ||
    old.stage >= STAGES.length ||
    !Number.isSafeInteger(old.inline) ||
    old.inline < 0 ||
    old.inline > 3 ||
    (old.demandAfter !== "" &&
      !/^oauth:cutoff-demand:[A-F0-9]+:[A-F0-9]+$/.test(old.demandAfter)) ||
    (old.reopenAfter !== "" && !/^[A-Za-z0-9_-]{1,128}$/.test(old.reopenAfter))
  )
    throw new Error("maintenance_cursor_unknown");
  const next: Cursor = {
    ...old,
    day: claim.day,
    mask: old.day === claim.day ? old.mask : 0,
    stage: (old.stage + 1) % STAGES.length,
  };
  // Two bounded indexed wrap selectors in one real statement, not a namespace
  // dump. Current cutoff/policy/CP is still rechecked by the fixed child.
  const targets = await env.DB.prepare(`select
    coalesce((select key from settings where key>?1 and key>='oauth:cutoff-demand:' and key<'oauth:cutoff-demand;' order by key limit 1),(select key from settings where key>='oauth:cutoff-demand:' and key<'oauth:cutoff-demand;' order by key limit 1)) demand,
    coalesce((select u.id from users u join settings s on s.key='oauth:control:user:'||u.id where u.id>?2 and case when json_valid(s.value) then json_extract(s.value,'$.phase')='retired' and json_extract(s.value,'$.userCleanup.epoch')<u.session_epoch else 0 end order by u.id limit 1),(select u.id from users u join settings s on s.key='oauth:control:user:'||u.id where case when json_valid(s.value) then json_extract(s.value,'$.phase')='retired' and json_extract(s.value,'$.userCleanup.epoch')<u.session_epoch else 0 end order by u.id limit 1)) reopen`)
    .bind(old.demandAfter, old.reopenAfter)
    .first<{ demand: string | null; reopen: string | null }>();
  if (!targets) throw new Error("maintenance_selector_unavailable");
  if (targets.demand) next.demandAfter = targets.demand;
  if (targets.reopen) next.reopenAfter = targets.reopen;
  const calls: Promise<unknown>[] = [];
  const invoke = async (request: MaintenanceRequest) => {
    try {
      const report = await runFixedMaintenanceChild(env, request);
      result.children.push(report);
      if (report.errors) result.errors.push(...report.errors);
      return report;
    } catch (error) {
      result.errors.push(error);
      return undefined;
    }
  };
  // Preserve page purge before folder purge; every other fixed child gets its
  // own real invocation/physical ledger, explicitly reported by invocation id.
  calls.push(
    (async () => {
      const pages = await invoke({ job: "purge", at });
      if (pages?.complete) await invoke({ job: "folders", at });
    })(),
  );
  for (const job of [
    "uploads",
    "outbox",
    "comment-pictures",
    "chat-pictures",
    "retention",
    "reindex",
    "delivery",
    "held",
    "analytics",
    "directory-retire",
  ] as const)
    calls.push(invoke({ job, at }));
  if (targets.demand)
    calls.push(invoke({ job: "oauth-demand", at, demandKey: targets.demand }));
  if (targets.reopen)
    calls.push(invoke({ job: "oauth-reopen", at, userId: targets.reopen }));
  calls.push(
    invoke({
      job: "oauth-stage",
      at,
      stage: STAGES[old.stage] as AuthorizationMaintenanceStage,
    }),
  );
  // Broker-bearing work remains in its original parent context. One complete
  // bounded unit per invocation, selected fairly; no opaque loop moved to RPC.
  let which = old.inline;
  for (let i = 0; i < 4 && next.mask & (1 << which); i++)
    which = (which + 1) % 4;
  if (next.mask !== 15) {
    next.inline = (which + 1) % 4;
    calls.push(
      (async () => {
        try {
          const work = await maintenanceUnit(env, 31, async (e) => {
            if (which === 0) {
              await expirePending(e, at, { cron: true });
              // The public helper's false means either no work or a retained
              // revoke. Only a fresh canonical confirmation snapshot resolves it.
              const pending = await e.DB.prepare(
                "select 1 from directory_state where key='connect.confirm' and case when json_valid(value) then coalesce(json_extract(value,'$.exp')<=?,1) else 1 end limit 1",
              )
                .bind(at)
                .first();
              if (pending) return false;
            } else if (which === 1) {
              if (e.HOSTED !== "1") await checkLatestRelease(e, at);
            } else if (which === 2) await checkGithubAppPermissions(e, at);
            else if (directoryMode(e) !== "off") await kickSync(e, "cron");
            return true;
          });
          if (work.admitted && work.value) {
            next.mask |= 1 << which;
          }
        } catch (error) {
          result.errors.push(error);
        }
      })(),
    );
  }
  await Promise.allSettled(calls);
  // This CAS is advisory progress, never a claim that the staged work did not
  // happen. Retain originals if a cursor write/readback fails.
  try {
    const value = JSON.stringify(next);
    const out = await env.DB.prepare(
      `insert into settings(key,value) select ?,? where (? is null and not exists(select 1 from settings where key=?)) or exists(select 1 from settings where key=? and value=?) on conflict(key) do update set value=excluded.value where settings.value is ?`,
    )
      .bind(CURSOR, value, snapshot, CURSOR, CURSOR, snapshot, snapshot)
      .run();
    result.checkpointed = out.meta.changes === 1;
  } catch (error) {
    result.errors.push(error);
  }
  // Full known root families, primary demands, current producers, directory
  // retirement and outbox, not one child's local empty selection. Absence here
  // is a current strong D1 snapshot, never negative KV or old process evidence.
  const pending = await env.DB.prepare(`select
    exists(select 1 from settings where (key>='oauth:cutoff-demand:' and key<'oauth:cutoff-demand;') or (key>='oauth:receipt:' and key<'oauth:receipt;') or (key>='oauth:writer:' and key<'oauth:writer;') or (key>='oauth:retirement:' and key<'oauth:retirement;') or (key>='oauth:user-retirement:' and key<'oauth:user-retirement;') or (key>='oauth:control:' and key<'oauth:control;' and case when json_valid(value) then json_type(value,'$.producer') is not null or coalesce(json_extract(value,'$.phase') not in ('open','retired'),1) else 1 end)) oauth,
    exists(select 1 from directory_state where key='tenant.retire') directory,
    exists(select 1 from revoke_outbox) outbox`).first<{
    oauth: number;
    directory: number;
    outbox: number;
  }>();
  result.successful =
    !!pending &&
    pending.oauth === 0 &&
    pending.directory === 0 &&
    pending.outbox === 0 &&
    next.mask === 15 &&
    result.checkpointed &&
    result.errors.length === 0 &&
    result.children.every((r) => r.complete);
  return result;
}

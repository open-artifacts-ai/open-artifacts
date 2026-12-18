import {
  BUS_MAX_CAPS_HEADER,
  BUS_ROUTES,
  BusNameSchema,
  CODEX_VERDICT_HEADER,
  DeviceCodeRequestSchema,
  type DeviceCodeResponse,
  DeviceTokenRequestSchema,
  type DeviceTokenResponse,
  formatUserCode,
  isMachineToken,
  LIMITS,
  newDeviceSecret,
  newId,
  newMachineLabel,
  newMachineToken,
  newUserCode,
  normalizeUserCode,
  type ProvisionedMachine,
  parseMaxCapsHeader,
  WAITING_PERMISSION_HEADER,
} from "@oa/bus-protocol";
import {
  AUTH,
  AwayRoleActionSchema,
  BUS_MACHINES_PAUSED_HEADER,
  BUS_MACHINES_VERSIONS_HEADER,
  BusLinkProposeSchema,
  BusLinkPutSchema,
  BusReachProposeSchema,
  BusReachPutSchema,
  BusRoleProposalDecideSchema,
  BusRolePutSchema,
  BusRolesClearedAcknowledgeSchema,
  BusRunVersionPutSchema,
  BusUpdatesPausedPutSchema,
  type Member,
  MOBILE_NATIVE_TRIAGE_FLAG,
  R,
  RATE_PREFIX,
  type RatePrefix,
} from "@oa/shared";
import type { Context } from "hono";
import { canConnect } from "../auth/agents.js";
import {
  caller,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { cappedJson, jsonBody } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError, appOrigin, errorJson } from "../http/errors.js";
import { type AppEnv, execCtx, requestCaller } from "../http/middleware.js";
import {
  checkFormCsrf,
  formCsrf,
  messagePage,
  pageResponse,
  sessionUser,
} from "../http/pages.js";
import { logError, logInfo, logWarn } from "../log.js";
import { ownedAgentProfile } from "../page-reads/index.js";
import type { AppType } from "../routes/index.js";
import { ipKey } from "../runtime/routes.js";
import { noteMemberFirst } from "../services/analytics.js";
import { audit, auditText } from "../services/audit.js";
import {
  acknowledgeClearedBusRoles,
  actOnAwayBusRole,
  busHub,
  busOn,
  busPing,
  decideBusRoleProposalById,
  deleteBusLink,
  deleteBusReach,
  deleteBusRole,
  dismissClearedBusRole,
  installNowOnMachine,
  linkReportOf,
  listBusAgents,
  listBusLinks,
  listBusMachines,
  listBusReach,
  listBusRoles,
  listClearedBusRoles,
  lookupBusName,
  MAX_ACTIVE_MACHINES,
  proposeBusLink,
  proposeBusReach,
  putBusLink,
  putBusReach,
  putBusRole,
  restoreClearedBusRole,
  revokeBusMachine,
  roleDecisionResult,
  roleProposalForAsk,
  setBusRunVersion,
  setBusUpdatesPaused,
} from "../services/bus.js";
import { droppedToday } from "../services/follows.js";
import { getSettings } from "../services/members.js";
import { noteReferralStep } from "../services/referral-qualify.js";
import { isSuspended, pausedResponse } from "../services/suspend.js";
import { roleBinding, systemAsksOn } from "../services/system-ask-bindings.js";
import type { FormDecision } from "../services/system-ask-effects.js";
import { answerSystemAsk } from "../services/system-asks.js";
import { getUser, getUserWithEpoch } from "../services/users.js";
import { hmacSign, sha256Hex } from "../util/crypto.js";
import { renderApprove, renderApproved, renderEntry } from "./approve-page.js";
import { busConfigCap, busConfigRefusal } from "./cap.js";
import {
  AUTHZ_AT_HEADER,
  busHubName,
  CONNECT_DO_PATH,
  MACHINE_ID_HEADER,
  MACHINE_LABEL_HEADER,
} from "./hub.js";
import { overLimit } from "./rate-limit.js";
import {
  BUS_SEND_PATH,
  putSendKey,
  revokeSendKey,
  SendAlert,
  SendKeyName,
  SendTarget,
  sendKeyOwner,
} from "./send-only.js";
import { busUpdatesPaused } from "./updates.js";

// The bus's Worker routes (#1291, design "Contracts: Local client to
// instance"). Every /bus route answers 404 while the bus is off (BUS_HUB
// unbound, or HOSTED=1 until #1299). /api/v1/bus/* are the dashboard's.

/** Legacy readers scan these literals. The hosted contract generator keeps them in sync. */
export const RL_KEYS = {
  /** POST /bus/device, per client IP (IPv6 per /64). */
  device: "bus-dev:ip:" satisfies RatePrefix<"busDevice">,
  /** POST /bus/device/token, per client IP. */
  tokenIp: "bus-tok:ip:" satisfies RatePrefix<"busTokenIp">,
  /** POST /bus/device/token, per device code (its hash). */
  tokenCode: "bus-tok:dc:" satisfies RatePrefix<"busTokenCode">,
  /** POST /bus/approve step=decide, per signed-in member. */
  approve: "bus-approve:u:" satisfies RatePrefix<"busApprove">,
  /** POST /bus/approve step=code (typing a code), per member and per IP. */
  code: "bus-code:u:" satisfies RatePrefix<"busCode">,
  codeIp: "bus-code:ip:" satisfies RatePrefix<"busCodeIp">,
  /** PUT and DELETE of roles and links (#1358), per signed-in member. */
  write: RATE_PREFIX.busWrite,
  /** GET /bus/connect, per client IP (IPv6 per /64), before the token lookup (#2359). */
  connect: "bus-conn:ip:" satisfies RatePrefix<"busConnect">,
  /** #3808: before looking up any digest. D1 also caps each key across IPs. */
  send: "bus-send:ip:" satisfies RatePrefix<"busSend">,
} as const;

/** Outstanding (unexpired) device codes per install; a new code past it is 429. */
export const MAX_PENDING_CODES = 100;
/** Outstanding device codes one client IP may hold. */
export const CODES_PER_IP = 5;
/** A poll sooner than the interval (less this slack) answers 429 slow down. */
const POLL_SLACK_MS = 1000;
export const POLL_MIN_MS = LIMITS.devicePollIntervalSec * 1000 - POLL_SLACK_MS;
/** Long-expired codes purged per POST /bus/device. */
const PURGE_BATCH = 50;
/** last_used_at is written at most this often per machine. */
const LAST_USED_MS = 60_000;
const MAX_FORM_BYTES = 8 * 1024;
/** The approve form's CSRF scope (http/pages.ts formCsrf). */
export const APPROVE_SCOPE = "bus-approve";

const NO_STORE = { "cache-control": "no-store" };
/**
 * The approval page, shared with the client (`BUS_ROUTES.approve`): the
 * person types their code there, and no URL ever carries it (RFC 8628 §5.4).
 */
export const APPROVE_PATH = BUS_ROUTES.approve;

const COUNTRY = /^[A-Z]{2}$/;
// Controls, bidi and zero-width characters: they can disguise a name.
// biome-ignore lint/complexity/useRegexLiterals: a literal would trip noControlCharactersInRegex; the string form is deliberate
const UNSAFE = new RegExp(
  "[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\ufeff]",
  "gu",
);

/**
 * Where a device request came from, for the confirm screen: the country
 * (cf.country) and a readable network name (cf.asOrganization, cleaned and
 * capped). Never the IP or an ASN number; null when unknown.
 */
export function originOf(req: Request): {
  country: string | null;
  network: string | null;
} {
  const cf = (req as { cf?: Record<string, unknown> }).cf ?? {};
  const cc = typeof cf.country === "string" ? cf.country.toUpperCase() : "";
  const org =
    typeof cf.asOrganization === "string"
      ? cf.asOrganization.replace(UNSAFE, "").replace(/\s+/g, " ").trim()
      : "";
  return {
    // T1 is Tor and XX unknown: no country there.
    country: COUNTRY.test(cc) && cc !== "T1" && cc !== "XX" ? cc : null,
    // A readable name only: not empty, not just digits or an "AS123" token.
    network:
      org.length > 0 && !/^(as)?\d+$/i.test(org) ? org.slice(0, 64) : null,
  };
}
const notFound = () => new ApiError("not_found", "Not found");

const clientIp = (c: Context<AppEnv>) =>
  ipKey(c.req.header("cf-connecting-ip") ?? "") ?? "unknown";

/**
 * RL_ANON under `key`: null when allowed; a 429 (or, unbound outside dev, a
 * 503: fail closed) otherwise.
 */
async function limited(
  env: Env,
  key: string,
  retryAfterSec = 60,
  binding: RateLimit | undefined = env.RL_ANON,
): Promise<Response | null> {
  const rl = binding;
  if (!rl)
    return env.ENVIRONMENT === "dev"
      ? null
      : errorJson(503, "internal", "Connecting machines is unavailable");
  if ((await rl.limit({ key })).success) return null;
  return errorJson(429, "rate_limited", "Too many requests", undefined, {
    "retry-after": String(retryAfterSec),
  });
}

// ------------------------------------------------------------ device flow

/**
 * Encodes either a single machine label or a batch of remote host labels
 * (`hosts`) into `bus_device_codes.label`. `MachineLabelSchema` forbids `\n`,
 * so a leading `\n` unambiguously marks a batch request with zero schema changes.
 */
function encodeDeviceLabels(body: {
  machine_label?: string;
  hosts?: string[];
}): string {
  if (body.hosts && body.hosts.length > 0) {
    return `\n${body.hosts.map((h) => newMachineLabel(h)).join("\n")}`;
  }
  return newMachineLabel(body.machine_label ?? "machine");
}

function parseDeviceLabels(stored: string): {
  batch: boolean;
  labels: string[];
} {
  if (stored.startsWith("\n")) {
    const labels = stored.slice(1).split("\n").filter(Boolean);
    return {
      batch: true,
      labels: labels.length > 0 ? labels : ["machine"],
    };
  }
  return { batch: false, labels: [stored] };
}

function displayDeviceLabel(stored: string): string {
  return parseDeviceLabels(stored).labels.join(", ");
}

async function checkNotSuspended(env: Env): Promise<Response | null> {
  let suspended: boolean;
  try {
    suspended = await isSuspended(env);
  } catch {
    logWarn("bus_suspend_read_failed");
    return errorJson(
      503,
      "storage_unavailable",
      "Try again in a few seconds",
      undefined,
      { "retry-after": "5" },
    );
  }
  return suspended ? pausedResponse() : null;
}

const PURGE_CODES = `delete from bus_device_codes where id in
  (select id from bus_device_codes indexed by bus_device_codes_expires_idx
    where expires_at < ?1 limit ?2)`;
// Under both caps in the same statement, so concurrent requests can't pass
// together. A subquery counts at most cap + 1 rows.
const INSERT_CODE = `insert into bus_device_codes
  (id, device_code_hash, user_code, label, ip_tag, created_at, expires_at,
    origin_country, origin_network)
  select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?10, ?11
  where (select count(*) from (select 1 from bus_device_codes
      indexed by bus_device_codes_expires_idx where expires_at > ?6 limit ?8)) < ?8
    and (select count(*) from (select 1 from bus_device_codes
      indexed by bus_device_codes_ip_idx where ip_tag = ?5 and expires_at > ?6 limit ?9)) < ?9`;

async function deviceCode(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  if (!busOn(env)) throw notFound();
  const ip = clientIp(c);
  const rl = await limited(env, RL_KEYS.device + ip);
  if (rl) return rl;
  const paused = await checkNotSuspended(env);
  if (paused) return paused;
  const body = await jsonBody(c, DeviceCodeRequestSchema);
  const label = encodeDeviceLabels(body);
  // The IP is never stored: only its HMAC, for the per-IP share of the cap.
  const ipTag = await hmacSign(env.SESSION_SECRET, `bus-device-ip:${ip}`);
  const origin = originOf(c.req.raw);
  const now = Date.now();
  await stmt(env.DB, PURGE_CODES)
    .bind(now - 3_600_000, PURGE_BATCH)
    .run();
  for (let attempt = 0; attempt < 2; attempt++) {
    const secret = newDeviceSecret();
    const userCode = formatUserCode(newUserCode());
    try {
      const r = await stmt(env.DB, INSERT_CODE)
        .bind(
          newId(),
          await sha256Hex(secret),
          userCode,
          label,
          ipTag,
          now,
          now + LIMITS.deviceCodeTtlSec * 1000,
          MAX_PENDING_CODES,
          CODES_PER_IP,
          origin.country,
          origin.network,
        )
        .run();
      if (!r.meta.changes) {
        logInfo("bus_device_code_cap");
        return errorJson(
          429,
          "rate_limited",
          "Too many pending device codes",
          undefined,
          { "retry-after": "60" },
        );
      }
      const res: DeviceCodeResponse = {
        device_code: secret,
        user_code: userCode,
        // RFC 8628 5.4: never the code (#1319 refuses one); the person types
        // it. The configured origin, never the Host header.
        verification_uri: `${appOrigin(env)}${APPROVE_PATH}`,
        expires_in: LIMITS.deviceCodeTtlSec,
        interval: LIMITS.devicePollIntervalSec,
      };
      return c.json(res, 201, NO_STORE);
    } catch (e) {
      // A user-code collision (unique index): one more try with a new code.
      if (attempt === 1 || !/UNIQUE/i.test(String(e))) throw e;
    }
  }
  throw new ApiError("internal", "Could not create a device code");
}

const POLL = `update bus_device_codes set last_poll_at = ?2
  where device_code_hash = ?1 and expires_at > ?2
    and (last_poll_at is null or last_poll_at <= ?3)
  returning id, label, user_id as userId, approved_at as approvedAt, denied_at as deniedAt`;
const LIVE_CODE =
  "select 1 as x from bus_device_codes where device_code_hash = ?1 and expires_at > ?2";
// The machine row only for an approved, unexpired code whose approver is
// still active and under the machine cap; the code row goes in the same
// batch, and only when this poll's insert made the machine (one redeem).
const REDEEM = `insert into bus_machines (id, user_id, label, token_hash, created_at)
  select ?1, d.user_id, d.label, ?2, ?3 from bus_device_codes d
  where d.id = ?4 and d.approved_at is not null and d.denied_at is null
    and d.user_id is not null and d.expires_at > ?3
    and exists (select 1 from users u where u.id = d.user_id and u.status = 'active')
    and (select count(*) from bus_machines m
      where m.user_id = d.user_id and m.revoked_at is null) < ?5`;
// Batch redeem (#3995): first host checks approval + active user + atomic cap
// for the entire batch size (?7); remaining hosts insert only if the first succeeded.
const REDEEM_BATCH_FIRST = `insert into bus_machines (id, user_id, label, token_hash, created_at)
  select ?1, d.user_id, ?2, ?3, ?4 from bus_device_codes d
  where d.id = ?5 and d.approved_at is not null and d.denied_at is null
    and d.user_id is not null and d.expires_at > ?4
    and exists (select 1 from users u where u.id = d.user_id and u.status = 'active')
    and (select count(*) from bus_machines m
      where m.user_id = d.user_id and m.revoked_at is null) + ?7 <= ?6`;
const REDEEM_BATCH_REST = `insert into bus_machines (id, user_id, label, token_hash, created_at)
  select ?1, d.user_id, ?2, ?3, ?4 from bus_device_codes d
  where d.id = ?5 and exists (select 1 from bus_machines where id = ?6)`;
const DROP_REDEEMED = `delete from bus_device_codes
  where id = ?1 and exists (select 1 from bus_machines where id = ?2)`;
const AT_LIMIT = `select (select count(*) from bus_machines m
    where m.user_id = d.user_id and m.revoked_at is null) + ?3 > ?2 as full
  from bus_device_codes d join users u on u.id = d.user_id and u.status = 'active'
  where d.id = ?1`;
const DROP_CODE = "delete from bus_device_codes where id = ?1";

async function deviceToken(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  if (!busOn(env)) throw notFound();
  const rl = await limited(env, RL_KEYS.tokenIp + clientIp(c));
  if (rl) return rl;
  const paused = await checkNotSuspended(env);
  if (paused) return paused;
  const { device_code } = await jsonBody(c, DeviceTokenRequestSchema);
  const hash = await sha256Hex(device_code);
  // Per device code too, so one code can't be polled from many addresses.
  const rlCode = await limited(
    env,
    RL_KEYS.tokenCode + hash.slice(0, 32),
    LIMITS.devicePollIntervalSec,
  );
  if (rlCode) return rlCode;
  const now = Date.now();
  const row = await stmt(env.DB, POLL)
    .bind(hash, now, now - POLL_MIN_MS)
    .first<{
      id: string;
      label: string;
      userId: string | null;
      approvedAt: number | null;
      deniedAt: number | null;
    }>();
  const reply = (r: DeviceTokenResponse) => c.json(r, 200, NO_STORE);
  if (!row) {
    const live = await stmt(env.DB, LIVE_CODE).bind(hash, now).first();
    if (!live) return reply({ status: "expired" });
    return errorJson(429, "rate_limited", "Polling too fast", undefined, {
      "retry-after": String(LIMITS.devicePollIntervalSec),
    });
  }
  if (row.deniedAt !== null) {
    await stmt(env.DB, DROP_CODE).bind(row.id).run();
    return reply({ status: "denied" });
  }
  if (row.approvedAt === null) return reply({ status: "pending" });
  const { batch, labels } = parseDeviceLabels(row.label);
  if (!batch) {
    const token = newMachineToken();
    const machineId = newId();
    const [made] = await env.DB.batch([
      stmt(env.DB, REDEEM).bind(
        machineId,
        await sha256Hex(token),
        now,
        row.id,
        MAX_ACTIVE_MACHINES,
      ),
      // machine.approve: the approval is recorded where the machine comes to
      // exist (its id is the audit target), in the redeem batch and only when
      // that insert made the machine. The approver is the code's user; this
      // poll carries no credential of theirs, so none is recorded. Label only,
      // never the code or token.
      audit(
        env,
        "machine.approve",
        { type: "bus_machine", id: machineId },
        { kind: "user", id: row.userId, cred: null },
        {
          when: { sql: "changes() > 0", args: [] },
          detail: { label: auditText(row.label) },
        },
      ),
      stmt(env.DB, DROP_REDEEMED).bind(row.id, machineId),
    ]);
    if (made?.meta.changes) {
      logInfo("bus_machine_created", { machineId });
      return reply({ status: "approved", machine_token: token });
    }
  } else {
    const minted: ProvisionedMachine[] = [];
    const stmts: D1PreparedStatement[] = [];
    let firstMachineId = "";
    for (let i = 0; i < labels.length; i++) {
      const label = labels[i] ?? "machine";
      const token = newMachineToken();
      const machineId = newId();
      const tokenHash = await sha256Hex(token);
      if (i === 0) {
        firstMachineId = machineId;
        stmts.push(
          stmt(env.DB, REDEEM_BATCH_FIRST).bind(
            machineId,
            label,
            tokenHash,
            now,
            row.id,
            MAX_ACTIVE_MACHINES,
            labels.length,
          ),
        );
      } else {
        stmts.push(
          stmt(env.DB, REDEEM_BATCH_REST).bind(
            machineId,
            label,
            tokenHash,
            now,
            row.id,
            firstMachineId,
          ),
        );
      }
      stmts.push(
        audit(
          env,
          "machine.approve",
          { type: "bus_machine", id: machineId },
          { kind: "user", id: row.userId, cred: null },
          {
            when: { sql: "changes() > 0", args: [] },
            detail: { label: auditText(label) },
          },
        ),
      );
      minted.push({ machine_id: machineId, label, machine_token: token });
    }
    stmts.push(stmt(env.DB, DROP_REDEEMED).bind(row.id, firstMachineId));
    const [made] = await env.DB.batch(stmts);
    if (made?.meta.changes) {
      logInfo("bus_machines_batch_created", { count: minted.length });
      return reply({
        status: "approved",
        machine_token: minted[0]?.machine_token ?? "",
        machines: minted,
      });
    }
  }
  const full = await stmt(env.DB, AT_LIMIT)
    .bind(row.id, MAX_ACTIVE_MACHINES, labels.length)
    .first<{ full: number }>();
  if (full?.full)
    throw new ApiError(
      "conflict",
      "Machine limit reached; revoke a machine, then try again",
    );
  // The approver is gone, or another poll redeemed it: this code is spent.
  await stmt(env.DB, DROP_CODE).bind(row.id).run();
  return reply({ status: "expired" });
}

// ---------------------------------------------------------- approval page
//
// RFC 8628 5.4 (#1291 review): the verification URI never carries the code.
// GET /bus/approve shows one field; the person types the code their terminal
// printed. POST /bus/approve step=code: only a correct, pending, unexpired
// code shows the machine and Approve/Deny; a wrong one reveals nothing. The
// confirm form carries the code with a form token bound to it and to the
// session (step=decide). Code entry is limited per member and per IP.

const PENDING_CODE = `select label, created_at as createdAt,
    origin_country as country, origin_network as network
  from bus_device_codes
  where user_code = ?1 and expires_at > ?2 and approved_at is null and denied_at is null`;
// An undecided code that has run out: its own message (Design), nothing else.
const EXPIRED_CODE = `select 1 as x from bus_device_codes
  where user_code = ?1 and expires_at <= ?2 and approved_at is null and denied_at is null`;
const DECIDE = (column: "approved_at" | "denied_at") => `update bus_device_codes
  set ${column} = ?3, user_id = ?2
  where user_code = ?1 and expires_at > ?3 and approved_at is null and denied_at is null
    and exists (select 1 from users where id = ?2 and status = 'active')
  returning label`;

/** The code entry form's CSRF scope and handle (one form per session). */
const ENTRY_SCOPE = "bus-code";
const ENTRY_HANDLE = "entry";

export const ENTRY_ERRORS = {
  wrong:
    "That code doesn't match a request waiting for you. Check your terminal and type it again.",
  expired:
    "That code has expired. Run the setup on your machine again to get a new one.",
  limited: "Too many tries. Wait a few minutes, then type the code again.",
} as const;

/** The stored (formatted) code, or null when the input can't be one. */
const codeOf = (input: string | undefined): string | null => {
  const raw = input && input.length <= 32 ? normalizeUserCode(input) : null;
  return raw === null ? null : formatUserCode(raw);
};

const gonePage = () =>
  messagePage(
    "This code expired",
    "This code expired or was already used. Run the setup on your machine again to get a new code.",
    404,
  );
const membersOnly = () =>
  messagePage(
    "Only members can connect machines",
    "Ask an admin of this workspace to make you a member, then try again.",
    403,
  );
const tooMany = () =>
  messagePage("Too many requests", "Wait a minute, then try again.", 429);
/** The answer of every bus page while the bus is off (busOn false); the /bus page (#1300) uses it too. */
export const busOff = () =>
  messagePage("Not found", "There is nothing here.", 404);
const pageExpired = () =>
  messagePage(
    "This page expired",
    `Open ${APPROVE_PATH} again and type the code from your terminal.`,
    403,
  );

const loginRedirect = () =>
  new Response(null, {
    status: 302,
    headers: {
      location: `${AUTH.login}?next=${encodeURIComponent(APPROVE_PATH)}`,
      "cache-control": "no-store",
    },
  });
const switchUrl = () =>
  `${AUTH.login}?next=${encodeURIComponent(APPROVE_PATH)}`;

/** A two-letter country as its English name ("DE" -> "Germany"), or null. */
function countryName(cc: string | null): string | null {
  if (!cc) return null;
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(cc) ?? cc;
  } catch {
    return cc;
  }
}

async function entryPage(
  env: Env,
  user: Member,
  status: number,
  typed = "",
  error?: keyof typeof ENTRY_ERRORS,
): Promise<Response> {
  return pageResponse(
    renderEntry({
      instanceHost: env.APP_HOST,
      userEmail: user.email,
      formAction: APPROVE_PATH,
      csrf: await formCsrf(env, ENTRY_SCOPE, user.id, ENTRY_HANDLE),
      switchUrl: switchUrl(),
      typed: typed.slice(0, 32),
      ...(error ? { error: ENTRY_ERRORS[error] } : {}),
    }),
    status,
  );
}

async function showEntry(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  if (!busOn(env)) return busOff();
  const user = sessionUser(c);
  if (!user) return loginRedirect();
  if (!canConnect(user)) return membersOnly();
  return entryPage(env, user, 200);
}

async function postApprove(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  if (!busOn(env)) return busOff();
  // The page's no-referrer policy makes browsers send `Origin: null`: the
  // signed form token and the SameSite=Lax cookie carry CSRF, as consent.
  if (c.req.header("sec-fetch-site") === "cross-site")
    return messagePage(
      "Can't connect this machine",
      "Cross-site request.",
      403,
    );
  const user = sessionUser(c);
  if (!user)
    return messagePage(
      "Logged out",
      `Your session ended. Log in, then open ${APPROVE_PATH} again.`,
      401,
    );
  const len = Number(c.req.header("content-length") ?? Number.NaN);
  if (!(len <= MAX_FORM_BYTES))
    return messagePage("Can't connect this machine", "Invalid form.", 400);
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return messagePage("Can't connect this machine", "Invalid form.", 400);
  }
  const one = (k: string): string | null => {
    const v = form.getAll(k);
    return v.length === 1 ? String(v[0]) : null;
  };
  const step = one("step");
  const csrf = one("csrf");
  if (!canConnect(user)) return membersOnly();
  if (step === "code") {
    if (
      csrf === null ||
      !(await checkFormCsrf(env, ENTRY_SCOPE, user.id, ENTRY_HANDLE, csrf))
    )
      return pageExpired();
    const typed = one("code") ?? "";
    if (
      await overLimit(env, [
        RL_KEYS.code + user.id,
        RL_KEYS.codeIp + clientIp(c),
      ])
    )
      return entryPage(env, user, 429, typed, "limited");
    const code = codeOf(typed);
    const now = Date.now();
    const row =
      code === null
        ? null
        : await stmt(env.DB, PENDING_CODE).bind(code, now).first<{
            label: string;
            createdAt: number;
            country: string | null;
            network: string | null;
          }>();
    if (!row || code === null) {
      const expired =
        code !== null &&
        (await stmt(env.DB, EXPIRED_CODE).bind(code, now).first()) !== null;
      return entryPage(env, user, 200, typed, expired ? "expired" : "wrong");
    }
    const settings = await getSettings(env);
    return pageResponse(
      renderApprove({
        instanceName: settings.name,
        instanceHost: env.APP_HOST,
        label: displayDeviceLabel(row.label),
        userCode: code,
        ageMs: now - row.createdAt,
        country: countryName(row.country),
        network: row.network,
        userEmail: user.email,
        formAction: APPROVE_PATH,
        csrf: await formCsrf(env, APPROVE_SCOPE, user.id, code),
        switchUrl: switchUrl(),
      }),
      200,
    );
  }
  if (step !== "decide")
    return messagePage("Can't connect this machine", "Invalid form.", 400);
  // #1299: approving a machine is new configuration; a plan cap refuses it.
  const capped = busConfigRefusal(user);
  if (capped)
    return messagePage("Can't connect this machine", capped.message, 403);
  const code = codeOf(one("code") ?? undefined);
  if (
    code === null ||
    csrf === null ||
    !(await checkFormCsrf(env, APPROVE_SCOPE, user.id, code, csrf))
  )
    return pageExpired();
  if (await overLimit(env, [RL_KEYS.approve + user.id])) return tooMany();
  const decision = one("decision");
  if (decision !== "approve" && decision !== "deny")
    return messagePage("Can't connect this machine", "Invalid form.", 400);
  const now = Date.now();
  const row = await stmt(
    env.DB,
    DECIDE(decision === "approve" ? "approved_at" : "denied_at"),
  )
    .bind(code, user.id, now)
    .first<{ label: string }>();
  if (!row) return gonePage();
  const shownLabel = displayDeviceLabel(row.label);
  logInfo(decision === "approve" ? "bus_device_approved" : "bus_device_denied");
  if (decision === "deny")
    return messagePage(
      "Machine not connected",
      `"${shownLabel}" was not connected. Nothing was added.`,
      200,
    );
  return pageResponse(
    renderApproved({
      instanceHost: env.APP_HOST,
      label: shownLabel,
      userEmail: user.email,
      busUrl: `${appOrigin(env)}${BUS_ROUTES.page}`,
    }),
    200,
  );
}

// ---------------------------------------------------------------- connect

const MACHINE_BY_HASH = `select id, user_id as userId, label, revoked_at as revokedAt,
    last_used_at as lastUsedAt, desktop_token_id as desktopTokenId from bus_machines where token_hash = ?1`;
const TOUCH_MACHINE = `update bus_machines set last_used_at = ?2
  where id = ?1 and revoked_at is null and (last_used_at is null or last_used_at <= ?3)`;
/**
 * A machine's first connect: last_used_at is what services/bus.ts finds a
 * member's hub by, so a revocation that commits after this request read the
 * row, but before this write, would skip the hub (no connected machine yet)
 * and the hub would then accept. The write is therefore the check: it lands
 * only while the row is unrevoked and the member still passes canConnect's
 * SQL floor (active, a team role, no restriction); 0 rows is 401. A
 * revocation after it finds the hub, and the hub refuses this upgrade
 * (authzAt <= its revokedAt).
 */
const FIRST_TOUCH = `update bus_machines set last_used_at = ?2
  where id = ?1 and revoked_at is null and last_used_at is null
    and exists (select 1 from users u where u.id = bus_machines.user_id
      and u.status = 'active' and u.role in ('owner', 'admin', 'member')
      and u.restricted_manual = 0 and u.restricted_sync = 0)`;
const BEARER = /^\s*Bearer\s+(\S+)\s*$/i;

const unauthorized = () =>
  errorJson(401, "unauthorized", "A valid machine token is required");

let warnedNoConnectIp = false;
/** Logs once per isolate that /bus/connect arrived with no client IP. */
function noConnectIp(): void {
  if (warnedNoConnectIp) return;
  warnedNoConnectIp = true;
  logWarn("bus_connect_no_ip");
}

/**
 * GET /bus/connect: a WebSocket upgrade with `Authorization: Bearer
 * oa_machine_...`. The token must be a live bus_machines row (never a PAT or
 * an OAuth token), its member active and canConnect; anything else is 401.
 * The member's BusHub is picked from the token's row, never from anything
 * the client sends.
 */
async function connect(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  if (!busOn(env) || !env.BUS_HUB) throw notFound();
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
    return errorJson(426, "bad_request", "Expected a WebSocket upgrade");
  // Per IP, before the sha256 and the D1 lookup: any string would cost both.
  // RL_ANON_WRITES (120/min, RL_ANON if unbound) so a few daemons behind one
  // NAT reconnecting with backoff never trip it.
  // Hosted always has cf-connecting-ip (the Cloudflare edge sets it), so
  // hosted behaviour is unchanged. A self-host behind a proxy that doesn't
  // set it has no IP: skip this limit rather than put every machine in one
  // shared bucket. The token's per-machine and per-member limits still apply.
  const ip = ipKey(c.req.header("cf-connecting-ip") ?? "");
  if (ip === null) {
    // Hosted tightens: the edge always sets the client IP, so a request
    // without it is refused rather than left unthrottled.
    if (env.HOSTED === "1")
      return errorJson(400, "bad_request", "Missing client address");
    noConnectIp();
  }
  const rl =
    ip === null
      ? null
      : await limited(
          env,
          RL_KEYS.connect + ip,
          60,
          env.RL_ANON_WRITES ?? env.RL_ANON,
        );
  if (rl) return rl;
  // Hosted suspend (cloud #228): refuse at once from the install's own D1,
  // before the token lookup, as dispatch's paused answer would.
  // A failed marker read answers 503 try again (the daemon retries 503), not
  // a 500: never 101 and never on to the token lookup.
  let suspended: boolean;
  try {
    suspended = await isSuspended(env);
  } catch {
    logWarn("bus_suspend_read_failed");
    return errorJson(
      503,
      "storage_unavailable",
      "Try again in a few seconds",
      undefined,
      { "retry-after": "5" },
    );
  }
  if (suspended) return pausedResponse();
  // Stamped by the route gate before any read (enforcePolicy).
  const authzAt = c.var.authzAt ?? Date.now();
  const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
  if (!isMachineToken(token)) return unauthorized();
  const m = await stmt(env.DB, MACHINE_BY_HASH)
    .bind(await sha256Hex(token))
    .first<{
      id: string;
      userId: string;
      label: string;
      revokedAt: number | null;
      lastUsedAt: number | null;
      desktopTokenId: string | null;
    }>();
  if (!m || m.revokedAt !== null) return unauthorized();
  const user = await getUser(env, m.userId);
  if (!user || !canConnect(user)) return unauthorized();
  const now = Date.now();
  if (m.lastUsedAt === null) {
    const first = await stmt(env.DB, FIRST_TOUCH).bind(m.id, now).run();
    if (first.meta.changes !== 1) return unauthorized();
    // A Desktop daemon starts at sign-in, before any AI app has connected.
    // Its verified app receipt records the connection instead (#5032).
    if (!m.desktopTokenId)
      void noteMemberFirst(
        env,
        m.userId,
        { event: "agent_connected", via: "token" },
        c.executionCtx,
      );
    noteReferralStep(env, m.userId, "connected_agent", c.executionCtx);
  } else if (m.lastUsedAt <= now - LAST_USED_MS)
    c.executionCtx.waitUntil(
      stmt(env.DB, TOUCH_MACHINE)
        .bind(m.id, now, now - LAST_USED_MS)
        .run()
        .then(() => undefined),
    );
  const clientMaxCaps = parseMaxCapsHeader(c.req.header(BUS_MAX_CAPS_HEADER));
  const ns = env.BUS_HUB;
  const hub = ns.get(ns.idFromName(busHubName(user.id)));
  return hub.fetch(
    new Request(`https://bus.internal${CONNECT_DO_PATH}`, {
      headers: {
        Upgrade: "websocket",
        [MACHINE_ID_HEADER]: m.id,
        [MACHINE_LABEL_HEADER]: m.label,
        [AUTHZ_AT_HEADER]: String(authzAt),
        ...(clientMaxCaps !== undefined
          ? { [BUS_MAX_CAPS_HEADER]: String(clientMaxCaps) }
          : {}),
        ...(c.req.header(CODEX_VERDICT_HEADER) === "1"
          ? { [CODEX_VERDICT_HEADER]: "1" }
          : {}),
        ...(c.req.header(WAITING_PERMISSION_HEADER) === "1"
          ? { [WAITING_PERMISSION_HEADER]: "1" }
          : {}),
      },
    }),
  );
}

import { VERSION } from "../version.gen.js";

// ----------------------------------------------------- send-only CI alerts

const SEND_KEY_PATH = "/api/v1/bus/send-keys/:name";

function keyName(c: Context<AppEnv>) {
  const name = SendKeyName.safeParse(c.req.param("name"));
  if (!name.success) throw new ApiError("bad_request", "Invalid key name");
  return name.data;
}

async function issueKey(c: Context<AppEnv>): Promise<Response> {
  if (!busOn(c.env)) throw notFound();
  const user = roleWriter(c);
  busConfigCap(user);
  const epoch = c.var.sessionEpoch;
  if (epoch == null) throw notFound();
  const rl = await limited(c.env, RL_KEYS.write + user.id);
  if (rl) return rl;
  const paused = await checkNotSuspended(c.env);
  if (paused) return paused;
  const name = keyName(c);
  const target = await cappedJson(c, SendTarget, 1024);
  const { agents } = await listBusAgents(c.env, user.id);
  const agent = agents.find(
    (a) =>
      a.namespace === target.namespace &&
      a.name === target.agent &&
      a.state === "live",
  );
  if (!agent)
    throw new ApiError("conflict", "Choose a live agent in your own bus");
  const token = await putSendKey(c.env, user.id, epoch, name, agent);
  return c.json({ token }, 200, NO_STORE);
}

async function removeKey(c: Context<AppEnv>): Promise<Response> {
  if (!busOn(c.env) || !interactiveSession(c)) throw notFound();
  const user = requireUser(c);
  await revokeSendKey(c.env, user.id, keyName(c));
  return c.body(null, 204, NO_STORE);
}

async function sendAlert(c: Context<AppEnv>): Promise<Response> {
  if (!busOn(c.env)) throw notFound();
  const rl = await limited(c.env, RL_KEYS.send + clientIp(c));
  if (rl) return rl;
  const paused = await checkNotSuspended(c.env);
  if (paused) return paused;
  const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
  const key = await sendKeyOwner(c.env, token);
  const denied = () =>
    new ApiError("unauthorized", "A valid send-only key is required");
  if (!key) throw denied();
  if (new URL(c.req.url).search || c.req.header("upgrade"))
    throw new ApiError("bad_request", "Only a message is allowed");
  const { message } = await cappedJson(c, SendAlert, 4096);
  const row = await getUserWithEpoch(c.env, key.userId);
  if (!row || row.sessionEpoch !== key.epoch || !canConnect(row.user))
    throw denied();
  const hub = busHub(c.env, key.userId);
  if (!hub) throw notFound();
  const result = await hub.deliverAlert(key.hash, message);
  if (result === "rate_limited")
    throw new ApiError("rate_limited", "Too many alerts", undefined, {
      "retry-after": "60",
    });
  if (result !== "accepted") throw denied();
  return c.body(null, 202, NO_STORE);
}

// -------------------------------------------------------------- dashboard

export function mountBus(app: AppType): void {
  app.post(BUS_ROUTES.device, deviceCode);
  app.post(BUS_ROUTES.deviceToken, deviceToken);
  app.get(APPROVE_PATH, showEntry);
  app.post(APPROVE_PATH, postApprove);
  app.get(BUS_ROUTES.connect, connect);
  app.post(BUS_SEND_PATH, sendAlert);
  app.put(SEND_KEY_PATH, issueKey);
  app.delete(SEND_KEY_PATH, removeKey);

  app.get(R.busMachines, async (c) => {
    const user = requireUser(c);
    const versions = c.req.header(BUS_MACHINES_VERSIONS_HEADER) === "1";
    const machines = await listBusMachines(c.env, user.id, versions);
    const result = {
      machines,
      ...(versions ? { instanceVersion: VERSION } : {}),
    };
    // #2552: the pause switch's state, for whoever may set it (the owner, in a
    // cookie session), and only when the client asks for it: a dashboard build
    // from before #2552 parses this read with a strict schema, so the field
    // stays out of its answer (or its whole Machines list fails to load).
    if (
      c.req.header(BUS_MACHINES_PAUSED_HEADER) === "1" &&
      interactiveSession(c) &&
      orgCan(user, "bus.updates_paused", { cap: capOfCaller(caller(c)) })
    )
      return c.json({
        ...result,
        updatesPaused: await busUpdatesPaused(c.env),
      });
    return c.json(result);
  });
  // In CAPPED_ALLOWED: cutting off a credential never sits behind a cap.
  app.delete(`${R.busMachines}/:id`, async (c) => {
    const user = requireUser(c);
    const id = c.req.param("id") ?? "";
    if (!(await revokeBusMachine(c.env, user.id, id))) throw notFound();
    return c.body(null, 204);
  });
  // #2552: the owner names the version the instance's machines run. Owner
  // only (the policy gate), in an interactive cookie session: no PAT, OAuth
  // grant or machine token, so no agent can name a version.
  app.put(R.busRunVersion, async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw notFound();
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const body = await jsonBody(c, BusRunVersionPutSchema);
    await setBusRunVersion(
      c.env,
      user.id,
      body.version,
      body.stepBack === true,
    );
    return c.body(null, 204);
  });
  // #2552: the owner pauses or resumes every instance-driven update. Same
  // gate as run-version: owner, interactive cookie session only.
  app.put(R.busUpdatesPaused, async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw notFound();
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const body = await jsonBody(c, BusUpdatesPausedPutSchema);
    await setBusUpdatesPaused(c.env, user.id, body.paused);
    return c.body(null, 204);
  });
  // #2552 "Install now": the machine's own member, in a browser session.
  app.post(`${R.busMachines}/:id/install-now`, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const id = c.req.param("id") ?? "";
    switch (await installNowOnMachine(c.env, user.id, id)) {
      case "machine_unknown":
        throw notFound();
      case "offline":
        throw new ApiError("conflict", "That machine is not connected", {
          reason: "machine_offline",
        });
      default:
        return c.body(null, 204);
    }
  });
  // #1299: the hosted canary's probe. Reads the reserved hub, never the caller's.
  app.get(R.busPing, async (c) => {
    requireUser(c);
    if (!(await busPing(c.env)))
      throw new ApiError(
        "storage_unavailable",
        "Temporarily unavailable. Try again shortly.",
        undefined,
        { "retry-after": "5" },
      );
    return c.json({ ok: true });
  });
  app.get(R.busAgentProfile, async (c) => {
    const user = requireUser(c);
    if (
      !canConnect(user) ||
      !interactiveSession(c) ||
      isEmbedRequest(c.req.raw)
    )
      throw notFound();
    const { session, role } = c.req.query();
    if (!session && !role)
      throw new ApiError("bad_request", "Expected a session or role");
    if (Boolean(session) === Boolean(role)) throw notFound();
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await ownedAgentProfile(
        c.env,
        requestCaller(c),
        role || session || "",
        !!role,
      ),
    );
  });
  app.get(R.busAgents, async (c) => {
    const user = requireUser(c);
    if (!canConnect(user)) throw notFound();
    // #4650: request the same retained away sessions as the @ menu.
    // Existing dashboard clients expect only open sessions on this route.
    const consolidated = c.req.query("consolidated") === "1";
    const away = consolidated || c.req.query("away") === "true";
    if (away) {
      if (!interactiveSession(c)) throw notFound();
      const flags = await runtimeFlags(c.env, user, execCtx(c));
      if (
        !(consolidated
          ? flags["agents.consolidated_view"]
          : flags[MOBILE_NATIVE_TRIAGE_FLAG])
      )
        throw notFound();
    }
    // The caller's own dropped-notice count for today rides along (#1317): one D1 read, no hub call.
    const [view, droppedNotices] = await Promise.all([
      listBusAgents(c.env, user.id, { away }),
      // Best effort: a D1 failure here never fails the Agents list.
      droppedToday(c.env, user.id).catch((e) => {
        logError("bus_dropped_count_failed", e);
        return 0;
      }),
    ]);
    return c.json({ ...view, droppedNotices });
  });

  // #1296 role addresses. The gate allows mcp.connect; a write also takes a
  // person in a browser (never a PAT, an OAuth grant or a machine token). An
  // AI agent can only propose a change (#1372, MCP bus_role_propose), which
  // the member confirms on its link (bus/role-confirm.ts). GET also lists
  // the newest proposals.
  app.get(R.busRoles, async (c) => {
    const user = requireUser(c);
    if (!canConnect(user)) throw notFound();
    const name = c.req.query("reservedName");
    if (name !== undefined) {
      if (!BusNameSchema.safeParse(name).success)
        throw new ApiError("bad_request", "Invalid bus name");
      return c.json({
        reservations: await lookupBusName(c.env, user.id, name),
      });
    }
    return c.json(await listBusRoles(c.env, user.id));
  });
  app.post(R.busRoles, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    await actOnAwayBusRole(
      c.env,
      user.id,
      await jsonBody(c, AwayRoleActionSchema),
    );
    return c.body(null, 204);
  });
  app.put(R.busRoles, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const body = await jsonBody(c, BusRolePutSchema);
    // The bus's own name rules (reserved names) on top of the wire shape.
    if (!BusNameSchema.safeParse(body.name).success)
      throw new ApiError("bad_request", "Invalid role", { field: "name" });
    return c.json({
      role: await putBusRole(
        c.env,
        user.id,
        body.namespace,
        body.name,
        body.agentId,
        body.replace,
      ),
    });
  });
  // #3132: the handover card's answer (For you, Agents > Roles). One click in
  // the member's own browser session; roleWriter refuses every token.
  app.post(`${R.busRoles}/proposals/:id`, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const id = c.req.param("id") ?? "";
    if (!ROLE_ID.test(id))
      throw new ApiError("bad_request", "Invalid id", { field: "id" });
    const body = await jsonBody(c, BusRoleProposalDecideSchema);
    if (await systemAsksOn(c.env, user)) {
      const p = await roleProposalForAsk(c.env, user.id, id);
      if (!p) throw notFound();
      // The old Inbox endpoint reports "used" on a repeat. Only the new
      // answer API replays its receipt. A closed proposal cannot be mutated.
      if (p.status !== "pending")
        return c.json(
          await decideBusRoleProposalById(c.env, user.id, id, body.decision),
        );
      const source = roleBinding(user.id, p, p.createdAt);
      const form: FormDecision = {};
      await answerSystemAsk(
        c,
        source.id,
        { optionId: body.decision },
        { source, form },
      );
      if (!form.role)
        throw new ApiError("conflict", "This was already decided", {
          reason: "used",
        });
      return c.json(roleDecisionResult(form.role));
    }
    return c.json(
      await decideBusRoleProposalById(c.env, user.id, id, body.decision),
    );
  });
  app.delete(`${R.busRoles}/:id`, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const id = c.req.param("id") ?? "";
    // Role ids are bus ids; anything beyond that shape is never one.
    if (!ROLE_ID.test(id))
      throw new ApiError("bad_request", "Invalid id", { field: "id" });
    await deleteBusRole(c.env, user.id, id);
    return c.body(null, 204);
  });

  // #3933: the roles the migration cleared from session names (PR 2's
  // Agents > Roles view). GET lists them with the acknowledge flag; POST
  // restores one; DELETE dismisses one; the acknowledge route dismisses or
  // restores the one-time notice. Same roleWriter gate as role writes.
  app.get(R.busRolesCleared, async (c) => {
    const user = requireUser(c);
    if (!canConnect(user)) throw notFound();
    return c.json(await listClearedBusRoles(c.env, user.id));
  });
  app.post(R.busRolesClearedAcknowledge, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const body = await jsonBody(c, BusRolesClearedAcknowledgeSchema);
    await acknowledgeClearedBusRoles(c.env, user.id, body.acknowledged);
    return c.body(null, 204);
  });
  app.post(`${R.busRolesCleared}/:id`, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const id = c.req.param("id") ?? "";
    if (!ROLE_ID.test(id))
      throw new ApiError("bad_request", "Invalid id", { field: "id" });
    const role = await restoreClearedBusRole(c.env, user.id, id);
    if (role === null) throw notFound();
    return c.json({ role });
  });
  app.delete(`${R.busRolesCleared}/:id`, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const id = c.req.param("id") ?? "";
    if (!ROLE_ID.test(id))
      throw new ApiError("bad_request", "Invalid id", { field: "id" });
    await dismissClearedBusRole(c.env, user.id, id);
    return c.body(null, 204);
  });

  // #1567 project links: the same rules as role writes. An AI agent can
  // never link namespaces (no MCP tool, no frame, no PAT or machine token).
  app.get(R.busLinks, async (c) => {
    const user = requireUser(c);
    if (!canConnect(user)) throw notFound();
    return c.json(await listBusLinks(c.env, user.id));
  });
  // #1567: the CLI's `oa-bus link`. A bus machine token (never a session, a
  // PAT or an OAuth grant) may only record a proposal; the member links
  // nothing until they confirm its one-time URL in a browser.
  app.post(R.busLinkProposals, async (c) => {
    if (!busOn(c.env)) throw notFound();
    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    if (!isMachineToken(token)) return unauthorized();
    const m = await stmt(c.env.DB, MACHINE_BY_HASH)
      .bind(await sha256Hex(token))
      .first<{ id: string; userId: string; revokedAt: number | null }>();
    if (!m || m.revokedAt !== null) return unauthorized();
    const user = await getUser(c.env, m.userId);
    if (!user || !canConnect(user)) return unauthorized();
    // #1299: a plan-capped member's machine may not propose new links.
    busConfigCap(user);
    const body = await jsonBody(c, BusLinkProposeSchema);
    return c.json(await proposeBusLink(c.env, user.id, m.id, body));
  });
  app.put(R.busLinks, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const body = await jsonBody(c, BusLinkPutSchema);
    if (body.a === body.b)
      throw new ApiError("bad_request", "Invalid namespaces", {
        field: "namespaces",
      });
    return c.json({
      link: await putBusLink(c.env, user.id, body.a, body.b),
    });
  });
  app.delete(`${R.busLinks}/:id`, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const id = c.req.param("id") ?? "";
    if (!ROLE_ID.test(id))
      throw new ApiError("bad_request", "Invalid id", { field: "id" });
    await deleteBusLink(c.env, user.id, id);
    return c.body(null, 204);
  });

  // #1346 role reach: the same rules as role and link writes (an interactive
  // member session; an AI agent never grants reach). A grant is the member's
  // own direct add, so it needs no further confirmation. A new grant is new
  // bus configuration, so a plan cap refuses it (#1299); GET and DELETE stay
  // open ("Remove always works", #863).
  app.get(R.busReach, async (c) => {
    const user = requireUser(c);
    if (!canConnect(user)) throw notFound();
    return c.json(await listBusReach(c.env, user.id));
  });
  // #1346: the agent holding a role asks, with its machine's token (never a
  // session, a PAT or an OAuth grant), that the role reach namespaces. It
  // only records a proposal; the member confirms its one-time URL in a
  // browser (bus/reach-confirm.ts). The role is the one the hub finds the
  // agent holding, never one the caller names.
  app.post(R.busReachProposals, async (c) => {
    if (!busOn(c.env)) throw notFound();
    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    if (!isMachineToken(token)) return unauthorized();
    const m = await stmt(c.env.DB, MACHINE_BY_HASH)
      .bind(await sha256Hex(token))
      .first<{ id: string; userId: string; revokedAt: number | null }>();
    if (!m || m.revokedAt !== null) return unauthorized();
    const user = await getUser(c.env, m.userId);
    if (!user || !canConnect(user)) return unauthorized();
    // #1299: a plan-capped member's machine may not propose new reach.
    busConfigCap(user);
    const body = await jsonBody(c, BusReachProposeSchema);
    return c.json(await proposeBusReach(c.env, user.id, m.id, body));
  });
  // #3593: `oa-bus doctor` reads which credentials linked and the proof-less
  // writes that followed, from the member's own hub. A machine token only.
  app.get(R.busLinkReport, async (c) => {
    if (!busOn(c.env)) throw notFound();
    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    if (!isMachineToken(token)) return unauthorized();
    const m = await stmt(c.env.DB, MACHINE_BY_HASH)
      .bind(await sha256Hex(token))
      .first<{ id: string; userId: string; revokedAt: number | null }>();
    if (!m || m.revokedAt !== null) return unauthorized();
    const user = await getUser(c.env, m.userId);
    if (!user || !canConnect(user)) return unauthorized();
    const report = await linkReportOf(c.env, user.id);
    if (!report) throw notFound();
    return c.json(report);
  });
  app.put(R.busReach, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    busConfigCap(user);
    const body = await jsonBody(c, BusReachPutSchema);
    // The bus's own name rules (reserved names) on top of the wire shape.
    if (!BusNameSchema.safeParse(body.role.name).success)
      throw new ApiError("bad_request", "Invalid role", { field: "name" });
    return c.json({
      reach: await putBusReach(
        c.env,
        user.id,
        body.role.namespace,
        body.role.name,
        body.namespace,
      ),
    });
  });
  app.delete(`${R.busReach}/:id`, async (c) => {
    const user = roleWriter(c);
    const rl = await limited(c.env, RL_KEYS.write + user.id);
    if (rl) return rl;
    const id = c.req.param("id") ?? "";
    if (!ROLE_ID.test(id))
      throw new ApiError("bad_request", "Invalid id", { field: "id" });
    await deleteBusReach(c.env, user.id, id);
    return c.body(null, 204);
  });
}

/** A role id in a DELETE path: at most 64 id characters. */
const ROLE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A role write's caller: canConnect, in an interactive cookie session (else 404). */
function roleWriter(c: Context<AppEnv>) {
  const user = requireUser(c);
  if (!canConnect(user) || !interactiveSession(c)) throw notFound();
  return user;
}

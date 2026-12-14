import { isMachineToken } from "@oa/bus-protocol";
import {
  AUTH,
  STREAMS_FLAG,
  StreamKeyPollInputSchema,
  type StreamKeyPollResult,
  StreamKeyRequestInputSchema,
  TokenLabelSchema,
} from "@oa/shared";
import type { Context } from "hono";
import { canConnect } from "../auth/agents.js";
import { orgCan } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { jsonBody } from "../http/body.js";
import { ApiError, appOrigin, errorJson } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import {
  checkFormCsrf,
  formCsrf,
  messagePage,
  newNonce,
  PAGE_CSP,
  pageResponse,
  sessionUser,
} from "../http/pages.js";
import { logInfo } from "../log.js";
import type { AppType } from "../routes/index.js";
import { busOn } from "../services/bus.js";
import { mintStreamKey } from "../services/stream-keys.js";
import { getUser } from "../services/users.js";
import {
  b64urlDecode,
  b64urlEncode,
  hmacSign,
  sha256Hex,
} from "../util/crypto.js";
import { verifyMachineToken } from "./machine-auth.js";
import { type KeyApprovalView, renderKeyApproval } from "./stream-key-page.js";

// #3998 Slice 3b: `oa-bus keys create --scope stream --name <stream>`.
//
// The invariant: a machine token never mints access. It may only open a
// PENDING request (POST ...requests). A person approves it in a browser
// session (the page below, form CSRF, the request's own user); only then does
// the server mint the key, through the same stream_keys service as the
// browser route (cap, audit, epoch). The key is held sealed (AES-GCM under a
// key derived from the instance secret) until the CLI claims it with the
// polling secret, then the ciphertext is erased.

export const STREAM_KEY_APPROVE_PATH = "/bus/stream-keys/approve";
export const STREAM_KEY_CSRF_SCOPE = "bus-stream-key";
/** How long a request waits for the person (and, once approved, for the CLI to claim). */
export const REQUEST_TTL_MS = 10 * 60_000;
export const POLL_INTERVAL_SEC = 3;
const POLL_SLACK_MS = 1500;
const MAX_PENDING_PER_USER = 5;
const KEEP_AFTER_MS = 60 * 60_000;
const SWEEP_BATCH = 50;
const BEARER = /^\s*Bearer\s+(\S+)\s*$/i;
const MAX_FORM_BYTES = 8 * 1024;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const RL_KEYS = {
  create: "bus-skreq:u:",
  createMachine: "bus-skreq:m:",
  approve: "bus-skapprove:u:",
} as const;

const enc = new TextEncoder();

/** 8 characters of an alphabet without 0/1/O/I, formatted `K7M4-9Q2P`. */
function newUserCode(): string {
  let out = "";
  const buf = new Uint8Array(16);
  while (out.length < 8) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (out.length < 8 && b < 256 - (256 % 32)) out += CODE_ALPHABET[b % 32];
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function newPollSecret(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

// ----------------------------------------------------------------- sealing

async function sealKey(env: Env, requestId: string): Promise<CryptoKey> {
  // hmacSign returns base64url of the 32-byte HMAC: decoded, an AES-256 key
  // only the instance secret derives.
  const mac = await hmacSign(
    env.SESSION_SECRET,
    `stream-key-seal:v1:${requestId}`,
  );
  const raw = b64urlDecode(mac);
  if (!raw || raw.length !== 32) throw new Error("seal key derivation");
  return crypto.subtle.importKey("raw", raw.slice(0, 32), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function sealToken(
  env: Env,
  requestId: string,
  keyId: string,
  token: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: enc.encode(`${requestId}:${keyId}`),
    },
    await sealKey(env, requestId),
    enc.encode(token),
  );
  return `${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
}

export async function openToken(
  env: Env,
  requestId: string,
  keyId: string,
  sealed: string,
): Promise<string | null> {
  const [ivB, ctB] = sealed.split(".");
  const iv = ivB ? b64urlDecode(ivB) : null;
  const ct = ctB ? b64urlDecode(ctB) : null;
  if (!iv || !ct) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: enc.encode(`${requestId}:${keyId}`),
      },
      await sealKey(env, requestId),
      ct,
    );
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ helpers

type Row = {
  id: string;
  userId: string;
  machineId: string;
  streamName: string;
  label: string;
  userCode: string;
  outcome: "pending" | "approved" | "denied" | "failed";
  expiresAt: number;
  lastPollAt: number | null;
  keyId: string | null;
  claimedAt: number | null;
};
const COLS = `id, user_id as userId, machine_id as machineId, stream_name as streamName, label,
  user_code as userCode, outcome, expires_at as expiresAt, last_poll_at as lastPollAt,
  key_id as keyId, claimed_at as claimedAt`;

export type EffectiveState =
  | "pending"
  | "approved"
  | "claimed"
  | "denied"
  | "failed"
  | "expired";

export function stateOf(r: Row, now: number): EffectiveState {
  if (r.outcome === "denied") return "denied";
  if (r.outcome === "failed") return "failed";
  if (r.outcome === "approved")
    return r.claimedAt !== null
      ? "claimed"
      : r.expiresAt <= now
        ? "expired"
        : "approved";
  return r.expiresAt <= now ? "expired" : "pending";
}

async function streamsAllowed(
  env: Env,
  user: Parameters<typeof runtimeFlags>[1],
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
): Promise<boolean> {
  if (!env.STREAM_HUB) return false;
  return (await runtimeFlags(env, user, ctx))[STREAMS_FLAG] === true;
}

async function limited(env: Env, keys: string[]): Promise<boolean> {
  const rl = env.RL_ANON as RateLimit | undefined;
  if (!rl) return env.ENVIRONMENT !== "dev";
  for (const key of keys) if (!(await rl.limit({ key })).success) return true;
  return false;
}

/**
 * Drops what no longer matters: an approved key nobody claimed in time is
 * revoked (its sealed copy goes with the row), and old rows are deleted.
 */
export async function sweepRequests(env: Env, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `update stream_keys set revoked_at = ?1 where revoked_at is null and id in (
         select key_id from stream_key_requests
         where outcome = 'approved' and claimed_at is null and key_id is not null and expires_at <= ?1
         limit ?2)`,
    ).bind(now, SWEEP_BATCH),
    env.DB.prepare(
      `update stream_key_requests set sealed_key = null
       where sealed_key is not null and (claimed_at is not null or expires_at <= ?1)`,
    ).bind(now),
    env.DB.prepare(
      `delete from stream_key_requests where id in (
         select id from stream_key_requests where expires_at <= ?1 limit ?2)`,
    ).bind(now - KEEP_AFTER_MS, SWEEP_BATCH),
  ]);
}

/** The request body as text, or null when it is over `max` bytes (counted as it arrives). */
async function readCapped(req: Request, max: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

// ------------------------------------------------------ machine-side routes

async function machineCaller(c: Context<AppEnv>) {
  if (!busOn(c.env)) throw new ApiError("not_found", "Not found");
  const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
  if (!isMachineToken(token))
    return {
      response: errorJson(
        401,
        "unauthorized",
        "A valid machine token is required",
      ),
    };
  const machine = await verifyMachineToken(c.env, token);
  if (!machine)
    return {
      response: errorJson(
        401,
        "unauthorized",
        "A valid machine token is required",
      ),
    };
  const user = await getUser(c.env, machine.userId);
  if (!user || !canConnect(user))
    return {
      response: errorJson(
        401,
        "unauthorized",
        "A valid machine token is required",
      ),
    };
  if (!(await streamsAllowed(c.env, user, execCtx(c))))
    throw new ApiError("not_found", "Not found");
  return { machine, user };
}

const settingsUrl = (env: Env) => `${appOrigin(env)}/settings/connections`;

export function mountStreamKeyRequests(app: AppType): void {
  // Open a pending request. Mints nothing.
  app.post("/api/v1/bus/stream-keys/requests", async (c) => {
    const who = await machineCaller(c);
    if ("response" in who) return who.response;
    const { machine, user } = who;
    const env = c.env;
    if (
      await limited(env, [
        RL_KEYS.create + user.id,
        RL_KEYS.createMachine + machine.id,
      ])
    )
      return errorJson(429, "rate_limited", "Too many requests", undefined, {
        "retry-after": "60",
      });
    if (!orgCan(user, "tokens.create"))
      throw new ApiError("not_found", "Not found");
    const body = await jsonBody(c, StreamKeyRequestInputSchema);
    const labelParsed = TokenLabelSchema.safeParse(
      body.label ?? `${machine.label} · ${body.stream}`,
    );
    const label = labelParsed.success
      ? labelParsed.data
      : `Stream key · ${body.stream}`;
    const now = Date.now();
    await sweepRequests(env, now);
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 22);
    const pollSecret = newPollSecret();
    const pollHash = await sha256Hex(pollSecret);
    let code = "";
    let inserted = false;
    for (let i = 0; i < 4 && !inserted; i++) {
      code = newUserCode();
      try {
        const r = await stmt(
          env.DB,
          `insert into stream_key_requests
             (id, user_id, machine_id, stream_name, label, user_code, poll_hash, outcome, created_at, expires_at)
           select ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9
           where (select count(*) from stream_key_requests
                  where user_id = ?2 and outcome = 'pending' and expires_at > ?8) < ?10
             and exists (select 1 from users where id = ?2 and status = 'active')`,
        )
          .bind(
            id,
            user.id,
            machine.id,
            body.stream,
            label,
            code,
            pollHash,
            now,
            now + REQUEST_TTL_MS,
            MAX_PENDING_PER_USER,
          )
          .run();
        if (!r.meta.changes)
          return errorJson(
            429,
            "rate_limited",
            "Too many pending stream key requests; approve or let them expire first",
            { reason: "pending_limit" },
            { "retry-after": "60" },
          );
        inserted = true;
      } catch (e) {
        if (!/UNIQUE/i.test(String(e))) throw e;
      }
    }
    if (!inserted) return errorJson(503, "internal", "Try again in a moment");
    logInfo("stream_key_request");
    return c.json({
      pollSecret,
      userCode: code,
      approveUrl: `${appOrigin(env)}${STREAM_KEY_APPROVE_PATH}/${id}`,
      expiresAt: new Date(now + REQUEST_TTL_MS).toISOString(),
      intervalSec: POLL_INTERVAL_SEC,
    });
  });

  // Poll with the polling secret. The key is returned once, on the claim.
  app.post("/api/v1/bus/stream-keys/requests/poll", async (c) => {
    const who = await machineCaller(c);
    if ("response" in who) return who.response;
    const { machine, user } = who;
    const env = c.env;
    const { pollSecret } = await jsonBody(c, StreamKeyPollInputSchema);
    const now = Date.now();
    const row = await stmt(
      env.DB,
      `select ${COLS} from stream_key_requests where poll_hash = ?1 and machine_id = ?2 and user_id = ?3`,
    )
      .bind(await sha256Hex(pollSecret), machine.id, user.id)
      .first<Row>();
    if (!row) throw new ApiError("not_found", "Not found");
    if (row.lastPollAt !== null && now - row.lastPollAt < POLL_SLACK_MS)
      return errorJson(
        429,
        "rate_limited",
        "Polling too fast",
        { reason: "slow_down" },
        { "retry-after": String(POLL_INTERVAL_SEC) },
      );
    await stmt(
      env.DB,
      "update stream_key_requests set last_poll_at = ?2 where id = ?1",
    )
      .bind(row.id, now)
      .run();
    const st = stateOf(row, now);
    const done = (r: StreamKeyPollResult) => c.json(r);
    if (st === "pending") return done({ status: "pending" });
    if (st === "denied") return done({ status: "denied" });
    if (st === "claimed") return done({ status: "claimed" });
    if (st === "failed")
      return done({
        status: "failed",
        reason: "You have too many API keys; revoke one and try again",
      });
    if (st === "expired") {
      await sweepRequests(env, now);
      return done({ status: "expired" });
    }
    // approved: claim exactly once.
    const sealed = await stmt(
      env.DB,
      "select sealed_key as s from stream_key_requests where id = ?1 and claimed_at is null",
    )
      .bind(row.id)
      .first<{ s: string | null }>();
    if (!sealed?.s || !row.keyId) return done({ status: "claimed" });
    const claim = await stmt(
      env.DB,
      `update stream_key_requests set claimed_at = ?2, sealed_key = null
       where id = ?1 and claimed_at is null and sealed_key is not null and outcome = 'approved' and expires_at > ?2`,
    )
      .bind(row.id, now)
      .run();
    // A concurrent poll that lost the race, or a window that closed since the
    // read, gets nothing.
    if (!claim.meta.changes) {
      const now2 = await stmt(
        env.DB,
        "select claimed_at as c from stream_key_requests where id = ?1",
      )
        .bind(row.id)
        .first<{ c: number | null }>();
      return done({ status: now2?.c ? "claimed" : "expired" });
    }
    const key = await openToken(env, row.id, row.keyId, sealed.s);
    if (!key) throw new ApiError("internal", "Could not read the key");
    logInfo("stream_key_claimed");
    return done({
      status: "approved",
      key,
      stream: row.streamName,
      keyId: row.keyId,
    });
  });

  // ------------------------------------------------------ the browser page
  const pageCsp = (nonce: string) => `${PAGE_CSP}; script-src 'nonce-${nonce}'`;
  const respond = (view: KeyApprovalView, status = 200) => {
    const r = pageResponse(renderKeyApproval(view), status);
    r.headers.set("content-security-policy", pageCsp(view.nonce));
    return r;
  };
  const off = () => messagePage("Not found", "There is nothing here.", 404);
  const loginTo = (id: string) =>
    new Response(null, {
      status: 302,
      headers: {
        location: `${AUTH.login}?next=${encodeURIComponent(`${STREAM_KEY_APPROVE_PATH}/${id}`)}`,
        "cache-control": "no-store",
      },
    });

  // Everything the page needs, or the response that ends the request.
  async function pageCaller(c: Context<AppEnv>, id: string) {
    if (!busOn(c.env)) return { response: off() };
    const user = sessionUser(c);
    if (!user) return { response: loginTo(id) };
    if (!canConnect(user) || !orgCan(user, "tokens.create"))
      return {
        response: messagePage(
          "Not allowed",
          "Only members can approve stream keys.",
          403,
        ),
      };
    if (!(await streamsAllowed(c.env, user, execCtx(c))))
      return { response: off() };
    const row = await stmt(
      c.env.DB,
      `select ${COLS} from stream_key_requests where id = ?1`,
    )
      .bind(id)
      .first<Row>();
    if (!row) return { response: off() };
    // A request belongs to the person whose machine made it.
    if (row.userId !== user.id)
      return {
        response: messagePage(
          "Wrong account",
          "This request was made for a different account. Log in as the account that ran the command, or run it again from your own machine.",
          403,
        ),
      };
    return { user, row };
  }

  const viewOf = async (
    env: Env,
    user: { id: string; email: string },
    row: Row,
    nonce: string,
  ): Promise<KeyApprovalView> => {
    const now = Date.now();
    const st = stateOf(row, now);
    const base = {
      stream: row.streamName,
      settingsUrl: settingsUrl(env),
      nonce,
    };
    if (st === "pending") {
      const m = await stmt(
        env.DB,
        "select label from bus_machines where id = ?1",
      )
        .bind(row.machineId)
        .first<{ label: string }>();
      return {
        state: "pending",
        machine: m?.label ?? "a machine",
        stream: row.streamName,
        instanceHost: env.APP_HOST,
        userCode: row.userCode,
        label: row.label,
        userEmail: user.email,
        formAction: `${STREAM_KEY_APPROVE_PATH}/${row.id}`,
        csrf: await formCsrf(env, STREAM_KEY_CSRF_SCOPE, user.id, row.id),
        nonce,
      };
    }
    if (st === "approved" || st === "claimed")
      return { state: "approved", ...base };
    if (st === "denied")
      return { state: "denied", userCode: row.userCode, ...base };
    if (st === "failed")
      return {
        state: "failed",
        reason:
          "You have too many API keys. Revoke one in Settings, then run the command again.",
        ...base,
      };
    return { state: "expired", ...base };
  };

  app.get(`${STREAM_KEY_APPROVE_PATH}/:id`, async (c) => {
    const id = c.req.param("id");
    const who = await pageCaller(c, id);
    if ("response" in who) return who.response;
    return respond(await viewOf(c.env, who.user, who.row, newNonce()));
  });

  app.post(`${STREAM_KEY_APPROVE_PATH}/:id`, async (c) => {
    const id = c.req.param("id");
    const env = c.env;
    if (c.req.header("sec-fetch-site") === "cross-site")
      return messagePage("Not allowed", "Cross-site request.", 403);
    const who = await pageCaller(c, id);
    if ("response" in who) return who.response;
    const { user, row } = who;
    // A content-length, when sent, must be plain digits within the cap; a
    // missing one (chunked, HTTP/2) is fine. Either way the body is read with
    // the cap enforced on the bytes actually received.
    const cl = c.req.header("content-length");
    if (
      cl !== undefined &&
      (!/^\d{1,9}$/.test(cl) || Number(cl) > MAX_FORM_BYTES)
    )
      return messagePage("Not saved", "Invalid form.", 400);
    if (
      !(c.req.header("content-type") ?? "")
        .toLowerCase()
        .startsWith("application/x-www-form-urlencoded")
    )
      return messagePage("Not saved", "Invalid form.", 400);
    const text = await readCapped(c.req.raw, MAX_FORM_BYTES);
    if (text === null) return messagePage("Not saved", "Invalid form.", 400);
    const form = new URLSearchParams(text);
    const one = (k: string): string | null => {
      const v = form.getAll(k);
      return v.length === 1 ? String(v[0]) : null;
    };
    const csrf = one("csrf");
    if (
      csrf === null ||
      !(await checkFormCsrf(env, STREAM_KEY_CSRF_SCOPE, user.id, id, csrf))
    )
      return messagePage(
        "This page expired",
        "Nothing changed. Reload the approval page and try again.",
        403,
      );
    const decision = one("decision");
    if (decision !== "approve" && decision !== "deny")
      return messagePage("Not saved", "Invalid form.", 400);
    if (await limited(env, [RL_KEYS.approve + user.id]))
      return messagePage(
        "Too many requests",
        "Wait a minute, then try again.",
        429,
      );
    const now = Date.now();
    const nonce = newNonce();
    if (decision === "deny") {
      await stmt(
        env.DB,
        `update stream_key_requests set outcome = 'denied', decided_at = ?3
         where id = ?1 and user_id = ?2 and outcome = 'pending' and expires_at > ?3`,
      )
        .bind(id, user.id, now)
        .run();
    } else {
      const parsed = TokenLabelSchema.safeParse(one("label") ?? "");
      const label = parsed.success ? parsed.data : row.label;
      try {
        await mintStreamKey(env, {
          userId: user.id,
          label,
          streamName: row.streamName,
          approval: {
            requestId: row.id,
            claimMs: REQUEST_TTL_MS,
            seal: (token, keyId) => sealToken(env, row.id, keyId, token),
          },
        });
        logInfo("stream_key_approved");
      } catch (e) {
        if (e instanceof ApiError && e.code === "bad_request") {
          // The 50-token cap: the request ends without a key.
          await stmt(
            env.DB,
            `update stream_key_requests set outcome = 'failed', decided_at = ?3
             where id = ?1 and user_id = ?2 and outcome = 'pending'`,
          )
            .bind(id, user.id, now)
            .run();
        } else if (!(e instanceof ApiError && e.code === "conflict")) throw e;
      }
    }
    const fresh = await stmt(
      env.DB,
      `select ${COLS} from stream_key_requests where id = ?1 and user_id = ?2`,
    )
      .bind(id, user.id)
      .first<Row>();
    if (!fresh) return off();
    return respond(await viewOf(env, user, fresh, nonce));
  });
}

import {
  AGENT_ACTIONS_FLAG,
  AgentProfileSourceSchema,
  AI_MEMBER_CREDITS_FLAG,
  ANON_ID_HEADER,
  DataNameSchema,
  DataQuerySchema,
  DOC_STATE_HEADERS,
  dataDocTooLargeMessage,
  dataLimits,
  dataResetLimit,
  dataResetTooLargeMessage,
  HOSTED_AI_FLAG,
  isId,
  LivePresentationActionSchema,
  METHOD_CAPABILITY,
  newId,
  PRESENCE_COOKIE,
  PRESENCE_ID_RE,
  type RateKey,
  RUNTIME_PARAMS,
  type RuntimeMethod,
  SLIDES_LIVE_PRESENT_FLAG,
  StorageKeyNameSchema,
  VIEWER_PRESENCE_FLAG,
  type Visibility,
  workerPlanOf,
} from "@oa/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { canConnect } from "../auth/agents.js";
import {
  accessCtx,
  accessLevel,
  authorize,
  type Caller,
  caller,
  dataWriteRefusal,
  interactiveSession,
  planOfMember,
  planRefusal,
} from "../auth/authz.js";
import {
  can,
  canSuggestAsCommenter,
  capsOf,
  dataWriteCreates,
  isGuestRole,
  namedEvents,
  type PolicyAction,
} from "../auth/policy.js";
import { requireFreeData } from "../billing/caps.js";
import { recordDataCreator } from "../billing/creators.js";
import { planNow } from "../billing/features.js";
import { billingOn, refuseViewOnly } from "../billing/plan.js";
import {
  DOC_FLAG_USER_HEADER,
  DOC_MAX_BYTES,
  DOC_NAME_HEADER,
  DOC_NAMED_HEADER,
  DOC_ROLE_HEADER,
  DOC_SILENT_PRESENCE_HEADER,
  DOC_VERSION_HEADER,
  DOC_VIEWER_HEADER,
  type DocRole,
} from "../docs/room.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { cappedJson, readCapped } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { type AppEnv, execCtx, requestCaller } from "../http/middleware.js";
import {
  agentProfile,
  applyLivePresentationAction,
  readDocState,
} from "../page-reads/index.js";
import type { AppType } from "../routes/index.js";
import { publicName } from "../services/agent-display.js";
import { hidesAgents } from "../services/artifacts.js";
import { docsUnavailable } from "../services/doc-format.js";
import { docsAvailable } from "../services/docs-available.js";
import { isOutsideUser } from "../services/mention-guards.js";
import { type AnonId, resolveAnonId } from "./anon-id.js";
import {
  ACTOR_HEADER,
  AUTHZ_AT_HEADER,
  EVENTS_AGENT_HEADER,
  EVENTS_COMMENTS_HEADER,
  EVENTS_CREDIT_HEADER,
  EVENTS_NAMED_HEADER,
  EVENTS_VERSION_HEADER,
  publicActor,
  runtimeCall,
  runtimeStub,
} from "./do.js";
import {
  EVENTS_LIVE_PRESENT_HEADER,
  EVENTS_LIVE_PRESENT_USER_HEADER,
} from "./live-presentation.js";
import {
  EVENTS_PING_HEADER,
  VIEWER_PRESENCE_HEADER,
  viewerPresenceHeader,
} from "./viewer-presence.js";
import { agentTouch, restViewerAgent } from "./viewer-presence-agent.js";
import { viewerPresenceKey } from "./viewer-presence-key.js";

// Literals so Hono infers params; must equal R.data* / R.storage* in @oa/shared.
const ART = "/api/v1/artifacts/:id";
const DATA = `${ART}/data`;
const COL = `${ART}/data/:col`;
const QUERY = `${COL}/query`;
const DOC = `${COL}/:doc`;
const SUBSCRIBE = `${ART}/data-subscribe`;
const EVENTS = `${ART}/events`;
const PRESENTATION = `${ART}/presentation`;
const MAX_PRESENTATION_BODY = 4 * 1024;
const PROFILE = `${ART}/agent-profile`;
const DOC_SOCKET = `${ART}/doc`;
const DOC_STATE = `${ART}/doc/state`;
const COUNT = `${ART}/data-count/:col`;
const ANON_ID = `${ART}/anon-id`;
const STORAGE = `${ART}/storage`;
const KEY = `${STORAGE}/:key`;

/**
 * Raw write bodies (doc, patch, {value}) are measured as sent, whitespace
 * included: the DO checks the raw bytes against the instance's data-doc limit
 * without re-serializing (which would cost CPU). So the cap here is the limit
 * itself: over it, 413 with the plan message from Content-Length, before the
 * body is read.
 */
const readDocBody = (c: C): Promise<Uint8Array> => {
  const { plan, docBytes } = dataLimits(c.env);
  return readCapped(c, docBytes, dataDocTooLargeMessage(plan, docBytes));
};
const MAX_QUERY_BODY = 64 * 1024;
/** CF-Connecting-IP: IPv4 or IPv6 text form. */
const IP_RE = /^[0-9A-Fa-f:.]{2,45}$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

type C = Context<AppEnv>;
/** `authzAt`: when the access check ran (ms), for the presence check on sockets. */
type Gate = {
  artifactId: string;
  actor: string;
  anon: AnonId | null;
  authzAt: number;
  /** The writer is a guest (by role): what they write is marked outsider content. */
  outsider?: boolean;
  /** A signed-in writer at editor level or above: counted as a creator (billing/creators.ts). */
  creator?: string;
};

/** After a successful data write: the writer counts as this month's creator (hosted). */
const countCreator = (c: C, g: Gate) => {
  if (!g.creator) return;
  const p = recordDataCreator(c.env, g.creator, Date.now());
  const ctx = execCtx(c);
  if (ctx) ctx.waitUntil(p);
  else return p;
};

/**
 * When this request's authorization began: stamped by the policy gate before
 * the session read, so a revocation written after any access read has
 * revokedAt >= authzAt and a socket it raced is refused (presence).
 */
function authzAtOf(c: C): number {
  const t = c.get("authzAt");
  // No fallback: a later stamp could miss a revocation that raced the read.
  if (t === undefined) throw new Error("authzAt not stamped (enforcePolicy)");
  return t;
}

export { capsOf };

function name(v: string | undefined, what: string): string {
  const r = DataNameSchema.safeParse(v);
  if (!r.success) throw new ApiError("bad_request", `Invalid ${what}`);
  return r.data;
}

/**
 * Rate-limit identity for an anonymous IP: IPv4 as is; IPv6 as its /64
 * ("2001:db8:1:2::/64"), since one host can rotate through a whole /64.
 * Null when `ip` is not an address.
 */
export function ipKey(ip: string): string | null {
  if (IPV4_RE.test(ip))
    return ip.split(".").every((o) => Number(o) <= 255) ? ip : null;
  if (!IP_RE.test(ip) || !ip.includes(":")) return null;
  let s = ip.toLowerCase();
  // Embedded IPv4 tail (::ffff:1.2.3.4) → two hex groups.
  const v4 = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const o = (v4[2] as string).split(".").map(Number);
    if (o.some((n) => n > 255)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = o;
    s = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array(missing).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return `${groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}

/**
 * The anonymous socket actor key (R.events and data subscribe, for the DO's
 * per-actor caps and RL_ANON): IPv4 as is; IPv6 as its /56
 * ("2001:db8:1:200::/56"), since one subscriber typically holds a /56 of
 * /64s, so a per-actor socket cap can't be multiplied by 256.
 */
export function anonIpKey(ip: string): string | null {
  const k = ipKey(ip);
  if (!k?.endsWith("::/64")) return k;
  const g = k.slice(0, -5).split(":");
  const g3 = Number.parseInt(g[3] ?? "0", 16) & 0xff00;
  return `${g.slice(0, 3).join(":")}:${g3.toString(16)}::/56`;
}

/**
 * Applies RL_ANON to `key`. Fails closed (503) when the binding is missing
 * outside ENVIRONMENT=dev (the test pool and local dev have none).
 */
async function anonLimit(
  c: C,
  key: string,
  what: string,
  rl: RateLimit | undefined = c.env.RL_ANON,
): Promise<void> {
  if (!rl) {
    if (c.env.ENVIRONMENT === "dev") return;
    throw new HTTPException(503, { message: "rate limiter unavailable" });
  }
  if (!(await rl.limit({ key })).success)
    throw new ApiError(
      "rate_limited",
      `Too many ${what}; try again in a minute`,
    );
}

/**
 * Access (404 for no access, never 403), then the declared capability
 * (403 capability_denied: access is already proven), then the caller's actor:
 * - storage: signed-in only (401), actor "u:{id}" (the storage owner).
 * - data writes: signed-in "u:{id}"; anonymous only with dataWriters
 *   "viewers", after the install-wide ceiling RL_ANON_WRITES "ip:{key}" (RL_ANON if unbound; 429; 503 if neither outside dev),
 *   as "ip:{key}|{short}" (ipKey: IPv4, or the IPv6 /64). A write refused by
 *   dataWriters "editors" is 403 data_editors_only, signed in or not (#681).
 * - subscribe: signed-in "u:{id}"; anonymous "ip:{key}" after RL_ANON
 *   "sub:ip:{key}" (anonIpKey: IPv4, or the IPv6 /56).
 * - data reads: anyone with view access (actor unused).
 * - anonId: anonymous writes, and "anonId" (GET anon-id, after RL_ANON
 *   "anonid:ip:{key}" when it mints; a valid current token skips the limit),
 *   on an artifact with dataWriters "viewers" only: the
 *   ANON_ID_HEADER token is verified, or a new one minted (returned by
 *   `withAnon`). `short` is per artifact; a write stores updatedBy
 *   "anon:{short}", and the DO still rate limits by "ip:{key}". Reads never
 *   touch it; signed-in callers and other artifacts never get one.
 */
/** gate() kinds as policy actions (1:1). Signed-in callers never get an anonId. */
const GATE_ACTION = {
  read: "data.read",
  write: "data.write",
  storage: "storage",
  subscribe: "subscribe",
  anonId: "anonId",
} as const satisfies Record<string, PolicyAction>;

async function gate(
  c: C,
  method: RuntimeMethod,
  kind: "read" | "write" | "storage" | "subscribe" | "anonId",
): Promise<Gate> {
  const artifactId = c.req.param("id") ?? "";
  if (!isId(artifactId)) throw new ApiError("not_found", "Not found");
  // Embed mode (X-OA-Embed: 1) is downgrade-only: the call runs anonymously
  // whatever cookie or token came with it (#295 does this app-wide).
  const who: Caller =
    c.req.header("x-oa-embed") === "1" ? { kind: "anonymous" } : caller(c);
  const authzAt = authzAtOf(c);
  const r = await accessLevel(c.env, who, artifactId);
  if (!r) throw new ApiError("not_found", "Not found");
  const a = r.artifact;
  // Hosted billing: an anonymous write reads the instance's plan here (a
  // signed-in caller carries it from their user load).
  const plan =
    who.kind !== "user" && kind === "write" ? await planNow(c.env) : null;
  // Each gate kind is one policy action; checked after the anonymous 401s
  // below so their messages keep their order.
  const ctx = accessCtx(who, r, plan);
  const allowed = () => can(r.level, GATE_ACTION[kind], ctx);
  /**
   * A refused write: plan_required / plan_read_only when only the plan lock
   * stopped it, data_editors_only when "editors" caused it, else 404.
   */
  const refused = () =>
    planRefusal(who, r.level, GATE_ACTION[kind], ctx, plan) ??
    (kind === "write" ? dataWriteRefusal(r.level, ctx, a) : null) ??
    new ApiError("not_found", "Not found");
  const cap = METHOD_CAPABILITY[method];
  if (!capsOf(a.capabilities)[cap])
    throw new ApiError(
      "capability_denied",
      `This artifact did not declare the "${cap}" capability`,
    );
  // Runtime storage writes are paused for everyone under the unpaid-Solo
  // view-only lock (storage reads stay).
  if (method === "storage.set" || method === "storage.delete")
    refuseViewOnly(who.kind === "user" ? planOfMember(who.user) : plan);
  if (who.kind === "user") {
    // Signed-in callers asking for an anonId get the route's own 401 below.
    if (kind !== "anonId" && !allowed()) throw refused();
    return {
      artifactId,
      actor: `u:${who.user.id}`,
      // A guest (by role) marks what they write as outsider content.
      outsider: isGuestRole(who.user.role),
      anon: null,
      authzAt,
      // CREATOR: a data write at editor level or above (a viewer's is free).
      ...(kind === "write" && dataWriteCreates(r.level)
        ? { creator: who.user.id }
        : {}),
    };
  }
  if (kind === "read") return { artifactId, actor: "", anon: null, authzAt };
  if (kind === "storage")
    throw new ApiError("unauthorized", "Log in to save changes");
  if (kind === "anonId" && ctx.dataWriters !== "viewers")
    throw new ApiError("unauthorized", "No anonymous id here");
  if (!allowed()) throw refused();
  const anonId = async (): Promise<AnonId> => {
    const r = await resolveAnonId(
      c.env,
      artifactId,
      c.req.header(ANON_ID_HEADER),
      true,
    );
    if (!r) throw new Error("anonId not minted");
    return r;
  };
  const ip = c.req.header("cf-connecting-ip") ?? "";
  const key = kind === "subscribe" ? anonIpKey(ip) : ipKey(ip);
  if (!key)
    throw new ApiError("rate_limited", "Anonymous access is unavailable");
  if (kind === "subscribe") {
    await anonLimit(
      c,
      `sub:ip:${key}` satisfies RateKey<"subscribe">,
      "subscriptions",
    );
    return { artifactId, actor: `ip:${key}`, anon: null, authzAt };
  }
  if (kind === "anonId") {
    // A valid, current token only reads back this artifact's short id (an
    // HMAC check), so reloads never spend the per-IP budget. Minting a new id
    // (none, forged, v1 or expired) stays limited.
    const held = await resolveAnonId(
      c.env,
      artifactId,
      c.req.header(ANON_ID_HEADER),
      false,
    );
    if (held) return { artifactId, actor: "", anon: held, authzAt };
    await anonLimit(
      c,
      `anonid:ip:${key}` satisfies RateKey<"anonId">,
      "requests",
    );
    return { artifactId, actor: "", anon: await anonId(), authzAt };
  }
  // Two limits, and a write must pass both (#687). The normal budget is per
  // (artifact, IP) at ANON_WRITES_PER_MIN (default 30), counted in the
  // artifact's DO (countWrite), so one page's visitors never starve another's.
  // The abuse bound here is install-wide per IP (IPv4, or the IPv6 /64): the
  // RL_ANON_WRITES binding, 4x the default budget (120/min), shared by every
  // artifact. Unbound (an install whose wrangler config predates it), RL_ANON's
  // 30/min stands in, as before.
  const rlWrites = c.env.RL_ANON_WRITES ?? c.env.RL_ANON;
  await anonLimit(
    c,
    `ip:${key}` satisfies RateKey<"dataWrite">,
    "writes",
    rlWrites,
  );
  const anon = await anonId();
  return { artifactId, actor: `ip:${key}|${anon.short}`, anon, authzAt };
}

/** `res` carrying a newly minted anonId token, if the gate minted one. */
function withAnon(g: Gate, res: Response): Response {
  if (!g.anon?.issued) return res;
  const out = new Response(res.body, res);
  out.headers.set(ANON_ID_HEADER, g.anon.issued);
  out.headers.set("cache-control", "no-store");
  return out;
}

const enc = new TextEncoder();
const toBuffer = (b: Uint8Array): ArrayBuffer =>
  b.byteOffset === 0 && b.buffer.byteLength === b.byteLength
    ? (b.buffer as ArrayBuffer)
    : (b.slice().buffer as ArrayBuffer);
/** The raw request body, capped while streaming; never decoded or parsed here. */
const rawBody = async (c: C): Promise<ArrayBuffer> =>
  toBuffer(await readDocBody(c));
function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}
const jsonText = (text: string) =>
  new Response(text, {
    headers: { "content-type": "application/json; charset=UTF-8" },
  });

const stub = (c: C, g: Gate) => runtimeStub(c.env, g.artifactId);

/** Hosted billing's free-tier data caps (billing/caps.ts), before a write. */
const freeDataCap = (
  c: C,
  g: Gate,
  col: string | undefined,
  id: string | undefined,
  adds: boolean,
  lowTrust = !g.creator,
) =>
  requireFreeData(
    c.env,
    () => runtimeCall(() => stub(c, g).capUsage(col, id)),
    adds,
    lowTrust,
  );

const dataTouch = async (c: C, g: Gate, write: boolean) =>
  agentTouch(c.env, g.artifactId, await restViewerAgent(c), write);

function encodeDocNameHeader(user: { name: string | null }): string {
  const safe = Array.from(publicName(user) ?? "Someone")
    .slice(0, 80)
    .join("");
  try {
    return encodeURIComponent(safe);
  } catch {
    return "Someone";
  }
}

export function mountRuntime(app: AppType): void {
  // viewer.anonId() for an anonymous viewer: their per-artifact public id.
  app.get(ANON_ID, async (c) => {
    const g = await gate(c, "viewer.anonId", "anonId");
    if (!g.anon) throw new ApiError("unauthorized", "No anonymous id here");
    return withAnon(g, c.json({ anonId: g.anon.short }));
  });

  app.get(COL, async (c) => {
    const g = await gate(c, "db.list", "read");
    const p = RUNTIME_PARAMS["db.list"].safeParse({
      collection: c.req.param("col"),
      cursor: c.req.query("cursor"),
      limit: intParam(c.req.query("limit")),
    });
    if (!p.success) throw new ApiError("bad_request", "Invalid list request");
    const { collection, cursor, limit: n } = p.data;
    const touch = await dataTouch(c, g, false);
    return c.json(
      await runtimeCall(() => stub(c, g).list(collection, cursor, n, touch)),
    );
  });

  // Same gate as the list route (db.list: access, "db" capability, anonymous
  // reads on public artifacts); one indexed COUNT(*) in the DO.
  app.get(COUNT, async (c) => {
    const g = await gate(c, "db.list", "read");
    const col = name(c.req.param("col"), "collection");
    const touch = await dataTouch(c, g, false);
    return c.json(await runtimeCall(() => stub(c, g).count(col, touch)));
  });

  // A read, but POST: the query is a JSON body.
  app.post(QUERY, async (c) => {
    const g = await gate(c, "db.query", "read");
    const col = name(c.req.param("col"), "collection");
    const q = await cappedJson(c, DataQuerySchema, MAX_QUERY_BODY);
    const touch = await dataTouch(c, g, false);
    return c.json(await runtimeCall(() => stub(c, g).query(col, q, touch)));
  });

  app.get(DOC, async (c) => {
    const g = await gate(c, "db.get", "read");
    const col = name(c.req.param("col"), "collection");
    const id = name(c.req.param("doc"), "document id");
    const touch = await dataTouch(c, g, false);
    const d = await runtimeCall(() => stub(c, g).get(col, id, touch));
    if (!d) throw new ApiError("not_found", "Not found");
    return c.json(d);
  });

  app.put(DOC, async (c) => {
    const g = await gate(c, "db.set", "write");
    const col = name(c.req.param("col"), "collection");
    const id = name(c.req.param("doc"), "document id");
    await freeDataCap(c, g, col, id, true);
    const body = await readDocBody(c);
    const touch = await dataTouch(c, g, true);
    const { updatedAt } = await runtimeCall(() =>
      stub(c, g).setRaw(col, id, toBuffer(body), g.actor, g.outsider, touch),
    );
    await countCreator(c, g);
    // The DataDoc, with the (DO-validated) body bytes spliced in unparsed.
    const [head, tail] = JSON.stringify({
      id,
      data: null,
      updatedAt,
      updatedBy: publicActor(g.actor),
    }).split('"data":null');
    return withAnon(
      g,
      new Response(
        concat(enc.encode(`${head}"data":`), body, enc.encode(tail ?? "")),
        { headers: { "content-type": "application/json; charset=UTF-8" } },
      ),
    );
  });

  app.patch(DOC, async (c) => {
    const g = await gate(c, "db.update", "write");
    const col = name(c.req.param("col"), "collection");
    const id = name(c.req.param("doc"), "document id");
    await freeDataCap(c, g, col, id, true);
    const body = await rawBody(c);
    const touch = await dataTouch(c, g, true);
    const out = await runtimeCall(() =>
      stub(c, g).updateRaw(col, id, body, g.actor, g.outsider, touch),
    );
    await countCreator(c, g);
    return withAnon(g, jsonText(out));
  });

  app.delete(DOC, async (c) => {
    const g = await gate(c, "db.delete", "write");
    const col = name(c.req.param("col"), "collection");
    const id = name(c.req.param("doc"), "document id");
    await freeDataCap(c, g, col, id, false);
    const touch = await dataTouch(c, g, true);
    await runtimeCall(() => stub(c, g).delete(col, id, g.actor, touch));
    await countCreator(c, g);
    return withAnon(g, c.body(null, 204));
  });

  // Owner-only atomic replace of all data docs (R.dataReset). The body is capped
  // here and forwarded unparsed: the DO parses, validates and replaces in one
  // transaction, so a multi-MB snapshot costs the Worker no JSON CPU.
  app.put(DATA, async (c) => {
    const artifactId = c.req.param("id") ?? "";
    if (!isId(artifactId)) throw new ApiError("not_found", "Not found");
    const who = caller(c);
    const { artifact: a } = await authorize(
      c.env,
      who,
      artifactId,
      "data.reset",
    );
    if (who.kind !== "user") throw new ApiError("not_found", "Not found");
    if (!capsOf(a.capabilities).db)
      throw new ApiError(
        "capability_denied",
        'This artifact did not declare the "db" capability',
      );
    const plan = workerPlanOf(c.env);
    const body = await readCapped(
      c,
      dataResetLimit(plan),
      dataResetTooLargeMessage(plan),
    );
    const g: Gate = {
      artifactId,
      actor: `u:${who.user.id}`,
      anon: null,
      authzAt: authzAtOf(c),
      // data.reset is owner or manager: always a creator (CREATOR).
      creator: who.user.id,
    };
    await freeDataCap(c, g, undefined, undefined, false);
    const out = await runtimeCall(() =>
      stub(c, g).replaceRaw(toBuffer(body), g.actor),
    );
    await countCreator(c, g);
    return c.json(out);
  });

  // WebSocket feed of DataChange frames, served by the artifact's DO.
  app.get(SUBSCRIBE, async (c) => {
    // Browsers always send Origin on WebSocket handshakes: refuse other sites.
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== appOrigin(c.env))
      throw new ApiError("csrf", "Cross-site request");
    const g = await gate(c, "db.subscribe", "subscribe");
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
      return c.text("Expected WebSocket upgrade", 426);
    const col = name(c.req.query("collection"), "collection");
    const url = `https://runtime.invalid/subscribe?collection=${encodeURIComponent(col)}`;
    return stub(c, g).fetch(url, {
      headers: {
        Upgrade: "websocket",
        [ACTOR_HEADER]: g.actor,
        [AUTHZ_AT_HEADER]: String(g.authzAt),
      },
    });
  });

  // The route policy checks viewer_presence and page access first. Only the
  // signed-in dashboard may follow a reference to a server-verified agent.
  app.get(PROFILE, async (c) => {
    const who = requestCaller(c);
    if (!interactiveSession(c) || isEmbedRequest(c.req.raw) || hidesAgents(who))
      throw new ApiError("not_found", "Not found");
    const { detail, ...ref } = c.req.query();
    const source = AgentProfileSourceSchema.safeParse(ref);
    if (!source.success)
      throw new ApiError("bad_request", "Expected an agent reference");
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await agentProfile(
        c.env,
        who,
        c.req.param("id"),
        source.data,
        detail === "1",
      ),
    );
  });

  // WebSocket feed of ArtifactEvent frames (live versions), served by the
  // artifact's DO. Read access only: no capability, works for every artifact.
  app.get(EVENTS, async (c) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== appOrigin(c.env))
      throw new ApiError("csrf", "Cross-site request");
    const artifactId = c.req.param("id") ?? "";
    if (!isId(artifactId)) throw new ApiError("not_found", "Not found");
    // Embed mode is downgrade-only (caller() also honours ?embed=1).
    const who: Caller =
      c.req.header("x-oa-embed") === "1" ? { kind: "anonymous" } : caller(c);
    const authzAt = authzAtOf(c);
    const r = await accessLevel(c.env, who, artifactId);
    if (!r) throw new ApiError("not_found", "Not found");
    let actor: string;
    let named = false;
    if (who.kind === "user") {
      actor = `u:${who.user.id}`;
      // Publisher names: team members, and anyone whose access is more than
      // a public link (owner, editor, or a viewer share/team access on a
      // non-public artifact). Guests reading a public link get `{ kind }`.
      named = namedEvents(
        who.user,
        r.level,
        r.artifact.visibility as Visibility,
      );
    } else {
      const key = anonIpKey(c.req.header("cf-connecting-ip") ?? "");
      if (!key)
        throw new ApiError("rate_limited", "Anonymous access is unavailable");
      await anonLimit(
        c,
        `ev:ip:${key}` satisfies RateKey<"events">,
        "connections",
      );
      actor = `ip:${key}`;
    }
    const canReadComments =
      r.artifact.comments === 1 &&
      can(r.level, "comments.read", accessCtx(who, r));
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
      return c.text("Expected WebSocket upgrade", 426);
    // Build the internal identity only after access and socket gates. Embed
    // mode is anonymous but must never contribute to or receive the roster.
    const presence: Record<string, string> = {};
    let newPresenceId: string | undefined;
    const flags = !isEmbedRequest(c.req.raw)
      ? await runtimeFlags(c.env, flagUserOf(who), execCtx(c), {
          allowStale:
            !capsOf(r.artifact.capabilities).agent && r.artifact.slides !== 1,
        })
      : undefined;
    if (
      flags?.[HOSTED_AI_FLAG] &&
      flags[AI_MEMBER_CREDITS_FLAG] &&
      billingOn(c.env) &&
      canReadComments &&
      !r.sealed &&
      who.kind === "user" &&
      interactiveSession(c) &&
      canConnect(who.user) &&
      !isOutsideUser(c.env, who.user)
    )
      presence[EVENTS_CREDIT_HEADER] = "1";
    if (
      flags?.[AGENT_ACTIONS_FLAG] &&
      who.kind === "user" &&
      interactiveSession(c) &&
      !isOutsideUser(c.env, who.user) &&
      !r.sealed &&
      capsOf(r.artifact.capabilities).agent &&
      can(r.level, "publish", accessCtx(who, r))
    )
      presence[EVENTS_AGENT_HEADER] = "1";
    if (
      flags?.[SLIDES_LIVE_PRESENT_FLAG] &&
      r.artifact.slides === 1 &&
      r.artifact.doc !== 1
    ) {
      presence[EVENTS_LIVE_PRESENT_HEADER] = "1";
      const fu = flagUserOf(who);
      presence[EVENTS_LIVE_PRESENT_USER_HEADER] = JSON.stringify({
        id: fu.id,
        role: fu.role,
        emailDomain: fu.email.split("@")[1]?.toLowerCase() ?? "",
      });
    }
    if (flags?.[VIEWER_PRESENCE_FLAG] && c.var.impersonation === null) {
      let identity = actor;
      if (who.kind !== "user") {
        const pid = getCookie(c, PRESENCE_COOKIE);
        if (pid && PRESENCE_ID_RE.test(pid)) identity = `p:${pid}`;
        else {
          newPresenceId = newId();
          identity = `p:${newPresenceId}`;
        }
      }
      presence[VIEWER_PRESENCE_HEADER] = viewerPresenceHeader({
        key: await viewerPresenceKey(c.env, artifactId, identity),
        kind: who.kind === "user" ? "person" : "anon",
        name: who.kind === "user" ? publicName(who.user) : null,
        guest: hidesAgents(who),
      });
      if (c.req.query("ping") === "1") presence[EVENTS_PING_HEADER] = "1";
    }
    const upgrade = await runtimeStub(c.env, artifactId).fetch(
      "https://runtime.invalid/events",
      {
        headers: {
          Upgrade: "websocket",
          [ACTOR_HEADER]: actor,
          [AUTHZ_AT_HEADER]: String(authzAt),
          [EVENTS_VERSION_HEADER]: String(r.artifact.currentVersion),
          [EVENTS_NAMED_HEADER]: named ? "1" : "0",
          [EVENTS_COMMENTS_HEADER]: canReadComments ? "1" : "0",
          ...presence,
        },
      },
    );
    // Keep an anonymous browser's seat across tabs and reloads. The cookie
    // stays on the app origin, is session-only and grants no access.
    if (!newPresenceId || !upgrade.webSocket) return upgrade;
    const headers = new Headers(upgrade.headers);
    const secure = appOrigin(c.env).startsWith("https:") ? "; Secure" : "";
    headers.append(
      "Set-Cookie",
      `${PRESENCE_COOKIE}=${newPresenceId}; Path=/api/v1/artifacts/; HttpOnly; SameSite=Strict${secure}`,
    );
    return new Response(null, {
      status: 101,
      headers,
      webSocket: upgrade.webSocket,
    });
  });

  // #5256: real-time Live Presentation control behind Quonfig
  // `slides.live_present` (owner/editor only; viewers, guests, and anonymous rejected).
  app.post(PRESENTATION, async (c) => {
    const artifactId = c.req.param("id") ?? "";
    if (!isId(artifactId)) throw new ApiError("not_found", "Not found");
    const who: Caller =
      c.req.header("x-oa-embed") === "1" ? { kind: "anonymous" } : caller(c);
    const presentation = await applyLivePresentationAction(
      c.env,
      who,
      artifactId,
      () => cappedJson(c, LivePresentationActionSchema, MAX_PRESENTATION_BODY),
      execCtx(c),
    );
    return c.json({ presentation });
  });

  // The collaborative doc's room socket (#1100), served by the DocRoom DO.
  // Same checks as EVENTS (Origin, embed downgrade, access 404, RL_ANON for
  // anonymous callers), then: docs must be available, the artifact a doc.
  // The role is the server's: "edit" for who may publish, else "read". Every
  // header the DO trusts is set here and replaces anything the client sent
  // (the upgrade is rebuilt from scratch, never forwarded).
  //
  // Authorization: accessLevel() resolves the caller's level on this artifact
  // (owner, share, team or public visibility); the socket exists only if that
  // is non-null (else 404). The role is "edit" only for a signed-in caller
  // whose level passes can(level, "publish"); everyone else (viewers, guests
  // with view access, anonymous) reads. The actor is synthesized here from
  // the verified caller: "u:{userId}" (a PAT or agent token acts as its user)
  // or "ip:{key}"; the client never supplies one. Every principal gets the
  // same authzAt stamped by enforcePolicy, and the room refuses any socket
  // authorized before the doc's last access change, for all actors.
  app.get(DOC_SOCKET, async (c) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== appOrigin(c.env))
      throw new ApiError("csrf", "Cross-site request");
    const artifactId = c.req.param("id") ?? "";
    if (!isId(artifactId)) throw new ApiError("not_found", "Not found");
    const who: Caller =
      c.req.header("x-oa-embed") === "1" ? { kind: "anonymous" } : caller(c);
    const authzAt = authzAtOf(c);
    const r = await accessLevel(c.env, who, artifactId);
    if (!r) throw new ApiError("not_found", "Not found");
    if (!r.artifact.doc)
      throw new ApiError(
        "bad_request",
        'This artifact is not a doc. Use GET /api/v1/artifacts/:id/events for live versions, or create a doc with format "doc".',
      );
    const docFlags = await runtimeFlags(c.env, flagUserOf(who), execCtx(c), {
      allowStale: false,
    });
    if (!docsAvailable(c.env, docFlags)) throw docsUnavailable();
    const rooms = c.env.DOC_ROOM;
    if (!rooms)
      throw new HTTPException(503, { message: "doc rooms unavailable" });
    let actor: string;
    if (who.kind === "user") actor = `u:${who.user.id}`;
    else {
      const key = anonIpKey(c.req.header("cf-connecting-ip") ?? "");
      if (!key)
        throw new ApiError("rate_limited", "Anonymous access is unavailable");
      await anonLimit(
        c,
        `doc:ip:${key}` satisfies RateKey<"doc">,
        "connections",
      );
      actor = `ip:${key}`;
    }
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
      return c.text("Expected WebSocket upgrade", 426);
    const ctx = accessCtx(who, r, null);
    const isImpersonated = c.var.impersonation !== null;
    let role: DocRole = "read";
    if (!isImpersonated && who.kind === "user") {
      if (can(r.level, "publish", ctx)) {
        role = "edit";
      } else if (
        r.artifact.comments === 1 &&
        canSuggestAsCommenter(
          who.user,
          ctx,
          can(r.level, "comments.write", ctx),
        )
      ) {
        role = "suggest";
      }
    }
    return rooms
      .get(rooms.idFromName(artifactId))
      .fetch(
        `https://runtime.invalid/doc${c.req.query("acks") === "1" ? "?acks=1" : ""}`,
        {
          headers: {
            Upgrade: "websocket",
            [ACTOR_HEADER]: actor,
            [AUTHZ_AT_HEADER]: String(authzAt),
            [DOC_ROLE_HEADER]: role,
            [DOC_NAMED_HEADER]:
              !hidesAgents(who) &&
              who.kind === "user" &&
              namedEvents(
                who.user,
                r.level,
                r.artifact.visibility as Visibility,
              )
                ? "1"
                : "0",
            ...(who.kind === "user" && !isImpersonated
              ? {
                  [DOC_NAME_HEADER]: encodeDocNameHeader(who.user),
                  [DOC_VIEWER_HEADER]: who.user.id,
                }
              : {}),
            ...(isImpersonated ? { [DOC_SILENT_PRESENCE_HEADER]: "1" } : {}),
            [DOC_VERSION_HEADER]: String(r.artifact.currentVersion),
            ...(role !== "read" && who.kind === "user" && !isImpersonated
              ? { [DOC_FLAG_USER_HEADER]: JSON.stringify(flagUserOf(who)) }
              : {}),
          },
        },
      );
  });

  // The doc's live Yjs state over REST (#4270), served by the DocRoom DO: for
  // a client that keeps its own replica (the desktop app's folder sync) and
  // reads without holding the room socket. A new transport, never new access:
  // the same checks as the socket above (access 404, a doc, docs available),
  // for signed-in callers only, and only while desktop.local_sync is on (the
  // policy gate answers 401 and 404 before this runs). Read-only: writes go
  // through the socket, where the room checks every update.
  app.get(DOC_STATE, async (c) => {
    const artifactId = c.req.param("id") ?? "";
    if (!isId(artifactId)) throw new ApiError("not_found", "Not found");
    const res = await readDocState(
      c.env,
      requestCaller(c),
      artifactId,
      c.req.query("sv"),
    );
    return new Response(res.update as Uint8Array<ArrayBuffer>, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        [DOC_STATE_HEADERS.version]: String(res.version),
        [DOC_STATE_HEADERS.bytes]: String(res.bytes),
        [DOC_STATE_HEADERS.cap]: String(DOC_MAX_BYTES),
      },
    });
  });

  app.get(STORAGE, async (c) => {
    const g = await gate(c, "storage.list", "storage");
    const p = RUNTIME_PARAMS["storage.list"].safeParse({
      cursor: c.req.query("cursor"),
      limit: intParam(c.req.query("limit")),
    });
    if (!p.success) throw new ApiError("bad_request", "Invalid list request");
    const { cursor, limit: n } = p.data;
    return c.json(
      await runtimeCall(() => stub(c, g).storageList(g.actor, cursor, n)),
    );
  });

  app.get(KEY, async (c) => {
    const g = await gate(c, "storage.get", "storage");
    const key = storageKeyOf(c);
    const e = await runtimeCall(() => stub(c, g).storageEntry(g.actor, key));
    if (!e) throw new ApiError("not_found", "Not found");
    return c.json(e);
  });

  app.put(KEY, async (c) => {
    const g = await gate(c, "storage.set", "storage");
    const key = storageKeyOf(c);
    // Storage needs a signed-in user, and a Solo install has only its owner: never the 80% bound.
    await freeDataCap(c, g, undefined, undefined, false, false);
    const body = await rawBody(c);
    return jsonText(
      await runtimeCall(() => stub(c, g).storageSetRaw(g.actor, key, body)),
    );
  });

  app.delete(KEY, async (c) => {
    const g = await gate(c, "storage.delete", "storage");
    const key = storageKeyOf(c);
    await freeDataCap(c, g, undefined, undefined, false, false);
    await runtimeCall(() => stub(c, g).storageDelete(g.actor, key));
    return c.body(null, 204);
  });
}

/** Query-string integer: undefined when absent, NaN (fails the schema) when malformed. */
const intParam = (v: string | undefined): number | undefined =>
  v === undefined ? undefined : /^\d{1,4}$/.test(v) ? Number(v) : Number.NaN;

function storageKeyOf(c: C): string {
  const r = StorageKeyNameSchema.safeParse(c.req.param("key"));
  if (!r.success) throw new ApiError("bad_request", "Invalid key");
  return r.data;
}

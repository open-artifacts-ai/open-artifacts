import {
  isId,
  R,
  type RateKey,
  STREAM_ACTION_RE,
  STREAM_LIST_MAX,
  STREAM_MAX_ALLOWLIST_ACTIONS,
  StreamActionBodySchema,
  type StreamListItem,
  StreamNameSchema,
} from "@oa/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  accessCtx,
  authorize,
  caller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { evalCan } from "../auth/dafny-policy/runtime.js";
import { capsOf } from "../auth/policy.js";
import { getDb } from "../db/client.js";
import { streamKeys } from "../db/schema.js";
import { cappedJson } from "../http/body.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import type { AppType } from "../routes/index.js";
import { AUTHZ_AT_HEADER } from "../runtime/do.js";
import { anonIpKey } from "../runtime/routes.js";
import { streamsOn } from "./flag.js";
import {
  STREAM_ACTIONS_HEADER,
  STREAM_ACTOR_HEADER,
  STREAM_NAME_HEADER,
  STREAM_ROLE_HEADER,
  streamHubStub,
} from "./hub.js";

const ART_STREAM = "/api/v1/artifacts/:id/streams/:name";
const ART_STREAM_ACTION = "/api/v1/artifacts/:id/streams/:name/action";
const STREAM_PRODUCER = "/api/v1/streams/:name/producer";
const STREAM_HEALTH = "/api/v1/streams/:name/health";

const MAX_ACTION_BODY = 4 * 1024;
const MAX_ACTIONS_QUERY_LEN = 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly reject ASCII control chars in query param before setting header
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function parseStreamName(raw: string): string {
  const parsed = StreamNameSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError("bad_request", "Invalid stream name");
  }
  return parsed.data;
}

function parseActionsQuery(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw.length > MAX_ACTIONS_QUERY_LEN || CONTROL_CHAR_RE.test(raw)) {
    throw new ApiError("bad_request", "Invalid actions parameter");
  }
  const parts = raw.split(",");
  if (parts.length > STREAM_MAX_ALLOWLIST_ACTIONS) {
    throw new ApiError(
      "bad_request",
      `Too many actions (max ${STREAM_MAX_ALLOWLIST_ACTIONS})`,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const trimmed = part.trim();
    if (!STREAM_ACTION_RE.test(trimmed)) {
      throw new ApiError(
        "bad_request",
        `Invalid stream action ID "${trimmed}"`,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function checkWsOrigin(c: Context<AppEnv>): void {
  const origin = c.req.header("Origin");
  if (origin !== undefined && origin !== appOrigin(c.env)) {
    throw new ApiError("csrf", "Cross-site request");
  }
}

async function anonStreamLimit(c: Context<AppEnv>, key: string): Promise<void> {
  const rl = c.env.RL_ANON;
  if (!rl) {
    if (c.env.ENVIRONMENT === "dev") return;
    throw new HTTPException(503, { message: "rate limiter unavailable" });
  }
  if (!(await rl.limit({ key })).success) {
    throw new ApiError(
      "rate_limited",
      "Too many connections; try again in a minute",
    );
  }
}

function forwardWs(req: Request, headers: Record<string, string>): Request {
  const h = new Headers();
  const upgrade = req.headers.get("Upgrade");
  if (upgrade) h.set("Upgrade", upgrade);
  const connection = req.headers.get("Connection");
  if (connection) h.set("Connection", connection);
  const secKey = req.headers.get("Sec-WebSocket-Key");
  if (secKey) h.set("Sec-WebSocket-Key", secKey);
  const secVer = req.headers.get("Sec-WebSocket-Version");
  if (secVer) h.set("Sec-WebSocket-Version", secVer);
  for (const [k, v] of Object.entries(headers)) h.set(k, v);
  return new Request("https://stream-hub.internal/ws", {
    method: "GET",
    headers: h,
  });
}

export function mountStreams(app: AppType): void {
  // Viewer WebSocket: inherits artifact view auth + declared capabilities.streams.
  app.get(ART_STREAM, async (c) => {
    const rawWho = caller(c);
    // Embedded frames drop user identity, matching data-subscribe.
    const who =
      c.req.query("embed") === "1" ? ({ kind: "anonymous" } as const) : rawWho;
    if (!(await streamsOn(c.env, who, execCtx(c)))) {
      throw new ApiError("not_found", "Not found");
    }
    checkWsOrigin(c);
    const id = c.req.param("id");
    if (!isId(id)) throw new ApiError("not_found", "Not found");
    const name = parseStreamName(c.req.param("name"));
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      throw new ApiError("bad_request", "Expected WebSocket upgrade");
    }
    const authzAt = c.get("authzAt") ?? Date.now();
    const { artifact } = await authorize(c.env, who, id, "view");
    const caps = capsOf(artifact.capabilities);
    if (!caps.streams?.includes(name)) {
      throw new ApiError(
        "capability_denied",
        `Artifact does not declare stream capability "${name}"`,
      );
    }
    const stub = streamHubStub(c.env, artifact.ownerId, name);
    if (!stub) throw new ApiError("not_found", "Not found");
    let actor: string;
    if (who.kind === "user") {
      actor = `u:${who.user.id}`;
    } else {
      const key = anonIpKey(c.req.header("CF-Connecting-IP") ?? "");
      if (!key) {
        throw new ApiError("rate_limited", "Anonymous access is unavailable");
      }
      await anonStreamLimit(c, `stream:ip:${key}` satisfies RateKey<"stream">);
      actor = `ip:${key}`;
    }
    return stub.fetch(
      forwardWs(c.req.raw, {
        [STREAM_ROLE_HEADER]: "viewer",
        [STREAM_NAME_HEADER]: name,
        [STREAM_ACTOR_HEADER]: actor,
        [AUTHZ_AT_HEADER]: String(authzAt),
      }),
    );
  });

  // Bidirectional allowlisted callback: strictly editors/owners only (403 for viewer & anon).
  app.post(ART_STREAM_ACTION, async (c) => {
    const who = caller(c);
    if (!(await streamsOn(c.env, who, execCtx(c)))) {
      throw new ApiError("not_found", "Not found");
    }
    const id = c.req.param("id");
    if (!isId(id)) throw new ApiError("not_found", "Not found");
    const name = parseStreamName(c.req.param("name"));
    const access = await authorize(c.env, who, id, "view");
    const { artifact, level } = access;

    // Leo's bidir_v1 decision: restricted to artifact owners/editors, NEVER anonymous or read-only viewers.
    if (
      who.kind !== "user" ||
      who.cap ||
      !evalCan(level, "publish", accessCtx(who, access))
    ) {
      throw new ApiError("forbidden", "Stream actions require editor access");
    }

    const caps = capsOf(artifact.capabilities);
    if (!caps.streams?.includes(name)) {
      throw new ApiError(
        "capability_denied",
        `Artifact does not declare stream capability "${name}"`,
      );
    }

    const body = await cappedJson(c, StreamActionBodySchema, MAX_ACTION_BODY);

    const stub = streamHubStub(c.env, artifact.ownerId, name);
    if (!stub) throw new ApiError("not_found", "Not found");

    const res = await stub.dispatchAction(body.action, `u:${who.user.id}`);
    if (!res.ok) {
      if (res.code === "invalid_action") {
        throw new ApiError("bad_request", "Invalid stream action ID");
      }
      if (res.code === "action_not_allowed") {
        throw new ApiError(
          "forbidden",
          `Action "${body.action}" is not in the stream allowlist`,
        );
      }
      throw new ApiError("conflict", "Stream producer is not connected");
    }
    return c.json({ ok: true as const });
  });

  // Producer WebSocket: authenticated user pushes frames to their own named stream.
  app.get(STREAM_PRODUCER, async (c) => {
    const who = caller(c);
    if (!(await streamsOn(c.env, who, execCtx(c)))) {
      throw new ApiError("not_found", "Not found");
    }
    const user = requireUser(c);
    checkWsOrigin(c);
    if (who.kind === "user" && who.cap) {
      throw new ApiError("forbidden", "Capped accounts cannot produce streams");
    }
    const name = parseStreamName(c.req.param("name"));
    const actions = parseActionsQuery(c.req.query("actions"));
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      throw new ApiError("bad_request", "Expected WebSocket upgrade");
    }
    const authzAt = c.get("authzAt") ?? Date.now();
    const stub = streamHubStub(c.env, user.id, name);
    if (!stub) throw new ApiError("not_found", "Not found");
    return stub.fetch(
      forwardWs(c.req.raw, {
        [STREAM_ROLE_HEADER]: "producer",
        [STREAM_NAME_HEADER]: name,
        [STREAM_ACTOR_HEADER]: `u:${user.id}`,
        [AUTHZ_AT_HEADER]: String(authzAt),
        ...(actions?.length
          ? { [STREAM_ACTIONS_HEADER]: actions.join(",") }
          : {}),
      }),
    );
  });

  // Stream health: owner inspects producer liveness, frame counters, and active viewers.
  app.get(STREAM_HEALTH, async (c) => {
    const who = caller(c);
    if (!(await streamsOn(c.env, who, execCtx(c)))) {
      throw new ApiError("not_found", "Not found");
    }
    const user = requireUser(c);
    const name = parseStreamName(c.req.param("name"));
    const stub = streamHubStub(c.env, user.id, name);
    if (!stub) throw new ApiError("not_found", "Not found");
    const health = await stub.health(name);
    return c.json(health);
  });

  // Settings list (#3998 S3a): the streams the caller holds a live key for,
  // each with its hub health. One grouped query, then one DO call per stream
  // in parallel (bounded by STREAM_LIST_MAX). Browser session only.
  app.get(R.streams, async (c) => {
    const who = caller(c);
    if (!(await streamsOn(c.env, who, execCtx(c)))) {
      throw new ApiError("not_found", "Not found");
    }
    const user = requireUser(c);
    if (c.var.tokenId || !interactiveSession(c)) {
      throw new ApiError("forbidden", "Browser session required");
    }
    const rows = await getDb(c.env)
      .select({
        name: streamKeys.streamName,
        keys: sql<number>`count(*)`,
      })
      .from(streamKeys)
      .where(and(eq(streamKeys.userId, user.id), isNull(streamKeys.revokedAt)))
      .groupBy(streamKeys.streamName)
      .orderBy(streamKeys.streamName)
      .limit(STREAM_LIST_MAX);
    const out: StreamListItem[] = await Promise.all(
      rows.map(async (r) => {
        let health = null;
        try {
          health =
            (await streamHubStub(c.env, user.id, r.name)?.health(r.name)) ??
            null;
        } catch {
          health = null;
        }
        return { name: r.name, keys: Number(r.keys), health };
      }),
    );
    return c.json(out);
  });
}

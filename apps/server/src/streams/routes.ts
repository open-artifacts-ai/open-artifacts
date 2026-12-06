import { isId, StreamActionBodySchema, StreamNameSchema } from "@oa/shared";
import { accessCtx, authorize, caller, requireUser } from "../auth/authz.js";
import { can, capsOf } from "../auth/policy.js";
import { cappedJson } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx } from "../http/middleware.js";
import type { AppType } from "../routes/index.js";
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

function parseStreamName(raw: string): string {
  const parsed = StreamNameSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError("bad_request", "Invalid stream name");
  }
  return parsed.data;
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
    const id = c.req.param("id");
    if (!isId(id)) throw new ApiError("not_found", "Not found");
    const name = parseStreamName(c.req.param("name"));
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      throw new ApiError("bad_request", "Expected WebSocket upgrade");
    }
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
    const actor =
      who.kind === "user"
        ? `u:${who.user.id}`
        : `ip:${c.req.header("CF-Connecting-IP") ?? "unknown"}`;
    return stub.fetch(
      forwardWs(c.req.raw, {
        [STREAM_ROLE_HEADER]: "viewer",
        [STREAM_NAME_HEADER]: name,
        [STREAM_ACTOR_HEADER]: actor,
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
      !can(level, "publish", accessCtx(who, access))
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
    const user = requireUser(c);
    const who = caller(c);
    if (!(await streamsOn(c.env, who, execCtx(c)))) {
      throw new ApiError("not_found", "Not found");
    }
    if (who.kind === "user" && who.cap) {
      throw new ApiError("forbidden", "Capped accounts cannot produce streams");
    }
    const name = parseStreamName(c.req.param("name"));
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      throw new ApiError("bad_request", "Expected WebSocket upgrade");
    }
    const stub = streamHubStub(c.env, user.id, name);
    if (!stub) throw new ApiError("not_found", "Not found");
    const actionsParam = c.req.query("actions");
    return stub.fetch(
      forwardWs(c.req.raw, {
        [STREAM_ROLE_HEADER]: "producer",
        [STREAM_NAME_HEADER]: name,
        [STREAM_ACTOR_HEADER]: `u:${user.id}`,
        ...(actionsParam ? { [STREAM_ACTIONS_HEADER]: actionsParam } : {}),
      }),
    );
  });

  // Stream health: owner inspects producer liveness, frame counters, and active viewers.
  app.get(STREAM_HEALTH, async (c) => {
    const user = requireUser(c);
    const who = caller(c);
    if (!(await streamsOn(c.env, who, execCtx(c)))) {
      throw new ApiError("not_found", "Not found");
    }
    const name = parseStreamName(c.req.param("name"));
    const stub = streamHubStub(c.env, user.id, name);
    if (!stub) throw new ApiError("not_found", "Not found");
    const health = await stub.health(name);
    return c.json(health);
  });
}

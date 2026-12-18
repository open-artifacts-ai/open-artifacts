import { z } from "zod";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import {
  normalizeAgentClientKind,
  noteMemberFirst,
} from "../services/analytics.js";
import type { ToolEnv } from "./server.js";

const appAttempt = z
  .object({
    client: z.enum([
      "vscode",
      "cursor",
      "opencode",
      "windsurf",
      "claude-code",
      "codex",
      "antigravity",
      "claude-desktop",
    ]),
    attempt: z.string().uuid(),
  })
  .strict();
export const desktopQuery = z
  .object({ start: appAttempt.optional(), prove: appAttempt.optional() })
  .strict()
  .refine(({ start, prove }) => !(start && prove));

export async function desktopConnections(
  env: Env,
  token: string,
  user: string,
  origin: string,
  { start, prove }: z.infer<typeof desktopQuery>,
) {
  const now = Date.now();
  if (start) {
    await stmt(
      env.DB,
      `INSERT INTO desktop_connections
 (token_id,user_id,origin,client,attempt,state,updated_at) VALUES (?,?,?,?,?,'added',?)
 ON CONFLICT(token_id,client) DO UPDATE SET origin=excluded.origin,attempt=excluded.attempt,
 state='added',request_id=NULL,updated_at=excluded.updated_at,
 proof_started=NULL,proof_artifact=NULL,proof_session=NULL,proof_delivered=NULL`,
    )
      .bind(token, user, origin, start.client, start.attempt, now)
      .run();
  }
  if (prove) {
    await stmt(
      env.DB,
      `UPDATE desktop_connections SET proof_started=?,proof_artifact=NULL,
     proof_session=NULL,proof_delivered=NULL
     WHERE token_id=? AND user_id=? AND origin=? AND client=? AND attempt=?`,
    )
      .bind(now, token, user, origin, prove.client, prove.attempt)
      .run();
  }
  const rows = await stmt(
    env.DB,
    `SELECT client,attempt,state,updated_at,proof_started,proof_artifact,proof_delivered FROM desktop_connections
 WHERE token_id=? AND user_id=? AND origin=?`,
  )
    .bind(token, user, origin)
    .all<{
      client: string;
      attempt: string;
      state: string;
      updated_at: number;
      proof_started: number | null;
      proof_artifact: string | null;
      proof_delivered: number | null;
    }>();
  return {
    origin,
    connections: rows.results.map(
      ({
        updated_at,
        state,
        proof_started,
        proof_artifact,
        proof_delivered,
        ...row
      }) => ({
        ...(proof_started &&
        (proof_delivered || now - proof_started < 30 * 60_000)
          ? {
              proof: {
                ...(proof_artifact ? { artifactId: proof_artifact } : {}),
                delivered: !!proof_delivered,
              },
            }
          : {}),
        ...row,
        state:
          state === "checking" && now - updated_at > 10000 ? "timeout" : state,
      }),
    ),
  };
}

function setup(req: Request) {
  if (req.method !== "POST" || !req.url.includes("oa_setup=")) return;
  const url = new URL(req.url);
  const attempt = url.searchParams.get("oa_setup");
  if (
    url.pathname === "/mcp" &&
    attempt &&
    z.string().uuid().safeParse(attempt).success
  )
    return { origin: url.origin, attempt };
}

// Rejections happen before dispatch. They can invalidate a pending or past
// receipt but can never create one or disclose the associated user.
export async function rejectedSetup(env: Env, req: Request) {
  const key = setup(req);
  if (!key) return;
  await stmt(
    env.DB,
    "UPDATE desktop_connections SET state='auth',request_id=NULL,updated_at=? WHERE origin=? AND attempt=?",
  )
    .bind(Date.now(), key.origin, key.attempt)
    .run();
}

const initialize = z.object({
  method: z.literal("initialize"),
  id: z.union([z.number(), z.string()]),
  params: z.object({ clientInfo: z.object({ name: z.string() }) }),
});
const reply = z.object({
  id: z.union([z.number(), z.string()]),
  result: z.object({ serverInfo: z.object({ name: z.string() }) }),
});
async function begin(env: Env, req: Request, user: string) {
  const key = setup(req);
  if (!key) return;
  const parsed = initialize.safeParse(await req.clone().json());
  if (!parsed.success) return;
  const name = parsed.data.params.clientInfo.name;
  const client = normalizeAgentClientKind(name).replace("_", "-");
  const requestId = crypto.randomUUID();
  const result = await stmt(
    env.DB,
    `UPDATE desktop_connections SET
 state=CASE WHEN user_id=? THEN 'checking' ELSE 'wrong' END, request_id=?,updated_at=?
 WHERE origin=? AND attempt=? AND client=?`,
  )
    .bind(user, requestId, Date.now(), key.origin, key.attempt, client)
    .run();
  if (result.meta.changes)
    return { ...key, requestId, id: parsed.data.id, client };
}

// Observe only authenticated, body-capped /mcp requests. Receipt storage
// failures must never block normal MCP use. A newer request wins even if
// an older response completes later.
export async function observeDesktopSetup(
  env: Env,
  req: Request,
  desktop: { user: string; ctx: ExecutionContext } | undefined,
  dispatch: () => Promise<Response>,
) {
  if (!desktop || !req.url.includes("oa_setup=")) return dispatch();
  const pending = await begin(env, req, desktop.user).catch(() => undefined);
  const res = await dispatch();
  if (!pending || !res.ok) return res;
  // Don't buffer the client response behind a database write.
  const copy = res.clone();
  desktop.ctx.waitUntil(
    (async () => {
      const body = await copy.text();
      const data = body.startsWith("{")
        ? body
        : body
            .split("\n")
            .find((line) => line.startsWith("data:"))
            ?.slice(5);
      if (!data) return;
      const parsed = reply.safeParse(JSON.parse(data));
      if (parsed.success && parsed.data.id === pending.id) {
        const verified = await stmt(
          env.DB,
          `UPDATE desktop_connections SET state='verified',updated_at=?
 WHERE origin=? AND attempt=? AND request_id=? AND state='checking' AND updated_at>=?`,
        )
          .bind(
            Date.now(),
            pending.origin,
            pending.attempt,
            pending.requestId,
            Date.now() - 10000,
          )
          .run();
        // The helper's own probe cannot earn this. Only the matching app's
        // initialize receipt for this member and current attempt can.
        if (verified.meta.changes)
          void noteMemberFirst(
            env,
            desktop.user,
            {
              event: "agent_connected",
              via: "desktop",
              clientKind: pending.client,
            },
            desktop.ctx,
          );
      }
    })().catch(() => {
      /* Missing or malformed replies stay pending until timeout. */
    }),
  );
  return res;
}

// The key exists only for machine-authenticated calls from an initialized
// external client. Prefer a server-resolved bus identity. A stdio-only client
// must read back the comment through the very same proxy process.
export function desktopProofKey(
  req: Request,
  machine: string,
  identity?: string,
) {
  const local = req.headers.get("X-OA-Desktop-Session");
  if (!local || !/^[a-f0-9]{32}$/.test(local)) return;
  const key = setup(req);
  if (!key) return;
  return {
    ...key,
    session: JSON.stringify([
      machine,
      identity ? "agent" : "process",
      identity ?? local,
    ]),
    at: Date.now(),
  };
}
export type DesktopProofKey = NonNullable<ReturnType<typeof desktopProofKey>>;

export function observeDesktopProof(
  t: Pick<ToolEnv, "desktopProof" | "env" | "exec" | "user">,
  event: "published" | "delivered",
  id: string,
) {
  if (!t.desktopProof || !t.exec) return;
  t.exec.waitUntil(
    recordDesktopProof(t.env, t.user.id, t.desktopProof, event, id).catch(
      () => {
        /* Receipt storage cannot fail a successful tool call. */
      },
    ),
  );
}

/** Called only with the id from a successful publish or authorized comment
 * read. No content or page queries are needed for a receipt. */
export async function recordDesktopProof(
  env: Env,
  user: string,
  key: DesktopProofKey,
  event: "published" | "delivered",
  id: string,
) {
  const { origin, attempt, session, at } = key;
  const where = `origin=? AND attempt=? AND user_id=? AND state='verified'
    AND proof_started BETWEEN ? AND ? AND proof_delivered IS NULL`;
  const scope = [origin, attempt, user, at - 30 * 60_000, at];
  if (event === "published") {
    await stmt(
      env.DB,
      `UPDATE desktop_connections SET proof_artifact=?,proof_session=?
      WHERE ${where} AND proof_artifact IS NULL`,
    )
      .bind(id, session, ...scope)
      .run();
    return;
  }
  await stmt(
    env.DB,
    `UPDATE desktop_connections SET proof_delivered=? WHERE ${where}
     AND proof_artifact=? AND proof_session=?`,
  )
    .bind(at, ...scope, id, session)
    .run();
}

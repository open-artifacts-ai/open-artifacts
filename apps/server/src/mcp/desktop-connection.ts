import { z } from "zod";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { normalizeMcpClientProduct } from "../services/analytics.js";

export const desktopQuery = z
  .object({
    start: z
      .object({
        client: z.enum([
          "vscode",
          "cursor",
          "claude-code",
          "codex",
          "antigravity",
          "claude-desktop",
        ]),
        attempt: z.string().uuid(),
      })
      .strict()
      .optional(),
  })
  .strict();

export async function desktopConnections(
  env: Env,
  token: string,
  user: string,
  origin: string,
  { start }: z.infer<typeof desktopQuery>,
) {
  const now = Date.now();
  if (start) {
    await stmt(
      env.DB,
      `INSERT INTO desktop_connections
 (token_id,user_id,origin,client,attempt,state,updated_at) VALUES (?,?,?,?,?,'added',?)
 ON CONFLICT(token_id,client) DO UPDATE SET origin=excluded.origin,attempt=excluded.attempt,
 state='added',request_id=NULL,updated_at=excluded.updated_at`,
    )
      .bind(token, user, origin, start.client, start.attempt, now)
      .run();
  }
  const rows = await stmt(
    env.DB,
    `SELECT client,attempt,state,updated_at FROM desktop_connections
 WHERE token_id=? AND user_id=? AND origin=?`,
  )
    .bind(token, user, origin)
    .all<{
      client: string;
      attempt: string;
      state: string;
      updated_at: number;
    }>();
  return {
    origin,
    connections: rows.results.map(({ updated_at, state, ...row }) => ({
      ...row,
      state:
        state === "checking" && now - updated_at > 10000 ? "timeout" : state,
    })),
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
  const client = /^(vs\s?code|visual studio code)\b/i.test(name)
    ? "vscode"
    : normalizeMcpClientProduct(name).replace("_", "-");
  const requestId = crypto.randomUUID();
  const result = await stmt(
    env.DB,
    `UPDATE desktop_connections SET
 state=CASE WHEN user_id=? THEN 'checking' ELSE 'wrong' END, request_id=?,updated_at=?
 WHERE origin=? AND attempt=? AND client=?`,
  )
    .bind(user, requestId, Date.now(), key.origin, key.attempt, client)
    .run();
  if (result.meta.changes) return { ...key, requestId, id: parsed.data.id };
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
        await stmt(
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
      }
    })().catch(() => {
      /* Missing or malformed replies stay pending until timeout. */
    }),
  );
  return res;
}

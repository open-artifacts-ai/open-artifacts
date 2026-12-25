import {
  newId,
  newPat,
  R,
  SCOPED_PATS_FLAG,
  type Token,
  type TokenCreated,
  TokenCreateInputSchema,
  TokenPatchSchema,
  type TokenScope,
} from "@oa/shared";
import { and, desc, eq, isNull } from "drizzle-orm";
import { canConnect } from "../auth/agents.js";
import {
  caller,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { tokenScopeOf } from "../auth/pat.js";
import { normalizePatScopes, parsePatScopes } from "../auth/pat-scopes.js";
import { orgCan } from "../auth/policy.js";
import { getDb } from "../db/client.js";
import { streamKeys, tokens } from "../db/schema.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx } from "../http/middleware.js";
import { revokeUserLive } from "../runtime/revoke.js";
import { audit, auditText, userActor } from "../services/audit.js";
import {
  closeDesktopMachines,
  desktopMachinesOfToken,
  expireBusRoleProposalsOf,
  revokeDesktopMachinesWithToken,
} from "../services/bus.js";
import {
  LIVE_STREAM_KEYS_SQL,
  mintStreamKey,
} from "../services/stream-keys.js";
import { streamsOn } from "../streams/flag.js";
import { sha256Hex } from "../util/crypto.js";
import type { AppType } from "./index.js";

const MAX_ACTIVE = 50;

const isActive = async (env: Env, id: string) =>
  (await env.DB.prepare(
    "select 1 as x from users where id = ? and status = 'active'",
  )
    .bind(id)
    .first()) !== null;
const iso = (ms: number) => new Date(ms).toISOString();

const toToken = (r: {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
  versionsPublished: number;
  githubReads: number;
  scope: string;
  scopes: string | null;
  busRecipient: string | null;
  expiresAt: number | null;
}): Token => ({
  id: r.id,
  label: r.label,
  createdAt: iso(r.createdAt),
  lastUsedAt: r.lastUsedAt == null ? null : iso(r.lastUsedAt),
  versionsPublished: r.versionsPublished,
  githubReads: r.githubReads === 1,
  scope: tokenScopeOf(r.scope),
  ...(r.scopes !== null
    ? {
        scopes: parsePatScopes(r.scopes),
        busRecipient: r.busRecipient ?? null,
      }
    : {}),
  ...(r.expiresAt !== null ? { expiresAt: iso(r.expiresAt) } : {}),
});

export function mountTokens(app: AppType): void {
  app.get(R.tokens, async (c) => {
    const user = requireUser(c);
    const rows = await getDb(c.env)
      .select({
        id: tokens.id,
        label: tokens.label,
        createdAt: tokens.createdAt,
        lastUsedAt: tokens.lastUsedAt,
        versionsPublished: tokens.versionsPublished,
        githubReads: tokens.githubReads,
        scope: tokens.scope,
        scopes: tokens.scopes,
        busRecipient: tokens.busRecipient,
        expiresAt: tokens.expiresAt,
      })
      .from(tokens)
      .where(and(eq(tokens.userId, user.id), isNull(tokens.revokedAt)))
      .orderBy(desc(tokens.createdAt));
    // #3998: write-only stream keys live in their own table.
    const keys = await getDb(c.env)
      .select()
      .from(streamKeys)
      .where(and(eq(streamKeys.userId, user.id), isNull(streamKeys.revokedAt)));
    const all: (Token & { at: number })[] = [
      ...rows.map((r) => ({ ...toToken(r), at: r.createdAt })),
      ...keys.map((k) => ({
        id: k.id,
        label: k.label,
        createdAt: iso(k.createdAt),
        lastUsedAt: k.lastUsedAt == null ? null : iso(k.lastUsedAt),
        versionsPublished: 0,
        githubReads: false,
        scope: "stream" as const,
        streamName: k.streamName,
        at: k.createdAt,
      })),
    ].sort((a, b) => b.at - a.at);
    return c.json(all.map(({ at: _at, ...t }) => t));
  });

  app.post(R.tokens, async (c) => {
    const user = requireUser(c);
    if (c.var.tokenId || !orgCan(user, "tokens.create"))
      throw new ApiError("not_found", "Not found");
    const {
      label,
      scope: requestedScope,
      streamName,
      scopes: requestedScopes,
      busRecipient: requestedRecipient,
      expiresAt: requestedExpiresAt,
    } = await jsonBody(c, TokenCreateInputSchema);
    const scopedRequested =
      requestedScopes !== undefined ||
      requestedRecipient !== undefined ||
      requestedExpiresAt !== undefined;
    if (scopedRequested) {
      const flags = await runtimeFlags(c.env, user, execCtx(c));
      if (!flags[SCOPED_PATS_FLAG])
        throw new ApiError("not_found", "Not found");
    }
    const normalizedScopes =
      requestedScopes !== undefined
        ? normalizePatScopes(requestedScopes)
        : null;
    const busRecipient =
      normalizedScopes?.includes("bus:send") && requestedRecipient != null
        ? requestedRecipient
        : null;
    const now = Date.now();
    let expiresAtMs: number | null = null;
    if (requestedExpiresAt != null) {
      const parsed = Date.parse(requestedExpiresAt);
      if (!Number.isFinite(parsed) || parsed <= now) {
        throw new ApiError("bad_request", "Choose a future expiration date.");
      }
      expiresAtMs = parsed;
    }
    // Fail closed on older builds: any scoped PAT stores `scope = 'read'`.
    const scope: TokenScope =
      normalizedScopes !== null ? "read" : (requestedScope ?? "full");
    if (normalizedScopes === null && scope === "read") {
      const flags = await runtimeFlags(c.env, user, execCtx(c));
      if (!flags["auth.readonly_tokens"])
        throw new ApiError("not_found", "Not found");
    }
    // #3998: a write-only stream key (own table, one stream). Needs the
    // streams flag (404 while off), like a read key needs its flag.
    if (scope === "stream") {
      if (!(await streamsOn(c.env, caller(c), execCtx(c))))
        throw new ApiError("not_found", "Not found");
      const created = await mintStreamKey(c.env, {
        userId: user.id,
        label,
        streamName: streamName as string,
      });
      return c.json(created, 201);
    }
    // Session-only: a PAT cannot mint PATs.
    const id = newId();
    const token = newPat();
    const scopesJson =
      normalizedScopes !== null ? JSON.stringify(normalizedScopes) : null;
    // Atomic cap: the count and the insert are one statement. Only while the
    // user is still active: a suspension that committed after this request's
    // user read already revoked their PATs, and this one must not outlive it
    // into an unsuspend (P3 T6).
    // token.create (ids and the label, never the secret) joins the batch and
    // lands only when the insert did.
    const [res] = await c.env.DB.batch([
      c.env.DB.prepare(
        `insert into tokens (id, user_id, label, token_hash, created_at, scope, scopes, bus_recipient, expires_at)
       select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
       where (select count(*) from tokens where user_id = ?2 and revoked_at is null and (expires_at is null or expires_at > ?5))
         + ${LIVE_STREAM_KEYS_SQL} < ?10
         and exists (select 1 from users where id = ?2 and status = 'active')`,
      ).bind(
        id,
        user.id,
        label,
        await sha256Hex(token),
        now,
        scope,
        scopesJson,
        busRecipient,
        expiresAtMs,
        MAX_ACTIVE,
      ),
      audit(c.env, "token.create", { type: "token", id }, userActor(user.id), {
        detail: {
          label,
          scope,
          ...(normalizedScopes !== null ? { scopes: normalizedScopes } : {}),
          ...(busRecipient !== null ? { busRecipient } : {}),
          ...(expiresAtMs !== null ? { expiresAt: iso(expiresAtMs) } : {}),
        },
        when: { sql: "changes() > 0", args: [] },
      }),
    ]);
    if (!res || (res.meta.changes === 0 && !(await isActive(c.env, user.id))))
      throw new ApiError("unauthorized", "Log in again");
    if (res.meta.changes === 0)
      throw new ApiError(
        "bad_request",
        `At most ${MAX_ACTIVE} active tokens; revoke one first`,
      );
    const out: TokenCreated = {
      id,
      label,
      createdAt: iso(now),
      lastUsedAt: null,
      versionsPublished: 0,
      githubReads: false,
      scope,
      ...(normalizedScopes !== null
        ? { scopes: normalizedScopes, busRecipient }
        : {}),
      ...(expiresAtMs !== null ? { expiresAt: iso(expiresAtMs) } : {}),
      token,
    };
    return c.json(out, 201);
  });

  // The caller's own live token only (else 404). Toggling `githubReads` needs
  // a browser session so a PAT cannot elevate its own GitHub read access.
  // Not for a capped caller (404): DELETE stays open so they can revoke.
  app.patch("/api/v1/tokens/:id", async (c) => {
    const user = requireUser(c);
    // Renaming is for callers who may hold tokens: a capped caller only revokes.
    if (!orgCan(user, "tokens.create"))
      throw new ApiError("not_found", "Not found");
    const patch = await jsonBody(c, TokenPatchSchema);
    if (patch.githubReads !== undefined) {
      if (c.var.tokenId || !interactiveSession(c)) {
        throw new ApiError(
          "forbidden",
          "Browser session required to change GitHub repo read access",
        );
      }
      if (
        patch.githubReads &&
        (!canConnect(user) ||
          !orgCan(user, "github.read", { cap: capOfCaller(caller(c)) }))
      ) {
        throw new ApiError("not_found", "Not found");
      }
    }
    const id = c.req.param("id");
    if (patch.githubReads) {
      const existing = await getDb(c.env)
        .select({ scope: tokens.scope, scopes: tokens.scopes })
        .from(tokens)
        .where(
          and(
            eq(tokens.id, id),
            eq(tokens.userId, user.id),
            isNull(tokens.revokedAt),
          ),
        )
        .get();
      if (!existing) throw new ApiError("not_found", "Not found");
      if (existing.scopes !== null) {
        throw new ApiError(
          "bad_request",
          "Scoped tokens cannot be granted GitHub repo read access",
        );
      }
      if (tokenScopeOf(existing.scope) === "read") {
        throw new ApiError(
          "bad_request",
          "Read-only API keys cannot be granted GitHub repo read access",
        );
      }
    }
    const updates: Partial<{ label: string; githubReads: number }> = {};
    if (patch.label !== undefined) updates.label = patch.label;
    if (patch.githubReads !== undefined)
      updates.githubReads = patch.githubReads ? 1 : 0;
    const [row] = await getDb(c.env)
      .update(tokens)
      .set(updates)
      .where(
        and(
          eq(tokens.id, id),
          eq(tokens.userId, user.id),
          isNull(tokens.revokedAt),
        ),
      )
      .returning({
        id: tokens.id,
        label: tokens.label,
        createdAt: tokens.createdAt,
        lastUsedAt: tokens.lastUsedAt,
        versionsPublished: tokens.versionsPublished,
        githubReads: tokens.githubReads,
        scope: tokens.scope,
        scopes: tokens.scopes,
        busRecipient: tokens.busRecipient,
        expiresAt: tokens.expiresAt,
      });
    if (!row) throw new ApiError("not_found", "Not found");
    if (patch.githubReads !== undefined) {
      await audit(
        c.env,
        "github.grant",
        { type: "token", id: row.id },
        userActor(user.id),
        {
          detail: {
            label: auditText(row.label),
            githubReads: patch.githubReads,
          },
        },
      ).run();
    }
    return c.json(toToken(row));
  });

  app.delete("/api/v1/tokens/:id", async (c) => {
    const user = requireUser(c);
    const id = c.req.param("id");
    // token.revoke (id and label) is written in the same batch, only when the
    // revoke changed a row. The label is read first so it is stored cleaned.
    const was = await c.env.DB.prepare(
      "select label from tokens where id = ? and user_id = ?",
    )
      .bind(id, user.id)
      .first<{ label: string }>();
    // #4270: the bus machine a desktop sign-in enrolled goes with its token
    // (the app's sign-out), in the same batch.
    // On-demand enrollment can race the snapshot. Never commit sign-out
    // while a new machine is missing from this batch's revoke + audit list.
    const revoke = async () => {
      const machines = await desktopMachinesOfToken(c.env, user.id, id);
      const at = Date.now();
      const [res] = await c.env.DB.batch([
        c.env.DB.prepare(
          `update tokens set revoked_at = ?1 where id = ?2 and user_id = ?3 and revoked_at is null
           and not exists (select 1 from bus_machines where desktop_token_id = ?2 and user_id = ?3
             and revoked_at is null and id not in (select value from json_each(?4)))`,
        ).bind(at, id, user.id, JSON.stringify(machines.map((m) => m.id))),
        audit(
          c.env,
          "token.revoke",
          { type: "token", id },
          userActor(user.id),
          {
            when: { sql: "changes() > 0", args: [] },
            detail: { label: auditText(was?.label ?? "") },
          },
        ),
        ...revokeDesktopMachinesWithToken(c.env, user.id, id, machines, at),
      ]);
      return res?.meta.changes ? machines : undefined;
    };
    let desktopMachines = was ? await revoke() : undefined;
    if (was && !desktopMachines) {
      desktopMachines = await revoke();
      if (
        !desktopMachines &&
        (await c.env.DB.prepare(
          "select 1 from tokens where id=? and user_id=? and revoked_at is null",
        )
          .bind(id, user.id)
          .first())
      )
        throw new ApiError("conflict", "Enrollment changed. Retry sign-out.");
    }
    let revoked = !!desktopMachines;
    if (!revoked) {
      // #3998: not a PAT: maybe a stream key.
      const key = await c.env.DB.prepare(
        "select label from stream_keys where id = ? and user_id = ?",
      )
        .bind(id, user.id)
        .first<{ label: string }>();
      const [kres] = await c.env.DB.batch([
        c.env.DB.prepare(
          "update stream_keys set revoked_at = ?1 where id = ?2 and user_id = ?3 and revoked_at is null",
        ).bind(Date.now(), id, user.id),
        audit(
          c.env,
          "token.revoke",
          { type: "token", id },
          userActor(user.id),
          {
            when: { sql: "changes() > 0", args: [] },
            detail: { label: auditText(key?.label ?? "") },
          },
        ),
      ]);
      revoked = !!kres && kres.meta.changes > 0;
    }
    if (!revoked) throw new ApiError("not_found", "Not found");
    if (desktopMachines)
      await closeDesktopMachines(c.env, user.id, desktopMachines);
    // A PAT can open sockets as its user, so a revoke closes them (the
    // revocation lint's "user" guard); the person's session reconnects.
    await revokeUserLive(c.env, user.id, "token_revoked", c.executionCtx);
    // #1403: the pending bus role proposals this PAT made lapse with it.
    await expireBusRoleProposalsOf(c.env, user.id, {
      kind: "token",
      id: c.req.param("id"),
    });
    return c.body(null, 204);
  });
}

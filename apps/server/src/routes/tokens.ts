import {
  R,
  type Token,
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
import { orgCan } from "../auth/policy.js";
import { getDb } from "../db/client.js";
import { tokens } from "../db/schema.js";
import { runtimeFlags } from "../flags/index.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx } from "../http/middleware.js";
import { revokeUserLive } from "../runtime/revoke.js";
import { audit, auditText, userActor } from "../services/audit.js";
import { expireBusRoleProposalsOf } from "../services/bus.js";
import { mintToken } from "../services/tokens.js";
import { streamsOn } from "../streams/flag.js";
import type { AppType } from "./index.js";

const iso = (ms: number) => new Date(ms).toISOString();

const toToken = (r: {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
  versionsPublished: number;
  githubReads: number;
  scope: string;
  streamName: string | null;
}): Token => ({
  id: r.id,
  label: r.label,
  createdAt: iso(r.createdAt),
  lastUsedAt: r.lastUsedAt == null ? null : iso(r.lastUsedAt),
  versionsPublished: r.versionsPublished,
  githubReads: r.githubReads === 1,
  scope: tokenScopeOf(r.scope, r.streamName),
  ...(r.streamName ? { streamName: r.streamName } : {}),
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
        streamName: tokens.streamName,
      })
      .from(tokens)
      .where(and(eq(tokens.userId, user.id), isNull(tokens.revokedAt)))
      .orderBy(desc(tokens.createdAt));
    return c.json(rows.map(toToken));
  });

  app.post(R.tokens, async (c) => {
    const user = requireUser(c);
    if (c.var.tokenId || !orgCan(user, "tokens.create"))
      throw new ApiError("not_found", "Not found");
    const {
      label,
      scope: requestedScope,
      streamName,
    } = await jsonBody(c, TokenCreateInputSchema);
    const scope: TokenScope = requestedScope ?? "full";
    if (scope === "read") {
      const flags = await runtimeFlags(c.env, user, execCtx(c));
      if (!flags["auth.readonly_tokens"])
        throw new ApiError("not_found", "Not found");
    }
    // #3998: a stream key needs the streams flag (404 while off) and a
    // person who may hold tokens; it carries no other access.
    if (scope === "stream" && !(await streamsOn(c.env, caller(c), execCtx(c))))
      throw new ApiError("not_found", "Not found");
    // Session-only: a PAT cannot mint PATs.
    const out = await mintToken(c.env, {
      userId: user.id,
      label,
      scope,
      stream: scope === "stream" ? (streamName ?? null) : null,
    });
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
        .select({ scope: tokens.scope, streamName: tokens.streamName })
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
      if (tokenScopeOf(existing.scope, existing.streamName) !== "full") {
        throw new ApiError(
          "bad_request",
          "Only full API keys can be granted GitHub repo read access",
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
        streamName: tokens.streamName,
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
    const [res] = await c.env.DB.batch([
      c.env.DB.prepare(
        "update tokens set revoked_at = ?1 where id = ?2 and user_id = ?3 and revoked_at is null",
      ).bind(Date.now(), id, user.id),
      audit(c.env, "token.revoke", { type: "token", id }, userActor(user.id), {
        when: { sql: "changes() > 0", args: [] },
        detail: { label: auditText(was?.label ?? "") },
      }),
    ]);
    if (!res || res.meta.changes === 0)
      throw new ApiError("not_found", "Not found");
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

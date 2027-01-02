import {
  ADMIN_SUPPORT_ACCESS_FLAG,
  AGENT_ACTIONS_FLAG,
  AI_BYOK_FLAG,
  AI_CONNECTORS_FLAG,
  AI_LOCAL_STDIO_CONNECTORS_FLAG,
  AnswerBodySchema,
  AUTH,
  AUTH_DAFNY_POLICY_FLAG,
  CAPTURE_CHROME_EXTENSION_FLAG,
  CAPTURE_EMAIL_FLAG,
  CAPTURE_MEETINGS_FLAG,
  CAPTURE_URL_FLAG,
  CONTEXT_BOOTSTRAP_FLAG,
  DESKTOP_APP_FLAG,
  HOSTED_AI_FLAG,
  isId,
  ONBOARDING_DESKTOP_FIRST_FLAG,
  R,
  type RuntimeFlagKey,
} from "@oa/shared";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { matchedRoutes } from "hono/route";
import { featuresOf, planNow } from "../billing/features.js";
import { isViewOnly, planError, requireTeamPlan } from "../billing/plan.js";
import {
  cachedRuntimeFlags,
  flagUserOf,
  runtimeFlags,
} from "../flags/index.js";
import {
  JSON_BODY_MAX,
  PUBLISH_BODY_MAX,
  readCappedAhead,
} from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx, resolveSession } from "../http/middleware.js";
import {
  MEMORY_GUARD_ROUTES,
  MEMORY_GUARD_TOOLS,
  memoryTargets,
} from "../mcp/memory-guard.js";
import {
  findMemoryAlwaysOnProposalByCard,
  isDiscardedV1ProposalOption,
  refuseMemoryWrite,
} from "../page-reads/index.js";
import { utf8Decoder } from "../util/text.js";
import {
  accessLevel,
  authorize,
  type Caller,
  caller,
  capOfCaller,
  interactiveSession,
  planOfMember,
  suspendedMember,
  withAccessCache,
} from "./authz.js";
import { withDafnyPolicy } from "./dafny-policy/runtime.js";
import { patRouteAllowed } from "./pat-scopes.js";
import { isGuestRole, orgCan } from "./policy.js";
import {
  CONTENT_POLICY,
  type Policy,
  READONLY_TOKEN_ROUTES,
  ROUTE_POLICY,
  TEAM_ROUTES,
} from "./route-policy-table.js";
import {
  isImpersonationRouteBlocked,
  supportSessionCookieName,
} from "./support-impersonation.js";

export {
  CONTENT_POLICY,
  OAUTH_PROVIDER_ROUTES,
  type Policy,
  READONLY_TOKEN_ROUTES,
  ROUTE_POLICY,
  TOOL_POLICY,
} from "./route-policy-table.js";

/**
 * Real middleware, tagged at registration (`mw`). The gate skips exactly
 * these when it looks for the route that will answer; anything else matched
 * is a handler and needs a policy.
 */
const MIDDLEWARE = new WeakSet<object>();
export function mw<T extends object>(handler: T): T {
  MIDDLEWARE.add(handler);
  return handler;
}
export const isMiddleware = (handler: object): boolean =>
  MIDDLEWARE.has(handler);

type Target = { method: string; path: string; index: number };

/**
 * The route that will answer: the first matched route after this middleware
 * that is a handler (middleware are `ALL` routes taking `(c, next)`).
 */
export function targetRoute(c: Context): Target | null {
  const routes = matchedRoutes(c);
  for (let i = c.req.routeIndex + 1; i < routes.length; i++) {
    const r = routes[i];
    if (!r) continue;
    if (isMiddleware(r.handler)) continue;
    return { method: r.method, path: r.path, index: i };
  }
  return null;
}

function paramAt(c: Context, index: number, name: string): string {
  const prev = c.req.routeIndex;
  c.req.routeIndex = index;
  try {
    return c.req.param(name) ?? "";
  } finally {
    c.req.routeIndex = prev;
  }
}

const notFound = () => new ApiError("not_found", "Not found");

const requiredRuntimeFlags = (
  rf: Policy["runtimeFlag"],
): readonly RuntimeFlagKey[] => (!rf ? [] : typeof rf === "string" ? [rf] : rf);

/**
 * Whether `who` would pass this artifact rule without the billing plan cap
 * (or is refused only by the plan lock itself). Refusals only: one more
 * access read.
 */
async function allowedUncapped(
  env: AppEnv["Bindings"],
  who: Extract<Caller, { kind: "user" }>,
  id: string,
  p: Extract<Policy, { artifact: unknown }>,
): Promise<boolean> {
  try {
    await authorize(env, { ...who, cap: null }, id, p.artifact, {
      allowDeleted: p.allowDeleted,
      ctx: p.ctx,
    });
    return true;
  } catch (e) {
    return (
      e instanceof ApiError &&
      (e.code === "plan_read_only" || e.code === "plan_required")
    );
  }
}

/** Applies one policy for `who`; resolves to nothing or throws (401/404). */
export async function enforce(
  p: Policy | undefined,
  who: Caller,
  env: AppEnv["Bindings"],
  artifactId: () => string,
  /** The request is a write (not GET/HEAD): hosted billing's plan 403 applies. */
  write = true,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  disabledMessage?: string,
  flagChecked = false,
): Promise<void> {
  if (!p) throw notFound();
  const reqFlags = requiredRuntimeFlags(p.runtimeFlag);
  if (reqFlags.length > 0 && !flagChecked) {
    const flags = await runtimeFlags(env, flagUserOf(who), ctx, {
      allowStale:
        !reqFlags.includes(AGENT_ACTIONS_FLAG) &&
        !reqFlags.includes(CAPTURE_EMAIL_FLAG) &&
        !reqFlags.includes(CAPTURE_URL_FLAG) &&
        !reqFlags.includes(CAPTURE_MEETINGS_FLAG) &&
        !reqFlags.includes(CAPTURE_CHROME_EXTENSION_FLAG) &&
        !reqFlags.includes(CONTEXT_BOOTSTRAP_FLAG) &&
        !reqFlags.includes(DESKTOP_APP_FLAG) &&
        !reqFlags.includes(ONBOARDING_DESKTOP_FIRST_FLAG) &&
        !reqFlags.includes(AI_CONNECTORS_FLAG) &&
        !reqFlags.includes(AI_LOCAL_STDIO_CONNECTORS_FLAG) &&
        !reqFlags.includes(AI_BYOK_FLAG) &&
        !reqFlags.includes(HOSTED_AI_FLAG) &&
        !reqFlags.includes(ADMIN_SUPPORT_ACCESS_FLAG),
      only: reqFlags,
    });
    for (const flagKey of reqFlags) {
      if (flags[flagKey] !== true) {
        throw disabledMessage
          ? new ApiError("not_found", disabledMessage)
          : notFound();
      }
    }
  }
  if ("public" in p || "signed" in p) return;
  if ("artifact" in p) {
    if (p.signedIn && who.kind !== "user")
      throw new ApiError("unauthorized", "Login required");
    const id = artifactId();
    // Malformed ids never reach D1.
    if (!isId(id)) throw notFound();
    try {
      // Sharing is free: a plan-capped caller passes this floor on a route
      // that carries sharing (the handler refuses the rest of the write).
      const gate: Caller =
        p.planSharing &&
        who.kind === "user" &&
        who.cap === "plan" &&
        !suspendedMember(who.user)
          ? { ...who, cap: null }
          : who;
      // The unpaid-Solo view-only lock refuses "publish" for everyone, so on a
      // route that carries sharing the floor is the sharing level (the
      // handler, patch, refuses everything but visibility).
      const floor =
        capOfCaller(gate) === "guest"
          ? (p.guestArtifact ?? p.artifact)
          : p.artifact;
      const action =
        p.planSharing &&
        floor === "publish" &&
        planOfMember(who.kind === "user" ? who.user : null)?.lock?.mode ===
          "viewOnly"
          ? "visibility"
          : floor;
      await authorize(env, gate, id, action, {
        allowDeleted: p.allowDeleted,
        prefetch: true,
        ctx: p.ctx,
      });
    } catch (e) {
      // Hosted billing: a member under the plan cap whose role would allow
      // this gets the clear 403, not 404 (they can see the artifact).
      // The view-only lock binds uncapped callers too (the owner included):
      // one who can edit the artifact but misses the sharing floor gets the
      // 403 as well. Someone with no real access still gets the 404.
      const memberLock =
        write && who.kind === "user" ? planOfMember(who.user)?.lock : null;
      const lock =
        who.kind === "user" &&
        (who.cap === "plan" || (!who.cap && isViewOnly(memberLock)))
          ? memberLock
          : null;
      if (
        lock &&
        who.kind === "user" &&
        e instanceof ApiError &&
        e.code === "not_found" &&
        (await allowedUncapped(env, who, id, p))
      )
        throw planError(lock);
      // Keep the handler's order: an anonymous caller who may view gets 401.
      // A data write refused by dataWriters "editors" already threw 403
      // data_editors_only (authorize, #681).
      if (
        p.anon401 &&
        who.kind !== "user" &&
        e instanceof ApiError &&
        e.code === "not_found" &&
        (await accessLevel(env, who, id))
      )
        throw new ApiError("unauthorized", p.anon401);
      throw e;
    }
    return;
  }
  // A switched-off feature is absent for everyone, signed in or not.
  if ("org" in p && p.offWhen && featuresOf(env).includes(p.offWhen))
    throw notFound();
  if (who.kind !== "user") throw new ApiError("unauthorized", "Login required");
  if (
    "org" in p &&
    !orgCan(who.user, p.org, {
      cap: capOfCaller(who),
      read: !write,
      suspended: suspendedMember(who.user),
    })
  ) {
    // Hosted billing: an admin under the plan cap gets the clear 403 on a
    // write their role would allow (their admin reads and billing pass
    // above: orgCan PLAN_ADMIN_READS).
    const lock =
      who.cap === "plan" && write ? planOfMember(who.user)?.lock : null;
    if (lock && orgCan(who.user, p.org, { cap: null })) throw planError(lock);
    // #359: any create by a guest or capped caller (guests, P3's
    // restricted members) is 403 space_forbidden, never 404.
    if (
      p.org === "artifact.create" &&
      (capOfCaller(who) || isGuestRole(who.user.role))
    )
      throw new ApiError("space_forbidden", "Guests can't publish here");
    // #2632: the checklist is a member's own: a guest is told, not hidden from.
    if (p.org === "onboarding.own")
      throw new ApiError("members_only", "The checklist is for members");
    // #4308: a settings page members know exists: told, not hidden from.
    if (p.refuse === "admins_only")
      throw new ApiError(
        "admins_only",
        "Only workspace owners and admins can change this",
      );
    throw notFound();
  }
}

/**
 * Content-host gate: every route is public or signed (the handlers verify
 * tokens and visibility), so this only refuses a route with no entry.
 */
export const enforceContentPolicy = (): MiddlewareHandler =>
  mw(async (c, next) => {
    const t = targetRoute(c);
    if (t && !CONTENT_POLICY[`${t.method} ${t.path}`]) throw notFound();
    await next();
  });

/** App-host gate: looks the answering route up in `table` and enforces it. */
export const enforcePolicy = (
  table: Readonly<Record<string, Policy>> = ROUTE_POLICY,
): MiddlewareHandler<AppEnv> =>
  mw(async (c, next) => {
    // Before any session or access read (live socket revocation).
    c.set("authzAt", Date.now());
    const t = targetRoute(c);
    // No answering route: the app's notFound handler answers 404.
    if (!t) return next();
    const route = `${t.method} ${t.path}`;
    const p = table[route];
    if (!p) throw notFound();
    // Registered first, so it reads the session itself when a rule needs a
    // caller (session() later is then a no-op). Also resolve when a hosted
    // support impersonation cookie is presented on non-asset routes so public
    // auth/OAuth/bus routes are hard-blocked centrally during impersonation.
    const hasSupportCookie =
      c.env.HOSTED === "1" &&
      t.path !== "/*" &&
      t.path !== "/healthz" &&
      t.path !== "/robots.txt" &&
      t.path !== AUTH.supportAccessRedeem &&
      !t.path.startsWith("/__oa/") &&
      getCookie(c, supportSessionCookieName(c.env)) !== undefined;
    if (!("public" in p || "signed" in p) || hasSupportCookie) {
      await resolveSession(c);
    }
    const who: Caller =
      c.req.header("x-oa-embed") === "1" ? { kind: "anonymous" } : caller(c);
    // open-artifacts-cloud#1132: hard-block ALL mutations (except explicit exit/logout)
    // and all sensitive auth/MFA/passkey/PAT/OAuth/billing/share/delete/export routes
    // during read-only support impersonation, centrally before any handler runs.
    if (c.var.impersonation && isImpersonationRouteBlocked(t.method, t.path)) {
      throw new ApiError(
        "read_only_impersonation",
        "This action is not available while viewing in read-only support mode",
      );
    }
    // Fail closed with 404 when any required runtime flag is off before checking
    // auth (401) or read-only token scope (403), so disabled routes are never
    // exposed to signed-out or token callers (#4143, #4232).
    const reqFlags = requiredRuntimeFlags(p.runtimeFlag);
    const flagChecked = reqFlags.length > 0;
    let dafnyPolicy = false;
    if (flagChecked) {
      const flags = await runtimeFlags(c.env, flagUserOf(who), execCtx(c), {
        allowStale:
          !reqFlags.includes(AGENT_ACTIONS_FLAG) &&
          !reqFlags.includes(CAPTURE_EMAIL_FLAG) &&
          !reqFlags.includes(CAPTURE_URL_FLAG) &&
          !reqFlags.includes(CAPTURE_MEETINGS_FLAG) &&
          !reqFlags.includes(CAPTURE_CHROME_EXTENSION_FLAG) &&
          !reqFlags.includes(CONTEXT_BOOTSTRAP_FLAG) &&
          !reqFlags.includes(DESKTOP_APP_FLAG) &&
          !reqFlags.includes(ONBOARDING_DESKTOP_FIRST_FLAG) &&
          !reqFlags.includes(AI_CONNECTORS_FLAG) &&
          !reqFlags.includes(AI_LOCAL_STDIO_CONNECTORS_FLAG) &&
          !reqFlags.includes(AI_BYOK_FLAG) &&
          !reqFlags.includes(HOSTED_AI_FLAG) &&
          !reqFlags.includes(ADMIN_SUPPORT_ACCESS_FLAG),
        only: [...reqFlags, AUTH_DAFNY_POLICY_FLAG],
      });
      dafnyPolicy = flags[AUTH_DAFNY_POLICY_FLAG] === true;
      for (const flagKey of reqFlags) {
        if (flags[flagKey] !== true) throw notFound();
      }
    } else if (
      t.path !== "/*" &&
      (c.env.QUONFIG_SDK_KEY || c.env.FLAG_OVERRIDES)
    ) {
      // Never trigger a cold Quonfig probe on ordinary API traffic (#4951, #6209):
      // read from in-isolate/edge cache or FLAG_OVERRIDES, failing closed to TS on cold cache.
      const flags = await cachedRuntimeFlags(c.env, flagUserOf(who), {
        only: [AUTH_DAFNY_POLICY_FLAG],
      });
      dafnyPolicy = flags[AUTH_DAFNY_POLICY_FLAG] === true;
    }
    const githubGrant = t.path === R.aiGithubReads;
    const assistantPdf = t.path === "/api/v1/ai/pdf/:id";
    if (
      (reqFlags.includes(AI_CONNECTORS_FLAG) ||
        reqFlags.includes(AI_BYOK_FLAG) ||
        githubGrant ||
        assistantPdf) &&
      (isEmbedRequest(c.req.raw) ||
        c.req.header("x-oa-embed") === "1" ||
        c.var.user?.role === "guest" ||
        // OAuth bearer grants are not REST sessions, so check the header
        // even when session resolution has no user. Anonymous requests get 401.
        ((c.var.user || c.req.header("authorization") !== undefined) &&
          !interactiveSession(c)))
    ) {
      throw new ApiError(
        "members_only",
        assistantPdf
          ? "Sign in as a workspace member to download this PDF."
          : githubGrant
            ? "Sign in as a workspace member to manage GitHub repo reads for Assistant."
            : reqFlags.includes(AI_BYOK_FLAG)
              ? "Use the web app in your browser to manage the workspace's model key."
              : "Sign in as a workspace member to manage personal connectors.",
      );
    }
    // #3997: a read-only PAT is strictly limited to READONLY_TOKEN_ROUTES.
    // Enforced unconditionally (even when auth.readonly_tokens is off) so an
    // existing read-only token never escalates to full access.
    if (
      !("public" in p || "signed" in p) &&
      c.var.tokenScopes !== null &&
      !patRouteAllowed(c.var.tokenScopes, route)
    ) {
      throw new ApiError(
        "insufficient_scope",
        "This token does not have permission for this operation",
      );
    }
    if (
      !("public" in p || "signed" in p) &&
      c.var.tokenScopes === null &&
      c.var.tokenScope === "read" &&
      !READONLY_TOKEN_ROUTES.has(route)
    ) {
      throw new ApiError(
        "insufficient_scope",
        "This API key is read-only and does not allow this operation",
      );
    }
    // Hosted billing: this invocation's plan before any features check (a
    // no-op once the user load above seeded it). The SPA and its assets
    // never read it.
    if (t.path !== "/*") await planNow(c.env);
    await withDafnyPolicy(dafnyPolicy, () =>
      withAccessCache(async () => {
        try {
          await enforce(
            p,
            who,
            c.env,
            () => paramAt(c, t.index, "id"),
            t.method !== "GET" && t.method !== "HEAD",
            execCtx(c),
            undefined,
            flagChecked,
          );
        } catch (e) {
          // #1218: retrying an owner v1 always-on discard (`dont_save`) after
          // the first discard already trashed the draft must complete
          // idempotently (HTTP 200) instead of 404 when the D1 proposal row
          // already shows `discarded` for this exact commentId, owner, and optionId.
          const canRetryDiscardedV1 =
            e instanceof ApiError &&
            e.code === "not_found" &&
            route ===
              "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/answer" &&
            who.kind === "user" &&
            interactiveSession(c);
          if (!canRetryDiscardedV1) throw e;
          const candId = paramAt(c, t.index, "id");
          const candThread = paramAt(c, t.index, "threadId");
          const candComment = paramAt(c, t.index, "commentId");
          if (!isId(candId) || !isId(candThread) || !isId(candComment)) throw e;
          const buf = await readCappedAhead(c, JSON_BODY_MAX);
          if (!buf) throw e;
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(utf8Decoder.decode(buf));
          } catch {
            throw e;
          }
          const parsedBody = AnswerBodySchema.safeParse(parsedJson);
          if (
            !parsedBody.success ||
            typeof parsedBody.data.optionId !== "string" ||
            parsedBody.data.ownWords !== undefined ||
            parsedBody.data.addToAnswer
          ) {
            throw e;
          }
          const proposal = await findMemoryAlwaysOnProposalByCard(
            c.env,
            candId,
            candThread,
            candComment,
          );
          if (
            !isDiscardedV1ProposalOption(
              proposal,
              who.user.id,
              parsedBody.data.optionId,
            )
          ) {
            throw e;
          }
          const deletedAccess = await authorize(
            c.env,
            who,
            candId,
            "comments.write",
            { allowDeleted: true, prefetch: true },
          ).catch(() => null);
          if (
            !deletedAccess ||
            !deletedAccess.sealed ||
            deletedAccess.artifact.deletedAt == null
          ) {
            throw e;
          }
        }
        // #1218: no token route writes a memory item. A person in the dashboard
        // (interactive session) keeps every session write: new versions,
        // comments, data, storage, ask-slots, doc ops, thumbnails, delete,
        // undelete and restore version (open question 5).
        const key = `${t.method} ${t.path}`;
        const entry = Object.hasOwn(MEMORY_GUARD_ROUTES, key)
          ? MEMORY_GUARD_ROUTES[key]
          : undefined;
        if (
          t.method !== "GET" &&
          t.method !== "HEAD" &&
          entry &&
          "targets" in entry &&
          !interactiveSession(c)
        ) {
          const params = Object.fromEntries(
            entry.targets
              .filter((x) => x.startsWith("param."))
              .map((x) => [x.slice(6), paramAt(c, t.index, x.slice(6))]),
          );
          // One bounded read with the handlers' own cap, shared with them
          // (readCapped answers from it); over the cap or not JSON: no body
          // targets, and the handler gives its own 413 or 400.
          let body: Record<string, unknown> | null = null;
          const needsBody =
            entry.targets.some((x) => x.startsWith("body.")) ||
            Boolean(entry.folderPaths?.some((x) => x.startsWith("body."))) ||
            Boolean(entry.spaceField?.startsWith("body.")) ||
            Boolean(entry.thread?.slot?.startsWith("body."));
          if (needsBody) {
            const cap =
              key === "POST /api/v1/artifacts"
                ? PUBLISH_BODY_MAX
                : JSON_BODY_MAX;
            const buf = await readCappedAhead(c, cap);
            if (buf) {
              try {
                const j: unknown = JSON.parse(utf8Decoder.decode(buf));
                body =
                  j && typeof j === "object"
                    ? (j as Record<string, unknown>)
                    : null;
              } catch {
                // Not JSON: the handler answers its own 400.
              }
            }
          }
          const ids = memoryTargets("route", key, { params, body });
          const folderPath =
            entry.folderPaths && body
              ? {
                  paths: entry.folderPaths
                    .map((f) =>
                      f.startsWith("body.") ? body[f.slice(5)] : undefined,
                    )
                    .filter(
                      (v): v is string =>
                        typeof v === "string" && v.trim() !== "",
                    ),
                  spaceId:
                    entry.spaceField?.startsWith("body.") &&
                    typeof body[entry.spaceField.slice(5)] === "string"
                      ? (body[entry.spaceField.slice(5)] as string)
                      : undefined,
                }
              : undefined;
          if (ids.length || folderPath?.paths.length)
            await refuseMemoryWrite(
              c.env,
              c.var.user?.id ?? null,
              ids,
              folderPath,
            );
        }
        await next();
      }),
    );
  });

/**
 * MCP tool policy + memory guard (#1218): enforces the tool's policy, then
 * refuses any general tool write targeting a caller's own memory item.
 */
export async function enforceMcpTool(
  p: Policy | undefined,
  name: string | undefined,
  args: unknown,
  c: Caller,
  env: AppEnv["Bindings"],
): Promise<void> {
  if (!p) throw new Error(`MCP tool ${name ?? "?"} has no TOOL_POLICY entry`);
  const id = (args as { id?: unknown } | undefined)?.id;
  await enforce(
    p,
    c,
    env,
    () => (typeof id === "string" ? id : ""),
    true,
    undefined,
    p.runtimeFlag &&
      `Feature ${Array.isArray(p.runtimeFlag) ? p.runtimeFlag.join(", ") : p.runtimeFlag} is disabled on this instance.`,
  );
  // #1218: no general tool writes a memory item. After enforce, so an
  // inaccessible id has already got the uniform 404.
  if (name !== undefined && Object.hasOwn(MEMORY_GUARD_TOOLS, name)) {
    const input = (args ?? {}) as Record<string, unknown>;
    const entry = MEMORY_GUARD_TOOLS[name];
    const ids = memoryTargets("tool", name, { input });
    const folderPath =
      entry && "folderPaths" in entry && entry.folderPaths
        ? {
            paths: entry.folderPaths
              .map((f) => input[f])
              .filter(
                (v): v is string => typeof v === "string" && v.trim() !== "",
              ),
            spaceId:
              entry.spaceField && typeof input[entry.spaceField] === "string"
                ? (input[entry.spaceField] as string)
                : undefined,
          }
        : undefined;
    if (ids.length || folderPath?.paths.length)
      await refuseMemoryWrite(
        env,
        c.kind === "user" ? c.user.id : null,
        ids,
        folderPath,
      );
  }
}

/**
 * Hosted billing: the org-level team features (TEAM_ROUTES) under a plan
 * lock, 403 plan_required / plan_read_only. Mounted on /api/v1/* after
 * csrf() and readOnlyCap(), so a cookie write without X-OA-Request is still
 * 403 csrf first.
 */
export const planGate = (): MiddlewareHandler<AppEnv> =>
  mw(async (c, next) => {
    const t = targetRoute(c);
    const route = t ? `${t.method} ${t.path}` : "";
    const user = c.var.user;
    if (user && TEAM_ROUTES.has(route))
      requireTeamPlan(planOfMember(user), {
        // A restore adds a person like an invite does (the service starts
        // the trial for a free instance that never had one).
        invite:
          route === "POST /api/v1/members" ||
          route === "POST /api/v1/members/:id/restore",
      });
    await next();
  });

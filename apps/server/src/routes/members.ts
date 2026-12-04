import {
  IdentityProviderSchema,
  type Member,
  MemberInviteSchema,
  MemberPatchSchema,
  MembersQuerySchema,
  R,
  TransferInputSchema,
} from "@oa/shared";
import type { Context } from "hono";
import {
  caller,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import { resetIdentity } from "../services/identity.js";
import { reachForQuery } from "../services/login.js";
import {
  eraseMember,
  inviteMemberOutcome,
  listMembers,
  patchMember,
  removeMember,
  restoreMember,
} from "../services/members.js";
import { memberSetups } from "../services/onboarding.js";
import { transferPersonal, transferSummary } from "../services/spaces.js";
import type { AppType } from "./index.js";

/** Owner/admin only: 401 anonymous, 404 for everyone else (route hidden). */
export function requireManager(c: Context<AppEnv>): Member {
  const user = requireUser(c);
  // Under the caller's cap: a capped admin (e.g. a code session) is 404.
  if (
    !orgCan(user, "members.manage", {
      cap: capOfCaller(caller(c)),
      read: c.req.method === "GET",
    })
  )
    throw new ApiError("not_found", "Not found");
  return user;
}

/**
 * An uncapped org owner or admin (P3 T10), else 404. On every install: a
 * guest's personal artifacts need a home with or without spaces (parity 2).
 */
function requireDeparted(c: Context<AppEnv>): Member {
  const user = requireUser(c);
  if (
    !orgCan(user, "transfer.departed", {
      cap: capOfCaller(caller(c)),
      read: c.req.method === "GET",
    })
  )
    throw new ApiError("not_found", "Not found");
  return user;
}

// Literal so Hono infers the :id param; must equal R.member(id).
const MEMBER = "/api/v1/members/:id";

export function mountMembers(app: AppType): void {
  // #2520: the ways in for one address, for the invite box.
  app.get(R.memberReach, async (c) => {
    requireManager(c);
    const email = c.req.query("email");
    if (!email) throw new ApiError("bad_request", "Missing email");
    return c.json(await reachForQuery(c.env, email));
  });

  app.get(R.members, async (c) => {
    requireManager(c);
    const q = MembersQuerySchema.safeParse(c.req.query());
    if (!q.success)
      throw new ApiError("bad_request", "Invalid query", q.error.issues);
    const list = await listMembers(c.env, q.data.status);
    // #2632: each person's setup, for owners and admins only (requireManager
    // above); a guest has none.
    const setups = await memberSetups(c.env, list);
    return c.json(
      list.map((m) => {
        const setup = setups.get(m.id);
        return setup ? { ...m, setup } : m;
      }),
    );
  });

  /**
   * Invite; 201 with `emailed`; 200 when an invited, never-signed-in row is re-invited (fresh clock, email again). `emailed:false` after the 3 s send timeout
   * means delivery isn't confirmed: the email may still arrive.
   */
  // An address that belongs to a removed person is restored as a fresh invite
  // (at most the role asked for: a guest invite restores a guest). One with no
  // way in is refused first: 400 invite_unreachable, and not restored.
  app.post(R.members, async (c) => {
    const inviter = requireManager(c);
    const input = await jsonBody(c, MemberInviteSchema);
    const out = await inviteMemberOutcome(c.env, inviter, input);
    return c.json(out.result, out.reinvited ? 200 : 201);
  });

  // Role change. An admin raises a guest to member here (a guest never
  // becomes a member by logging in, a login domain or not, #2590); it is
  // the one way, and it ends their sessions like any role change.
  app.patch(MEMBER, async (c) => {
    const actor = requireManager(c);
    const patch = await jsonBody(c, MemberPatchSchema);
    return c.json(
      await patchMember(
        c.env,
        c.req.param("id"),
        patch,
        actor,
        execCtx(c),
        interactiveSession(c),
      ),
    );
  });

  app.delete(MEMBER, async (c) => {
    const actor = requireManager(c);
    await removeMember(
      c.env,
      c.req.param("id"),
      actor,
      execCtx(c),
      interactiveSession(c),
    );
    return c.body(null, 204);
  });

  // Restore a removed member (parity 1). Literal so Hono infers :id; must
  // equal R.memberRestore(id).
  app.post("/api/v1/members/:id/restore", async (c) => {
    const actor = requireManager(c);
    return c.json(
      await restoreMember(c.env, c.req.param("id"), actor, execCtx(c)),
    );
  });

  // Erase a removed person (#1204). Literal so Hono infers :id; must equal
  // R.memberErase(id). Irreversible, so a signed-in person in a browser only
  // (as directory disconnect): a PAT or any bearer token is 404, whoever
  // holds it.
  app.post("/api/v1/members/:id/erase", async (c) => {
    const actor = requireManager(c);
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    await eraseMember(c.env, c.req.param("id"), actor, execCtx(c));
    return c.body(null, 204);
  });

  // A departed member's or a guest's personal artifacts (P3 T10, parity 2).
  // Literal so Hono infers
  // :id; must equal R.memberTransfer(id).
  app.get("/api/v1/members/:id/transfer", async (c) => {
    const actor = requireDeparted(c);
    return c.json(await transferSummary(c.env, actor, c.req.param("id")));
  });

  app.post("/api/v1/members/:id/transfer", async (c) => {
    const actor = requireDeparted(c);
    const input = await jsonBody(c, TransferInputSchema);
    return c.json(
      await transferPersonal(
        c.env,
        actor,
        c.req.param("id"),
        input,
        execCtx(c),
      ),
    );
  });

  app.delete("/api/v1/members/:id/identities/:provider", async (c) => {
    const actor = requireManager(c);
    const provider = IdentityProviderSchema.safeParse(c.req.param("provider"));
    if (!provider.success) throw new ApiError("not_found", "Not found");
    await resetIdentity(
      c.env,
      actor,
      c.req.param("id"),
      execCtx(c),
      provider.data,
    );
    return c.body(null, 204);
  });
}

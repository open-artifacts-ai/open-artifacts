import { AUTH_V10_SCREENS_FLAG, type InviteInfo, type Role } from "@oa/shared";
import { readInviteLink } from "../auth/invite-link.js";
import { stmt } from "../db/stmt.js";
import { senderName } from "../email/templates.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { inviteLapsed } from "./identity.js";
import { getSettings } from "./members.js";
import { invitedByKey } from "./onboarding.js";
import { inviteReach } from "./reach.js";

/** `auth.v10_screens` for a signed-out visitor. */
export const v10Screens = async (
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> =>
  (await runtimeFlags(env, flagUserOf({ kind: "anonymous" } as never), ctx))[
    AUTH_V10_SCREENS_FLAG
  ];

/**
 * The pending invite a signed link names, or null: a bad token, a row that
 * signed in, was removed or was never invited, or an inviter we no longer
 * know (the page has nothing to say without one).
 */
export async function pendingInvite(env: Env, token: string) {
  const id = await readInviteLink(env, token);
  if (!id) return null;
  const row = await stmt(
    env.DB,
    `select email, role, status, invited_at as invitedAt, last_seen_at as lastSeenAt
     from users where id = ?1`,
  )
    .bind(id)
    .first<{
      email: string;
      role: Role;
      status: string;
      invitedAt: number | null;
      lastSeenAt: number | null;
    }>();
  if (
    !row ||
    row.status !== "active" ||
    row.invitedAt === null ||
    row.lastSeenAt !== null
  )
    return null;
  return { id, ...row, lapsed: inviteLapsed(row, Date.now()) };
}

const mask = (email: string) => {
  const at = email.lastIndexOf("@");
  return `${email.slice(0, 1)}***${email.slice(at)}`;
};

export async function inviteInfo(
  env: Env,
  token: string,
): Promise<InviteInfo | null> {
  const invite = await pendingInvite(env, token);
  if (!invite) return null;
  const workspace = (await getSettings(env)).name;
  if (invite.lapsed) return { status: "expired", workspace };
  const inviter = await stmt(
    env.DB,
    `select u.email, u.name, u.display_name as displayName
     from settings s join users u on u.id = s.value
     where s.key = ?1 and u.status = 'active'`,
  )
    .bind(invitedByKey(invite.id))
    .first<{
      email: string;
      name: string | null;
      displayName: string | null;
    }>();
  if (!inviter) return null;
  const reach = await inviteReach(env, invite.email, invite.role);
  const methods: ("google" | "email")[] = [];
  if (reach.methods.includes("google") || reach.googleUncertain)
    methods.push("google");
  if (reach.methods.includes("email")) methods.push("email");
  // Nothing the page draws admits them (single sign-on only): the plain page.
  if (methods.length === 0) return null;
  return {
    status: "active",
    inviter: senderName({
      email: inviter.email,
      name: inviter.displayName ?? inviter.name,
    }),
    workspace,
    maskedEmail: mask(invite.email),
    methods,
  };
}

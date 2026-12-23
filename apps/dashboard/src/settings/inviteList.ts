// #5700: the invite dialog's addresses (design of record 5CqL3Uhj4zXPLvBs):
// parsing, why one can't be sent, what a refusal means, and how they sign in.
import { type Me, MemberRemovedDetailsSchema } from "@oa/shared";
import { ApiClientError } from "../api/client";
import { billingContext, errorCopy } from "../api/errorCopy";
import type { InviteReach, LoginWay } from "../api/loginSettings";
import { INVITE, removedLine } from "./loginCopy";

/** At most this many addresses at once. */
export const LIST_MAX = 50;

/**
 * What `raw` lists (commas, semicolons, spaces or new lines), lowercased: a
 * valid address as parsed, anything else as typed, so it can be edited.
 */
export const entries = (
  raw: string,
  parse: (v: string) => string | null,
): string[] =>
  raw
    .trim()
    .toLowerCase()
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map((part) => parse(part) ?? part);

export const unique = (list: readonly string[]) => [...new Set(list)];

/** What the server said about an address: a refused invite or restore. */
export type Flag = {
  kind:
    | "removed"
    | "restoreError"
    | "blocked"
    | "directory"
    | "lapsed"
    | "plan"
    /** Not held: the next Send tries it again. */
    | "retry";
  /** Instead of the kind's own line. */
  text?: string;
  /** A removed person's id, for Restore. */
  userId?: string;
};

export type Problem = Omit<Flag, "kind" | "text"> & {
  kind: Flag["kind"] | "invalid";
  text: string;
};

/** Why `flag`, the reach or the address itself stops it, else null. */
export const problemOf = (
  valid: boolean,
  flag: Flag | undefined,
  reach: InviteReach | undefined,
): Problem | null => {
  if (!valid) return { kind: "invalid", text: INVITE.problems.invalid };
  const kind =
    flag && flag.kind !== "retry"
      ? flag.kind
      : reach?.removed
        ? "removed"
        : reach?.ways.length === 0
          ? "blocked"
          : flag?.kind;
  if (!kind) return null;
  return {
    kind,
    userId: flag?.userId,
    text:
      (flag?.kind === kind ? flag.text : undefined) ??
      (kind === "removed"
        ? removedLine(reach?.removed?.at)
        : INVITE.problems[kind]),
  };
};

/** Never sent. */
export const isHeld = (p: Problem | null) => p !== null && p.kind !== "retry";

/** What a refused invite means for its address. */
export const refusal = (e: unknown, me: Me | null): Flag => {
  if (!(e instanceof ApiClientError)) return { kind: "retry" };
  if (e.code === "member_removed") {
    const was = MemberRemovedDetailsSchema.safeParse(e.details);
    if (was.success) return { kind: "removed", userId: was.data.userId };
  }
  if (e.code === "invite_unreachable") return { kind: "blocked" };
  if (e.code === "directory_managed") return { kind: "directory" };
  if (e.code === "guest_lapsed") return { kind: "lapsed" };
  if (e.code === "plan_limit") return { kind: "plan" };
  const plan = e.code.startsWith("plan_");
  if (!plan && e.code !== "billing_unavailable" && e.status >= 500)
    return { kind: "retry" };
  return {
    kind: plan ? "plan" : "retry",
    // Only the owner reads the owner's wording (and gets the plan link).
    text: errorCopy(e, e.message, {
      ...billingContext(me),
      owner: me?.user.role === "owner",
      refused: "invite",
    }),
  };
};

/** Signs in only if the address is a work account: nothing else admits it. */
export const isConditional = (ways: readonly LoginWay[]) =>
  ways.length === 1 && ways[0] === "google_workspace";

/** The sign-in methods of every listed address, said once. */
export const signInHint = (
  ways: readonly (readonly LoginWay[])[],
  sends: boolean,
) => {
  const all = ways.flat();
  const code = all.includes("email_code") || all.includes("google_after_code");
  const org = all.some(
    (w) => w === "google" || w === "google_workspace" || w === "access",
  );
  const how = code
    ? org
      ? INVITE.signIn.both
      : INVITE.signIn.code
    : sends
      ? INVITE.signIn.orgOnly
      : INVITE.signIn.org;
  // With email off, the box above already says how long they last.
  return sends ? `${how} ${INVITE.lasts}` : how;
};

export type Delivery = "Sent" | "Share link" | "Unconfirmed" | "Email failed";

export const delivery = (
  res: { emailed: boolean; signIn?: { status: string } },
  sends: boolean,
): Delivery => {
  if (res.signIn?.status === "uncertain") return "Unconfirmed";
  if (res.emailed) return "Sent";
  return sends ? "Email failed" : "Share link";
};

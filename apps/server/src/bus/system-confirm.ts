import { isId, type Member } from "@oa/shared";
import type { Context } from "hono";
import { systemRows } from "../db/system-asks.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import {
  decideBusLinkProposal,
  decideBusReachProposal,
  decideBusRoleProposal,
  ROLE_TOKEN,
  viewBusLinkProposal,
  viewBusReachProposal,
  viewBusRoleProposal,
} from "../services/bus.js";
import {
  busBinding,
  payloadOf,
  roleBinding,
  systemAsksOn,
} from "../services/system-ask-bindings.js";
import type { FormDecision } from "../services/system-ask-effects.js";
import { answerSystemAsk } from "../services/system-asks.js";
import type { ProposalKey } from "./link-proposals.js";

/** The existing page can open a non-secret Inbox reference. A machine's
 * original URL is still a one-time fragment. Neither the secret nor its
 * hash is ever projected to Inbox, D1, push or a query string. Both forms
 * require the same fresh session and a form token bound to the fragment. */
export async function proposalKey(
  c: Context<AppEnv>,
  user: Member,
  source: "link" | "reach",
  fragment: string,
): Promise<ProposalKey | null> {
  if (ROLE_TOKEN.test(fragment)) return fragment;
  if (
    !fragment.startsWith(`system:${source}_`) ||
    !(await systemAsksOn(c.env, user))
  )
    return null;
  const id = fragment.slice("system:".length);
  const row = (await systemRows(c.env, user.id, [id])).get(id);
  if (!row) return null;
  const p = payloadOf(row);
  return p.source === source && isId(p.id) ? { id: p.id } : null;
}

type Choice = "confirm" | "reject";

export async function decideForm<K extends keyof FormDecision>(
  c: Context<AppEnv>,
  user: Member,
  source: K,
  key: ProposalKey,
  decision: Choice,
): Promise<NonNullable<FormDecision[K]> | null> {
  const direct = {
    role: decideBusRoleProposal,
    link: decideBusLinkProposal,
    reach: decideBusReachProposal,
  }[source];
  // A disabled route accepts only the original secret. An unavailable
  // view must never fall back to a mutation outside the registry.
  const enabled = await systemAsksOn(c.env, user);
  if (!enabled)
    return typeof key === "string"
      ? ((await direct(c.env, user.id, key, decision)) as NonNullable<
          FormDecision[K]
        > | null)
      : null;
  const v =
    source === "role"
      ? typeof key === "string"
        ? await viewBusRoleProposal(c.env, user.id, key)
        : null
      : source === "reach"
        ? await viewBusReachProposal(c.env, user.id, key)
        : await viewBusLinkProposal(c.env, user.id, key);
  if (!v) return null;
  // Spent, expired and unknown links retain the hub's audited refusal.
  if (v.proposal?.status !== "pending" || (!v.ok && v.reason === "expired"))
    return (await direct(c.env, user.id, key, decision)) as NonNullable<
      FormDecision[K]
    > | null;
  const p = v.proposal;
  const card =
    "freedRole" in p
      ? roleBinding(user.id, p, p.createdAt)
      : busBinding(user.id, p);
  const form: FormDecision = {};
  try {
    await answerSystemAsk(
      c,
      card.id,
      { optionId: decision },
      {
        source: card,
        form,
        ...(source === "role" && typeof key === "string"
          ? { roleSecret: key }
          : {}),
      },
    );
  } catch (error) {
    if (!(error instanceof ApiError && form[source]?.ok === false)) throw error;
  }
  return form[source] ?? null;
}

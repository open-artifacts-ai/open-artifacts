import {
  AI_MEMBER_CREDITS_FLAG,
  HOSTED_AI_FLAG,
  type InboxItem,
  type InboxSearchResponse,
  type Me,
} from "@oa/shared";
import { useFlag } from "../api/useFlag";
import { editSearchPage } from "../foryou/pendingRoleProposals";
import { AppLink } from "../library/AppLink";
import "./continuationNotice.css";

type Limit = NonNullable<InboxItem["assistantLimit"]>;
const messages: Record<NonNullable<Limit["reason"]>, string> = {
  partial: "Some credits were available, but not enough for this request.",
  reserved: "Other work had reserved credits needed for this request.",
  prepaid:
    "You had no monthly allowance or available prepaid credits at the time.",
  empty: "You had no Assistant credits left for this request.",
  workspace: "The workspace spending limit prevented this request.",
};

// A cached update is only for the recipient. Never use today's balance or
// tier to reinterpret a past refusal.
export function useContinuationRecipient(me: Me | null) {
  const hostedAi = useFlag(HOSTED_AI_FLAG);
  const personal = useFlag(AI_MEMBER_CREDITS_FLAG);
  return me?.instance?.hosted &&
    hostedAi &&
    personal &&
    me.canConnect &&
    me.user.role !== "guest" &&
    (!me.auth?.readOnly || me.auth.cap === "plan") &&
    me.instance.billing?.reason !== "suspended" &&
    me.instance.billing?.status !== "suspended"
    ? me.user.id
    : null;
}

export const visibleUpdate = (item: InboxItem, viewer: string | null) =>
  !item.assistantLimit ||
  (item.kind === "reply" &&
    item.level === "update" &&
    !!viewer &&
    item.assistantLimit.recipientId === viewer);

// Keep stale rows out of both grouped views and keyboard navigation.
export function visibleResults(
  data: InboxSearchResponse | undefined,
  viewer: string | null,
) {
  if (!data) return data;
  return editSearchPage(
    data,
    (item) => !visibleUpdate(item, viewer),
    new Map(),
  );
}

export function ContinuationNotice({
  detail,
  close,
}: {
  detail: Limit;
  close?: () => void;
}) {
  const message =
    detail.reason &&
    Object.hasOwn(messages, detail.reason) &&
    messages[detail.reason];
  if (!message) return null;
  return (
    <aside className="oa-continuation">
      <b>Only you</b>
      <p>{message}</p>
      <AppLink
        href="/settings/agents"
        onClick={(e) => {
          if (
            e.button === 0 &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.shiftKey &&
            !e.altKey
          )
            close?.();
        }}
      >
        Check current credits →
      </AppLink>
    </aside>
  );
}

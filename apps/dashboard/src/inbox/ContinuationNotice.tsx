import {
  HOSTED_AI_FLAG,
  type InboxItem,
  type InboxSearchResponse,
  type Me,
} from "@oa/shared";
import { useFlag } from "../api/useFlag";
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
  const personal = useFlag("ai.member_credits");
  return me?.instance?.hosted &&
    hostedAi &&
    personal &&
    me.canConnect &&
    me.user.role !== "guest" &&
    !me.auth?.readOnly &&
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
  const show = (item: InboxItem) => visibleUpdate(item, viewer);
  if (
    data.items.every(show) &&
    data.groups?.some((group) => !group.items.every(show)) !== true
  )
    return data;
  return {
    ...data,
    items: data.items.filter(show),
    groups: data.groups
      ?.map((group) => ({ ...group, items: group.items.filter(show) }))
      .filter((group) => group.items.length),
  };
}

export function ContinuationNotice({
  detail,
  close,
}: {
  detail: Limit;
  close?: () => void;
}) {
  const message = detail.reason && messages[detail.reason];
  if (!message) return null;
  return (
    <aside className="oa-continuation">
      <b>Only you</b>
      <p>{message}</p>
      <AppLink href="/settings/agents" onClick={close}>
        Check current credits →
      </AppLink>
    </aside>
  );
}

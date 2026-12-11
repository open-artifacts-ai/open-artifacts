import { INBOX_SEARCH_V2_FLAG } from "@oa/shared";
import { Button, Skeleton } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { type MouseEvent, useMemo, useState } from "react";
import { useFlag, useFlagState } from "../api/useFlag";
import { RoleCard } from "../bus/RoleCard";
import { DecisionsPage } from "../decisions/DecisionsPage";
import { useInbox, useMarkRead, useReadAll } from "../foryou/api";
import type { Item as InboxItem } from "../foryou/contract";
import {
  agoText,
  askQuestion,
  backText,
  contextLine,
  safePath,
  unread,
  waitMs,
} from "../foryou/model";
import { WaitMark } from "../foryou/waiting";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { MEASURE } from "../settings/ui";
import { AuthorFace } from "../viewer/comments/AuthorFace";
import { askerLabel } from "./askerLabel";
import { SearchableInbox } from "./SearchableInbox";
import type { InboxUrlSearch } from "./searchModel";

export type InboxTab = "needs-you" | "updates" | "decisions";

const TAB =
  "relative inline-flex h-[34px] flex-none cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] font-medium whitespace-nowrap text-muted-foreground transition-colors after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:bg-foreground after:opacity-0 hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-ring aria-selected:text-foreground aria-selected:after:opacity-100";

const BADGE =
  "inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--oa-sunken)] px-1.5 font-[family-name:var(--oa-font-mono)] text-[11px] font-medium tabular-nums text-[var(--oa-text-2)]";

export { askerLabel } from "./askerLabel";

/** Open asks addressed to the caller, deduplicated and sorted newest first. */
export function waitingOnMeAsks(
  needsYou: readonly InboxItem[],
  later: readonly InboxItem[],
): InboxItem[] {
  const seen = new Set<string>();
  const out: InboxItem[] = [];
  for (const x of [...needsYou, ...later]) {
    if (x.kind !== "ask" || seen.has(x.id)) continue;
    seen.add(x.id);
    out.push(x);
  }
  out.sort((a, b) =>
    b.createdAt > a.createdAt
      ? 1
      : b.createdAt < a.createdAt
        ? -1
        : a.id.localeCompare(b.id),
  );
  return out;
}

function useOpenHref() {
  const navigate = useNavigate();
  return (e: MouseEvent, href: string) => {
    const to = safePath(href);
    if (!to) {
      e.preventDefault();
      return;
    }
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    void navigate({ href: to });
  };
}

function Glyph({ children }: { children: string }) {
  return (
    <span
      aria-hidden="true"
      className="grid size-6 place-items-center rounded-full bg-[var(--oa-sunken)] text-[12px] text-[var(--oa-text-2)]"
    >
      {children}
    </span>
  );
}

function Avatar({ x }: { x: InboxItem }) {
  if (x.actor) return <AuthorFace a={x.actor} />;
  return (
    <Glyph>{x.kind === "away" ? "◔" : x.kind === "role" ? "⇄" : "•"}</Glyph>
  );
}

export function InboxPage({
  tab = "needs-you",
  urlSearch,
}: {
  tab?: InboxTab;
  urlSearch?: InboxUrlSearch;
}) {
  // Wait for /me: the flag's compiled default is on (GA), so useFlag's pre-/me
  // fallback would mount SearchableInbox, and fire search calls, on a
  // kill-switched install before /me says off.
  const searchV2 = useFlagState(INBOX_SEARCH_V2_FLAG);
  if (searchV2 === null) return null;
  if (searchV2) {
    return <SearchableInbox urlSearch={urlSearch ?? { tab }} />;
  }
  return <LegacyInboxPage tab={tab} />;
}

function LegacyInboxPage({ tab = "needs-you" }: { tab?: InboxTab }) {
  useDocumentTitle("Inbox");
  const asksPhase2 = useFlag("asks.phase2");
  const navigate = useNavigate();
  const openHref = useOpenHref();
  const list = useInbox(true);
  const markRead = useMarkRead();
  const readAll = useReadAll();
  const [showLater, setShowLater] = useState(false);

  const inbox = list.inbox;
  const openAsks = useMemo(
    () => (inbox ? waitingOnMeAsks(inbox.needsYou, inbox.later) : []),
    [inbox],
  );
  const updates = useMemo(
    () =>
      inbox ? inbox.updates.filter((x) => x.kind !== "away" || !x.readAt) : [],
    [inbox],
  );
  const anyUnread = updates.some(unread);

  const setTab = (next: InboxTab) => {
    void navigate({
      to: "/inbox",
      search: next === "needs-you" ? {} : { tab: next },
      replace: true,
    } as never);
  };

  return (
    <div className={MEASURE} data-inbox-page="">
      <div className="flex items-center gap-[var(--oa-space-3)]">
        <h1 className="text-[length:var(--oa-text-xl)] font-semibold">Inbox</h1>
        {tab === "updates" && anyUnread && (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto"
            disabled={readAll.isPending}
            onClick={() => readAll.mutate(undefined)}
          >
            Mark all read
          </Button>
        )}
      </div>

      <div
        role="tablist"
        aria-label="Inbox views"
        className="mt-[var(--oa-space-3)] mb-[var(--oa-space-5)] flex flex-wrap gap-x-[var(--oa-space-1)] shadow-[inset_0_-1px_0_var(--color-border)]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "needs-you"}
          className={TAB}
          onClick={() => setTab("needs-you")}
        >
          <span>Needs you</span>
          {inbox && inbox.counts.needsYou > 0 && (
            <span className={BADGE}>{inbox.counts.needsYou}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "updates"}
          className={TAB}
          onClick={() => setTab("updates")}
        >
          <span>Updates</span>
          {inbox && inbox.counts.unreadUpdates > 0 && (
            <span className={BADGE}>{inbox.counts.unreadUpdates}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "decisions"}
          className={TAB}
          onClick={() => setTab("decisions")}
        >
          <span>Decisions</span>
          {openAsks.length > 0 && (
            <span className={BADGE}>{openAsks.length}</span>
          )}
        </button>
      </div>

      {tab === "decisions" && asksPhase2 ? (
        // #4358: with search off, the full history (once /decisions) lives
        // here, loaded on its own so it does not wait on the Inbox list.
        <section aria-label="Decisions">
          <DecisionsPage embedded />
        </section>
      ) : list.isError ? (
        <div
          role="alert"
          className="rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] px-5 py-8 text-center text-[var(--oa-text-2)]"
        >
          <p className="m-0 mb-3">Couldn't load Inbox.</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void list.refetch()}
          >
            Try again
          </Button>
        </div>
      ) : !inbox ? (
        <div className="grid gap-2" aria-busy="true">
          <span className="sr-only">Loading…</span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-[68px] rounded-lg" />
          ))}
        </div>
      ) : tab === "needs-you" ? (
        <section aria-label="Needs you">
          {inbox.needsYou.length === 0 ? (
            <p className="m-0 rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] px-5 py-8 text-center text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]">
              Nothing is waiting on you.
            </p>
          ) : (
            <ul className="m-0 list-none overflow-hidden rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] p-0">
              {inbox.needsYou.map((x) => {
                const href = safePath(x.href) ?? "/";
                const ms = waitMs(x);
                return (
                  <li
                    key={x.id}
                    data-inbox-item={x.id}
                    className="relative grid grid-cols-[24px_1fr] gap-3 border-b border-[var(--oa-divider)] px-4 py-3 text-[14px] last:border-b-0 hover:bg-[var(--oa-sunken)]"
                    style={{
                      boxShadow: "inset 3px 0 0 var(--oa-for-you-gold)",
                    }}
                  >
                    <Avatar x={x} />
                    {x.kind === "role" && x.role ? (
                      // #3524: render the handover card inline on /inbox, matching the bell.
                      <div className="min-w-0">
                        <div className="leading-[1.35] font-medium text-[var(--oa-text)]">
                          <RoleCard card={x.role} />
                        </div>
                        <div className="mt-1 text-[12.5px] text-[var(--oa-text-muted)]">
                          {contextLine(x)}
                        </div>
                      </div>
                    ) : (
                      <div className="min-w-0">
                        <a
                          href={href}
                          onClick={(e) => openHref(e, x.href)}
                          className="block leading-[1.35] font-medium text-[var(--oa-text)] no-underline outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-[var(--oa-focus)] focus-visible:after:ring-inset"
                        >
                          {x.text}
                        </a>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--oa-text-muted)]">
                          {ms !== undefined && <WaitMark ms={ms} />}
                          <span>{contextLine(x)}</span>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {inbox.later.length > 0 && (
            <div className="mt-4 overflow-hidden rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)]">
              <button
                type="button"
                aria-expanded={showLater}
                onClick={() => setShowLater((s) => !s)}
                className="flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-4 py-2.5 text-left text-[13.5px] font-medium text-[var(--oa-text-2)] hover:bg-[var(--oa-sunken)]"
              >
                <span aria-hidden="true">{showLater ? "▾" : "▸"}</span>
                <span>Later ({inbox.later.length})</span>
                {inbox.later[0]?.later && (
                  <span className="ml-auto text-[12px] font-normal text-[var(--oa-text-muted)]">
                    {backText(inbox.later[0].later.until)}
                  </span>
                )}
              </button>
              {showLater && (
                <ul className="m-0 list-none border-t border-[var(--oa-divider)] p-0">
                  {inbox.later.map((x) => {
                    const href = safePath(x.href) ?? "/";
                    return (
                      <li
                        key={x.id}
                        data-inbox-item={x.id}
                        className="relative grid grid-cols-[24px_1fr] gap-3 border-b border-[var(--oa-divider)] px-4 py-3 text-[14px] text-[var(--oa-text-muted)] last:border-b-0 hover:bg-[var(--oa-sunken)]"
                      >
                        <Avatar x={x} />
                        <div className="min-w-0">
                          <a
                            href={href}
                            onClick={(e) => openHref(e, x.href)}
                            className="block leading-[1.35] text-inherit no-underline outline-none after:absolute after:inset-0 after:content-['']"
                          >
                            {x.text}
                          </a>
                          <div className="mt-1 text-[12.5px]">
                            {contextLine(x)}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </section>
      ) : tab === "updates" ? (
        <section aria-label="Updates">
          {updates.length === 0 && !list.hasNextPage ? (
            <p className="m-0 rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] px-5 py-8 text-center text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]">
              No updates yet.
            </p>
          ) : (
            <ul className="m-0 list-none overflow-hidden rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] p-0">
              {updates.map((x) => {
                const href = safePath(x.href) ?? "/";
                const isUnread = unread(x);
                const away = x.kind === "away";
                return (
                  <li
                    key={x.id}
                    data-inbox-item={x.id}
                    className="relative grid grid-cols-[24px_1fr] gap-3 border-b border-[var(--oa-divider)] px-4 py-3 text-[14px] last:border-b-0 hover:bg-[var(--oa-sunken)]"
                  >
                    <Avatar x={x} />
                    <div className="min-w-0">
                      <a
                        href={href}
                        onClick={(e) => {
                          if (isUnread) markRead.mutate([x.id]);
                          openHref(e, x.href);
                        }}
                        className="block leading-[1.35] text-[var(--oa-text)] no-underline outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-[var(--oa-focus)] focus-visible:after:ring-inset"
                      >
                        <span className={isUnread ? "font-medium" : undefined}>
                          {x.text}
                        </span>
                        {isUnread && !away && (
                          <>
                            <span
                              aria-hidden="true"
                              data-unread-dot=""
                              className="ml-1.5 inline-block size-[7px] rounded-full bg-[var(--oa-accent)] align-[2px]"
                            />
                            <span className="sr-only">, unread</span>
                          </>
                        )}
                      </a>
                      <div className="mt-1 text-[12.5px] text-[var(--oa-text-muted)]">
                        {contextLine(x)}
                      </div>
                    </div>
                  </li>
                );
              })}
              {list.hasNextPage && (
                <li className="border-t border-[var(--oa-divider)] px-4 py-2.5 text-center">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={list.isFetchingNextPage}
                    onClick={() => void list.fetchNextPage()}
                  >
                    Show more
                  </Button>
                </li>
              )}
            </ul>
          )}
        </section>
      ) : (
        <section aria-label="Decisions">
          {/* biome-ignore lint/a11y/useSemanticElements: filter pill group without fieldset border */}
          <div
            role="group"
            aria-label="Decision filter"
            className="mb-[var(--oa-space-4)] flex flex-wrap gap-[var(--oa-space-2)]"
          >
            <button
              type="button"
              aria-pressed="true"
              className="h-7 rounded-full border border-transparent bg-[var(--oa-accent)] px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] text-[var(--oa-accent-text)]"
            >
              Waiting on me
            </button>
          </div>
          {openAsks.length === 0 ? (
            <p className="m-0 rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] px-5 py-8 text-center text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]">
              No open asks waiting on you.
            </p>
          ) : (
            <ul
              aria-label="Open asks waiting on you"
              className="m-0 list-none overflow-hidden rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] p-0"
            >
              {openAsks.map((x) => {
                const href = safePath(x.href) ?? "/";
                const pageTitle = x.artifact?.title ?? "Untitled page";
                return (
                  <li
                    key={x.id}
                    data-decision-ask={x.id}
                    className="relative grid grid-cols-[24px_1fr] gap-3 border-b border-[var(--oa-divider)] px-4 py-3 text-[14px] last:border-b-0 hover:bg-[var(--oa-sunken)]"
                  >
                    <Avatar x={x} />
                    <div className="min-w-0">
                      <a
                        href={href}
                        onClick={(e) => openHref(e, x.href)}
                        className="block leading-[1.35] font-medium text-[var(--oa-text)] no-underline outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-[var(--oa-focus)] focus-visible:after:ring-inset"
                      >
                        {askQuestion(x)}
                      </a>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] text-[var(--oa-text-muted)]">
                        <span className="font-medium text-[var(--oa-text-2)]">
                          {pageTitle}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{askerLabel(x.actor)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{agoText(x.createdAt)}</span>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

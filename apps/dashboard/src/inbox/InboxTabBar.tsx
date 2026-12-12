import type { InboxSearchScope } from "@oa/shared";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from "react";
import { useInboxPresetCounts } from "../api/inbox-search";
import { TabStrip } from "../layout/TabStrip";
import { INBOX_VIEWS, type InboxViewDef } from "./searchModel";

type ViewId = InboxViewDef["id"];

/**
 * Decisions renders its own view, so arrowing into or out of it remounts the
 * bar. The keyboard's target tab is kept here and focused on the next mount.
 */
let focusOnMount: ViewId | null = null;

/** #4380: eager fetch for the Updates tab badge (unread updates, scope default). */
const UPDATES_UNREAD_COUNT = [
  { id: "unread", query: "", scope: "updates" as InboxSearchScope },
] as const;

/**
 * #4358: Inbox tab bar, `Needs you | Updates | Decisions` (design of record
 * fLCuN8YEirGdSwqj). Needs you and Decisions badges are gold: they count what
 * waits on you. `children` sits at the right of the bar (Saved filters).
 *
 * #4420: the Decisions badge reads `me.inbox.openDecisions` from the `/me`
 * endpoint instead of firing a separate search query, so it matches the
 * needsYou semantics (excluding snoozed/later asks).
 */
export function InboxTabBar({
  scope,
  needsYouCount,
  updatesCount,
  openDecisionsCount,
  onSelect,
  children,
}: {
  scope: InboxSearchScope;
  needsYouCount: number | undefined;
  updatesCount: number | undefined;
  openDecisionsCount: number | undefined;
  onSelect: (id: ViewId) => void;
  children?: ReactNode;
}) {
  const idPrefix = useId();
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const updatesUnread = useInboxPresetCounts(UPDATES_UNREAD_COUNT, true).unread;
  const counts: Record<ViewId, number | undefined> = {
    needs_you: needsYouCount,
    updates: updatesCount ?? updatesUnread,
    decisions: openDecisionsCount,
  };
  useEffect(() => {
    const want = focusOnMount;
    focusOnMount = null;
    if (!want) return;
    const idx = INBOX_VIEWS.findIndex((v) => v.id === want);
    tabRefs.current[idx]?.focus();
  }, []);
  const activeIdx = INBOX_VIEWS.findIndex((v) => v.id === scope);
  const roving = activeIdx >= 0 ? activeIdx : 0;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    const len = INBOX_VIEWS.length;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (idx + 1) % len;
    else if (e.key === "ArrowLeft") next = (idx - 1 + len) % len;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = len - 1;
    if (next === null) return;
    e.preventDefault();
    const view = INBOX_VIEWS[next];
    if (!view) return;
    if (view.id !== scope) {
      if (view.id === "decisions" || scope === "decisions") {
        focusOnMount = view.id;
      }
      onSelect(view.id);
    }
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="oa-ib-tabbar">
      <TabStrip
        tab={scope}
        count={INBOX_VIEWS.length}
        className="oa-ib-tabstrip"
      >
        <div role="tablist" aria-label="Inbox views" className="oa-ib-tablist">
          {INBOX_VIEWS.map((v, idx) => {
            const cnt = counts[v.id];
            const gold = v.id !== "updates";
            return (
              <button
                key={v.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                id={`${idPrefix}-trigger-${v.id}`}
                type="button"
                role="tab"
                tabIndex={idx === roving ? 0 : -1}
                data-inbox-view={v.id}
                aria-selected={scope === v.id}
                className="oa-ib-tab-btn"
                onClick={() => onSelect(v.id)}
                onKeyDown={(e) => onKeyDown(e, idx)}
              >
                <span>{v.label}</span>
                {cnt !== undefined && cnt > 0 && (
                  <span
                    className={`oa-ib-tab-badge${gold ? " gold" : ""}`}
                    title={
                      v.id === "decisions"
                        ? `${cnt} open ${cnt === 1 ? "ask" : "asks"} waiting on you`
                        : undefined
                    }
                  >
                    {cnt}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </TabStrip>
      {children}
    </div>
  );
}

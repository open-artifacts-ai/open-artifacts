/**
 * The bell and "For you" (#2512, slice 1), as OA Design drew it (screens v7):
 * a dropdown panel on desktop, a full screen on a phone (≤600px). The bell
 * reads Me.inbox; the list is R.meInbox, sorted by the server.
 */

import { INBOX_SWIPE_SNOOZE_FLAG, type InboxSnoozeUntil } from "@oa/shared";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import {
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useHeld } from "../api/agentAsks";
import { useThreads } from "../api/comments";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { RoleCard } from "../bus/RoleCard";
import { type SwipePick, useSwipe } from "../inbox/useSwipe";
import { toast } from "../layout/toast";
import { AuthorFace } from "../viewer/comments/AuthorFace";
import { isSendingAsk } from "../viewer/comments/askState";
import { AskBlock, asksForMe } from "../viewer/comments/asks";
import { Markdown } from "../viewer/comments/Markdown";
import {
  failedToast,
  snoozeUntilEstimate,
  useDropItem,
  useInbox,
  useInboxCounts,
  useLater,
  useMarkRead,
  useMute,
  useReadAll,
  useSnoozeItem,
  useUnmute,
  useWakeItem,
} from "./api";
import type { List as Inbox, Item as InboxItem } from "./contract";
import { HeldCard } from "./HeldNotice";
import { heldRequestId } from "./held";
import {
  askComment,
  askQuestion,
  backText,
  bellName,
  bellState,
  canLater,
  clock,
  contextLine,
  safePath,
  unread,
  waitMs,
} from "./model";
import { useMuteToggle } from "./muteToggle";
import { muteErrorCopy } from "./prefsContract";
import {
  dismissNudge,
  iosNeedsHomeScreen,
  NOTIF_WORDS,
  nudgeDismissed,
  PUSH_WORDS,
  pushSupported,
  useDropForeignSubscription,
  useMeId,
  useNotificationOpen,
  usePushKey,
  usePushSubscriptions,
  useThisBrowserOn,
} from "./push";
import { WaitMark } from "./waiting";

/** Settings › Notifications (today the email switch; slice 2 adds For you's). */
export const FOR_YOU_SETTINGS = "/settings/notifications";
export const PHONE = "(max-width: 600px)";

const useMedia = (q: string) =>
  useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(q);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia(q).matches,
    () => false,
  );

/** #2512 slice 3: opens a clicked notification's page (once, at the app root). */
export function NotificationOpen() {
  const navigate = useNavigate();
  const go = useCallback(
    (path: string) => void navigate({ to: path as string }),
    [navigate],
  );
  useNotificationOpen(go);
  // Axe: a subscription left by another member on this browser is dropped.
  useDropForeignSubscription();
  return null;
}

/**
 * The bell, in the app header and the viewer's title bar. Absent when Me has
 * no `inbox` (a server without For you). `className` sizes it to its bar.
 */
export function ForYouBell({ className = "" }: { className?: string }) {
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const [open, setOpen] = useState(false);
  const list = useInbox(open && !!me?.inbox, { unreadOnly: true });
  // Focus and every minute while visible (#2512); Me.inbox also follows every list fetch and change here.
  useInboxCounts(!!me?.inbox);
  const phone = useMedia(PHONE);
  const b = bellState(me?.inbox ?? { needsYou: 0, unreadUpdates: 0 });
  const name = bellName(b);
  // A change in the count is announced politely (not the first one).
  const [said, setSaid] = useState("");
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (!me?.inbox) return;
    if (last.current !== null && last.current !== name) setSaid(name);
    last.current = name;
  }, [name, me?.inbox]);
  if (!me?.inbox) return null;
  const trigger = (
    <BellButton count={b.count} dot={b.dot} name={name} className={className} />
  );
  const live = (
    <span className="sr-only" aria-live="polite" data-for-you-live="">
      {said}
    </span>
  );
  const panel = list.inbox ? (
    <ForYouPanel
      data={list.inbox}
      more={
        list.hasNextPage
          ? {
              busy: list.isFetchingNextPage,
              load: () => void list.fetchNextPage(),
            }
          : undefined
      }
      phone={phone}
      close={() => setOpen(false)}
    />
  ) : (
    <Loading
      phone={phone}
      close={() => setOpen(false)}
      retry={list.isError ? () => void list.refetch() : undefined}
    />
  );
  if (phone)
    return (
      <>
        {live}
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>{trigger}</DialogTrigger>
          <DialogContent
            showCloseButton={false}
            aria-describedby={undefined}
            data-for-you=""
            className="top-0 left-0 flex h-dvh max-h-none w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-y-auto rounded-none border-0 bg-[var(--oa-surface)] p-0 sm:max-w-none data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100"
          >
            {panel}
          </DialogContent>
        </Dialog>
      </>
    );
  return (
    <>
      {live}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={8}
          data-for-you=""
          aria-labelledby="oa-for-you-title"
          className="max-h-[min(640px,calc(100dvh-80px))] w-[380px] max-w-[calc(100vw-16px)] overflow-y-auto border-[var(--oa-border)] bg-[var(--oa-surface)] p-0 text-[var(--oa-text)] shadow-[var(--oa-shadow-2)]"
        >
          {panel}
        </PopoverContent>
      </Popover>
    </>
  );
}

const BELL_PATH =
  "M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0";

function BellButton({
  count,
  dot,
  name,
  className,
  ...props
}: {
  count: number;
  dot: boolean;
  name: string;
} & ComponentProps<"button">) {
  return (
    <button
      type="button"
      aria-label={name}
      data-for-you-bell=""
      data-count={count || undefined}
      data-dot={dot || undefined}
      {...props}
      className={`relative grid size-[30px] flex-none cursor-pointer place-items-center rounded-[8px] border border-[var(--oa-border)] bg-[var(--oa-surface)] text-[var(--oa-text)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--oa-focus)] data-[state=open]:border-[var(--oa-accent)] data-[state=open]:bg-[var(--oa-accent-soft)] ${className}`}
    >
      <svg
        viewBox="0 0 24 24"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d={BELL_PATH} />
      </svg>
      {count > 0 && (
        <span
          aria-hidden="true"
          data-bell-count=""
          className="absolute -top-[6px] -right-[6px] grid h-[17px] min-w-[17px] place-items-center rounded-[9px] bg-[var(--oa-warning)] px-1 text-[10.5px] leading-none font-bold text-[var(--oa-surface)]"
        >
          {count}
        </span>
      )}
      {dot && (
        <span
          aria-hidden="true"
          data-bell-dot=""
          className="absolute -top-[3px] -right-[3px] block size-[9px] rounded-full border-2 border-[var(--oa-bg)] bg-[var(--oa-accent)]"
        />
      )}
    </button>
  );
}

const LINK =
  "cursor-pointer border-0 bg-transparent p-0 text-[13px] font-normal text-[var(--oa-accent-fg)] underline";
const GROUP =
  "m-0 flex items-center justify-between border-t border-[var(--oa-divider)] bg-[var(--oa-sunken)] px-3.5 py-1.5 font-[family-name:var(--oa-font-mono)] text-[11.5px] font-medium tracking-[.06em] text-[var(--oa-text-muted)] uppercase";
const CHIP =
  "inline-flex items-center gap-1 rounded-full px-[7px] py-px font-[family-name:var(--oa-font-mono)] text-[11.5px] font-medium whitespace-nowrap";
const BTN =
  "relative z-[1] inline-flex h-7 cursor-pointer items-center rounded-[7px] border px-2.5 text-[12.5px] font-semibold whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-[var(--oa-focus)] max-[600px]:h-8";
const CLOSE =
  "grid size-11 cursor-pointer place-items-center border-0 bg-transparent text-[18px] text-[var(--oa-text-2)]";

/**
 * Item hrefs go through the router, and only when they stay on this origin
 * (the contract refuses others; this checks again). The panel closes first.
 */
function useGo(close: () => void) {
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
    close();
    void navigate({ href: to });
  };
}

function Header({
  phone,
  close,
  children,
}: {
  phone: boolean;
  close: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className={`flex flex-none items-center gap-2 px-3.5 ${phone ? "sticky top-0 z-[2] h-12 border-b border-[var(--oa-divider)] bg-[var(--oa-surface)]" : "py-2.5"}`}
    >
      {children}
      {phone && (
        <button
          type="button"
          aria-label="Close"
          onClick={close}
          className={CLOSE}
        >
          <span aria-hidden="true">×</span>
        </button>
      )}
    </div>
  );
}

const TITLE = "m-0 flex-1 text-[length:var(--oa-text-md)] font-semibold";

function Title({ phone }: { phone: boolean }) {
  return phone ? (
    <DialogTitle
      data-for-you-title=""
      tabIndex={-1}
      className={`${TITLE} outline-none`}
    >
      For you
    </DialogTitle>
  ) : (
    <h2
      id="oa-for-you-title"
      data-for-you-title=""
      tabIndex={-1}
      className={`${TITLE} outline-none`}
    >
      For you
    </h2>
  );
}

function OpenInboxFooter({ close }: { close: () => void }) {
  const go = useGo(close);
  return (
    <div className="border-t border-[var(--oa-divider)] px-3.5 py-2.5 text-center">
      <a href="/inbox" className={LINK} onClick={(e) => go(e, "/inbox")}>
        Open Inbox
      </a>
    </div>
  );
}

function SettingsLink({ close }: { close: () => void }) {
  const go = useGo(close);
  return (
    <a
      href={FOR_YOU_SETTINGS}
      className={LINK}
      onClick={(e) => go(e, FOR_YOU_SETTINGS)}
    >
      Settings
    </a>
  );
}

/** Before the list arrives; or, when it failed, the way to try again. */
function Loading({
  phone,
  close,
  retry,
}: {
  phone: boolean;
  close: () => void;
  retry?: () => void;
}) {
  return (
    <div data-for-you-panel="" aria-busy={retry ? undefined : true}>
      <Header phone={phone} close={close}>
        <Title phone={phone} />
        <SettingsLink close={close} />
      </Header>
      {retry ? (
        <div
          role="alert"
          className="px-[18px] pt-2 pb-5 text-center text-[var(--oa-text-2)]"
        >
          <p className="m-0 mb-2">Couldn't load For you.</p>
          <button
            type="button"
            onClick={retry}
            className={`${BTN} border-[var(--oa-border)] bg-[var(--oa-surface)] font-medium text-[var(--oa-text)]`}
          >
            Try again
          </button>
        </div>
      ) : (
        <div
          aria-hidden="true"
          className="mx-3.5 mb-3 h-24 animate-pulse rounded-md bg-[var(--oa-sunken)] motion-reduce:animate-none"
        />
      )}
    </div>
  );
}

function ForYouPanel({
  data,
  more,
  phone,
  close,
}: {
  data: Inbox;
  /** Another page of Updates (`cursor`). */
  more?: { busy: boolean; load: () => void };
  phone: boolean;
  close: () => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [showLater, setShowLater] = useState(false);
  const swipeOn = useFlag(INBOX_SWIPE_SNOOZE_FLAG);
  const [askError, setAskError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const reportAskError = useCallback((msg: string | null) => {
    if (msg === null) {
      if (mountedRef.current) setAskError(null);
      return;
    }
    if (mountedRef.current) {
      setAskError(msg);
    } else {
      toast({ title: msg, tone: "danger" });
    }
  }, []);
  const readAll = useReadAll();
  const opened = [...data.needsYou, ...data.updates, ...data.later].find(
    (x) => x.id === openId && (askComment(x) || heldRequestId(x)),
  );
  // The opened ask went away (answered elsewhere): back to the list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: closeCard is stable in effect
  useEffect(() => {
    if (openId && !opened) closeCard(true);
  }, [openId, opened]);
  // Back from a card (answered or not): focus its row, else the row now in
  // its place, else the "Needs you" heading; never <body>.
  const root = useRef<HTMLDivElement>(null);
  const restore = useRef<{ id: string; index: number; gone: boolean } | null>(
    null,
  );
  useEffect(() => {
    const r = restore.current;
    const el = root.current;
    if (openId || !r || !el) return;
    restore.current = null;
    const target = (row: Element | null | undefined) =>
      row?.querySelector<HTMLElement>("[data-row-target]");
    // An answered ask may still be drawn this once: skip its row.
    const rows = [...el.querySelectorAll("[data-for-you-item]")].filter(
      (x) => !r.gone || x.getAttribute("data-for-you-item") !== r.id,
    );
    const next =
      (r.gone
        ? undefined
        : target(
            el.querySelector(`[data-for-you-item="${CSS.escape(r.id)}"]`),
          )) ??
      target(rows[r.index]) ??
      target(rows[r.index - 1]) ??
      el.querySelector<HTMLElement>("#oa-fy-needs-heading") ??
      el.querySelector<HTMLElement>("[data-for-you-title]");
    next?.focus();
  });
  const openRow = (id: string) => {
    setAskError(null);
    const rows = [
      ...(root.current?.querySelectorAll("[data-for-you-item]") ?? []),
    ];
    restore.current = {
      id,
      index: rows.findIndex((x) => x.getAttribute("data-for-you-item") === id),
      gone: false,
    };
    setOpenId(id);
  };
  /** Back from the card; `gone`: it was answered (or went away), so its row won't be there. */
  const closeCard = (gone: boolean) => {
    if (!gone) setAskError(null);
    if (restore.current) restore.current.gone = gone;
    setOpenId(null);
  };
  if (opened)
    return heldRequestId(opened) ? (
      <HeldView item={opened} phone={phone} close={close} back={closeCard} />
    ) : (
      <AskView
        item={opened}
        phone={phone}
        close={close}
        back={closeCard}
        onAnswerError={reportAskError}
      />
    );
  const { needsYou, later } = data;
  // The bell popover's Updates section lists unread updates only: once marked
  // read (or viewed on the page), rows clear here (full history lives on /inbox).
  const updates = data.updates.filter((x) => !x.readAt);
  const anyUnread = updates.some(unread);
  const firstBack = later[0]?.later;
  const header = (
    <Header phone={phone} close={close}>
      <Title phone={phone} />
      <SettingsLink close={close} />
    </Header>
  );
  const askErrorAlert = askError ? (
    <div
      role="alert"
      data-for-you-ask-error=""
      className="mx-3 my-2 flex items-start gap-2 rounded-[10px] border border-destructive/30 bg-destructive/10 px-3 py-2 text-[13px] text-destructive"
    >
      <span className="min-w-0 flex-1">{askError}</span>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => setAskError(null)}
        className="flex-none cursor-pointer border-0 bg-transparent p-0 text-[15px] leading-none text-current opacity-70 hover:opacity-100"
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  ) : null;
  if (needsYou.length + later.length + updates.length === 0)
    return (
      <div data-for-you-panel="" ref={root}>
        {header}
        {askErrorAlert}
        <div className="px-[18px] py-7 text-center text-[var(--oa-text-2)]">
          <b className="mb-0.5 block text-[15.5px] text-[var(--oa-text)]">
            You're all caught up.
          </b>
          When an agent asks you something or someone replies to you, it shows
          here.
        </div>
        <OpenInboxFooter close={close} />
      </div>
    );
  const row = (x: InboxItem, put?: boolean) => (
    <Row
      key={x.id}
      x={x}
      phone={phone}
      put={put}
      open={() => openRow(x.id)}
      close={close}
    />
  );
  return (
    <div data-for-you-panel="" ref={root}>
      {header}
      {askErrorAlert}
      {!phone && <PushNudge needsYou={needsYou} />}
      <IosNote needsYou={needsYou} />
      <section aria-labelledby="oa-fy-needs">
        <h3
          id="oa-fy-needs-heading"
          tabIndex={-1}
          className={`${GROUP} outline-none focus-visible:ring-2 focus-visible:ring-[var(--oa-focus)] ${phone ? "border-t-0" : ""}`}
        >
          <span id="oa-fy-needs">Needs you</span>
          <span>{needsYou.length}</span>
        </h3>
        {needsYou.length === 0 ? (
          <p className="m-0 px-[18px] py-4 text-center text-[15.5px] font-semibold">
            Nothing is waiting on you.
          </p>
        ) : (
          // The server's order: waiting, then approval, then plain; longest wait first.
          <ul className={`m-0 list-none p-0 ${swipeOn ? "oa-swipe-list" : ""}`}>
            {needsYou.map((x) => row(x))}
          </ul>
        )}
      </section>
      <section aria-labelledby="oa-fy-updates">
        <h3 className={GROUP}>
          <span id="oa-fy-updates">Updates</span>
          {anyUnread ? (
            <button
              type="button"
              className={`${LINK} font-[family-name:var(--oa-font-sans)] tracking-normal normal-case`}
              onClick={() => readAll.mutate(undefined)}
            >
              Mark all read
            </button>
          ) : (
            <span>{updates.length}</span>
          )}
        </h3>
        {updates.length === 0 && !more && (
          <p
            data-for-you-updates-empty=""
            className="m-0 px-[18px] py-3 text-left text-[13.5px] text-[var(--oa-text-muted)]"
          >
            No updates yet.
          </p>
        )}
        <ul className={`m-0 list-none p-0 ${swipeOn ? "oa-swipe-list" : ""}`}>
          {updates.map((x) => row(x))}
          {more && (
            <li className="border-t border-[var(--oa-divider)] px-3.5 py-2 text-center">
              <button
                type="button"
                data-for-you-more-updates=""
                aria-busy={more.busy || undefined}
                disabled={more.busy}
                onClick={more.load}
                className={`${LINK} min-h-8 disabled:opacity-60`}
              >
                Show more
              </button>
            </li>
          )}
          {firstBack && (
            <li className="border-t border-[var(--oa-divider)]">
              <button
                type="button"
                aria-expanded={showLater}
                data-for-you-later-line=""
                onClick={() => setShowLater((s) => !s)}
                className={`grid w-full cursor-pointer grid-cols-[24px_1fr] gap-[9px] border-0 bg-transparent px-3.5 py-2.5 text-left text-[14px] text-[var(--oa-text-muted)] ${phone ? "min-h-14" : ""}`}
              >
                <Glyph>{showLater ? "▾" : "▸"}</Glyph>
                <span className="min-w-0">
                  <b className="block leading-[1.35] font-medium text-[var(--oa-text-2)]">
                    Later ({later.length})
                  </b>
                  <small className="mt-px block text-[12.5px]">
                    {backText(firstBack.until)}
                  </small>
                </span>
              </button>
            </li>
          )}
          {showLater && later.map((x) => row(x, true))}
        </ul>
      </section>
      <OpenInboxFooter close={close} />
    </div>
  );
}

/**
 * #2943: iPhone or iPad Safari, not added to the Home Screen, has no web push.
 * Say what to do instead of hiding the ask silently (the nudge never shows on a
 * phone). Once something needs the person; "Not now" hides it as the nudge's does.
 */
function IosNote({ needsYou }: { needsYou: InboxItem[] }) {
  const [gone, setGone] = useState(nudgeDismissed);
  if (gone || needsYou.length === 0 || !iosNeedsHomeScreen()) return null;
  return (
    <div
      data-push-ios=""
      className="mx-3 my-2.5 flex items-center gap-2.5 rounded-[10px] bg-[var(--oa-accent-soft)] px-3 py-2.5 text-[13.5px]"
    >
      <span className="min-w-0 flex-1">{NOTIF_WORDS.iosHome}</span>
      <button
        type="button"
        className="flex-none cursor-pointer border-0 bg-transparent p-0 text-[13px] text-[var(--oa-accent-fg)] underline"
        onClick={() => {
          dismissNudge();
          setGone(true);
        }}
      >
        {PUSH_WORDS.notNow}
      </button>
    </div>
  );
}

/**
 * #3024: a one-line link to Settings, shown while something waits on the person
 * and this device is off. Turning it on, and every state that stops it, lives
 * on the Settings page, where the banner says what to do. Never on a phone.
 */
function PushNudge({ needsYou }: { needsYou: InboxItem[] }) {
  const userId = useMeId();
  const key = usePushKey(pushSupported() && needsYou.length > 0);
  const subs = usePushSubscriptions(!!key.data && pushSupported());
  const [on] = useThisBrowserOn(
    key.isError ? null : key.data,
    subs.isError ? [] : subs.data?.items,
    userId,
  );
  const go = useGo(() => {});
  if (!key.data || on !== false || needsYou.length === 0) return null;
  return (
    <a
      data-push-nudge=""
      href={FOR_YOU_SETTINGS}
      onClick={(e) => go(e, FOR_YOU_SETTINGS)}
      className="mx-3 my-2.5 flex items-center gap-2.5 rounded-[10px] bg-[var(--oa-accent-soft)] px-3 py-2.5 text-[13.5px] text-[var(--oa-accent-fg)] no-underline"
    >
      Get notified when something needs you · Settings
    </a>
  );
}

function Glyph({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="grid size-[22px] flex-none place-items-center justify-self-center rounded-[6px] border border-[var(--oa-border)] text-[12px] text-[var(--oa-text-2)]"
    >
      {children}
    </span>
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("");

function Face({ x }: { x: InboxItem }) {
  const a = x.actor;
  // Design: the product's agent tile, as in comments (animal on its presence colour; dashed when unlinked).
  if (a?.kind === "agent") return <AuthorFace a={a} />;
  if (a)
    return (
      <span
        aria-hidden="true"
        className="grid size-[22px] flex-none place-items-center justify-self-center rounded-full border border-[var(--oa-border)] bg-[var(--oa-sunken)] text-[9.5px] font-semibold"
      >
        {initials(a.name)}
      </span>
    );
  return (
    <Glyph>{x.kind === "away" ? "☾" : x.kind === "role" ? "⇄" : "•"}</Glyph>
  );
}

/** A waiting ask's calm mark: a clock and the server's duration. */
function Urgency({ x }: { x: InboxItem }) {
  const ms = waitMs(x);
  if (ms !== undefined) return <WaitMark ms={ms} />;
  return null;
}

/** #4554: the kinds the snooze API can put off and wake (asks, held requests, mentions). */
const SWIPE_KINDS: readonly InboxItem["kind"][] = ["ask", "request", "mention"];

/** "14:30", or "tomorrow at 8:00", or "Dec 14 at 8:00" (backText without its "Back"). */
const snoozeWhen = (iso: string) => backText(iso).replace(/^Back (at )?/, "");

/**
 * #4554 swipe left to snooze (inbox.swipe_snooze), as Design drew it
 * (cjAfvXMs7iv8Rccz v3): a Needs you row reveals 1 h and Pick time, a full
 * swipe snoozes an hour with Tomorrow and Undo; a Later row reveals Wake now.
 * Toasts come once the server agrees (the row has moved lists by then).
 */
function useRowSwipe(x: InboxItem, put: boolean | undefined) {
  const on = useFlag(INBOX_SWIPE_SNOOZE_FLAG);
  const snooze = useSnoozeItem();
  const wake = useWakeItem();
  const kindOk = SWIPE_KINDS.includes(x.kind);
  const snoozable =
    on &&
    kindOk &&
    !put &&
    x.level === "needs_you" &&
    !x.later &&
    !x.backFromLater;
  const wakeable = on && kindOk && !!put && !!x.later;
  const snoozeTo = (until: InboxSnoozeUntil, again = false) =>
    void snooze.mutateAsync({ id: x.id, until, again }).then(
      () =>
        toast({
          tone: "neutral",
          title: `${again ? "Updated to" : "Snoozed until"} ${snoozeWhen(snoozeUntilEstimate(until))}.`,
          secondary:
            until === "1h" && !again
              ? { label: "Tomorrow", onClick: () => snoozeTo("tomorrow", true) }
              : undefined,
          action: {
            label: "Undo",
            onClick: () => void wake.mutateAsync({ id: x.id }).catch(() => {}),
          },
        }),
      () => {},
    );
  const wakeNow = () => {
    const was = x.later?.until;
    void wake.mutateAsync({ id: x.id }).then(
      () =>
        toast({
          tone: "neutral",
          title: "Moved back to Needs you.",
          action:
            was && Date.parse(was) > Date.now()
              ? {
                  label: "Undo",
                  onClick: () =>
                    void snooze
                      .mutateAsync({ id: x.id, until: was })
                      .catch(() => {}),
                }
              : undefined,
        }),
      () => {},
    );
  };
  const inHours = (h: number) =>
    new Date(Date.now() + h * 60 * 60_000).toISOString();
  const picks: SwipePick[] = [
    {
      key: "1h",
      label: "In 1 hour",
      detail: clock(snoozeUntilEstimate("1h")),
      onSelect: () => snoozeTo("1h"),
    },
    {
      key: "3h",
      label: "In 3 hours",
      detail: clock(inHours(3)),
      onSelect: () => snoozeTo(inHours(3)),
    },
    {
      key: "morning",
      label: "Tomorrow morning",
      detail: clock(snoozeUntilEstimate("morning")),
      onSelect: () => snoozeTo("morning"),
    },
  ];
  const { row, tray } = useSwipe({
    enabled: snoozable || wakeable,
    kind: wakeable ? "wake" : "snooze",
    onCommit: wakeable ? wakeNow : () => snoozeTo("1h"),
    picks,
  });
  return {
    row,
    tray,
    wakeNow: wakeable ? wakeNow : undefined,
    /** The Later button's choices on a snoozable row (the design's three); undefined: the row keeps its own. */
    picks: snoozable ? picks : undefined,
  };
}

function Row({
  x,
  phone,
  put,
  open,
  close,
}: {
  x: InboxItem;
  phone: boolean;
  /** A row in the revealed Later list: muted, no actions. */
  put?: boolean;
  open: () => void;
  close: () => void;
}) {
  const go = useGo(close);
  const later = useLater();
  const swipe = useRowSwipe(x, put);
  const markRead = useMarkRead();
  const mute = useMute();
  const unmute = useUnmute();
  /** A mute keeps the row; the toast says so and can take it back. */
  const muteWith = (m: { kind: "agent" | "page"; id: string }, title: string) =>
    mute.mutate(m, {
      onError: (e) =>
        toast({ title: muteErrorCopy(e, "mute"), tone: "danger" }),
      onSuccess: () =>
        toast({
          title,
          tone: "neutral",
          action: {
            label: "Undo",
            onClick: () =>
              unmute.mutate(m, {
                onError: failedToast,
              }),
          },
        }),
    });
  const needs = x.level === "needs_you";
  const isUnread = unread(x);
  const isAsk = askComment(x) !== null || heldRequestId(x) !== null;
  const away = x.kind === "away";
  const agent =
    x.actor?.kind === "agent" && x.agentKey
      ? { id: x.agentKey, name: x.actor.name }
      : null;
  const page = away ? null : x.artifact;
  const href = safePath(x.href);
  // The whole row is the target: the title's control stretches over it.
  const stretch =
    "cursor-pointer border-0 bg-transparent p-0 text-left text-inherit no-underline outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-[var(--oa-focus)] focus-visible:after:ring-inset";
  const title = (
    <>
      {x.kind === "ask" ? askQuestion(x) : x.text}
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
    </>
  );
  const follow = (e: MouseEvent) => {
    if (isUnread) markRead.mutate([x.id]);
    go(e, x.href);
  };
  const urgency = needs && waitMs(x) !== undefined;
  const isOpenableNeedsYou =
    x.kind === "mention" || x.kind === "reply" || x.kind === "share";
  const acts =
    !put &&
    needs &&
    (urgency || x.backFromLater || isOpenableNeedsYou || !!swipe.picks);
  return (
    <li
      {...swipe.row}
      data-for-you-item={x.id}
      data-level={x.level}
      className={`relative grid grid-cols-[24px_1fr] gap-[9px] border-t border-[var(--oa-divider)] px-3.5 py-2.5 text-[14px] hover:bg-[var(--oa-sunken)] ${phone ? "min-h-14" : ""} ${put ? "text-[var(--oa-text-muted)]" : ""} ${swipe.row.className}`}
      style={
        needs && !put
          ? {
              ...swipe.row.style,
              boxShadow: "inset 3px 0 0 var(--oa-for-you-gold)",
            }
          : swipe.row.style
      }
    >
      {swipe.tray}
      <Face x={x} />
      {x.kind === "role" && x.role ? (
        // #3132: the handover card answers on the row; one click moves the role.
        <div className="min-w-0">
          <div className="leading-[1.35] font-semibold">
            <RoleCard card={x.role} />
          </div>
          <small className="mt-px block text-[12.5px] text-[var(--oa-text-muted)]">
            {contextLine(x)}
          </small>
        </div>
      ) : (
        <div className={`min-w-0 ${x.level === "update" ? "pr-7" : ""}`}>
          <div
            className={`block leading-[1.35] ${
              needs || isUnread
                ? "font-semibold"
                : "font-normal text-[var(--oa-text-2)]"
            }`}
          >
            {isAsk && !put ? (
              <button
                type="button"
                data-row-target=""
                className={stretch}
                onClick={open}
              >
                {title}
              </button>
            ) : href && !away ? (
              <a
                href={href}
                data-row-target=""
                className={stretch}
                onClick={follow}
              >
                {title}
              </a>
            ) : (
              title
            )}
          </div>
          <small className="mt-px block text-[12.5px] text-[var(--oa-text-muted)]">
            {swipe.wakeNow && x.later && `${backText(x.later.until)} · `}
            {contextLine(x)}
            {away && isUnread && (
              <>
                {" · "}
                {/* The contract can't fold rows yet: "Show them" marks the summary read, and the updates are listed below. */}
                <button
                  type="button"
                  className={`${LINK} relative z-[1] text-[12.5px]`}
                  onClick={() => markRead.mutate([x.id])}
                >
                  Show them
                </button>
              </>
            )}
          </small>
          {swipe.wakeNow && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-for-you-wake=""
                onClick={swipe.wakeNow}
                className={`${BTN} border-[var(--oa-border)] bg-[var(--oa-surface)] font-medium text-[var(--oa-text)]`}
              >
                Wake now
              </button>
            </div>
          )}
          {acts && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <Urgency x={x} />
              {x.backFromLater && (
                <span
                  className={`${CHIP} bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]`}
                >
                  Back from later
                </span>
              )}
              {/* A mention or promoted reply/share's one action: open it where it happened. */}
              {isOpenableNeedsYou && href && (
                <a
                  href={href}
                  onClick={follow}
                  className={`${BTN} border-[var(--oa-accent)] bg-[var(--oa-accent)] text-[var(--oa-accent-text)] no-underline`}
                >
                  Open
                </a>
              )}
              {swipe.picks ? (
                // #4554: under inbox.swipe_snooze, Later is on every row a swipe can snooze, with the design's times.
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      data-for-you-later=""
                      className={`${BTN} border-[var(--oa-border)] bg-[var(--oa-surface)] font-medium text-[var(--oa-text)]`}
                    >
                      Later <span aria-hidden="true">▾</span>
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="min-w-[180px]">
                    {swipe.picks.map((p) => (
                      <DropdownMenuItem
                        key={p.key}
                        onSelect={p.onSelect}
                        className="justify-between gap-4"
                      >
                        <span>{p.label}</span>
                        <span className="font-[family-name:var(--oa-font-mono)] text-[11px] text-[var(--oa-text-muted)]">
                          {p.detail}
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                canLater(x) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className={`${BTN} border-[var(--oa-border)] bg-[var(--oa-surface)] font-medium text-[var(--oa-text)]`}
                      >
                        Later <span aria-hidden="true">▾</span>
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      align="start"
                      className="min-w-[180px]"
                    >
                      <DropdownMenuItem
                        onSelect={() =>
                          later.mutate({ id: x.id, until: "hour" })
                        }
                      >
                        In an hour
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() =>
                          later.mutate({ id: x.id, until: "morning" })
                        }
                      >
                        Tomorrow morning
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )
              )}
            </div>
          )}
        </div>
      )}
      {x.level === "update" && !away && (isUnread || page || agent) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="More actions"
              data-for-you-more=""
              className={`absolute z-[1] grid cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-[var(--oa-text-muted)] outline-none hover:bg-[var(--oa-surface-2)] focus-visible:ring-2 focus-visible:ring-[var(--oa-focus)] ${phone ? "top-1.5 right-1.5 size-11" : "top-2 right-2 size-7"}`}
            >
              <span aria-hidden="true">⋯</span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[200px]">
            {isUnread && (
              <DropdownMenuItem onSelect={() => markRead.mutate([x.id])}>
                Mark as read
              </DropdownMenuItem>
            )}
            {/* A mute stops push only: the row stays, with a quiet confirmation. */}
            {page && (
              <DropdownMenuItem
                onSelect={() =>
                  muteWith(
                    { kind: "page", id: page.id },
                    "Stopped following this page.",
                  )
                }
              >
                Stop following this page
              </DropdownMenuItem>
            )}
            {agent && (
              <DropdownMenuItem
                onSelect={() =>
                  muteWith(
                    { kind: "agent", id: agent.id },
                    `Muted ${agent.name}. Its asks to you still show in For you.`,
                  )
                }
              >
                Mute {agent.name}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}

/** An ask row opened: its full card, the same one the page shows. Answering it returns to the list. */
function AskView({
  item,
  phone,
  close,
  back,
  onAnswerError,
}: {
  item: InboxItem;
  phone: boolean;
  close: () => void;
  /** `gone`: answered here or no longer there. */
  back: (gone: boolean) => void;
  onAnswerError: (message: string | null) => void;
}) {
  const page = item.artifact?.id ?? "";
  const cid = askComment(item);
  // The card loads through the comments API; the item never carries the options.
  const threads = useThreads(page, !!page);
  const drop = useDropItem();
  const go = useGo(close);
  const backRef = useRef<HTMLButtonElement>(null);
  const thread = threads.data?.threads.find((t) =>
    t.comments.some((c) => c.id === cid),
  );
  const c = thread?.comments.find((x) => x.id === cid);
  const waits = thread ? asksForMe([thread]).length > 0 : null;
  const sending = isSendingAsk(c?.ask);
  const waited = useRef(false);
  const gone = threads.isSuccess && !c;
  // Answered here (once the server confirms, so a refusal stays on screen to show its error), or gone: the row goes, back to the list.
  useEffect(() => {
    if (waits) waited.current = true;
    if ((waited.current && waits === false && !sending) || gone) {
      drop(item.id);
      back(true);
    }
  }, [waits, sending, gone, drop, item.id, back]);
  useEffect(() => backRef.current?.focus(), []);
  const href = safePath(item.href);
  // #2860: mute the asking agent right where its ask is.
  const agentMute = useMuteToggle(
    item.agentKey ? { kind: "agent", id: item.agentKey } : null,
    item.actor?.name ?? "this agent",
  );
  return (
    <section data-for-you-ask="" aria-labelledby="oa-for-you-title">
      <Header phone={phone} close={close}>
        {phone && <DialogTitle className="sr-only">For you</DialogTitle>}
        <button
          ref={backRef}
          id="oa-for-you-title"
          type="button"
          onClick={() => back(false)}
          className="flex-1 cursor-pointer border-0 bg-transparent p-0 text-left text-[length:var(--oa-text-md)] font-semibold text-[var(--oa-text)] outline-none focus-visible:underline"
        >
          <span aria-hidden="true">← </span>For you
        </button>
        {agentMute.available && agentMute.loaded && (
          <button
            type="button"
            data-ask-mute=""
            className={LINK}
            onClick={agentMute.toggle}
          >
            {agentMute.muted
              ? "Muted \u00b7 Unmute"
              : item.actor?.name
                ? `Mute ${item.actor.name}`
                : "Mute this agent"}
          </button>
        )}
        {href && (
          <a href={href} className={LINK} onClick={(e) => go(e, href)}>
            Open the page
          </a>
        )}
      </Header>
      <div className="flex flex-col gap-2 px-3 pt-2 pb-3">
        <span className="self-start empty:hidden">
          <Urgency x={item} />
        </span>
        {thread && c ? (
          <AskBlock
            artifactId={page}
            thread={thread}
            c={c}
            body={<Markdown body={c.body} />}
            onAnswerError={onAnswerError}
          />
        ) : threads.isError ? (
          // 403, 404 or comments off: say so; "Open the page" stays above.
          <div
            role="alert"
            className="py-4 text-center text-[var(--oa-text-2)]"
          >
            <p className="m-0 mb-2">Couldn't open this ask.</p>
            <button
              type="button"
              onClick={() => void threads.refetch()}
              className={`${BTN} border-[var(--oa-border)] bg-[var(--oa-surface)] font-medium text-[var(--oa-text)]`}
            >
              Try again
            </button>
          </div>
        ) : (
          <div
            aria-hidden="true"
            className="h-40 animate-pulse rounded-md bg-[var(--oa-sunken)] motion-reduce:animate-none"
          />
        )}
      </div>
    </section>
  );
}

/** A held request opened (#2577): the notice, read from R.agentAskHeld so it shows the current words. */
function HeldView({
  item,
  phone,
  close,
  back,
}: {
  item: InboxItem;
  phone: boolean;
  close: () => void;
  back: (gone: boolean) => void;
}) {
  const id = heldRequestId(item);
  const held = useHeld();
  const drop = useDropItem();
  const go = useGo(close);
  const backRef = useRef<HTMLButtonElement>(null);
  const req = held.data?.requests.find((r) => r.id === id);
  // Allowed elsewhere, lapsed or quieted: it is no longer held, so the row goes.
  const gone = held.isSuccess && !req;
  useEffect(() => {
    if (gone) {
      drop(item.id);
      back(true);
    }
  }, [gone, drop, item.id, back]);
  useEffect(() => backRef.current?.focus(), []);
  const href = safePath(item.href);
  return (
    <section data-for-you-held="" aria-labelledby="oa-for-you-title">
      <Header phone={phone} close={close}>
        {phone && <DialogTitle className="sr-only">For you</DialogTitle>}
        <button
          ref={backRef}
          id="oa-for-you-title"
          type="button"
          onClick={() => back(false)}
          className="flex-1 cursor-pointer border-0 bg-transparent p-0 text-left text-[length:var(--oa-text-md)] font-semibold text-[var(--oa-text)] outline-none focus-visible:underline"
        >
          <span aria-hidden="true">{"\u2190 "}</span>For you
        </button>
        {href && (
          <a href={href} className={LINK} onClick={(e) => go(e, href)}>
            Open the page
          </a>
        )}
      </Header>
      <div className="flex flex-col gap-2 px-3 pt-2 pb-3">
        {req ? (
          <HeldCard
            request={req}
            onGone={() => {
              drop(item.id);
              back(true);
            }}
          />
        ) : held.isError ? (
          <div
            role="alert"
            className="py-4 text-center text-[var(--oa-text-2)]"
          >
            <p className="m-0 mb-2">Couldn't open this request.</p>
            <button
              type="button"
              onClick={() => void held.refetch()}
              className={`${BTN} border-[var(--oa-border)] bg-[var(--oa-surface)] font-medium text-[var(--oa-text)]`}
            >
              Try again
            </button>
          </div>
        ) : (
          <div
            aria-hidden="true"
            className="h-40 animate-pulse rounded-md bg-[var(--oa-sunken)] motion-reduce:animate-none"
          />
        )}
      </div>
    </section>
  );
}

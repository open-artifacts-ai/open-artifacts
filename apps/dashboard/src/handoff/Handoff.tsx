import { R, ResolveSlugResultSchema } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { api } from "../api/client";
import { useFolder } from "../api/folders";
import { useArtifact } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { isStandalone } from "../foryou/push";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { NotFound } from "../pages/NotFound";
import { ArtifactLoader } from "../viewer/Loaders";
import {
  AUTO_FALLBACK_MS,
  AUTO_OPEN,
  appLink,
  clearPostLoginHandoff,
  clearWebStay,
  destination,
  type HandoffDestination,
  handoffPlatform,
  hasWebBypass,
  isManualButtonDestination,
  launch,
  markWebStay,
  matchesPostLoginHandoff,
  readAutoOpen,
  readPostLoginHandoff,
  readWebStay,
  writeAutoOpen,
} from "./browser";
import { HandoffIcon } from "./HandoffIcon";
import "./handoff.css";

type Platform = ReturnType<typeof handoffPlatform>;
type Destination = HandoffDestination;
const PlatformContext = createContext<Platform>(null);
const DestinationContext = createContext<Exclude<
  Destination,
  "library"
> | null>(null);
export const usePreferencesAvailable = () =>
  useContext(PlatformContext) === "desktop";
export const useHasHandoff = () => useContext(DestinationContext) !== null;

function subscribe(cb: () => void) {
  window.addEventListener("oa-desktop-ready", cb);
  return () => window.removeEventListener("oa-desktop-ready", cb);
}

export function Handoff({ children }: { children: ReactNode }) {
  const me = useMe();
  const enabled = useFlag("desktop.app");
  const native = useSyncExternalStore(
    subscribe,
    () => Boolean(window.oaDesktop),
    () => true,
  );
  const loc = useRouterState({ select: (s) => s.location });
  const platform =
    enabled && me.status === "authed" && !native && !isStandalone()
      ? handoffPlatform(location.hostname, !!me.me.instance.hosted, navigator)
      : null;
  const kind = platform && destination(loc.pathname);
  const linkTarget =
    kind && appLink(new URL(location.href), import.meta.env.DEV) ? kind : null;
  const manualTarget = isManualButtonDestination(linkTarget)
    ? linkTarget
    : null;
  const guestBlocked =
    me.status === "authed" &&
    me.me.user.role === "guest" &&
    (linkTarget === "inbox" ||
      (linkTarget === "library" &&
        !loc.pathname.toLowerCase().startsWith("/shared")));
  const key =
    linkTarget &&
    platform === "desktop" &&
    !guestBlocked &&
    !hasWebBypass(loc.searchStr)
      ? (loc.state.__TSR_key ?? loc.href)
      : null;

  // Sample once per visit. Switching the preference on in a manual card
  // must never re-open this page, including under React StrictMode.
  const [visit, setVisit] = useState<{ key: string | null; auto: boolean }>({
    key: null,
    auto: false,
  });
  if (visit.key !== key) {
    const postLogin =
      Boolean(key) && matchesPostLoginHandoff(loc.pathname, loc.searchStr);
    const shouldAuto =
      Boolean(key) && readAutoOpen() && (postLogin || !readWebStay());
    setVisit({ key, auto: shouldAuto });
  }

  useEffect(() => {
    if (me.status !== "authed") return;
    const normalizedPath = loc.pathname.toLowerCase();
    if (normalizedPath === "/sign-in" || normalizedPath.startsWith("/auth/")) {
      return;
    }
    if (key && matchesPostLoginHandoff(loc.pathname, loc.searchStr)) {
      clearPostLoginHandoff();
      clearWebStay();
    } else if (readPostLoginHandoff() !== null) {
      // Clear any stale marker on settled arrival at an unrelated or non-handoff
      // route (e.g. /settings) without touching the tab's stay-in-browser choice.
      clearPostLoginHandoff();
    }
  }, [me.status, key, loc.pathname, loc.searchStr]);

  useEffect(() => {
    const normalizedPath = loc.pathname.toLowerCase();
    if (normalizedPath === "/sign-in" || normalizedPath.startsWith("/auth/")) {
      return;
    }
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && readPostLoginHandoff() !== null) {
        // Restoring any non-auth route from bfcache (e.g. Back after a cancelled
        // OAuth click) does not rerun mount effects and is never a fresh login
        // completion; drop only the stale marker.
        clearPostLoginHandoff();
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [loc.pathname]);

  const stay = useCallback(() => {
    markWebStay();
    setVisit((prev) => ({ key: prev.key, auto: false }));
  }, []);

  return (
    <PlatformContext.Provider value={platform}>
      <DestinationContext.Provider value={manualTarget}>
        {key && linkTarget && visit.auto && visit.key === key ? (
          <Automatic key={key} kind={linkTarget} stay={stay} />
        ) : (
          children
        )}
      </DestinationContext.Provider>
    </PlatformContext.Provider>
  );
}

// Reserve the ordinary viewer header without exposing any session data or
// handoff controls before /me has answered. The viewer keeps fetching.
export function CheckingSession() {
  return (
    <div className="oa-viewer oa-handoff checking" aria-busy="true">
      <div className="identity">
        <HandoffIcon name="oa-mark" />
        Open Artifacts
      </div>
      <ArtifactLoader />
    </div>
  );
}

function Automatic({ kind, stay }: { kind: Destination; stay: () => void }) {
  const attempted = useRef(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (attempted.current) return;
    attempted.current = true;
    launch();
  }, []);

  // Only count focused, visible foreground time toward the 4-second fallback.
  // If Desktop or an OS protocol prompt steals focus (`blur` / `document.hidden`),
  // pause the timer; if focus/visibility returns to this tab (e.g. prompt canceled
  // or Desktop did not take over), resume counting and fall back cleanly with the
  // tab stay marker so reload never loops.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt resets the 4s fallback window when the user retries.
  useEffect(() => {
    let remaining = AUTO_FALLBACK_MS;
    let since: number | undefined;
    let timer: number | undefined;
    let blurred = false;

    function pause() {
      window.clearTimeout(timer);
      timer = undefined;
      if (since !== undefined) {
        remaining = Math.max(0, remaining - (Date.now() - since));
        since = undefined;
      }
    }

    function schedule() {
      if (document.hidden || blurred || timer !== undefined) return;
      if (remaining <= 0) {
        stay();
        return;
      }
      since = Date.now();
      timer = window.setTimeout(() => {
        timer = undefined;
        since = undefined;
        remaining = 0;
        if (!document.hidden && !blurred) stay();
      }, remaining);
    }

    function onVisibilityChange() {
      if (document.hidden) pause();
      else schedule();
    }

    function onBlur() {
      blurred = true;
      pause();
    }

    function onFocus() {
      blurred = false;
      schedule();
    }

    schedule();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [stay, attempt]);

  return (
    <main id="oa-main" className="oa-handoff launchpad">
      <Card
        kind={kind}
        stay={stay}
        auto
        onRetry={() => setAttempt((n) => n + 1)}
      />
    </main>
  );
}

export function OpenInApp({ title }: { title?: string }) {
  const kind = useContext(DestinationContext);
  const ios = useContext(PlatformContext) === "ios";
  const [open, setOpen] = useState(false);
  if (!kind) return null;
  return (
    <>
      <button
        className="oa-handoff launch"
        data-ios={ios || undefined}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
          launch();
        }}
      >
        <HandoffIcon name="launch" size={14} />
        Open in app
      </button>
      {!ios && <span aria-hidden="true" className="oa-handoff-separator" />}
      {open &&
        createPortal(
          <Manual kind={kind} title={title} stay={() => setOpen(false)} />,
          document.body,
        )}
    </>
  );
}

type CardProps = {
  kind: Destination;
  title?: string;
  stay: () => void;
  auto?: boolean;
  onRetry?: () => void;
};
function Manual(props: CardProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="oa-handoff overlay"
      aria-label="Open in app"
      onCancel={props.stay}
      onPointerUp={(e) => {
        if (e.target === e.currentTarget) props.stay();
      }}
    >
      <Card {...props} />
    </dialog>
  );
}

// Only foreground time counts. Switching into the native app suspends the timer.
function useStillHere(attempt: number) {
  const [expired, setExpired] = useState<number>();
  useEffect(() => {
    let remaining = AUTO_FALLBACK_MS;
    let since: number | undefined;
    let timer: number | undefined;
    function observe() {
      window.clearTimeout(timer);
      if (since !== undefined) remaining -= performance.now() - since;
      since = undefined;
      if (document.hidden) return;
      since = performance.now();
      timer = window.setTimeout(() => setExpired(attempt), remaining);
    }
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", observe);
    };
  }, [attempt]);
  return expired === attempt;
}

function Card({ kind, title, stay, auto = false, onRetry }: CardProps) {
  const prefs = usePreferencesAvailable();
  const [attempt, setAttempt] = useState(0);
  const slow = useStillHere(attempt);
  const pref = usePreference();
  const current = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (auto) current.current?.focus({ preventScroll: true });
  }, [auto]);
  return (
    <section className="box">
      <div className="identity">
        <HandoffIcon name="oa-mark" size={26} />
        Open Artifacts{!slow && <span className="launch-ring" />}
      </div>
      <div className="copy">
        <h2 aria-live="polite">
          {slow ? "Still here?" : "Opening in Open Artifacts..."}
        </h2>
        <p>
          {slow
            ? "If the app didn’t open, try again or keep working in this browser."
            : "If your browser asks, choose Open. You can also stay here."}
        </p>
      </div>
      <div className="target">
        <HandoffIcon
          name={
            kind === "inbox"
              ? "ic-bell"
              : kind === "folder"
                ? "folder"
                : "ic-doc"
          }
          size={19}
        />
        <div>
          {title ? <b title={title}>{title}</b> : <TargetTitle kind={kind} />}
          <small>{location.host}</small>
        </div>
      </div>
      <div className="actions">
        <button
          ref={current}
          type="button"
          className="action primary"
          onClick={stay}
        >
          Continue in browser
        </button>
        <button
          type="button"
          className="link"
          onClick={() => {
            setAttempt((n) => n + 1);
            onRetry?.();
            launch();
            current.current?.focus();
          }}
        >
          Try opening again
        </button>
      </div>
      {prefs && <Preference {...pref} />}
      {auto && pref.enabled && (
        <button
          type="button"
          className="link"
          onClick={() => {
            if (pref.save(false)) stay();
          }}
        >
          Turn off auto-open
        </button>
      )}
    </section>
  );
}

// Fetch just the destination label, without mounting a reader that could
// acknowledge unread activity behind the automatic launch screen.
function TargetTitle({ kind }: { kind: Destination }) {
  const parts = location.pathname.split("/");
  if (kind === "library") return <b>Library</b>;
  if (kind === "inbox") return <b>Inbox</b>;
  if (kind === "folder") return <FolderTitle id={parts[2]} />;
  if (kind === "slug")
    return (
      <SlugTitle handle={parts[1].replace(/^(@|%40)/, "")} slug={parts[2]} />
    );
  return <ArtifactTitle id={parts[2]} />;
}
function FolderTitle({ id }: { id: string }) {
  const folder = useFolder(id).data;
  const title = folder ? folder.name : "Folder";
  return <b title={title}>{title}</b>;
}
function ArtifactTitle({ id }: { id: string }) {
  const title = useArtifact(id).data?.title ?? "Open Artifacts";
  return <b title={title}>{title}</b>;
}
function SlugTitle({ handle, slug }: { handle: string; slug: string }) {
  const q = useQuery({
    queryKey: ["resolve-slug", handle.toLowerCase(), slug.toLowerCase()],
    queryFn: ({ signal }) =>
      api.get(R.resolveSlug(handle, slug), ResolveSlugResultSchema, signal),
    retry: false,
  });
  return q.data ? <ArtifactTitle id={q.data.id} /> : <b>{slug}</b>;
}

function usePreference() {
  const available = usePreferencesAvailable();
  const [enabled, setEnabled] = useState(() => readAutoOpen());
  const [failed, setFailed] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!available) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === AUTO_OPEN) {
        setEnabled(readAutoOpen());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [available]);

  function save(next: boolean) {
    const previous = enabled;
    setEnabled(next);
    setFailed(false);
    if (writeAutoOpen(next)) {
      setSavedNotice(
        next
          ? "Auto-open enabled for this browser."
          : "Auto-open turned off for this browser.",
      );
      return true;
    }
    setEnabled(previous);
    setSavedNotice(null);
    setFailed(true);
    return false;
  }
  return { enabled, save, failed, savedNotice };
}

function Preference({
  enabled,
  save,
  failed,
}: ReturnType<typeof usePreference>) {
  return (
    <>
      <button
        type="button"
        className="pref"
        role="switch"
        aria-checked={enabled}
        onClick={() => save(!enabled)}
      >
        <span>
          Always open Open Artifacts links in the Desktop app
          <small>Only in this browser for {location.host}.</small>
        </span>
        <i className="switch" aria-hidden="true" />
      </button>
      {failed && (
        <div className="error" role="alert">
          <HandoffIcon name="ic-info" />
          <span>
            Couldn’t save this preference. Check browser storage and try again.
          </span>
        </div>
      )}
    </>
  );
}

/**
 * #6175: Opening links card embedded inside redesigned Settings > Preferences.
 * Reuses the exact `usePreference` storage, cross-tab sync, and rollback logic.
 */
export function OpeningLinksSection() {
  const available = usePreferencesAvailable();
  const me = useMe();
  const pref = usePreference();
  if (!available) return null;
  const hosted = me.status === "authed" && Boolean(me.me.instance.hosted);
  return (
    <div className="oa-handoff setting" data-opening-links-section="">
      <button
        type="button"
        className="pref-card"
        role="switch"
        aria-checked={pref.enabled}
        onClick={() => pref.save(!pref.enabled)}
      >
        <span>
          <strong>Always open links in Desktop app</strong>
          <small>
            Only in this browser for {location.host}. Stored locally so other
            browsers and devices stay independent.
          </small>
        </span>
        <i className="switch" aria-hidden="true" />
      </button>

      {pref.savedNotice && (
        <div className="pref-saved" role="status" aria-live="polite">
          <svg
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3.5 8.5l3 3 6-7" />
          </svg>
          <span>{pref.savedNotice}</span>
        </div>
      )}

      {pref.failed && (
        <div className="error" role="alert">
          <HandoffIcon name="ic-info" />
          <span>
            Couldn’t save this preference. Check browser storage and try again.
          </span>
        </div>
      )}

      <div className="pref-detail-box">
        <div className="pref-detail-head">
          <span className="pref-detail-title">Matched link types</span>
          <span className="selfhost-chip">
            {hosted ? "Hosted workspace" : "Self-hosted custom origin"}
          </span>
        </div>
        <div>
          Artifacts (<code>/a/:id</code> and <code>/@handle/:slug</code>),
          folders (<code>/f/:id</code>), threads, and Inbox links. You can
          always choose Stay in browser if Desktop is unavailable.
        </div>
        {!hosted && (
          <div className="pref-selfhost-note">
            Custom self-hosted origin verified before handoff:{" "}
            <code>{location.origin}</code>.
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Settings -> Preferences (Design of Record RJyAniBj5HwMUCpE v4, #6092).
 */
export function Preferences() {
  const available = usePreferencesAvailable();
  const me = useMe();
  const pref = usePreference();
  useDocumentTitle(available ? "Preferences" : null);
  if (!available) return <NotFound />;
  const hosted = me.status === "authed" && Boolean(me.me.instance.hosted);
  return (
    <article className="oa-handoff setting" data-preferences-page="">
      <div>
        <h2>Preferences</h2>
        <p className="pref-note">
          Choose how Open Artifacts links behave in this browser.
        </p>
      </div>

      <h3>Opening links</h3>

      <button
        type="button"
        className="pref-card"
        role="switch"
        aria-checked={pref.enabled}
        onClick={() => pref.save(!pref.enabled)}
      >
        <span>
          <strong>Always open links in Desktop app</strong>
          <small>
            Only in this browser for {location.host}. Stored locally so other
            browsers and devices stay independent.
          </small>
        </span>
        <i className="switch" aria-hidden="true" />
      </button>

      {pref.savedNotice && (
        <div className="pref-saved" role="status" aria-live="polite">
          <svg
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3.5 8.5l3 3 6-7" />
          </svg>
          <span>{pref.savedNotice}</span>
        </div>
      )}

      {pref.failed && (
        <div className="error" role="alert">
          <HandoffIcon name="ic-info" />
          <span>
            Couldn’t save this preference. Check browser storage and try again.
          </span>
        </div>
      )}

      <div className="pref-detail-box">
        <div className="pref-detail-head">
          <span className="pref-detail-title">Matched link types</span>
          <span className="selfhost-chip">
            {hosted ? "Hosted workspace" : "Self-hosted custom origin"}
          </span>
        </div>
        <div>
          Artifacts (<code>/a/:id</code> and <code>/@handle/:slug</code>),
          folders (<code>/f/:id</code>), threads, and Inbox links. You can
          always choose Stay in browser if Desktop is unavailable.
        </div>
        {!hosted && (
          <div className="pref-selfhost-note">
            Custom self-hosted origin verified before handoff:{" "}
            <code>{location.origin}</code>.
          </div>
        )}
      </div>
    </article>
  );
}

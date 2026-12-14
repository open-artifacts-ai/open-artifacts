import { R, ResolveSlugResultSchema } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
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
import { AppLink } from "../library/AppLink";
import { NotFound } from "../pages/NotFound";
import {
  AUTO_OPEN,
  appLink,
  destination,
  handoffPlatform,
  launch,
  readAutoOpen,
} from "./browser";
import { HandoffIcon } from "./HandoffIcon";
import "./handoff.css";

type Platform = ReturnType<typeof handoffPlatform>;
type Destination = NonNullable<ReturnType<typeof destination>>;
const PlatformContext = createContext<Platform>(null);
const DestinationContext = createContext<Destination | null>(null);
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
  const folders = useFlag("folders.enabled");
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
  const target =
    kind &&
    (kind !== "folder" || folders) &&
    appLink(new URL(location.href), import.meta.env.DEV)
      ? kind
      : null;
  const key =
    target &&
    platform === "desktop" &&
    !(
      me.status === "authed" &&
      me.me.user.role === "guest" &&
      target === "inbox"
    )
      ? (loc.state.__TSR_key ?? loc.href)
      : null;

  // Sample once per visit. Switching the preference on in a manual card
  // must never re-open this page, including under React StrictMode.
  const [visit, setVisit] = useState<{ key: string | null; auto: boolean }>({
    key: null,
    auto: false,
  });
  if (visit.key !== key) setVisit({ key, auto: !!key && readAutoOpen() });
  return (
    <PlatformContext.Provider value={platform}>
      <DestinationContext.Provider value={target}>
        {key && target && visit.auto && visit.key === key ? (
          <Automatic
            key={key}
            kind={target}
            stay={() => setVisit({ key, auto: false })}
          />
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
      <section aria-label="Loading">
        <span className="launch-ring" />
        {[54, 98, 90, 68, 85].map((w) => (
          <div key={w} style={{ width: `${w}%` }} />
        ))}
      </section>
    </div>
  );
}

function Automatic({ kind, stay }: { kind: Destination; stay: () => void }) {
  const attempted = useRef(false);
  useEffect(() => {
    if (attempted.current) return;
    attempted.current = true;
    launch();
  }, []);
  return (
    <main id="oa-main" className="oa-handoff launchpad">
      <Card kind={kind} stay={stay} auto />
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
    let remaining = 4000;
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

function Card({ kind, title, stay, auto = false }: CardProps) {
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
  const memory = useFlag("memory.enabled");
  const title =
    folder && (folder.kind !== "sealed" || memory) ? folder.name : "Folder";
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
  const [enabled, setEnabled] = useState(() => available && readAutoOpen());
  const [failed, setFailed] = useState(false);
  function save(next: boolean) {
    try {
      localStorage.setItem(AUTO_OPEN, String(next));
      setEnabled(next);
      setFailed(false);
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  }
  return { enabled, save, failed };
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
        <i className="switch" />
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

export function Preferences() {
  const available = usePreferencesAvailable();
  const pref = usePreference();
  useDocumentTitle(available ? "Preferences" : null);
  if (!available) return <NotFound />;
  return (
    <article className="oa-handoff setting">
      <h2>Preferences</h2>
      <p className="note">Choose how Open Artifacts works in this browser.</p>
      <h3>Opening links</h3>
      <Preference {...pref} />
      <p className="note">
        Applies to artifacts, Inbox, folders and profile links. You can still
        continue in the browser each time.
      </p>
      <div>
        <AppLink className="link" href="/inbox">
          Preview next link <HandoffIcon name="launch" size={13} />
        </AppLink>
      </div>
    </article>
  );
}

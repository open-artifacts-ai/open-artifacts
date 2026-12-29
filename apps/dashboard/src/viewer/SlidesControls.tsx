import type { SlidesManifest } from "@oa/shared";
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  PanelsTopLeft,
  Radio,
} from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent,
  type MutableRefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Handoff, LiveStyle, SessionActions } from "./LiveControls";
import { fetchSlides, type SlideCommand, type SlideState } from "./slides";
import type { Broadcast } from "./usePresentation";

function Control({
  label,
  children,
  ...props
}: ComponentProps<"button"> & { label: string }) {
  return (
    <button type="button" aria-label={label} title={label} {...props}>
      <span>
        {children}
        <i>{label}</i>
      </span>
    </button>
  );
}

const HANDSHAKE_TIMEOUT_MS = 3_000;

export function SlidesControls({
  id,
  version,
  loaded,
  state,
  reading,
  setReading,
  send,
  onInteract,
  presenting,
  onPresent,
  onGoLive,
  canPresenter,
  onOpenPresenter,
  presenterError,
  live,
  dismissLiveMenuRef,
  deckOverride,
  locked = false,
}: {
  id: string;
  version: number;
  loaded: boolean;
  state?: SlideState;
  reading: boolean;
  setReading: (reading: boolean) => void;
  send: (command: SlideCommand) => void;
  onInteract: () => void;
  live?: Broadcast;
  /** Lets Shell dismiss an open live menu on Safari/WebKit native fullscreen exit before exiting presentation. */
  dismissLiveMenuRef?: MutableRefObject<(() => boolean) | null>;
  presenting: boolean;
  onPresent: () => void;
  /** Optional combined handler so editable slides flush before entering presentation and starting broadcast. */
  onGoLive?: () => void;
  canPresenter?: boolean;
  onOpenPresenter?: () => void;
  presenterError?: string | null;
  /** Optional live manifest override during manual Slides editing (#4232). */
  deckOverride?: SlidesManifest | null;
  /** An unsaved slide change must be settled first: no moving, reading or presenting (#5257). */
  locked?: boolean;
}) {
  const [fetchedDeck, setFetchedDeck] = useState<SlidesManifest | null>(null);
  const deck = deckOverride ?? fetchedDeck;
  const [manifestFailed, setManifestFailed] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const readingButton = useRef<HTMLButtonElement>(null);
  const presentButton = useRef<HTMLButtonElement>(null);
  const wasPresenting = useRef(false);

  useEffect(() => {
    if (!presenting && wasPresenting.current) presentButton.current?.focus();
    wasPresenting.current = presenting;
  }, [presenting]);

  useEffect(() => {
    if (deckOverride) return;
    const abort = new AbortController();
    void fetchSlides(id, version, abort.signal).then(
      (manifest) => {
        if (!abort.signal.aborted) setFetchedDeck(manifest);
      },
      () => {
        if (!abort.signal.aborted) setManifestFailed(true);
      },
    );
    return () => abort.abort();
  }, [id, version, deckOverride]);

  useEffect(() => {
    if (!loaded) return;
    send("state");
    const timeout = setTimeout(() => setTimedOut(true), HANDSHAKE_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [loaded, send]);

  useEffect(() => {
    if (reading && deck) heading.current?.focus();
  }, [reading, deck]);

  const closeReading = () => {
    setReading(false);
    readingButton.current?.focus();
  };
  const current =
    state && state.count === deck?.slides.length ? state : undefined;
  const canPrevious =
    !locked && !!current && (current.index > 0 || current.step > 0);
  const canNext =
    !locked &&
    !!current &&
    (current.index < current.count - 1 || current.step < current.steps);
  const move = (command: "previous" | "next") => {
    if (reading || !(command === "next" ? canNext : canPrevious)) return;
    onInteract();
    send(command);
  };
  const onKey = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (reading && event.key === "Escape") {
      event.preventDefault();
      closeReading();
    } else if (
      !reading &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      event.preventDefault();
      move(event.key === "ArrowLeft" ? "previous" : "next");
    }
  };
  const problem = manifestFailed
    ? "This version’s slide information couldn’t be read."
    : deck && !current && state
      ? "This deck’s slides don’t match slides.json."
      : deck && !current && timedOut
        ? "Slide controls aren’t available for this deck. You can still read slide text below or use the deck’s own navigation."
        : null;

  const row = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const session = useRef<HTMLButtonElement>(null);
  const broadcasting =
    live && (live.active || live.busy === "start") && live.busy !== "end";
  const watching = live?.active?.viewerCount ?? 0;
  const sessionLabel = `Live · ${watching} watching`;
  const position = current
    ? `Slide ${current.index + 1} of ${current.count}${current.steps ? `, step ${current.step} of ${current.steps}` : ""}`
    : "Loading slides…";
  useEffect(() => {
    if (!dismissLiveMenuRef) return;
    dismissLiveMenuRef.current =
      expanded && live?.mine && broadcasting
        ? () => {
            setExpanded(false);
            session.current?.focus();
            return true;
          }
        : null;
    return () => {
      dismissLiveMenuRef.current = null;
    };
  }, [dismissLiveMenuRef, expanded, live?.mine, broadcasting]);

  useEffect(() => {
    if (!expanded) return;
    if (!live?.mine || !broadcasting) {
      setExpanded(false);
      return;
    }
    function dismiss(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setExpanded(false);
      session.current?.focus();
    }
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [expanded, live?.mine, broadcasting]);

  // Measure the actual labels, including translated text and substituted fonts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Row content can change without resizing the observed bar.
  useLayoutEffect(() => {
    const bar = row.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    function fitLabels() {
      if (!bar) return;
      bar.removeAttribute("data-tight");
      if (bar.scrollWidth <= bar.clientWidth) return;
      bar.dataset.tight = "secondary";
      if (bar.scrollWidth > bar.clientWidth) bar.dataset.tight = "all";
    }
    // A font change can resize the labels without resizing the row. Measure
    // outside observer delivery and ignore sizes produced by our own collapse.
    const targets = [bar, ...bar.querySelectorAll("button > span, output")];
    const widths = () => targets.map((el) => el.getBoundingClientRect().width);
    let fitted: number[];
    function measure() {
      fitLabels();
      fitted = widths();
    }
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame || widths().every((width, i) => width === fitted[i])) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    });
    measure();
    for (const target of targets) observer.observe(target);
    let disposed = false;
    document.fonts?.ready.then(() => {
      if (!disposed) measure();
    });
    return () => {
      disposed = true;
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [
    position,
    watching,
    reading,
    presenting,
    broadcasting,
    !!live,
    !!live?.mine,
    !!deck,
    !!problem,
    canPresenter,
  ]);

  return (
    <>
      {reading && deck && (
        <section
          className="oa-slide-reader"
          aria-labelledby="oa-slide-reader-title"
          onKeyDown={onKey}
        >
          <h2 id="oa-slide-reader-title" ref={heading} tabIndex={-1}>
            Slide text
          </h2>
          <ol>
            {deck.slides.map((slide) => (
              <li key={slide.id}>
                <h3>{slide.title || "Untitled slide"}</h3>
                {slide.text && <p>{slide.text}</p>}
                {slide.alt.filter(Boolean).length > 0 && (
                  <ul aria-label="Image descriptions">
                    {slide.alt.filter(Boolean).map((alt, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: static manifest order, repeated alt is valid.
                      <li key={index}>{alt}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      <nav className="oa-slide-controls" aria-label="Slides" onKeyDown={onKey}>
        {!reading && problem && (
          <p className="oa-slide-problem" role="status">
            {problem}
          </p>
        )}

        {presenterError && (
          <p className="oa-slide-problem" role="alert">
            {presenterError}
          </p>
        )}
        {presenting && current && !canNext && (
          <div className="oa-slide-end" role="status">
            End of presentation
          </div>
        )}
        {live && (
          <LiveStyle presenting={presenting}>
            <Handoff live={live} />
            {live.mine && broadcasting && expanded && (
              <SessionActions id={id} live={live} />
            )}
          </LiveStyle>
        )}
        <div className="oa-slide-row" ref={row}>
          {!reading && (
            <>
              <Control
                label="Previous"
                className="navkey"
                aria-disabled={!canPrevious}
                onClick={() => move("previous")}
              >
                <ChevronLeft aria-hidden="true" />
              </Control>
              <Control
                label="Next"
                className="navkey"
                aria-disabled={!canNext}
                onClick={() => move("next")}
              >
                <ChevronRight aria-hidden="true" />
              </Control>
              {!problem && (
                <output aria-label={position}>
                  <span>{position}</span>
                  {current && (
                    <b aria-hidden="true">
                      {current.index + 1} / {current.count}
                    </b>
                  )}
                </output>
              )}
            </>
          )}
          <div className="push" />
          {live && !reading && (!problem || broadcasting) ? (
            broadcasting ? (
              <button
                type="button"
                ref={session}
                className="broadcast"
                aria-label={sessionLabel}
                title={sessionLabel}
                disabled={!live.mine}
                aria-expanded={expanded && live.mine}
                onClick={() => setExpanded(!expanded)}
              >
                <span>
                  <span className="light" />
                  Live · {watching}
                  <i>watching</i> ▾
                </span>
              </button>
            ) : (
              <Control
                label="Go live"
                disabled={locked || !live.ready || !!live.busy}
                onClick={() => {
                  onInteract();
                  if (onGoLive) {
                    onGoLive();
                  } else {
                    if (!presenting) onPresent();
                    live.start();
                  }
                }}
              >
                <Radio aria-hidden="true" />
              </Control>
            )
          ) : (
            deck &&
            !presenting && (
              <Control
                ref={readingButton}
                className={
                  reading
                    ? undefined
                    : current && current.count >= 100
                      ? "alt"
                      : "extra"
                }
                disabled={locked}
                label={reading ? "Back to slides" : "Read slide text"}
                aria-expanded={reading}
                onClick={() => {
                  onInteract();
                  if (reading) closeReading();
                  else setReading(true);
                }}
              >
                <BookOpen aria-hidden="true" />
              </Control>
            )
          )}
          {presenting && canPresenter && (!live?.active || live.mine) && (
            <Control
              label="Presenter view"
              className="alt"
              onClick={onOpenPresenter}
            >
              <PanelsTopLeft aria-hidden="true" />
            </Control>
          )}
          {!reading && current && (!presenting || !live?.mine) && (
            <Control
              ref={presentButton}
              className="ink extra"
              disabled={locked}
              label={presenting ? "Exit presentation" : "Present"}
              onClick={() => {
                onInteract();
                onPresent();
              }}
            >
              {presenting ? (
                <Minimize2 aria-hidden="true" />
              ) : (
                <Maximize2 aria-hidden="true" />
              )}
              {presenting && <b aria-hidden="true">Exit</b>}
            </Control>
          )}
        </div>
      </nav>
    </>
  );
}

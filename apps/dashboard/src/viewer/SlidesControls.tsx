import type { SlidesManifest } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  PanelsTopLeft,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { LiveActions, LiveStyle } from "./LiveControls";
import { fetchSlides, type SlideCommand, type SlideState } from "./slides";
import type { Broadcast } from "./usePresentation";

const CONTROL =
  "h-7 shrink-0 px-2.5 has-[>svg]:px-2.5 text-[length:var(--oa-text-sm)] [@media(max-width:600px)]:min-h-11 [@media(pointer:coarse)]:min-h-11";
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
  canPresenter,
  onOpenPresenter,
  presenterError,
  live,
  deckOverride,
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
  presenting: boolean;
  onPresent: () => void;
  canPresenter?: boolean;
  onOpenPresenter?: () => void;
  presenterError?: string | null;
  /** Optional live manifest override during manual Slides editing (#4232). */
  deckOverride?: SlidesManifest | null;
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
  const canPrevious = !!current && (current.index > 0 || current.step > 0);
  const canNext =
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

  if (live)
    return (
      <nav
        className="oa-slide-controls oa-live-controls"
        aria-label="Slides"
        onKeyDown={onKey}
      >
        <LiveStyle>
          <div className="slide-controls-bar">
            <div className="sc-group">
              <button
                type="button"
                className="oa-btn sm"
                disabled={!canPrevious}
                onClick={() => move("previous")}
              >
                ← Previous
              </button>
              <button
                type="button"
                className="oa-btn sm"
                disabled={!canNext}
                onClick={() => move("next")}
              >
                Next →
              </button>
              <span className="sc-pos">
                {current
                  ? `Slide ${current.index + 1} of ${current.count}`
                  : problem}
              </span>
            </div>
            <div className="sc-group">
              <LiveActions id={id} live={live} />
              {presenting && canPresenter && (!live.active || live.mine) && (
                <button
                  type="button"
                  className="oa-btn sm"
                  onClick={onOpenPresenter}
                >
                  Presenter view
                </button>
              )}
              {(!presenting || !live.mine) && (
                <button
                  ref={presentButton}
                  type="button"
                  className="oa-btn sm"
                  onClick={onPresent}
                >
                  {presenting ? "Exit presentation" : "Present"}
                </button>
              )}
              {presenterError && <span role="alert">{presenterError}</span>}
            </div>
          </div>
        </LiveStyle>
      </nav>
    );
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
        {!reading && (
          <>
            <Button
              variant="outline"
              className={CONTROL}
              aria-disabled={!canPrevious}
              onClick={() => move("previous")}
            >
              <ChevronLeft aria-hidden="true" /> Previous
            </Button>
            <Button
              variant="outline"
              className={CONTROL}
              aria-disabled={!canNext}
              onClick={() => move("next")}
            >
              Next <ChevronRight aria-hidden="true" />
            </Button>
            {!problem && (
              <span className="oa-slide-position" role="status">
                {current
                  ? `Slide ${current.index + 1} of ${current.count}${current.steps ? `, step ${current.step} of ${current.steps}` : ""}`
                  : "Loading slides…"}
              </span>
            )}
          </>
        )}
        {deck && !presenting && (
          <Button
            ref={readingButton}
            variant="ghost"
            className={CONTROL}
            aria-expanded={reading}
            onClick={() => {
              onInteract();
              if (reading) closeReading();
              else setReading(true);
            }}
          >
            {reading ? "Back to slides" : "Read slide text"}
          </Button>
        )}
        {!reading && current && (
          <Button
            ref={presentButton}
            variant={presenting ? "secondary" : "default"}
            className={CONTROL}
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
            {presenting ? "Exit presentation" : "Present"}
          </Button>
        )}
        {presenting && canPresenter && (
          <Button
            variant="outline"
            className={CONTROL}
            onClick={onOpenPresenter}
          >
            <PanelsTopLeft aria-hidden="true" /> Presenter view
          </Button>
        )}
        {presenting && presenterError && (
          <span className="oa-slide-problem" role="alert">
            {presenterError}
          </span>
        )}
        {presenting && current && !canNext && (
          <span className="oa-slide-end" role="status">
            End of presentation
          </span>
        )}
      </nav>
    </>
  );
}

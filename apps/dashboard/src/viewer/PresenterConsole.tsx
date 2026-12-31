import {
  type ArtifactSummary,
  PresenterNotesSchema,
  R,
  type SlidesManifest,
  viewerPath,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { api } from "../api/client";
import { useArtifact, useVersionInfo } from "../api/queries";
import { useCan } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { NotFound } from "../pages/NotFound";
import {
  frameLoad,
  loadArtifactFrame,
  newNonce,
  SANDBOX,
  safeContentUrl,
} from "./frame";
import { Handoff, LiveActions, LiveStyle } from "./LiveControls";
import { connectArtifactEvents, onWake } from "./liveEvents";
import { noteForSlide } from "./presenterNotes";
import {
  connectSlidesPresenterChannel,
  fetchSlides,
  parseSlideState,
  postSlideFrameCommand,
  type SlideState,
} from "./slides";
import { useContentUrl } from "./useContentUrl";
import { useBroadcast, usePresentationRoom } from "./usePresentation";
import "./presenter.css";

type Blank = "black" | "white" | null;

/** A second, sandboxed rendering of the same signed deck, positioned by the
 *  shell's nonce-bound slide protocol. It never receives speaker notes. */
export function PreviewFrame({
  url,
  target,
  title,
  onReady,
  reloadKey = 0,
  onState,
}: {
  url: string | null;
  target: { index: number; step: number } | null;
  title: string;
  onReady: () => void;
  reloadKey?: number;
  onState?: (state: SlideState, frame: HTMLIFrameElement) => void;
}) {
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [ready, setReady] = useState(false);
  const nonce = useRef<string | null>(null);
  const report = useRef(onState);
  report.current = onState;
  const readyCallback = useRef(onReady);
  readyCallback.current = onReady;
  const targetIndex = target?.index;
  const targetStep = target?.step;

  useEffect(() => {
    void reloadKey;
    if (!frame || !url) return;
    setReady(false);
    const load = loadArtifactFrame(frame, url);
    nonce.current = load.nonce;
    let disposed = false;
    const onLoad = () => {
      if (disposed) return;
      if (frameLoad(frame) !== load || !load.expected) {
        // A different document never receives this load's nonce or commands.
        disposed = true;
        nonce.current = null;
        setReady(false);
        frame.removeEventListener("load", onLoad);
        window.removeEventListener("message", onMessage);
        return;
      }
      load.expected = false;
      postSlideFrameCommand(frame, "state");
    };
    const onMessage = (event: MessageEvent) => {
      if (
        disposed ||
        frameLoad(frame) !== load ||
        event.source !== frame.contentWindow ||
        event.origin !== "null"
      )
        return;
      const state = parseSlideState(event.data, load.nonce);
      if (!state) return;
      report.current?.(state, frame);
      setReady(true);
      readyCallback.current();
    };
    frame.addEventListener("load", onLoad);
    window.addEventListener("message", onMessage);
    return () => {
      disposed = true;
      frame.removeEventListener("load", onLoad);
      window.removeEventListener("message", onMessage);
      nonce.current = null;
      frame.removeAttribute("src");
    };
  }, [frame, url, reloadKey]);

  useEffect(() => {
    if (frame && ready && targetIndex !== undefined && nonce.current)
      postSlideFrameCommand(frame, "goto", {
        index: targetIndex,
        step: targetStep,
      });
  }, [frame, ready, targetIndex, targetStep]);

  return (
    <div className="oa-presenter-preview">
      {url ? (
        <iframe
          key={reloadKey}
          ref={setFrame}
          title={title}
          sandbox={SANDBOX}
          referrerPolicy="no-referrer"
          tabIndex={-1}
          aria-hidden="true"
        />
      ) : (
        <p>Loading slide preview…</p>
      )}
    </div>
  );
}

const time = (seconds: number) =>
  `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

function PresenterContent({
  artifact,
  version,
  session,
}: {
  artifact: ArtifactSummary;
  version: number;
  session: string;
}) {
  const can = useCan(artifact);
  const me = useMe();
  const [activeVersion, setActiveVersion] = useState(version);
  const activeVersionRef = useRef(activeVersion);
  activeVersionRef.current = activeVersion;
  const activeContentRevRef = useRef(0);
  const [versionSyncRev, setVersionSyncRev] = useState(0);
  const info = useVersionInfo(artifact.id, version);
  const format =
    version === artifact.currentVersion ? artifact.format : info.data?.format;
  const content = useContentUrl(
    artifact.id,
    activeVersion,
    false,
    versionSyncRev,
  );
  const url = safeContentUrl(content.url);
  const [deck, setDeck] = useState<SlidesManifest | null>(null);
  const [deckFailed, setDeckFailed] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [notesFailed, setNotesFailed] = useState(false);
  const [state, setState] = useState<SlideState | null>(null);
  const [blank, setBlank] = useState<Blank>(null);
  const [connected, setConnected] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const desktop = navigator.userAgent.includes("Electron/");
  const [paused, setPaused] = useState(false);
  const pausedAt = useRef<number | null>(null);
  const startedAt = useRef(Date.now());
  const [clock, setClock] = useState("");
  const [jump, setJump] = useState("");
  const channel = useRef<ReturnType<
    typeof connectSlidesPresenterChannel
  > | null>(null);
  const peerIdRef = useRef<string | null>(null);
  useDocumentTitle(`${artifact.title} — Presenter`);

  useEffect(() => {
    const tick = () => {
      setSeconds(
        Math.floor(
          ((pausedAt.current ?? Date.now()) - startedAt.current) / 1000,
        ),
      );
      setClock(
        new Date().toLocaleTimeString("en-US", {
          hour: "2-digit",
          minute: "2-digit",
        }),
      );
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    void versionSyncRev;
    if (!can.edit || me.status !== "authed" || format !== "slides") return;
    const abort = new AbortController();
    setDeckFailed(false);
    setNotesFailed(false);
    void fetchSlides(artifact.id, activeVersion, abort.signal).then(
      (result) => {
        if (!abort.signal.aborted) setDeck(result);
      },
      () => {
        if (!abort.signal.aborted) setDeckFailed(true);
      },
    );
    void api
      .get(
        R.presenterNotes(artifact.id, activeVersion),
        z.object({ notes: PresenterNotesSchema }),
        abort.signal,
      )
      .then(
        (result) => {
          if (!abort.signal.aborted) setNotes(result.notes);
        },
        () => {
          if (!abort.signal.aborted) setNotesFailed(true);
        },
      );
    return () => abort.abort();
  }, [artifact.id, activeVersion, versionSyncRev, can.edit, me.status, format]);

  useEffect(() => {
    if (!can.edit || me.status !== "authed" || format !== "slides") return;
    let missedPings = 0;
    const peerId = newNonce();
    peerIdRef.current = peerId;
    const connection = connectSlidesPresenterChannel(
      artifact.id,
      version,
      session,
      "presenter",
      (message) => {
        if (message.type === "state") {
          missedPings = 0;
          setState(message.state);
          setBlank(message.blank);
          setConnected(true);
          const nextVersion = message.version;
          const nextContentRev = message.contentRev;
          const versionChanged =
            nextVersion !== undefined &&
            nextVersion !== activeVersionRef.current;
          const revChanged =
            nextContentRev !== undefined &&
            nextContentRev !== activeContentRevRef.current;
          if (versionChanged || revChanged) {
            if (nextVersion !== undefined) {
              activeVersionRef.current = nextVersion;
              setActiveVersion(nextVersion);
            }
            if (nextContentRev !== undefined) {
              activeContentRevRef.current = nextContentRev;
            }
            setVersionSyncRev((rev) => rev + 1);
          }
        } else if (message.type === "version") {
          missedPings = 0;
          const versionChanged = message.version !== activeVersionRef.current;
          const revChanged =
            message.contentRev !== undefined &&
            message.contentRev !== activeContentRevRef.current;
          if (!versionChanged && !revChanged) return;
          activeVersionRef.current = message.version;
          if (message.contentRev !== undefined) {
            activeContentRevRef.current = message.contentRev;
          }
          setActiveVersion(message.version);
          setVersionSyncRev((rev) => rev + 1);
        } else if (message.type === "notes") {
          missedPings = 0;
          setNotes(message.notes);
        } else if (message.type === "bye") {
          missedPings = 0;
          setConnected(false);
          setBlank(null);
        }
      },
    );
    channel.current = connection;
    const sendReady = () => {
      connection.send({
        type: "ready",
        version: activeVersionRef.current,
        contentRev: activeContentRevRef.current,
        peerId,
      });
    };
    const sendBye = () => {
      connection.send({ type: "bye", peerId });
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) sendBye();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) sendReady();
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    sendReady();
    const ping = setInterval(() => {
      missedPings += 1;
      sendReady();
      if (missedPings >= 4) {
        setConnected(false);
        setBlank(null);
      }
    }, 1000);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      clearInterval(ping);
      sendBye();
      connection.close();
      channel.current = null;
      peerIdRef.current = null;
    };
  }, [artifact.id, version, session, can.edit, me.status, format]);

  if (
    version !== artifact.currentVersion &&
    (info.data === null || info.isError)
  )
    return <NotFound />;
  if (format !== undefined && format !== "slides") return <NotFound />;
  if (me.status === "loading")
    return (
      <main className="oa-presenter-loading">Loading presenter view…</main>
    );
  if (!can.edit || me.status !== "authed") return <NotFound />;

  const current =
    connected && deck && state && deck.slides.length === state.count
      ? state
      : null;
  const pairedState =
    connected && state && (!deck || deck.slides.length === state.count)
      ? state
      : null;
  const now = current ? deck?.slides[current.index] : null;
  const nextTarget =
    current &&
    (current.step < current.steps
      ? { index: current.index, step: current.step + 1 }
      : current.index + 1 < current.count
        ? { index: current.index + 1, step: 0 }
        : null);
  const next = nextTarget ? deck?.slides[nextTarget.index] : null;
  const send = (
    command: "next" | "previous" | "first" | "last" | "goto",
    index?: number,
  ) =>
    channel.current?.send({
      type: "command",
      command,
      ...(index !== undefined && { target: { index, step: 0 } }),
      ...(peerIdRef.current && { peerId: peerIdRef.current }),
    });
  const setAudienceBlank = (color: Blank) =>
    channel.current?.send({
      type: "blank",
      color,
      ...(peerIdRef.current && { peerId: peerIdRef.current }),
    });
  if (me.me.user.role !== "guest" && !desktop && format === "slides")
    return (
      <LiveConsole
        artifact={artifact}
        url={url}
        deck={deck}
        notes={notes}
        seconds={seconds}
        paired={pairedState}
        pairedBlank={!!blank}
        send={send}
        toggleBlank={() => setAudienceBlank(blank ? null : "black")}
        onReady={content.onLoad}
        failed={deckFailed || notesFailed}
      />
    );
  const resetStage = () => {
    startedAt.current = pausedAt.current ?? Date.now();
    setSeconds(0);
    setAudienceBlank(null);
  };
  const submitJump = (event: React.FormEvent) => {
    event.preventDefault();
    const page = Number(jump);
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > (deck?.slides.length ?? 0)
    )
      return;
    send("goto", page - 1);
    setJump("");
  };

  return (
    <main
      className="oa-presenter"
      data-desktop={desktop || undefined}
      aria-label="Presenter view"
    >
      {desktop ? (
        <header className="desktop-presenter-toolbar">
          <strong>Presenter · {artifact.title}</strong>
          <span>
            Slide{" "}
            {current ? `${current.index + 1} / ${current.count}` : "— / —"}
          </span>
          <time>{time(seconds)}</time>
          <button
            type="button"
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent("oa-presenter-command", { detail: "swap" }),
              )
            }
          >
            Swap displays
          </button>
          <button
            type="button"
            className="end"
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent("oa-presenter-command", { detail: "end" }),
              )
            }
          >
            End
          </button>
        </header>
      ) : (
        <header className="oa-presenter-head">
          <span className="oa-presenter-kicker">PRESENTER</span>
          <strong>{artifact.title}</strong>
          <span title="Current time">{clock}</span>
          <time title="Elapsed time">{time(seconds)}</time>
          <span>
            {current ? `${current.index + 1} / ${current.count}` : "— / —"}
          </span>
        </header>
      )}
      {!connected && (
        <p role="status" className="oa-presenter-connection">
          {state
            ? "Audience window disconnected."
            : "Waiting for the audience window…"}
        </p>
      )}
      {deckFailed && (
        <p role="alert" className="oa-presenter-connection">
          Slide information is unavailable.
        </p>
      )}
      {deck && state && deck.slides.length !== state.count && (
        <p role="alert" className="oa-presenter-connection">
          This version’s slide information does not match its player.
        </p>
      )}
      {notesFailed && (
        <p role="alert" className="oa-presenter-connection">
          Speaker notes are unavailable.
        </p>
      )}
      <div className="oa-presenter-grid">
        <section className="oa-presenter-current" aria-label="Now showing">
          <h2>
            {desktop ? "Current Slide (On External Display)" : "NOW SHOWING"}
          </h2>
          <PreviewFrame
            onReady={content.onLoad}
            url={url}
            reloadKey={versionSyncRev}
            target={
              current ? { index: current.index, step: current.step } : null
            }
            title="Current slide preview"
          />
          {desktop && (
            <nav aria-label="Presentation controls">
              <button
                type="button"
                disabled={!current}
                onClick={() => send("previous")}
              >
                ← Prev
              </button>
              <button
                type="button"
                className="next"
                disabled={!nextTarget}
                onClick={() => send("next")}
              >
                Next →
              </button>
              <span>
                Timer: {time(seconds)} ·{" "}
                <button
                  type="button"
                  onClick={() => {
                    if (pausedAt.current === null)
                      pausedAt.current = Date.now();
                    else {
                      startedAt.current += Date.now() - pausedAt.current;
                      pausedAt.current = null;
                    }
                    setPaused(pausedAt.current !== null);
                  }}
                >
                  {paused ? "Resume" : "Pause"}
                </button>{" "}
                ·{" "}
                <button type="button" onClick={resetStage}>
                  Reset
                </button>
              </span>
            </nav>
          )}
        </section>
        <div className="oa-presenter-side">
          <section aria-label="Up next">
            <h2>
              {desktop
                ? nextTarget && current
                  ? "Next Slide (" +
                    (nextTarget.index + 1) +
                    " / " +
                    current.count +
                    ")"
                  : "Next Slide"
                : "UP NEXT"}
            </h2>
            <div hidden={!nextTarget}>
              <PreviewFrame
                onReady={content.onLoad}
                url={url}
                reloadKey={versionSyncRev}
                target={nextTarget}
                title="Next slide preview"
              />
            </div>
            {current && !nextTarget && (
              <div className="oa-presenter-end">End of deck</div>
            )}
            {!desktop && next && (
              <p className="oa-presenter-next-title">{next.title}</p>
            )}
          </section>
          <section className="oa-presenter-notes" aria-label="Speaker notes">
            <h2>SPEAKER NOTES</h2>
            <div>
              {now ? noteForSlide(notes, now.id) : "Waiting for slide…"}
            </div>
          </section>
          {!desktop && (
            <form className="oa-presenter-jump" onSubmit={submitJump}>
              <label htmlFor="oa-presenter-page">JUMP</label>
              <input
                id="oa-presenter-page"
                type="number"
                min="1"
                max={deck?.slides.length}
                value={jump}
                onChange={(event) => setJump(event.target.value)}
              />
              <span>/ {deck?.slides.length ?? "—"}</span>
              <Button type="submit" variant="outline" disabled={!current}>
                Go
              </Button>
            </form>
          )}
        </div>
      </div>
      {!desktop && (
        <nav
          className="oa-presenter-controls"
          aria-label="Presentation controls"
        >
          <div>
            <Button
              variant="outline"
              onClick={() => send("previous")}
              disabled={!current}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              onClick={() => send("next")}
              disabled={!current}
            >
              Next
            </Button>
          </div>
          <div>
            <Button
              variant="outline"
              aria-pressed={blank === "black"}
              onClick={() =>
                setAudienceBlank(blank === "black" ? null : "black")
              }
            >
              Black
            </Button>
            <Button
              variant="outline"
              aria-pressed={blank === "white"}
              onClick={() =>
                setAudienceBlank(blank === "white" ? null : "white")
              }
            >
              White
            </Button>
            <Button variant="outline" onClick={resetStage}>
              Reset
            </Button>
            <a
              href={viewerPath(artifact.id, activeVersion)}
              target="_blank"
              rel="noreferrer"
            >
              Open deck
            </a>
          </div>
        </nav>
      )}
    </main>
  );
}

/** Losing editor access ends the loaded content lifecycle, so a later grant
 * starts with fresh signed URLs rather than remounting expired previews. */
function EditablePresenter(props: {
  artifact: ArtifactSummary;
  version: number;
  session: string;
}) {
  const can = useCan(props.artifact);
  return can.edit ? <PresenterContent {...props} /> : <NotFound />;
}

export function PresenterConsole({
  id,
  version,
  session,
}: {
  id: string;
  version: number;
  session: string;
}) {
  const me = useMe();
  const artifact = useArtifact(id);
  if (artifact.isLoading || me.status === "loading")
    return (
      <main className="oa-presenter-loading">Loading presenter view…</main>
    );
  if (!artifact.data || artifact.error || me.status !== "authed")
    return <NotFound />;
  return (
    <EditablePresenter
      key={`${me.me.user.id}:${id}:${version}:${session}`}
      artifact={artifact.data}
      version={version}
      session={session}
    />
  );
}

function LiveConsole({
  artifact,
  url,
  deck,
  notes,
  seconds,
  paired,
  pairedBlank,
  send,
  toggleBlank,
  onReady,
  failed,
}: {
  artifact: ArtifactSummary;
  url: string | null;
  deck: SlidesManifest | null;
  notes: Record<string, string>;
  seconds: number;
  paired: SlideState | null;
  pairedBlank: boolean;
  send: (cmd: "previous" | "next") => void;
  toggleBlank: () => void;
  onReady: () => void;
  failed: boolean;
}) {
  const room = usePresentationRoom(artifact.id);
  const { receive, disconnect, hello } = room;
  const [phone, setPhone] = useState(
    () => window.matchMedia("(max-width:640px)").matches,
  );
  const [preview, setPreview] = useState<SlideState>();
  const [blank, setBlank] = useState(false);
  const frame = useRef<HTMLIFrameElement | null>(null);
  useEffect(() => {
    const mq = window.matchMedia("(max-width:640px)");
    const update = () => setPhone(mq.matches);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    const down = () => {
      hello(false);
      disconnect(true);
    };
    const socket = connectArtifactEvents({
      id: artifact.id,
      embed: false,
      onEvent: (e) => {
        if (e.type === "live_presentation") receive(e.presentation);
        if (e.type === "hello") hello(true);
      },
      onGone: () => {
        receive(null);
        location.reload();
      },
      onDown: down,
    });
    // A phone may have been backgrounded before the first hello.
    const offWake = onWake(socket.retry);
    return () => {
      socket.close();
      offWake();
    };
  }, [artifact.id, receive, disconnect, hello]);
  const live = useBroadcast(artifact.id, room, preview, blank);
  const remote = live.mine ? null : live.active;
  const target = remote ?? (!live.active ? paired : null);
  const black = remote?.blank ?? (!live.active && paired ? pairedBlank : blank);
  useEffect(() => {
    if (remote) setBlank(remote.blank);
    else if (!live.active && paired) setBlank(pairedBlank);
  }, [remote, live.active, paired, pairedBlank]);
  const current = target ?? preview;
  const index = current?.index ?? 0;
  const slide = deck?.slides[index];
  const next = deck?.slides[index + 1];
  const count = `${index + 1} / ${deck?.slides.length ?? paired?.count ?? preview?.count ?? "…"}`;
  function move(command: "previous" | "next") {
    if (!live.active && paired) send(command);
    else if (frame.current) postSlideFrameCommand(frame.current, command);
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (remote || e.defaultPrevented || e.metaKey || e.altKey || e.ctrlKey)
        return;
      if (e.key.toLowerCase() === "b") {
        if (!live.active && paired) toggleBlank();
        else setBlank((value) => !value);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const cmd = e.key === "ArrowLeft" ? "previous" : "next";
        if (!live.active && paired) send(cmd);
        else if (frame.current) postSlideFrameCommand(frame.current, cmd);
      } else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [remote, live.active, paired, send, toggleBlank]);
  const screen = (
    <div className="pr-preview">
      <PreviewFrame
        url={url}
        target={target ?? null}
        title="Current slide preview"
        onReady={onReady}
        onState={(state, el) => {
          frame.current = el;
          setPreview(state);
        }}
      />
      {black && <div className="pr-blank-badge">Screen blanked (B)</div>}
    </div>
  );
  const details = (
    <>
      <div className="pr-next">
        <div>
          <div className="pr-next-k">Up next</div>
          <strong>{next?.title ?? "End of presentation"}</strong>
        </div>
        {next && !phone && (
          <span>
            {index + 2} / {deck?.slides.length}
          </span>
        )}
      </div>
      <div className="pr-notes">
        <div className="pr-notes-k">Speaker notes (editor only)</div>
        {slide ? noteForSlide(notes, slide.id) : "Waiting for slide…"}
      </div>
    </>
  );
  return (
    <LiveStyle>
      <main
        aria-label="Presenter view"
        className={phone ? "phone-remote" : "pc-console"}
      >
        {phone ? (
          <header className="pr-head">
            <LiveActions
              live={live}
              id={artifact.id}
              meta={
                <span className="pr-meta">
                  <strong>{count}</strong>
                  <time>{time(seconds)}</time>
                </span>
              }
            />
          </header>
        ) : (
          <header className="pc-head">
            <div className="sc-group">
              <span className="pr-next-k">Presenter</span>
              <strong>{artifact.title}</strong>
              <span className="sc-pos">
                {time(seconds)} · Slide {count}
              </span>
            </div>
            <div className="sc-group">
              <LiveActions id={artifact.id} live={live} />
            </div>
          </header>
        )}
        <Handoff live={live} />
        {failed && (
          <p role="alert">Slide information or speaker notes unavailable.</p>
        )}
        <div className={phone ? "pr-body" : "pc-grid"}>
          <div>
            {!phone && (
              <div className="pr-notes-k">
                {live.active
                  ? `Now showing to ${live.active.viewerCount} viewers`
                  : "Current slide"}
              </div>
            )}
            {screen}
          </div>
          <div className={phone ? "pr-info" : "pr-body"}>{details}</div>
        </div>
        {phone && (
          <nav aria-label="Presentation controls" className="pr-dock">
            <button
              type="button"
              className="pr-btn"
              disabled={!!remote || !preview}
              onClick={() => move("previous")}
            >
              ← Prev
            </button>
            <button
              type="button"
              className={`pr-btn${black ? " active" : ""}`}
              disabled={!!remote}
              aria-pressed={black}
              onClick={() =>
                !live.active && paired ? toggleBlank() : setBlank(!blank)
              }
            >
              {black ? "Unblank" : "Blank"}
            </button>
            <button
              type="button"
              className="pr-btn primary"
              disabled={!!remote || !preview}
              onClick={() => move("next")}
            >
              Next →
            </button>
          </nav>
        )}
      </main>
    </LiveStyle>
  );
}

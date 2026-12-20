import { useCallback, useEffect, useRef, useState } from "react";
import { safeContentUrl } from "./frame";
import { LiveStyle } from "./LiveControls";
import { PreviewFrame } from "./PresenterConsole";
import { postSlideFrameCommand, type SlideState } from "./slides";
import { useContentUrl } from "./useContentUrl";
import type { Room } from "./usePresentation";

export function LiveAudience({
  room,
  id,
  version,
}: {
  room: Room;
  id: string;
  version: number;
}) {
  const content = useContentUrl(id, version);
  const [state, set] = useState<SlideState>();
  const [paused, pause] = useState(false);
  const [hidden, hide] = useState(false);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const start = useRef<number | undefined>(undefined);
  const s = room.snapshot;
  const blank = s?.active && s.blank && !paused;
  const reconnecting = room.down || !room.connected;
  const fading = !paused && !blank && !reconnecting && s?.active;
  const move = useCallback((command: "previous" | "next") => {
    if (frame.current) {
      pause(true);
      postSlideFrameCommand(frame.current, command);
    }
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function wake() {
      hide(false);
      clearTimeout(timer);
      if (fading) timer = setTimeout(() => hide(true), 3000);
    }
    function key(e: KeyboardEvent) {
      wake();
      if (
        !s?.active ||
        blank ||
        reconnecting ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey
      )
        return;
      if (e.key === "ArrowLeft") move("previous");
      if (e.key === "ArrowRight") move("next");
    }
    wake();
    window.addEventListener("pointermove", wake);
    window.addEventListener("pointerdown", wake);
    window.addEventListener("keydown", key);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", key);
    };
  }, [move, fading, s?.active, blank, reconnecting]);
  const count = state ? `${state.index + 1}/${state.count}` : "";
  const sep = <span className="aud-sep">·</span>;
  const name = <span className="aud-name">{s?.presenterName}</span>;
  return (
    <LiveStyle>
      <main className="live-stage">
        <PreviewFrame
          url={safeContentUrl(content.url)}
          target={paused ? null : s}
          title="Live slides"
          onReady={content.onLoad}
          onState={(value, el) => {
            frame.current = el;
            set(value);
          }}
        />
        <div
          className="live-cover"
          style={{ background: blank ? "black" : undefined }}
          onTouchStart={(e) => {
            start.current = e.touches[0]?.clientX;
          }}
          onTouchEnd={(e) => {
            const delta =
              (e.changedTouches[0]?.clientX ?? 0) - (start.current ?? 0);
            if (s?.active && !blank && !reconnecting && Math.abs(delta) > 45)
              move(delta > 0 ? "previous" : "next");
          }}
        />
        <div className="aud-pill-wrap" data-idle={!!fading && hidden}>
          <div
            className={
              "aud-pill" +
              (reconnecting || paused ? " paused" : !s?.active ? " ended" : "")
            }
          >
            {reconnecting ? (
              <span className="aud-label">
                <span className="warn-dot" />
                Reconnecting to live session…
              </span>
            ) : !s?.active ? (
              <>
                <span>Presentation ended</span>
                <button
                  type="button"
                  className="aud-cta ghost"
                  onClick={() => {
                    const u = new URL(location.href);
                    u.searchParams.delete("live");
                    location.assign(u);
                  }}
                >
                  Browse slides
                </button>
              </>
            ) : blank ? (
              <span className="aud-label">
                <span className="live-dot" />
                Live{sep}
                {name}
                {sep}
                <span>Screen blanked</span>
              </span>
            ) : (
              <>
                {paused ? (
                  <span className="aud-label">
                    <span className="warn-dot" />
                    Following paused{sep}Slide {count}
                  </span>
                ) : (
                  <>
                    <span className="aud-label">
                      <span className="live-dot" />
                      Live{sep}Following {name}
                    </span>
                    <span style={{ opacity: 0.75 }}>{count}</span>
                  </>
                )}
                <span className="aud-mini-nav">
                  <button
                    type="button"
                    className="aud-ico-btn"
                    aria-label="Previous slide"
                    onClick={() => move("previous")}
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    className="aud-ico-btn"
                    aria-label="Next slide"
                    onClick={() => move("next")}
                  >
                    ›
                  </button>
                </span>
                {paused && (
                  <button
                    type="button"
                    className="aud-cta"
                    onClick={() => pause(false)}
                  >
                    Re-sync to presenter
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </main>
    </LiveStyle>
  );
}

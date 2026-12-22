import { type ReactNode, useEffect, useState } from "react";
import type { Broadcast, Room } from "./usePresentation";
import { useTheme } from "./useTheme";
import "./livePresentation.css";

export function LiveStyle({
  children,
  presenting,
}: {
  children: ReactNode;
  presenting?: boolean;
}) {
  const theme = useTheme();
  return (
    <div className="oa-live" data-theme={presenting ? "dark" : theme}>
      {children}
    </div>
  );
}
export function JoinBanner({ room }: { room: Room }) {
  const [dismissed, dismiss] = useState("");
  const s = room.snapshot;
  if (!s?.active || dismissed === s.sessionId) return null;
  return (
    <LiveStyle>
      <div className="live-banner" role="status">
        <div className="lb-left">
          <span className="live-dot" />
          <span className="lb-text">
            <strong>{s.presenterName}</strong> is presenting live{" "}
            <span className="muted">({s.viewerCount} watching)</span>
          </span>
        </div>
        <div className="lb-right">
          <button
            type="button"
            className="oa-btn sm primary"
            onClick={() => {
              const u = new URL(location.href);
              u.searchParams.set("live", "1");
              location.assign(u);
            }}
          >
            Join live
          </button>
          <button
            type="button"
            className="oa-btn sm ghost"
            aria-label="Dismiss live banner"
            onClick={() => dismiss(s.sessionId)}
          >
            ×
          </button>
        </div>
      </div>
    </LiveStyle>
  );
}
export function Handoff({ live }: { live: Broadcast }) {
  const { active, mine, busy, error } = live;
  return (
    <>
      {active && !mine && busy !== "start" && (
        <div className="handoff-strip">
          <span>
            Presenting live from another device ({active.viewerCount} watching)
          </span>
          <button
            type="button"
            className="oa-btn sm"
            disabled={!!busy || !live.ready}
            onClick={live.start}
          >
            Take control here
          </button>
        </div>
      )}
      {error && (
        <div className="handoff-strip" role="alert">
          {error}
          {mine && (
            <button type="button" className="oa-btn sm" onClick={live.retry}>
              Retry sync
            </button>
          )}
        </div>
      )}
    </>
  );
}
export function LiveActions({
  live,
  id,
  meta,
}: {
  live: Broadcast;
  id: string;
  meta?: ReactNode;
}) {
  const { active, busy } = live;
  if ((!active && busy !== "start") || busy === "end")
    return (
      <>
        <button
          type="button"
          className="oa-btn sm primary"
          disabled={!live.ready || !!busy}
          onClick={live.start}
        >
          ● Go live
        </button>
        {meta}
      </>
    );
  return (
    <>
      <span className="live-pill">
        <span className="live-dot" />
        Live · {active?.viewerCount ?? 0}
        {!meta && " watching"}
      </span>
      {meta}
      <SessionActions live={live} id={id} compact={!!meta} />
    </>
  );
}

export function SessionActions({
  live,
  id,
  compact = false,
}: {
  live: Broadcast;
  id: string;
  compact?: boolean;
}) {
  const { mine, busy } = live;
  const [feedback, set] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => set(""), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(
        `${location.origin}/a/${encodeURIComponent(id)}?live=1`,
      );
      set("Copied ✓");
    } catch {
      set("Copy failed");
    }
  }
  return (
    <div className="sc-group">
      <button
        type="button"
        className="oa-btn sm"
        aria-label="Copy live link"
        onClick={copy}
      >
        {feedback || (compact ? "Link" : "Copy live link")}
      </button>
      {(mine || busy === "start") && (
        <button
          type="button"
          className="oa-btn sm danger-outline"
          aria-label="End live"
          disabled={!!busy}
          onClick={live.end}
        >
          {compact ? "End" : "End live"}
        </button>
      )}
    </div>
  );
}

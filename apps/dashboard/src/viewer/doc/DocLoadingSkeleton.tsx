import { Button } from "@oa/ui/shadcn";
import { useEffect, useRef, useState } from "react";
import { RetryIcon } from "../SlowNotice";

export const SKELETON_GRACE_MS = 150;
export const LOADER_DELAY_MS = 300;
export const LOAD_TIMEOUT_MS = 10_000;
const FADE_IN_MS = 180;

export type DocLoadingPhase = "grace" | "skeleton" | "timeout";

export function useDocLoadingPhase(synced: boolean): {
  phase: DocLoadingPhase | null;
  retry: () => void;
} {
  const [phase, setPhase] = useState<DocLoadingPhase | null>(
    synced ? null : "grace",
  );
  const [attempt, setAttempt] = useState(0);
  const syncedOnce = useRef(synced);
  if (synced) syncedOnce.current = true;

  useEffect(() => {
    if (syncedOnce.current) {
      setPhase(null);
      return;
    }

    if (attempt === 0) {
      setPhase("grace");
      const skelTimer = setTimeout(
        () => setPhase("skeleton"),
        SKELETON_GRACE_MS,
      );
      const timeoutTimer = setTimeout(
        () => setPhase("timeout"),
        LOAD_TIMEOUT_MS,
      );
      return () => {
        clearTimeout(skelTimer);
        clearTimeout(timeoutTimer);
      };
    }

    setPhase("skeleton");
    const timeoutTimer = setTimeout(() => setPhase("timeout"), LOAD_TIMEOUT_MS);
    return () => clearTimeout(timeoutTimer);
  }, [attempt]);

  useEffect(() => {
    if (synced) {
      syncedOnce.current = true;
      setPhase(null);
    }
  }, [synced]);

  const retry = () => {
    if (syncedOnce.current) return;
    setPhase("skeleton");
    setAttempt((n) => n + 1);
  };

  return { phase: syncedOnce.current ? null : phase, retry };
}

export function useShowConnecting(phase: DocLoadingPhase | null): boolean {
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (phase === "skeleton") {
      const t = setTimeout(
        () => setShow(true),
        LOADER_DELAY_MS - SKELETON_GRACE_MS,
      );
      return () => clearTimeout(t);
    }
    setShow(false);
  }, [phase]);

  return show;
}

export function DocLoadingSkeleton({
  phase,
  onRetry,
}: {
  phase: DocLoadingPhase;
  onRetry: () => void;
}) {
  if (phase === "grace") {
    return (
      <div
        className="oa-doc-loading-grace"
        role="status"
        aria-busy="true"
        aria-label="Loading document"
      />
    );
  }

  if (phase === "timeout") {
    return (
      <div className="oa-doc-timeout" role="alert">
        <h3 className="oa-doc-timeout-h">Taking longer than usual</h3>
        <p className="oa-doc-timeout-p">
          This document hasn't finished syncing yet.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          data-doc-retry=""
        >
          {RetryIcon}
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div
      className="oa-doc-skel"
      role="status"
      aria-busy="true"
      aria-label="Loading document"
      style={{ animationDuration: `${FADE_IN_MS}ms` }}
    >
      <div className="oa-doc-skel-group">
        <div className="oa-doc-skel-line" style={{ width: "94%" }} />
        <div className="oa-doc-skel-line" style={{ width: "100%" }} />
        <div className="oa-doc-skel-line" style={{ width: "68%" }} />
      </div>
      <div className="oa-doc-skel-h2" />
      <div className="oa-doc-skel-group">
        <div className="oa-doc-skel-line" style={{ width: "98%" }} />
        <div className="oa-doc-skel-line" style={{ width: "88%" }} />
        <div className="oa-doc-skel-line" style={{ width: "52%" }} />
      </div>
      <div className="oa-doc-skel-group oa-doc-skel-fade">
        <div className="oa-doc-skel-line" style={{ width: "92%" }} />
        <div className="oa-doc-skel-line" style={{ width: "41%" }} />
      </div>
    </div>
  );
}

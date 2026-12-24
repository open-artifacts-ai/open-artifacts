import { DASHBOARD_AUTO_RELOAD_FLAG, STALE_TAB_RELOAD_FLAG } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import type { RouterHistory } from "@tanstack/react-router";
import { RotateCcw, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { dashboardBuild, PRELOAD_FAILURE } from "../api/dashboardBuild";
import { useFlag, useMePassiveQuery } from "../api/useFlag";
import { installAutoReload, shouldSuppressStaleNotice } from "./autoReload";
import {
  type ReloadState,
  reloadState,
  watchReloadSafety,
} from "./reloadSafety";
import "./staleTabNotice.css";

export function StaleTabNotice({ history }: { history?: RouterHistory } = {}) {
  const enabled = useFlag(STALE_TAB_RELOAD_FLAG);
  const autoReload = useFlag(DASHBOARD_AUTO_RELOAD_FLAG);
  const client = useQueryClient();
  const viewerId = useMePassiveQuery().data?.user.id ?? "";
  const viewerIdRef = useRef(viewerId);
  viewerIdRef.current = viewerId;
  const build = useSyncExternalStore(
    dashboardBuild.subscribe,
    dashboardBuild.snapshot,
  );
  const [fallbackBuild, setFallbackBuild] = useState<string | null>(null);
  useEffect(() => {
    if (!autoReload || !build || build === PRELOAD_FAILURE) return;
    if (fallbackBuild === build) return;
    return installAutoReload({
      build,
      client,
      getViewerId: () => viewerIdRef.current,
      history,
      onFallback: setFallbackBuild,
    });
  }, [autoReload, build, client, history, fallbackBuild]);
  if (!build) return null;
  if (autoReload) {
    return shouldSuppressStaleNotice(build, fallbackBuild) ? null : (
      <Notice build={build} />
    );
  }
  return enabled ? <Notice build={build} /> : null;
}

function Notice({ build }: { build: string }) {
  const client = useQueryClient();
  const viewerId = useMePassiveQuery().data?.user.id ?? "";
  const bar = useRef<HTMLElement>(null);
  const reloading = useRef(false);
  const [state, setState] = useState<ReloadState>({
    hidden: true,
    blocked: null,
  });
  const [announcement, announce] = useState("");
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const update = () => {
      const next = reloadState(client, el, viewerId);
      setState((prev) =>
        prev.hidden === next.hidden && prev.blocked === next.blocked
          ? prev
          : next,
      );
    };
    update();
    return watchReloadSafety(client, el, update);
  }, [client, viewerId]);

  const message =
    build === PRELOAD_FAILURE
      ? "Page couldn’t load fully."
      : "Update available";
  const reason =
    state.blocked === "draft"
      ? "Finish your edits before reloading."
      : state.blocked === "saving"
        ? "Waiting for changes to save."
        : null;
  // This live region stays mounted while a sheet hides the visual notice.
  useEffect(() => {
    if (!state.hidden) announce(message);
  }, [state.hidden, message]);

  function reload() {
    if (
      !bar.current ||
      reloading.current ||
      state.hidden ||
      state.blocked !== null
    )
      return;
    const current = reloadState(client, bar.current, viewerId);
    if (current.hidden || current.blocked) {
      setState(current);
      return;
    }
    reloading.current = true;
    window.location.reload();
  }
  return (
    <>
      <span className="sr-only" role="status">
        {announcement}
      </span>
      <section
        ref={bar}
        className="oa-reload-notice"
        aria-label="App update"
        aria-hidden={state.hidden}
        data-oa-keep-selection=""
      >
        <RotateCcw size={15} strokeWidth={1.75} aria-hidden="true" />
        <span className="msg">
          {reason ? (
            <>
              <b>{message}</b>
              <small id="oa-reload-reason">{reason}</small>
            </>
          ) : (
            message
          )}
        </span>
        <button
          type="button"
          className="reload"
          disabled={state.hidden || state.blocked !== null}
          aria-describedby={reason ? "oa-reload-reason" : undefined}
          onClick={reload}
        >
          Reload
        </button>
        <button
          type="button"
          className="dismiss"
          aria-label="Dismiss update"
          title="Dismiss this update"
          onClick={dashboardBuild.dismiss}
        >
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </section>
    </>
  );
}

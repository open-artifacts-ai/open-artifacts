import { randomUUID } from "node:crypto";
import type { ThemePreference } from "@oa/desktop-core";
import type { SwipeHistoryState } from "../preload/swipe-nav.ts";
import type { WorkspaceContents } from "./workspace-ipc.ts";

type Frame = WorkspaceContents["mainFrame"] & {
  executeJavaScript?(source: string): Promise<unknown>;
};
export function workspaceDocument(
  contents: WorkspaceContents,
  source: string,
  mac: boolean,
  authorized: () => boolean,
  getHistory: () => SwipeHistoryState = () => ({
    canGoBack: false,
    canGoForward: false,
  }),
  getThemePreference?: () => ThemePreference,
) {
  let current: string | undefined;
  let lastHistory: SwipeHistoryState | undefined;
  let lastTheme: ThemePreference | undefined;
  let readyPromise: Promise<void> | undefined;
  let resolveReady: (() => void) | undefined;
  function settleReady() {
    resolveReady?.();
    resolveReady = undefined;
    readyPromise = undefined;
  }
  function reset() {
    current = undefined;
    lastHistory = undefined;
    lastTheme = undefined;
    settleReady();
  }
  function setTheme(preference: ThemePreference) {
    if (!current || !authorized()) return;
    if (lastTheme === preference) return;
    lastTheme = preference;
    const frame: Frame = contents.mainFrame;
    void frame
      .executeJavaScript?.(
        `window[${JSON.stringify(current)}]?.setTheme(${JSON.stringify(preference)})`,
      )
      ?.catch(() => {});
  }
  function setHistory(history: SwipeHistoryState) {
    if (!current || !authorized()) return;
    if (
      lastHistory &&
      lastHistory.canGoBack === history.canGoBack &&
      lastHistory.canGoForward === history.canGoForward
    )
      return;
    lastHistory = {
      canGoBack: history.canGoBack === true,
      canGoForward: history.canGoForward === true,
    };
    const frame: Frame = contents.mainFrame;
    void frame
      .executeJavaScript?.(
        `window[${JSON.stringify(current)}]?.setHistory(${JSON.stringify(lastHistory.canGoBack)},${JSON.stringify(lastHistory.canGoForward)})`,
      )
      ?.catch(() => {});
  }
  function cancelSwipe() {
    if (!current || !authorized()) return;
    const frame: Frame = contents.mainFrame;
    void frame
      .executeJavaScript?.(`window[${JSON.stringify(current)}]?.cancelSwipe()`)
      ?.catch(() => {});
  }
  function cancelUncommittedSwipe() {
    if (!current || !authorized()) return;
    const frame: Frame = contents.mainFrame;
    void frame
      .executeJavaScript?.(
        `window[${JSON.stringify(current)}]?.cancelUncommittedSwipe()`,
      )
      ?.catch(() => {});
  }
  async function notify(
    dispatch: (payload: unknown, frame: Frame) => Promise<unknown>,
  ) {
    const frame: Frame = contents.mainFrame;
    if (!source || !frame.executeJavaScript || !authorized()) return;
    const initialHistory = getHistory();
    const initialTheme = getThemePreference?.();
    if (current) {
      await frame
        .executeJavaScript(`window[${JSON.stringify(current)}]?.changed()`)
        .catch(() => {});
      setHistory(initialHistory);
      if (initialTheme !== undefined) setTheme(initialTheme);
      return;
    }
    const key = randomUUID();
    current = key;
    settleReady();
    readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const finishReady = () => {
      if (current === key) settleReady();
    };
    lastHistory = {
      canGoBack: initialHistory.canGoBack === true,
      canGoForward: initialHistory.canGoForward === true,
    };
    lastTheme = initialTheme;
    const api = `window[${JSON.stringify(key)}]`;
    const active = () =>
      current === key && authorized() && frame === contents.mainFrame;
    try {
      // The script is bundled with the app, never supplied by a document.
      // Scope the receiver to this navigation, even for same-origin reloads.
      await frame.executeJavaScript(`(()=>{if(window!==top||location.origin!==${JSON.stringify(frame.origin)})return;
        ${source}
        Workspace.install(${JSON.stringify(key)},${mac},${JSON.stringify(lastHistory)},${JSON.stringify(initialTheme)});
      })()`);
      finishReady();
      while (active()) {
        const payload = await frame.executeJavaScript(`${api}.next()`);
        if (!active()) return;
        let reply: string;
        try {
          const data = await dispatch(payload, frame);
          reply = JSON.stringify(data === undefined ? [true] : [true, data]);
        } catch {
          reply = "[false,null]";
        }
        if (!active()) return;
        await frame.executeJavaScript(`${api}.reply(...${reply})`);
      }
    } catch {
      // A replacement document destroys pending script evaluations.
      if (current === key) reset();
    } finally {
      finishReady();
    }
  }
  async function ensureReady(
    dispatch: (payload: unknown, frame: Frame) => Promise<unknown>,
  ) {
    const frame: Frame = contents.mainFrame;
    if (!source || !frame.executeJavaScript || !authorized()) return;
    if (!current) {
      void notify(dispatch);
    }
    if (readyPromise) {
      await readyPromise;
    }
  }
  return {
    notify,
    ensureReady,
    reset,
    setHistory,
    setTheme,
    cancelSwipe,
    cancelUncommittedSwipe,
  };
}

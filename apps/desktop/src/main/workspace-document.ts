import { randomUUID } from "node:crypto";
import type {
  SwipeDirection,
  SwipeHistoryState,
} from "../preload/swipe-nav.ts";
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
) {
  let current: string | undefined;
  let lastHistory: SwipeHistoryState | undefined;
  function reset() {
    current = undefined;
    lastHistory = undefined;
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
  function noteHardwareWheel() {
    if (!current || !authorized()) return;
    const frame: Frame = contents.mainFrame;
    void frame
      .executeJavaScript?.(
        `window[${JSON.stringify(current)}]?.noteHardwareWheel()`,
      )
      ?.catch(() => {});
  }
  function noteHardwareCmdArrow(direction: SwipeDirection) {
    if (!current || !authorized()) return;
    const frame: Frame = contents.mainFrame;
    void frame
      .executeJavaScript?.(
        `window[${JSON.stringify(current)}]?.noteHardwareCmdArrow(${JSON.stringify(direction)})`,
      )
      ?.catch(() => {});
  }
  async function notify(
    dispatch: (payload: unknown, frame: Frame) => Promise<unknown>,
  ) {
    const frame: Frame = contents.mainFrame;
    if (!source || !frame.executeJavaScript || !authorized()) return;
    const initialHistory = getHistory();
    if (current) {
      await frame
        .executeJavaScript(`window[${JSON.stringify(current)}]?.changed()`)
        .catch(() => {});
      setHistory(initialHistory);
      return;
    }
    const key = randomUUID();
    current = key;
    lastHistory = {
      canGoBack: initialHistory.canGoBack === true,
      canGoForward: initialHistory.canGoForward === true,
    };
    const api = `window[${JSON.stringify(key)}]`;
    const active = () =>
      current === key && authorized() && frame === contents.mainFrame;
    try {
      // The script is bundled with the app, never supplied by a document.
      // Scope the receiver to this navigation, even for same-origin reloads.
      await frame.executeJavaScript(`(()=>{if(window!==top||location.origin!==${JSON.stringify(frame.origin)})return;
        ${source}
        Workspace.install(${JSON.stringify(key)},${mac},${JSON.stringify(lastHistory)});
      })()`);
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
    }
  }
  return {
    notify,
    reset,
    setHistory,
    cancelSwipe,
    cancelUncommittedSwipe,
    noteHardwareWheel,
    noteHardwareCmdArrow,
  };
}

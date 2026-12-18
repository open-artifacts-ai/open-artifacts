import { randomUUID } from "node:crypto";
import type { WorkspaceContents } from "./workspace-ipc.ts";

type Frame = WorkspaceContents["mainFrame"] & {
  executeJavaScript?(source: string): Promise<unknown>;
};
export function workspaceDocument(
  contents: WorkspaceContents,
  source: string,
  mac: boolean,
  authorized: () => boolean,
) {
  let current: string | undefined;
  function reset() {
    current = undefined;
  }
  async function notify(
    dispatch: (payload: unknown, frame: Frame) => Promise<unknown>,
  ) {
    const frame: Frame = contents.mainFrame;
    if (!source || !frame.executeJavaScript || !authorized()) return;
    if (current) {
      await frame
        .executeJavaScript(`window[${JSON.stringify(current)}]?.changed()`)
        .catch(() => {});
      return;
    }
    const key = randomUUID();
    current = key;
    const api = `window[${JSON.stringify(key)}]`;
    const active = () =>
      current === key && authorized() && frame === contents.mainFrame;
    try {
      // The script is bundled with the app, never supplied by a document.
      // Scope the receiver to this navigation, even for same-origin reloads.
      await frame.executeJavaScript(`(()=>{if(window!==top||location.origin!==${JSON.stringify(frame.origin)})return;
        ${source}
        Workspace.install(${JSON.stringify(key)},${mac});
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
  return { notify, reset };
}

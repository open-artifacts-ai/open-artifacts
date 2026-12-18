import { webPreferencesForZone } from "@oa/desktop-core";
import type { FindUpdate } from "../preload/find.ts";
import { computeContentViewBounds } from "./desktop-runtime.ts";
import type { ElectronModuleLike } from "./electron-main.ts";
import type { Rect } from "./tray-window.ts";

type View = InstanceType<ElectronModuleLike["WebContentsView"]>;
type Contents = View["webContents"];
type Window = InstanceType<ElectronModuleLike["BrowserWindow"]>;
type Result = {
  requestId: number;
  activeMatchOrdinal: number;
  matches: number;
  selectionArea: Rect;
  finalUpdate: boolean;
};
type Session = {
  owner: Contents;
  view: View;
  query: string;
  requestId?: number;
  matches?: number;
  bounds?: Rect;
  frameOffset?: { x: number; y: number };
  shadow?: string;
  layout: number;
};

const url = "app://desktop/#find";
const nextFrame = "new Promise(resolve => requestAnimationFrame(resolve))";
const stopWatching = 'document.dispatchEvent(new Event("oa-find-unwatch"))';

// Only read geometry from the top-level workspace. Never put the query, app
// chrome, or a reference to the Find renderer in the document being searched.
const pageElement = `(() => {
  for (const selector of [".oa-viewer .oa-doc-scroll", ".oa-viewer iframe.oa-vframe[data-painted]", ".oa-viewer .oa-vmain", ".oa-viewer .oa-vbody", "#oa-main"]) {
    for (const element of document.querySelectorAll(selector)) {
      if (element.closest("[inert]")) continue;
      const {width, height} = element.getBoundingClientRect();
      if (height > 0 && width > 0) return element;
    }
  }
})()`;
const pageFrame = `(async () => {
  ${stopWatching};
  // Responsive viewer controls can reflow in the frame after a resize.
  await ${nextFrame};
  const element = ${pageElement};
  if (!element) return;
  const {top, left, right} = element.getBoundingClientRect();
  return [top, left, right];
})()`;

function isFrame(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
  );
}

export function findBounds(
  width: number,
  height: number,
  zoom: number,
  frame: unknown,
): Rect {
  const inset = width <= 520 ? 10 : 12;
  const available = width - 2 * inset;
  let top = 0,
    right = width,
    space = available;
  if (isFrame(frame)) {
    const [y, start, end] = frame;
    top = Math.max(0, Math.min(height - 44 - 2 * inset, Math.round(y * zoom)));
    right = Math.min(width, Math.round(end * zoom));
    space = right - Math.max(0, Math.round(start * zoom)) - 2 * inset;
    if (space < Math.min(available, 240)) {
      space = available;
      right = width;
    }
  }
  const barWidth = width <= 520 ? space : Math.min(378, space);
  return {
    x: right - inset - barWidth,
    y: top + inset,
    width: barWidth,
    height: 44,
  };
}

// Transparent WebContentsView pixels still intercept clicks. Paint only the
// shadow outside its bounds in the workspace. The rectangular hole keeps the
// rounded corners from casting a second shadow inside the native view.
function shadowCss({ x, y, width, height }: Rect, zoom: number) {
  return `@media screen { :root::after {
    content: ""; pointer-events: none; position: fixed; z-index: 2147483647;
    top: ${y / zoom}px; left: ${x / zoom}px; width: ${width}px; height: ${height}px;
    transform-origin: top left; transform: scale(${1 / zoom}); border-radius: 10px;
    clip-path: polygon(evenodd, -100% -100%, 200% -100%, 200% 200%, -100% 200%, -100% -100%,
      0 0, 100% 0, 100% 100%, 0 100%, 0 0);
    box-shadow: var(--oa-shadow-2, 0 0 0 1px #848b95, 0 4px 14px #14181e0f), 0 7px 21px -8px #11192f38;
  }}`;
}

export function createFindBar(
  electron: ElectronModuleLike,
  window: Window,
  preloadPath: string,
  active: (owner: Contents) => boolean,
  onInput: (event: unknown, input: unknown) => void,
  testRendering: { offscreen?: boolean; backgroundThrottling?: boolean },
) {
  let current: Session | undefined;
  let last: { owner: Contents; query: string } | undefined;

  function send(session: Session, update: FindUpdate) {
    if (session === current && !session.view.webContents.isDestroyed())
      session.view.webContents.send?.("find:changed", update);
  }

  function removeShadow(owner: Contents, key?: string) {
    if (key && !owner.isDestroyed())
      void owner.removeInsertedCSS?.(key).catch(() => {});
  }

  function clear(session: Session) {
    const { owner, requestId } = session;
    session.requestId = undefined;
    owner.stopFindInPage?.("clearSelection");
    if (requestId === undefined) return;
    // Chromium can paint the active marker *after* a stop issued in the
    // same frame as the result. Clear it again on the next frame, unless
    // a new document or search has taken over in this WebContents.
    const frame = owner.mainFrame;
    void frame
      .executeJavaScript?.(nextFrame)
      .then(() => {
        if (
          !owner.isDestroyed() &&
          owner.mainFrame === frame &&
          !(current?.owner === owner && current.query)
        )
          owner.stopFindInPage?.("clearSelection");
      })
      .catch(() => {});
  }

  async function position(session: Session) {
    const { owner, view } = session;
    const generation = ++session.layout;
    const frame = await owner.mainFrame
      .executeJavaScript?.(pageFrame)
      .catch(() => undefined);
    if (current !== session || generation !== session.layout || !active(owner))
      return;
    const page = computeContentViewBounds(window.getContentBounds());
    const zoom = 1.2 ** (owner.getZoomLevel?.() ?? 0);
    const bounds = findBounds(page.width, page.height, zoom, frame);
    const opening = !session.bounds;
    session.bounds = bounds;
    session.frameOffset = isFrame(frame)
      ? { x: Math.round(frame[1] * zoom), y: Math.round(frame[0] * zoom) }
      : undefined;
    view.setBounds({ ...bounds, y: page.y + bounds.y });
    const compact = page.width <= 520;
    if (opening) {
      view.setVisible(true);
      view.webContents.focus?.();
      send(session, { kind: "open", query: session.query, compact });
      if (session.query) search(session);
    } else send(session, { kind: "layout", compact });
    const shadow = await owner
      .insertCSS?.(shadowCss(bounds, zoom), { cssOrigin: "user" })
      .catch(() => undefined);
    if (current !== session || generation !== session.layout)
      return removeShadow(owner, shadow);
    removeShadow(owner, session.shadow);
    session.shadow = shadow;
    if (!isFrame(frame)) return;
    // Opening the comments panel resizes the viewer independently of the
    // native window. Wait for a real change, disconnecting on close or resize.
    void owner.mainFrame
      .executeJavaScript?.(`new Promise(resolve => {
        const element = ${pageElement};
        if (!element) return resolve(false);
        const observer = new ResizeObserver(() => {
          const {top, left, right} = element.getBoundingClientRect();
          if (top !== ${frame[0]} || left !== ${frame[1]} || right !== ${frame[2]}) finish(true);
        });
        const cancel = () => finish(false);
        function finish(changed) {
          observer.disconnect();
          document.removeEventListener("oa-find-unwatch", cancel);
          resolve(changed);
        }
        document.addEventListener("oa-find-unwatch", cancel);
        observer.observe(element);
      })`)
      .then((changed) => {
        if (
          changed === true &&
          current === session &&
          generation === session.layout
        )
          void position(session);
      })
      .catch(() => {});
  }

  function close(restoreFocus: boolean) {
    const session = current;
    if (!session) return;
    current = undefined;
    const { owner, view, query } = session;
    if (!owner.isDestroyed()) {
      if (session.frameOffset)
        void owner.mainFrame.executeJavaScript?.(stopWatching).catch(() => {});
      clear(session);
      removeShadow(owner, session.shadow);
      if (restoreFocus && active(owner)) {
        last = { owner, query };
        owner.focus?.();
      }
    }
    window.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close?.();
  }

  function reset(owner: Contents) {
    if (last?.owner === owner) last = undefined;
    if (current?.owner === owner) close(false);
  }

  function search(session: Session, forward?: boolean) {
    if (!session.query) return clear(session);
    // Electron calls a new search findNext: true. Subsequent steps use false.
    session.requestId = session.owner.findInPage?.(session.query, {
      findNext: forward === undefined,
      forward: forward ?? true,
    });
  }

  function step(forward: boolean) {
    if (!current || !active(current.owner)) return false;
    if (current.matches) search(current, forward);
    return true;
  }

  function found(owner: Contents, result: Result) {
    const session = current;
    if (
      !session ||
      session.owner !== owner ||
      session.requestId !== result.requestId ||
      !result.finalUpdate ||
      !active(owner)
    )
      return;
    const { activeMatchOrdinal, matches, selectionArea: hit } = result;
    session.matches = matches;
    send(session, {
      kind: "result",
      query: session.query,
      activeMatchOrdinal,
      matches,
    });
    if (matches && hit.width && hit.height) reveal(session, hit);
  }

  function reveal(session: Session, hit: Rect) {
    // Electron reports the active marker in the focused frame's coordinates.
    // A wheel event sent to the workspace cannot scroll a sandboxed iframe.
    const { owner, frameOffset } = session;
    const frame = owner.focusedFrame;
    const bar = session.bounds;
    if (!bar) return;
    let { x, y } = hit;
    if (frame && frame !== owner.mainFrame) {
      if (!frameOffset || !owner.mainFrame.frames?.includes(frame)) return;
      x += frameOffset.x;
      y += frameOffset.y;
    }
    if (
      x >= bar.x + bar.width ||
      x + hit.width <= bar.x ||
      y >= bar.y + bar.height ||
      y + hit.height <= bar.y
    )
      return;
    // Pass only numeric geometry, never the term or a user gesture. Scroll
    // the nearest container that has room above the covered match.
    const zoom = 1.2 ** (owner.getZoomLevel?.() ?? 0);
    const distance = Math.ceil((bar.y + bar.height + 10 - y) / zoom);
    void (frame ?? owner.mainFrame)
      .executeJavaScript?.(`(() => {
      let remaining = ${distance};
      let node = document.elementFromPoint(${hit.x / zoom}, ${hit.y / zoom});
      while (node && remaining > 0) {
        if (node.scrollTop > 0) {
          const before = node.scrollTop;
          node.scrollBy({top: -remaining, behavior: "instant"});
          remaining -= before - node.scrollTop;
        }
        node = node.parentElement;
      }
    })()`)
      .catch(() => {});
  }

  electron.ipcMain.handle("find:request", async (event, data) => {
    const session = current;
    if (
      !session ||
      event.sender !== session.view.webContents ||
      !event.senderFrame ||
      event.senderFrame !== session.view.webContents.mainFrame ||
      event.senderFrame.url !== url ||
      !active(session.owner)
    )
      throw new Error("Unauthorized Find request");
    if (data === "ready") return position(session);
    if (data === "close") return close(true);
    if (data === "next" || data === "previous") return step(data === "next");
    if (
      !data ||
      typeof data !== "object" ||
      !("query" in data) ||
      typeof data.query !== "string" ||
      data.query.length > 200
    )
      throw new Error("Invalid Find request");
    session.query = data.query;
    session.matches = undefined;
    search(session);
  });

  function open(owner: Contents) {
    if (!active(owner)) return;
    if (current?.owner === owner) {
      current.view.webContents.focus?.();
      send(current, { kind: "focus" });
      return;
    }
    close(false);
    const view = new electron.WebContentsView({
      webPreferences: {
        ...webPreferencesForZone("chrome", { preloadPath }),
        ...testRendering,
      },
    });
    const session: Session = {
      owner,
      view,
      query: last?.owner === owner ? last.query : "",
      layout: 0,
    };
    last = undefined;
    current = session;
    view.setVisible(false);
    view.setBackgroundColor?.("#00000000");
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    for (const event of [
      "will-navigate",
      "will-redirect",
      "will-frame-navigate",
    ])
      wc.on(event, (e) => (e as { preventDefault(): void }).preventDefault());
    wc.on("before-input-event", onInput);
    function lost() {
      if (current === session) close(false);
    }
    wc.on("render-process-gone", lost);
    wc.on("destroyed", lost);
    window.contentView.addChildView(view);
    void wc.loadURL(url).catch(lost);
  }

  return {
    open,
    reset,
    step,
    watch(owner: Contents) {
      owner.on("found-in-page", (_, value) => found(owner, value as Result));
    },
    dismiss() {
      if (!current) return false;
      close(true);
      return true;
    },
    resize() {
      if (current?.bounds) void position(current);
    },
  };
}

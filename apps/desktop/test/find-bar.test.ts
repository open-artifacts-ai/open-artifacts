import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { ElectronModuleLike } from "../src/main/electron-main.ts";
import { createFindBar, findBounds } from "../src/main/find-bar.ts";

function setup() {
  let id = 0;
  const owner = Object.assign(new EventEmitter(), {
    mainFrame: {
      url: "https://workspace.test/a/page",
      origin: "https://workspace.test",
      send: vi.fn(),
      executeJavaScript: vi.fn<() => Promise<unknown>>(async () => [
        84, 0, 1280,
      ]),
    },
    isDestroyed: () => false,
    focus: vi.fn(),
    findInPage: vi.fn(() => id++),
    stopFindInPage: vi.fn(),
    insertCSS: vi.fn(async () => "shadow"),
    removeInsertedCSS: vi.fn(async () => {}),
    setWindowOpenHandler: vi.fn(),
    loadURL: vi.fn(async () => {}),
  });
  const handle = vi.fn<ElectronModuleLike["ipcMain"]["handle"]>();
  const children: Child[] = [];
  class Child {
    setBounds = vi.fn();
    setVisible = vi.fn();
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: "app://desktop/#find" },
      send: vi.fn(),
      loadURL: vi.fn(async () => {}),
      focus: vi.fn(),
      isDestroyed: () => false,
      close: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    });
  }
  const active = vi.fn(() => true);
  const bar = createFindBar(
    {
      WebContentsView: Child,
      ipcMain: { handle },
    } as unknown as ElectronModuleLike,
    {
      contentView: {
        addChildView: (child: Child) => children.push(child),
        removeChildView: (child: Child) =>
          children.splice(children.indexOf(child), 1),
      },
      getContentBounds: () => ({ width: 1280, height: 820 }),
    } as unknown as InstanceType<ElectronModuleLike["BrowserWindow"]>,
    "/find.cjs",
    active,
    vi.fn(),
    {},
  );
  bar.watch(owner);
  const invoke = handle.mock.calls[0][1];
  function open() {
    bar.open(owner);
    const child = children[0];
    const sender = child.webContents;
    const event = { sender, senderFrame: sender.mainFrame };
    return {
      child,
      sender,
      event,
      request: (data: unknown) => invoke(event, data),
    };
  }
  function result(
    requestId: number,
    activeMatchOrdinal = 1,
    matches = 7,
    finalUpdate = true,
  ) {
    owner.emit(
      "found-in-page",
      {},
      {
        requestId,
        activeMatchOrdinal,
        matches,
        finalUpdate,
        selectionArea: { x: 1020, y: 100, width: 40, height: 17 },
      },
    );
  }
  return { bar, owner, children, open, active, invoke, result };
}

it("positions a bar-sized view inside the viewport below viewer controls and accounts for page zoom", () => {
  expect(findBounds(1280, 780, 1, [84, 0, 1280])).toEqual({
    x: 890,
    y: 96,
    width: 378,
    height: 44,
  });
  expect(findBounds(390, 780, 1, [84, 0, 390])).toEqual({
    x: 10,
    y: 94,
    width: 370,
    height: 44,
  });
  expect(findBounds(520, 780, 1, undefined).width).toBe(500);
  expect(findBounds(521, 780, 1, undefined).width).toBe(378);
  expect(findBounds(1280, 780, 1.2, [80, 50, 900])).toMatchObject({
    x: 690,
    y: 108,
  });
  expect(findBounds(1280, 780, 1, [NaN, 0, Infinity])).toMatchObject({
    x: 890,
    y: 12,
  });
});

it("accepts only the bar's current main frame and the active workspace", async () => {
  const { open, owner, active, invoke } = setup();
  const { request, event, sender } = open();
  const q = { query: "ridge" };
  await expect(invoke({ ...event, sender: owner }, q)).rejects.toThrow(
    "Unauthorized",
  );
  await expect(
    invoke({ ...event, senderFrame: { ...sender.mainFrame } }, q),
  ).rejects.toThrow("Unauthorized");
  await expect(request({ query: "x".repeat(201) })).rejects.toThrow("Invalid");
  active.mockReturnValue(false);
  await expect(request(q)).rejects.toThrow("Unauthorized");
  expect(owner.findInPage).not.toHaveBeenCalled();
});

it("drops partial, superseded and cleared results and forwards the active count, including zero", async () => {
  const { open, owner, result, bar } = setup();
  const { request, sender, child } = open();
  await request("ready");
  expect(child.setBounds).toHaveBeenCalledWith({
    x: 890,
    y: 136,
    width: 378,
    height: 44,
  });
  expect(child.setVisible).toHaveBeenLastCalledWith(true);
  await request({ query: "r" });
  await request({ query: "ridge" });
  expect(owner.findInPage).toHaveBeenLastCalledWith("ridge", {
    findNext: true,
    forward: true,
  });
  sender.send.mockClear();
  result(0);
  result(1, 1, 1, false);
  expect(sender.send).not.toHaveBeenCalled();
  result(1);
  expect(sender.send).toHaveBeenLastCalledWith("find:changed", {
    kind: "result",
    query: "ridge",
    activeMatchOrdinal: 1,
    matches: 7,
  });
  expect(owner.mainFrame.executeJavaScript).toHaveBeenLastCalledWith(
    expect.stringContaining("let remaining = 50"),
  );
  expect(
    owner.mainFrame.executeJavaScript.mock.calls.flat().join(""),
  ).not.toContain("ridge");
  await request("next");
  expect(owner.findInPage).toHaveBeenLastCalledWith("ridge", {
    findNext: false,
    forward: true,
  });
  expect(bar.step(false)).toBe(true);
  expect(owner.findInPage).toHaveBeenLastCalledWith("ridge", {
    findNext: false,
    forward: false,
  });
  await request({ query: "glacier" });
  result(4, 0, 0);
  expect(sender.send).toHaveBeenLastCalledWith("find:changed", {
    kind: "result",
    query: "glacier",
    activeMatchOrdinal: 0,
    matches: 0,
  });
  await request("previous");
  expect(owner.findInPage).toHaveBeenCalledTimes(5);
  await request({ query: "" });
  expect(owner.stopFindInPage).toHaveBeenCalledWith("clearSelection");
  result(4);
  expect(sender.send).toHaveBeenCalledTimes(2);
  expect(child.setVisible).toHaveBeenLastCalledWith(true);
});

it("refocuses without a second search, remembers a closed term only on the same page and rejects stale input", async () => {
  const { bar, open, owner, children, result } = setup();
  const first = open();
  await first.request("ready");
  await first.request({ query: "ridge" });
  bar.open(owner);
  expect(children).toHaveLength(1);
  expect(first.sender.send).toHaveBeenLastCalledWith("find:changed", {
    kind: "focus",
  });
  expect(owner.findInPage).toHaveBeenCalledTimes(1);
  expect(bar.dismiss()).toBe(true);
  expect(owner.stopFindInPage).toHaveBeenCalledExactlyOnceWith(
    "clearSelection",
  );
  expect(owner.removeInsertedCSS).toHaveBeenCalledWith("shadow");
  expect(owner.focus).toHaveBeenCalledOnce();
  expect(children).toHaveLength(0);
  const second = open();
  await second.request("ready");
  expect(second.sender.send).toHaveBeenLastCalledWith("find:changed", {
    kind: "open",
    query: "ridge",
    compact: false,
  });
  expect(owner.findInPage).toHaveBeenCalledTimes(2);
  result(0);
  expect(second.sender.send).toHaveBeenCalledOnce();
  await expect(first.request({ query: "late" })).rejects.toThrow(
    "Unauthorized",
  );
  owner.stopFindInPage.mockClear();
  await second.request("close");
  expect(owner.stopFindInPage).toHaveBeenCalledWith("clearSelection");
  owner.stopFindInPage.mockClear();
  bar.reset(owner);
  const third = open();
  await third.request("ready");
  expect(third.sender.send).toHaveBeenLastCalledWith("find:changed", {
    kind: "open",
    query: "",
    compact: false,
  });
  await third.request({ query: "ridge" });
  bar.reset(owner);
  result(2);
  expect(owner.stopFindInPage).toHaveBeenCalledWith("clearSelection");
  expect(owner.focus).toHaveBeenCalledTimes(2);
  expect(children).toHaveLength(0);
});

it("clears a late active marker after paint without erasing a newer search", async () => {
  const { open, owner } = setup();
  const { request } = open();
  await request("ready");
  await request({ query: "ridge" });
  await request({ query: "" });
  expect(owner.stopFindInPage.mock.calls).toEqual([
    ["clearSelection"],
    ["clearSelection"],
  ]);
  owner.stopFindInPage.mockClear();
  await request({ query: "old" });
  let paint!: () => void;
  const frame = new Promise<void>((resolve) => {
    paint = resolve;
  });
  owner.mainFrame.executeJavaScript.mockReturnValueOnce(frame);
  await request({ query: "" });
  await request({ query: "new" });
  paint();
  await frame;
  expect(owner.stopFindInPage).toHaveBeenCalledExactlyOnceWith(
    "clearSelection",
  );
});

it("does not resurrect a detached overlay if its tab changes during measurement", async () => {
  const { bar, open, owner } = setup();
  const { child, request } = open();
  const ready = request("ready");
  bar.reset(owner);
  await ready;
  expect(child.setVisible).not.toHaveBeenCalledWith(true);
  expect(child.webContents.send).not.toHaveBeenCalled();
});

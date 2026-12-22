import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClientError, api } from "../src/api/client";
import { frameLoad } from "../src/viewer/frame";
import { LiveAudience } from "../src/viewer/LiveAudience";
import { Handoff, JoinBanner, LiveActions } from "../src/viewer/LiveControls";
import {
  type Room,
  useBroadcast,
  usePresentationRoom,
} from "../src/viewer/usePresentation";

vi.mock("../src/viewer/useContentUrl", () => ({
  useContentUrl: () => ({
    url: "https://content.example/deck/index.html",
    onLoad: vi.fn(),
  }),
}));
const snapshot = {
  active: true,
  sessionId: "session",
  version: 1,
  index: 1,
  step: 2,
  blank: false,
  presenterName: "Ada",
  viewerCount: 3,
  updatedAt: 10,
  startedAt: 10,
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function Controls({ step = 2, blank = false }) {
  const room = usePresentationRoom("deck");
  const live = useBroadcast(
    "deck",
    room,
    { index: 1, step, count: 4, steps: 4 },
    blank,
  );
  return (
    <>
      <Handoff live={live} />
      <LiveActions live={live} id="deck" />
    </>
  );
}
it("serializes writes, heartbeats, copies, hands off on conflict and stops after end", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn();
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const send = vi
    .spyOn(api, "send")
    .mockResolvedValueOnce({ presentation: snapshot })
    .mockResolvedValueOnce({
      presentation: { ...snapshot, step: 3, blank: true, version: 2 },
    })
    .mockRejectedValueOnce(new ApiClientError("conflict", "stale", 409))
    .mockResolvedValueOnce({
      presentation: { ...snapshot, step: 3, blank: true, version: 4 },
    })
    .mockResolvedValueOnce({ presentation: null });
  const view = render(<Controls />);
  async function click(name: RegExp) {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name }));
    });
  }
  await click(/Go live/);
  expect(send.mock.calls[0]?.[2]).toEqual({
    action: "start",
    index: 1,
    step: 2,
    blank: false,
  });
  await click(/Copy live link/);
  expect(writeText).toHaveBeenCalledWith(`${location.origin}/a/deck?live=1`);
  expect(screen.getByText("Copied ✓")).toBeTruthy();
  await act(async () => view.rerender(<Controls step={3} blank />));
  expect(send.mock.calls[1]?.[2]).toEqual({
    action: "sync",
    index: 1,
    step: 3,
    blank: true,
    sessionId: "session",
    expectedVersion: 1,
  });
  await act(() => vi.advanceTimersByTimeAsync(60000));
  expect(send.mock.calls[2]?.[2]).toEqual({
    action: "heartbeat",
    sessionId: "session",
    expectedVersion: 2,
  });
  expect(
    screen.getByText("Presenting live from another device (3 watching)"),
  ).toBeVisible();
  await click(/Take control/);
  await click(/End live/);
  expect(send.mock.calls[4]?.[2]).toEqual({
    action: "end",
    sessionId: "session",
    expectedVersion: 4,
  });
  await act(() => vi.advanceTimersByTimeAsync(120000));
  expect(send).toHaveBeenCalledTimes(5);
});
const room: Room = {
  snapshot,
  receive: vi.fn(),
  disconnect: vi.fn(),
  hello: vi.fn(),
  connected: true,
  down: false,
};
it("follows exact steps, pauses navigation, re-syncs to blank, reconnects and ends", () => {
  const view = render(<LiveAudience id="deck" version={1} room={room} />);
  const frame = screen.getByTitle("Live slides") as HTMLIFrameElement;
  const post = vi.spyOn(frame.contentWindow as Window, "postMessage");
  fireEvent.load(frame);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "null",
        data: {
          oa: 1,
          type: "slides.state",
          protocol: 1,
          nonce: frameLoad(frame)?.nonce,
          index: 0,
          count: 4,
          step: 0,
          steps: 3,
        },
      }),
    );
  });
  expect(post).toHaveBeenCalledWith(
    expect.objectContaining({ type: "slides.goto", index: 1, step: 2 }),
    "*",
  );
  fireEvent.click(screen.getByLabelText("Next slide"));
  expect(screen.getByText(/Following paused/)).toBeTruthy();
  const update = (patch: Partial<Room>) =>
    view.rerender(
      <LiveAudience id="deck" version={1} room={{ ...room, ...patch }} />,
    );
  update({ snapshot: { ...snapshot, blank: true, index: 2 } });
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "slides.next" }),
    "*",
  );
  fireEvent.click(screen.getByText("Re-sync to presenter"));
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "slides.goto", index: 2, step: 2 }),
    "*",
  );
  expect(screen.getByText("Screen blanked")).toBeTruthy();
  update({ down: true });
  expect(screen.getByText(/Reconnecting/)).toBeTruthy();
  update({ snapshot: { ...snapshot, active: false } });
  expect(screen.getByText("Browse slides")).toBeTruthy();
});
it("dismisses a join banner only for the current session", () => {
  const view = render(<JoinBanner room={room} />);
  fireEvent.click(screen.getByLabelText("Dismiss live banner"));
  expect(screen.queryByText("Join live")).toBeNull();
  view.rerender(
    <JoinBanner
      room={{ ...room, snapshot: { ...snapshot, sessionId: "new" } }}
    />,
  );
  expect(screen.getByText("Join live")).toBeTruthy();
});

it("rolls a refused start back without a heartbeat", async () => {
  vi.useFakeTimers();
  const send = vi.spyOn(api, "send").mockRejectedValue(new Error("offline"));
  render(<Controls />);
  await act(async () => {
    fireEvent.click(screen.getByText(/Go live/));
  });
  expect(screen.getByRole("alert")).toHaveTextContent("Live update failed");
  expect(screen.getByText(/Go live/)).toBeEnabled();
  await act(() => vi.advanceTimersByTimeAsync(60000));
  expect(send).toHaveBeenCalledTimes(1);
});

it("fades after three idle seconds and cancels timers on unmount", () => {
  vi.useFakeTimers();
  const view = render(<LiveAudience id="deck" version={1} room={room} />);
  const pill = view.container.querySelector(".aud-pill-wrap");
  act(() => vi.advanceTimersByTime(3000));
  expect(pill).toHaveAttribute("data-idle", "true");
  fireEvent.pointerMove(window);
  expect(pill).toHaveAttribute("data-idle", "false");
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("ignores initial and in-flight reports when joining Slide 3 step 1", () => {
  const target = { ...snapshot, index: 2, step: 1 };
  render(
    <LiveAudience id="deck" version={1} room={{ ...room, snapshot: target }} />,
  );
  const frame = screen.getByTitle("Live slides") as HTMLIFrameElement;
  const post = vi.spyOn(frame.contentWindow as Window, "postMessage");
  fireEvent.load(frame);
  function report(index: number, step: number) {
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frame.contentWindow,
          origin: "null",
          data: {
            oa: 1,
            type: "slides.state",
            protocol: 1,
            nonce: frameLoad(frame)?.nonce,
            index,
            count: 4,
            step,
            steps: 2,
          },
        }),
      );
    });
  }
  report(0, 0);
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "slides.goto", index: 2, step: 1 }),
    "*",
  );
  report(2, 0);
  expect(screen.queryByText("1/4")).toBeNull();
  expect(screen.queryByText("3/4")).toBeNull();
  report(2, 1);
  expect(screen.getByText("3/4")).toBeVisible();
  expect(screen.getByText("Following")).toBeVisible();
  expect(screen.getByText("Ada")).toBeVisible();
  expect(screen.queryByText(/Following paused/)).toBeNull();
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  report(2, 0);
  const sync = screen.getByText("Re-sync to presenter");
  sync.focus();
  fireEvent.click(sync);
  expect(screen.getByRole("main")).toHaveFocus();
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "slides.goto", index: 2, step: 1 }),
    "*",
  );
});

it("returns focus to the stage when the navigation pill fades after inactivity", () => {
  vi.useFakeTimers();
  render(<LiveAudience id="deck" version={1} room={room} />);
  screen.getByLabelText("Next slide").focus();
  act(() => vi.advanceTimersByTime(3000));
  expect(screen.getByRole("main")).toHaveFocus();
});

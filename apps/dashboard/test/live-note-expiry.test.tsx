// The "Updated to vN" note expires after NOTE_MS. A newer swap can land just
// as the older note's timer fires, before React unmounts that note: the old
// timer must not clear the new note (the row 52 e2e flake on WebKit).
import { act, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NOTE_MS, TitleLive } from "../src/viewer/LiveChip";
import { expireSwapped, type Swapped } from "../src/viewer/useLiveVersions";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

let swap: (s: Swapped) => void = () => {};
function Slot() {
  const [swapped, setSwapped] = useState<Swapped | null>({
    version: 2,
    prev: 1,
  });
  swap = setSwapped;
  return (
    <TitleLive
      held={null}
      swapped={swapped}
      onView={() => {}}
      onExpire={(v) => setSwapped((s) => expireSwapped(s, v))}
    />
  );
}

it("v3 swaps in as v2's note expires: the v3 note stays for its own NOTE_MS", () => {
  render(<Slot />);
  expect(screen.getByText("Updated to v2")).toBeTruthy();
  act(() => vi.advanceTimersByTime(NOTE_MS - 1));
  // One batch: v3's swap is set, then v2's timer fires before the commit.
  act(() => {
    swap({ version: 3, prev: 2 });
    vi.advanceTimersByTime(1);
  });
  expect(screen.getByText("Updated to v3")).toBeTruthy();
  act(() => vi.advanceTimersByTime(NOTE_MS - 1));
  expect(screen.getByText("Updated to v3")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText(/Updated to v/)).toBeNull();
});

it("expireSwapped clears only the note that expired", () => {
  const v3: Swapped = { version: 3, prev: 2 };
  expect(expireSwapped(v3, 2)).toBe(v3);
  expect(expireSwapped(v3, 3)).toBeNull();
  expect(expireSwapped(null, 3)).toBeNull();
});

it("keeps the live note while a menu or dialog is open, then resumes its remaining lifetime", async () => {
  const view = render(
    <div>
      <Slot />
    </div>,
  );
  act(() => vi.advanceTimersByTime(1_000));
  await act(async () => {
    view.rerender(
      <div>
        <Slot />
        <div role="menu" />
      </div>,
    );
  });
  act(() => vi.advanceTimersByTime(NOTE_MS * 2));
  expect(screen.getByText("Updated to v2")).toBeTruthy();
  await act(async () => {
    view.rerender(
      <div>
        <Slot />
        <div role="dialog" />
      </div>,
    );
  });
  act(() => vi.advanceTimersByTime(NOTE_MS * 2));
  expect(screen.getByText("Updated to v2")).toBeTruthy();
  await act(async () => {
    view.rerender(
      <div>
        <Slot />
      </div>,
    );
  });
  act(() => vi.advanceTimersByTime(NOTE_MS - 1_001));
  expect(screen.getByText("Updated to v2")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText(/Updated to v/)).toBeNull();
});

it("balances an existing menu hold through StrictMode effect replay", async () => {
  const view = render(
    <StrictMode>
      <Slot />
      <div role="menu" />
    </StrictMode>,
  );
  act(() => vi.advanceTimersByTime(NOTE_MS * 2));
  expect(screen.getByText("Updated to v2")).toBeTruthy();
  await act(async () => {
    view.rerender(
      <StrictMode>
        <Slot />
      </StrictMode>,
    );
  });
  act(() => vi.advanceTimersByTime(NOTE_MS - 1));
  expect(screen.getByText("Updated to v2")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText(/Updated to v/)).toBeNull();
});

it("expires cleanly inside InboxTray ([role=dialog][data-inbox-tray]) while still pausing on real dialogs", async () => {
  const view = render(
    <div role="dialog" data-inbox-tray="">
      <Slot />
    </div>,
  );
  expect(screen.getByText("Updated to v2")).toBeTruthy();
  // Inside InboxTray alone, the timer is NOT paused and expires after NOTE_MS.
  act(() => vi.advanceTimersByTime(NOTE_MS - 1));
  expect(screen.getByText("Updated to v2")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText(/Updated to v/)).toBeNull();

  // A nested real dialog (without data-inbox-tray) inside InboxTray still pauses expiry.
  act(() => swap({ version: 3, prev: 2 }));
  expect(screen.getByText("Updated to v3")).toBeTruthy();
  await act(async () => {
    view.rerender(
      <div role="dialog" data-inbox-tray="">
        <Slot />
        <div role="dialog" />
      </div>,
    );
  });
  act(() => vi.advanceTimersByTime(NOTE_MS * 2));
  expect(screen.getByText("Updated to v3")).toBeTruthy();
  await act(async () => {
    view.rerender(
      <div role="dialog" data-inbox-tray="">
        <Slot />
      </div>,
    );
  });
  act(() => vi.advanceTimersByTime(NOTE_MS));
  expect(screen.queryByText(/Updated to v/)).toBeNull();
});

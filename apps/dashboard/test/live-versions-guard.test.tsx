// #4863 / PR #4864: live-reload safety guards during preload, deferred version
// promotion on touch/abort, top_nav_v2 live-region copy, and composing markers.
import type { ArtifactSummary } from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { Details } from "../src/viewer/panels/Details";
import { EditableTitle } from "../src/viewer/TitleBar";
import {
  DEBOUNCE_MS,
  type FrameState,
  say,
  useLiveVersions,
} from "../src/viewer/useLiveVersions";
import { installClock, settle } from "./clock";
import { arts, events, installHarness } from "./harness";

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
  };
});

installHarness();
installClock();

const LANDING = (() => {
  const found = arts.find((a) => a.title === "Landing page");
  if (!found) throw new Error("Landing page fixture missing");
  return found as ArtifactSummary;
})();

function makeWrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

describe("useLiveVersions safety & copy guards (#4863)", () => {
  it("supports custom actionLabel in held announcements while keeping View default", () => {
    expect(say.held(3, false)).toBe(
      "Version 3 is available. View is in the title bar.",
    );
    expect(say.held(3, true)).toBe(
      "Version 3 is available. View is at the bottom right.",
    );
    expect(say.held(3, false, "New version")).toBe(
      "Version 3 is available. New version is in the title bar.",
    );
    expect(say.heldRestore(1, 4, false, "New version")).toBe(
      "Restored v1 as v4. New version is in the title bar.",
    );
  });

  it("ready() rechecks isSafeSwap for auto-swaps, cancels when chrome opens mid-preload, and promotes deferred", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      dirty: false,
      engaged: false,
    };
    let chrome = false;

    const { result } = renderHook(
      () =>
        useLiveVersions({
          id: LANDING.id,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          actionLabel: "New version",
          frame: () => frameState,
          chromeOpen: () => chrome,
        }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    // v3 starts preloading while safe.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload).toMatchObject({ version: 3, mode: "swap" });

    // v4 lands in deferred behind v3 preload.
    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    // User opens a menu / starts composing before v3's iframe finishes loading.
    chrome = true;
    act(() => {
      result.current.ready(3);
    });

    // Must NOT swap: stays on v2, holds newest deferred v4, announces "New version".
    expect(result.current.shown).toBe(2);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toEqual({
      version: 4,
      restoredFrom: undefined,
    });
    expect(result.current.announcement).toBe(
      "Version 4 is available. New version is in the title bar.",
    );

    // Clicking "New version" (view) explicitly swaps straight to v4 even while chrome/dirty.
    // A duplicate same-tick view() right after ready(4) must not re-queue v4 or block v5.
    frameState.dirty = true;
    act(() => {
      result.current.view();
    });
    expect(result.current.preload).toMatchObject({ version: 4, mode: "view" });
    act(() => {
      result.current.ready(4);
      result.current.view();
    });
    expect(result.current.shown).toBe(4);
    expect(result.current.held).toBeNull();
    expect(result.current.preload).toBeNull();

    act(() => {
      events.emitVersion(LANDING.id, { version: 5 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.held?.version).toBe(5);
  });

  it("markDirty() during preload promotes newer deferred version so one click loads the latest", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      dirty: false,
      engaged: false,
    };

    const { result } = renderHook(
      () =>
        useLiveVersions({
          id: LANDING.id,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          actionLabel: "New version",
          frame: () => frameState,
          chromeOpen: () => false,
        }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    act(() => {
      events.emitVersion(LANDING.id, { version: 4, restoredFrom: 1 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    frameState.dirty = true;
    act(() => {
      result.current.markDirty();
    });

    expect(result.current.preload).toBeNull();
    expect(result.current.held).toEqual({ version: 4, restoredFrom: 1 });
    expect(result.current.announcement).toBe(
      "Restored v1 as v4. New version is in the title bar.",
    );

    act(() => {
      result.current.view();
    });
    expect(result.current.preload).toMatchObject({ version: 4, mode: "view" });
  });

  it("same-tick markDirty() + ready(3) keeps promoted deferred v4 instead of reverting to v3", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      dirty: false,
      engaged: false,
    };

    const { result } = renderHook(
      () =>
        useLiveVersions({
          id: LANDING.id,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          actionLabel: "New version",
          frame: () => frameState,
          chromeOpen: () => false,
        }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    // Both callbacks fire before React commits the state update from markDirty().
    frameState.dirty = true;
    act(() => {
      result.current.markDirty();
      result.current.ready(3);
    });

    expect(result.current.shown).toBe(2);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toEqual({
      version: 4,
      restoredFrom: undefined,
    });
    expect(result.current.announcement).toBe(
      "Version 4 is available. New version is in the title bar.",
    );

    act(() => {
      result.current.view();
    });
    expect(result.current.preload).toMatchObject({ version: 4, mode: "view" });
  });

  it("preserves swapped.prev on in-place nativeDesign updates", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      nativeDesign: true,
      hello: true,
      dirty: true,
      engaged: false,
    };

    const { result } = renderHook(
      () =>
        useLiveVersions({
          id: LANDING.id,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          frame: () => frameState,
          chromeOpen: () => false,
        }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 50);

    expect(result.current.shown).toBe(3);
    expect(result.current.swapped).toMatchObject({ version: 3, prev: 2 });
  });

  it("rapid v2 -> v3 deferred promotion waits for v3 hello() before deciding so v4 auto-swaps cleanly (#5214)", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const framesByVersion = new Map<number, FrameState>([
      [2, { hello: true, dirty: false, engaged: false }],
      [3, { hello: false, dirty: false, engaged: false }],
      [4, { hello: false, dirty: false, engaged: false }],
    ]);

    const { result } = renderHook(
      () =>
        useLiveVersions({
          id: LANDING.id,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          actionLabel: "New version",
          frame: (ver) =>
            framesByVersion.get(ver ?? -1) ?? {
              hello: false,
              dirty: true,
              engaged: false,
            },
          chromeOpen: () => false,
        }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    // v3 starts preloading; v4 arrives while v3 is loading (deferred).
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    // v3 iframe loads (ready(3)), before v3's runtime has posted hello.
    act(() => {
      result.current.ready(3);
    });
    expect(result.current.shown).toBe(3);
    // Must wait for v3's hello rather than prematurely holding v4 at 0ms.
    await settle(50);
    expect(result.current.held).toBeNull();
    expect(result.current.preload).toBeNull();

    // v3's runtime posts hello -> deferred v4 immediately promotes into an auto-swap preload!
    const f3 = framesByVersion.get(3);
    if (f3) f3.hello = true;
    act(() => {
      result.current.hello(3);
    });
    expect(result.current.held).toBeNull();
    expect(result.current.preload).toMatchObject({ version: 4, mode: "swap" });

    act(() => {
      result.current.ready(4);
    });
    expect(result.current.shown).toBe(4);
    expect(result.current.swapped).toMatchObject({ version: 4, prev: 3 });
  });

  it("coalesces v5 arriving during v3 -> v4 waitForHello (both fire and flushHeldDuringSave) without losing v5 or swapping backwards to v4", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const framesByVersion = new Map<number, FrameState>([
      [2, { hello: true, dirty: false, engaged: false }],
      [3, { hello: false, dirty: false, engaged: false }],
      [5, { hello: false, dirty: false, engaged: false }],
      [6, { hello: false, dirty: false, engaged: false }],
      [7, { hello: false, dirty: false, engaged: false }],
    ]);

    const { result } = renderHook(
      () =>
        useLiveVersions({
          id: LANDING.id,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          actionLabel: "New version",
          frame: (ver) =>
            framesByVersion.get(ver ?? -1) ?? {
              hello: false,
              dirty: true,
              engaged: false,
            },
          chromeOpen: () => false,
        }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    // v3 preloads; v4 lands in deferred behind v3.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 50);

    // v3 loads before hello -> enters waitForHello(3) window with v4.
    act(() => {
      result.current.ready(3);
    });
    expect(result.current.shown).toBe(3);

    // v5 arrives and debounces BEFORE v3 says hello (waitForHello timer is DEBOUNCE_MS,
    // so emit immediately and advance slightly past DEBOUNCE_MS only after hello or test
    // inline-save flush + direct fire coalescing).
    // First test the fire() coalescing path: emit v5 at t=0 of waitForHello? Wait —
    // debounce(v5) is also DEBOUNCE_MS; if v5 arrived 200ms BEFORE ready(3), its
    // debounce fires DURING waitForHello(3)!
    // Let's also cover the exact inline-save flushHeldDuringSave() path below!
    let endSave!: () => void;
    act(() => {
      endSave = result.current.beginInlineSave();
      events.emitVersion(LANDING.id, { version: 5 });
    });
    // Advance less than waitForHello's DEBOUNCE_MS? Wait: holdDuringSave(debounced=false)
    // schedules pending unless debounced=true. Test direct fire() first on a clean cycle:
    act(() => {
      endSave();
    });
    // Now advance past v5's debounce (which fires after waitForHello fallback of v4):
    // waitForHello fires at DEBOUNCE_MS -> holds v4 (no hello yet) -> then v5 fires ->
    // upgrades held from v4 to v5!
    await settle(DEBOUNCE_MS + 100);
    expect(result.current.held?.version).toBe(5);

    // Explicitly click view() on v5 -> cancels any stale promotion <= 5 and loads v5.
    act(() => {
      result.current.view();
    });
    expect(result.current.preload).toMatchObject({ version: 5, mode: "view" });
    act(() => {
      result.current.ready(5);
    });
    const f5 = framesByVersion.get(5);
    if (f5) f5.hello = true;
    act(() => {
      result.current.hello(5);
    });
    expect(result.current.shown).toBe(5);
    expect(result.current.held).toBeNull();

    // Now test the exact mid-waitForHello fire() coalescing race:
    // v6 preloads; v7 parks in deferred; v8 starts debouncing 500ms BEFORE ready(6).
    act(() => {
      events.emitVersion(LANDING.id, { version: 6 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(6);

    act(() => {
      events.emitVersion(LANDING.id, { version: 7 });
    });
    await settle(DEBOUNCE_MS + 50);

    // v8 arrives while v6 is still preloading -> debounce starts (fires in 1000ms).
    act(() => {
      events.emitVersion(LANDING.id, { version: 8 });
    });
    await settle(DEBOUNCE_MS / 2);

    // v6 finishes loading at t=500ms -> enters waitForHello(6) for 1000ms (until t=1500ms) with v7.
    act(() => {
      result.current.ready(6);
    });
    expect(result.current.shown).toBe(6);

    // At t=1050ms, v8's fire() runs WHILE waitForHello(6) is still pending (expires at t=1500ms)!
    // Must coalesce v8 into waitForHello(6) rather than holding v8 and later downgrading to v7.
    await settle(DEBOUNCE_MS / 2 + 50);
    expect(result.current.held).toBeNull();
    expect(result.current.preload).toBeNull();

    // v6 says hello at t=1100ms -> promotes directly to v8 (never downgrading to v7)!
    const f6 = framesByVersion.get(6);
    if (f6) f6.hello = true;
    act(() => {
      result.current.hello(6);
    });
    expect(result.current.held).toBeNull();
    expect(result.current.preload).toMatchObject({ version: 8, mode: "swap" });
  });

  it("coalesces flushHeldDuringSave into an active waitForHello window without downgrading", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const framesByVersion = new Map<number, FrameState>([
      [2, { hello: true, dirty: false, engaged: false }],
      [3, { hello: false, dirty: false, engaged: false }],
      [5, { hello: false, dirty: false, engaged: false }],
    ]);

    const { result } = renderHook(
      () =>
        useLiveVersions({
          id: LANDING.id,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          actionLabel: "New version",
          frame: (ver) =>
            framesByVersion.get(ver ?? -1) ?? {
              hello: false,
              dirty: true,
              engaged: false,
            },
          chromeOpen: () => false,
        }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    // v3 preloads; v4 parks in deferred.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 50);
    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 50);

    // v5 starts debouncing 500ms before ready(3).
    act(() => {
      events.emitVersion(LANDING.id, { version: 5 });
    });
    await settle(DEBOUNCE_MS / 2);

    // v3 finishes loading -> enters waitForHello(3) window with v4 (expires in 1000ms).
    act(() => {
      result.current.ready(3);
    });
    expect(result.current.shown).toBe(3);

    // Inline save starts during waitForHello(3), so v5's debounce lands in heldDuringSave (debounced: true).
    let endSave!: () => void;
    act(() => {
      endSave = result.current.beginInlineSave();
    });
    await settle(DEBOUNCE_MS / 2 + 50);
    expect(result.current.held).toBeNull();
    expect(result.current.preload).toBeNull();

    // Save settles WHILE waitForHello(3) is still active -> flushHeldDuringSave coalesces v5 into waitForHello(3)!
    act(() => {
      endSave();
    });
    expect(result.current.held).toBeNull();
    expect(result.current.preload).toBeNull();

    // v3 says hello -> promotes directly to v5 (never downgrading to v4 or losing v5)!
    const f3 = framesByVersion.get(3);
    if (f3) f3.hello = true;
    act(() => {
      result.current.hello(3);
    });
    expect(result.current.held).toBeNull();
    expect(result.current.preload).toMatchObject({ version: 5, mode: "swap" });
  });
});

describe("composing markers protect viewer edits from live swap (#4863)", () => {
  it("EditableTitle sets data-oa-composing only while editing", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container, rerender } = render(
      <QueryClientProvider client={qc}>
        <EditableTitle
          artifact={LANDING}
          editing={false}
          onEditingChange={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(container.querySelector("[data-oa-composing]")).toBeNull();

    rerender(
      <QueryClientProvider client={qc}>
        <EditableTitle
          artifact={LANDING}
          editing={true}
          onEditingChange={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(container.querySelector("[data-oa-composing]")).not.toBeNull();
  });

  it("Details sets data-oa-composing when title or description has unsaved edits", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Details artifact={{ ...LANDING, access: "owner" }} />
      </QueryClientProvider>,
    );
    expect(container.querySelector("[data-oa-composing]")).toBeNull();

    const titleInput = screen.getByLabelText("Title");
    fireEvent.change(titleInput, { target: { value: `${LANDING.title} v2` } });
    expect(container.querySelector("[data-oa-composing]")).not.toBeNull();

    fireEvent.change(titleInput, { target: { value: LANDING.title } });
    expect(container.querySelector("[data-oa-composing]")).toBeNull();
  });
});

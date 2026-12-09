// #4202: In-place inline edits (HTTP, multi-editor WS room, and Edit Source)
// must never race with live auto-update (useLiveVersions) to trigger a spurious
// preload swap, iframe remount, or "Updated to vN" / "vN available" chip —
// while genuine external versions (vN+1) arriving afterwards still swap/notify.
import {
  type ArtifactSummary,
  INLINE_EDIT_FLAG,
  type InlineEditPatch,
  type InlineEditSourceInput,
  PROTOCOL_INLINE_EDIT,
  R,
  viewerPath,
} from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { useEditSource } from "../src/viewer/useEditSource";
import {
  INLINE_EDIT_DEBOUNCE_MS,
  useInlineEdit,
  WS_AUTOSAVE_GUARD_TIMEOUT_MS,
} from "../src/viewer/useInlineEdit";
import {
  ANNOUNCE_GAP_MS,
  DEBOUNCE_MS,
  type FrameState,
  INLINE_SAVE_SAFETY_TIMEOUT_MS,
  useLiveVersions,
} from "../src/viewer/useLiveVersions";
import { installClock, settle } from "./clock";
import { arts, events, installHarness, mount, server } from "./harness";

installHarness();
installClock();

const LANDING = (() => {
  const found = arts.find((a) => a.title === "Landing page");
  if (!found) throw new Error("Landing page fixture missing");
  return found as ArtifactSummary;
})();

const frames = () => [...document.querySelectorAll("iframe")];

const frame = (not?: HTMLIFrameElement) =>
  waitFor(
    () => {
      const f = frames().find((x) => x.src && x !== not);
      if (!f) throw new Error("no loaded iframe");
      return f;
    },
    { timeout: 3_000 },
  );

const nonceOf = (f: HTMLIFrameElement) => /#oa=([\w-]{22})$/.exec(f.src)?.[1];

function postFromFrame(f: HTMLIFrameElement, data: Record<string, unknown>) {
  const w = f.contentWindow as Window;
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { oa: 1, nonce: nonceOf(f), ...data },
        origin: "null",
        source: w,
      }),
    );
  });
}

function makeWrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

describe("useLiveVersions inline-save race protection (#4202)", () => {
  it("recordInlineVersion cancels debouncing pending, deferred, preload, held, and swapped <= version while letting higher deferred proceed", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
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

    // Case 1: WS version 3 arrives BEFORE recordInlineVersion(3) -> pending debounce is cancelled cleanly.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS / 2);
    act(() => {
      result.current.recordInlineVersion(3);
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toBeNull();
    expect(result.current.swapped).toBeNull();
    expect(result.current.shown).toBe(2);
    expect(result.current.latest).toBe(3);

    // Case 2: If a preload for v4 already started AND v5 landed in deferred,
    // recordInlineVersion(4) cancels preload(4) and promotes deferred(5).
    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(4);

    act(() => {
      events.emitVersion(LANDING.id, { version: 5 });
    });
    await settle(DEBOUNCE_MS + 50);
    // v5 is held in deferred behind preload(4).
    expect(result.current.preload?.version).toBe(4);

    act(() => {
      result.current.recordInlineVersion(4);
    });
    await settle(50);
    // Preload(4) cancelled; deferred external v5 now preloads normally!
    expect(result.current.preload?.version).toBe(5);

    // Case 3: recordInlineVersion(5) cancels preload(5) and swapped(<=5).
    act(() => {
      result.current.ready(5);
    });
    expect(result.current.swapped?.version).toBe(5);
    act(() => {
      result.current.recordInlineVersion(5);
    });
    expect(result.current.preload).toBeNull();
    expect(result.current.swapped).toBeNull();
    expect(result.current.held).toBeNull();
  });

  it("holds incoming R.events while inlineSaveInFlight is true, drops self-version on recordInlineVersion, and flushes external versions on settle", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
      engaged: false,
    };

    const { result, rerender } = renderHook(
      ({ saving }: { saving: boolean }) =>
        useLiveVersions({
          id: LANDING.id,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          inlineSaveInFlight: saving,
          frame: () => frameState,
          chromeOpen: () => false,
        }),
      {
        initialProps: { saving: true },
        wrapper: makeWrapper(qc),
      },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    // Self version 3 arrives over WS while save is in flight.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toBeNull();
    expect(result.current.swapped).toBeNull();

    // Save succeeds -> recordInlineVersion(3) + inlineSaveInFlight -> false.
    act(() => {
      result.current.recordInlineVersion(3);
    });
    rerender({ saving: false });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toBeNull();
    expect(result.current.swapped).toBeNull();
    expect(result.current.shown).toBe(2);

    // Now start another save that FAILS (no recordInlineVersion), while external v4 arrives!
    rerender({ saving: true });
    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 200);
    // Still held while saving is in flight.
    expect(result.current.preload).toBeNull();

    // Save fails and settles without recording v4 -> v4 MUST now proceed normally!
    rerender({ saving: false });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.preload?.version).toBe(4);
  });

  it("drops self-version N while still letting a concurrent external version N+1 proceed on settle", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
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

    let endSave!: () => void;
    act(() => {
      endSave = result.current.beginInlineSave();
    });

    // Both self v3 AND external v4 arrive while save of v3 is in flight.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.preload).toBeNull();

    // Save records v3 and settles -> v3 dropped, v4 proceeds!
    act(() => {
      result.current.recordInlineVersion(3);
      endSave();
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.preload?.version).toBe(4);
  });

  it("replays external N+1 that arrived BEFORE save started and whose debounce fired DURING the save", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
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

    // External v3 arrives BEFORE save starts (so known.current becomes 3 and debounce starts).
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS / 2);

    // Inline save starts before v3's debounce fires.
    let endSave!: () => void;
    act(() => {
      endSave = result.current.beginInlineSave();
    });

    // v3's debounce fires DURING the save -> held in heldDuringSave rather than acting.
    await settle(DEBOUNCE_MS);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toBeNull();

    // Save settles without recording v3 (e.g. failed or no-op) -> v3 MUST NOT be dropped by known.current!
    act(() => {
      endSave();
    });
    await settle(50);
    expect(result.current.preload?.version).toBe(3);
    expect(result.current.latest).toBe(3);

    // Preload finishes -> swaps cleanly to v3.
    act(() => {
      result.current.ready(3);
    });
    expect(result.current.shown).toBe(3);
    expect(result.current.swapped?.version).toBe(3);
  });

  it("promotes deferred N+1 when preload(N) became held(N) on frame touch and recordInlineVersion(N) clears held(N)", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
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

    // v3 starts preloading.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    // v4 arrives while v3 is preloading -> parked in deferred.
    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(3);

    // User touches the frame -> preload(3) clears and turns into held(3); deferred(4) remains parked.
    frameState.touched = true;
    act(() => {
      result.current.touched();
    });
    expect(result.current.preload).toBeNull();
    expect(result.current.held?.version).toBe(3);

    // recordInlineVersion(3) clears held(3) and MUST promote deferred(4) cleanly (as held chip since touched)!
    act(() => {
      result.current.recordInlineVersion(3);
    });
    await settle(50);
    expect(result.current.preload).toBeNull();
    expect(result.current.held?.version).toBe(4);
    await settle(ANNOUNCE_GAP_MS + 50);
    expect(result.current.announcement).toContain("Version 4 is available");
  });

  it("drops queued deferred v4 promotion when recordInlineVersion(5) arrives before the v4 timer fires", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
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

    // v3 starts preloading; v4 parks in deferred behind preload(3).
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

    // Frame is touched -> preload(3) becomes held(3) while v4 stays in deferred.
    frameState.touched = true;
    act(() => {
      result.current.touched();
    });
    expect(result.current.preload).toBeNull();
    expect(result.current.held?.version).toBe(3);

    // Clearing held(3) queues deferred promotion of v4 on a 0ms timer;
    // recordInlineVersion(5) arrives BEFORE that timer fires -> v4 MUST be dropped!
    act(() => {
      result.current.recordInlineVersion(3);
    });
    act(() => {
      result.current.recordInlineVersion(5);
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toBeNull();
    expect(result.current.swapped).toBeNull();
    expect(result.current.latest).toBe(5);

    // Control: a genuine external v6 afterwards still surfaces normally.
    act(() => {
      events.emitVersion(LANDING.id, { version: 6 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.held?.version).toBe(6);
  });

  it("auto-releases a leaked/stalled beginInlineSave guard after the bounded safety timeout and lets external updates through", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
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

    // Acquire a save guard and intentionally NEVER call its disposer (simulates a stalled POST).
    act(() => {
      result.current.beginInlineSave();
    });

    // External v3 arrives while guard is active -> held while within timeout.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 500);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toBeNull();

    // Advance past the bounded safety timeout + debounce -> guard auto-releases and v3 proceeds!
    await settle(INLINE_SAVE_SAFETY_TIMEOUT_MS + DEBOUNCE_MS + 200);
    expect(result.current.preload?.version).toBe(3);
    expect(result.current.latest).toBe(3);
  });

  it("drops stale versions <= shown consistently in fire/decide/ready/touched without holding, deferring, or showing a chip", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
      engaged: false,
    };

    const { result, rerender } = renderHook(
      ({ data }: { data: ArtifactSummary | undefined }) =>
        useLiveVersions({
          id: LANDING.id,
          data,
          explicit: undefined,
          chromeless: false,
          embed: false,
          frame: () => frameState,
          chromeOpen: () => false,
        }),
      {
        initialProps: { data: undefined as ArtifactSummary | undefined },
        wrapper: makeWrapper(qc),
      },
    );

    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));

    // WS version 3 arrives before initial artifact data resolves -> v3 is pending while shown is undefined.
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });
    await settle(DEBOUNCE_MS / 2);

    // Artifact summary resolves at v4 -> first/shown becomes 4 while v3 is still pending.
    rerender({ data: { ...LANDING, currentVersion: 4 } });
    expect(result.current.shown).toBe(4);

    // Even if an inline save is active when v3's debounce fires, fire() treats v3 <= shown as stale
    // and must NOT holdDuringSave, defer, preload, or chip it when the save settles.
    let endSave!: () => void;
    act(() => {
      endSave = result.current.beginInlineSave();
    });
    await settle(DEBOUNCE_MS);
    act(() => {
      endSave();
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.shown).toBe(4);
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toBeNull();
    expect(result.current.swapped).toBeNull();

    // Control: a genuine external v5 still preloads; if shown/ownInline advances past it,
    // touched() and ready() clear stale preload without showing a chip or regressing shown.
    act(() => {
      events.emitVersion(LANDING.id, { version: 5 });
    });
    await settle(DEBOUNCE_MS + 50);
    expect(result.current.preload?.version).toBe(5);

    act(() => {
      result.current.recordInlineVersion(5);
      result.current.touched();
      result.current.ready(5);
    });
    expect(result.current.preload).toBeNull();
    expect(result.current.held).toBeNull();
    expect(result.current.swapped).toBeNull();
    expect(result.current.shown).toBe(4);
  });
});

describe("Shell + Viewer inline-edit vs live auto-update race (#4202)", () => {
  async function openForInlineEdit() {
    server.use(
      ...createHandlers({
        flags: { [INLINE_EDIT_FLAG]: true },
      }),
    );
    mount(viewerPath(LANDING.id));
    const first = await frame();
    const postSpy = vi
      .spyOn(first.contentWindow as Window, "postMessage")
      .mockImplementation(() => {});
    fireEvent.load(first);
    postFromFrame(first, {
      type: "hello",
      protocol: PROTOCOL_INLINE_EDIT,
      kind: "html",
    });
    await waitFor(() => expect(events.connections(LANDING.id)).toBe(1));
    const pen = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        "[data-inline-edit-pen]",
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    return { first, pen, postSpy };
  }

  it("HTTP race while staying in edit mode: WS version N arrives before HTTP 200 -> zero swap, zero remount, zero chip", async () => {
    let resolveSave!: () => void;
    let saveStarted!: () => void;
    const saveGate = new Promise<void>((r) => {
      resolveSave = r;
    });
    const saveSeen = new Promise<void>((r) => {
      saveStarted = r;
    });

    const { first, pen } = await openForInlineEdit();

    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        saveStarted();
        await saveGate;
        return HttpResponse.json({
          id: LANDING.id,
          version: 3,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "a".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    fireEvent.click(pen);
    await waitFor(() =>
      expect(document.querySelector("[data-oa-inline-editing]")).not.toBeNull(),
    );

    // Emit an inline edit patch from the frame.
    postFromFrame(first, {
      type: "inlineEdit.patch",
      patches: [
        {
          leafId: "leaf-1",
          locator: { kind: "oa_id", oaId: "h1-title" },
          beforeText: "Landing page",
          afterText: "Landing page edited",
        },
      ],
    });

    // Advance past inline-edit autosave debounce so POST /inline-edit is in flight.
    await settle(INLINE_EDIT_DEBOUNCE_MS + 50);
    await saveSeen;

    // Exact race: R.events WS broadcasts { type: "version", version: 3 } BEFORE HTTP 200 returns!
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });

    // Even if HTTP is slower than live-version DEBOUNCE_MS, zero preload/swap/chip/conflict!
    await settle(DEBOUNCE_MS + 300);
    expect(frames()).toEqual([first]);
    expect(screen.queryByText(/Updated to v3/)).toBeNull();
    expect(screen.queryByText(/v3 available/)).toBeNull();
    expect(screen.queryByRole("button", { name: /View version 3/ })).toBeNull();
    expect(document.querySelector("[data-inline-edit-conflict]")).toBeNull();

    // Now HTTP 200 resolves -> recordInlineVersion(3) runs.
    await act(async () => {
      resolveSave();
    });
    await settle(DEBOUNCE_MS + 300);

    // Still on the exact same iframe with zero chip/swap/remount and version pill showing v3!
    expect(frames()).toEqual([first]);
    expect(screen.queryByText(/Updated to v3/)).toBeNull();
    expect(screen.queryByText(/v3 available/)).toBeNull();
    expect(screen.queryByRole("button", { name: /View version 3/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Version: v3 · Current" }),
    ).toBeTruthy();
  });

  it("HTTP race on clicking Done: WS version N arrives before HTTP 200 -> zero swap/remount/chip; external vN+1 after Done STILL swaps normally", async () => {
    let resolveSave!: () => void;
    let saveStarted!: () => void;
    const saveGate = new Promise<void>((r) => {
      resolveSave = r;
    });
    const saveSeen = new Promise<void>((r) => {
      saveStarted = r;
    });

    const { first, pen, postSpy } = await openForInlineEdit();

    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        saveStarted();
        await saveGate;
        return HttpResponse.json({
          id: LANDING.id,
          version: 3,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "b".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    fireEvent.click(pen);
    const doneBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        "[data-inline-edit-done]",
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    // Note: intentionally NOT sending "interacted" so isSafeSwap would be TRUE as soon as edit mode closes!
    postSpy.mockClear();
    fireEvent.click(doneBtn);

    // Frame receives inlineEdit.flush -> sends final patch + inlineEdit.flushed ack.
    const flushCall = await waitFor(() => {
      const call = postSpy.mock.calls.find(
        (c) => (c[0] as { type?: string })?.type === "inlineEdit.flush",
      );
      expect(call).toBeTruthy();
      return call?.[0] as { requestId: string };
    });

    postFromFrame(first, {
      type: "inlineEdit.patch",
      patches: [
        {
          leafId: "leaf-1",
          locator: { kind: "oa_id", oaId: "h1-title" },
          beforeText: "Landing page",
          afterText: "Landing page done",
        },
      ],
    });
    postFromFrame(first, {
      type: "inlineEdit.flushed",
      requestId: flushCall.requestId,
    });

    // Wait for POST /inline-edit to be in flight.
    await saveSeen;

    // Exact race: R.events WS broadcasts { type: "version", version: 3 } BEFORE HTTP 200 returns!
    act(() => {
      events.emitVersion(LANDING.id, { version: 3 });
    });

    // Resolve HTTP 200 -> Done exits edit mode and unmounts [data-oa-inline-editing].
    await act(async () => {
      resolveSave();
    });
    await waitFor(() =>
      expect(document.querySelector("[data-oa-inline-editing]")).toBeNull(),
    );

    // Advance well past live-version DEBOUNCE_MS -> ZERO preload swap, ZERO remount, ZERO chip!
    await settle(DEBOUNCE_MS + 500);
    expect(frames()).toEqual([first]);
    expect(screen.queryByText(/Updated to v3/)).toBeNull();
    expect(screen.queryByText(/v3 available/)).toBeNull();
    expect(screen.queryByRole("button", { name: /View version 3/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Version: v3 · Current" }),
    ).toBeTruthy();

    // Control: a genuine external version 4 arriving AFTER Done STILL preloads and swaps normally!
    act(() => {
      events.emitVersion(LANDING.id, { version: 4 });
    });
    const next = await frame(first);
    expect(next.closest("[data-preload]")?.getAttribute("data-preload")).toBe(
      "true",
    );
    fireEvent.load(next);
    expect(await screen.findByText("Updated to v4")).toBeTruthy();
  });

  it("Edit Source save holds R.events version N until onSaved records it, preventing spurious live reload", async () => {
    const artId = LANDING.id;
    const original = "<h1>Before</h1>";
    const edited = "<h1>After</h1>";

    let resolveSave!: () => void;
    let saveStarted!: () => void;
    const saveGate = new Promise<void>((r) => {
      resolveSave = r;
    });
    const saveSeen = new Promise<void>((r) => {
      saveStarted = r;
    });

    server.use(
      http.get(`*/api/v1/artifacts/${artId}/versions/2/files/*`, () =>
        HttpResponse.text(original, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
      http.post(
        `*/api/v1/artifacts/${artId}/inline-edit/source`,
        async ({ request }) => {
          const body = (await request.json()) as InlineEditSourceInput;
          saveStarted();
          await saveGate;
          return HttpResponse.json(
            {
              id: artId,
              version: 3,
              previousVersion: 2,
              coalesced: false,
              editSessionId: body.editSessionId,
              contentHash: "c".repeat(64),
              updatedFiles: ["index.html"],
              fileDigests: { "index.html": "c".repeat(64) },
              url: `/a/${artId}`,
            },
            { status: 201 },
          );
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
      engaged: false,
    };

    const { result } = renderHook(
      () => {
        const live = useLiveVersions({
          id: artId,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          frame: () => frameState,
          chromeOpen: () => false,
        });
        const source = useEditSource({
          artifactId: artId,
          version: 2,
          currentVersion: 2,
          contentHash: "0".repeat(64),
          format: "html",
          entry: "index.html",
          files: [
            {
              path: "index.html",
              size: original.length,
              contentType: "text/html; charset=utf-8",
            },
          ],
          active: true,
          onSaveStart: live.beginInlineSave,
          onSaved: (res) => live.recordInlineVersion(res.version),
        });
        return { live, source };
      },
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(artId)).toBe(1));
    await waitFor(() =>
      expect(result.current.source.loadedByPath.get("index.html")?.status).toBe(
        "ready",
      ),
    );

    act(() => {
      result.current.source.onFileChange("index.html", edited);
    });
    let flushPromise!: Promise<{
      ok: boolean;
      saved: boolean;
      version?: number;
    }>;
    act(() => {
      flushPromise = result.current.source.flush();
    });
    await saveSeen;

    // WS version 3 arrives before HTTP 201 resolves!
    act(() => {
      events.emitVersion(artId, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.live.preload).toBeNull();
    expect(result.current.live.held).toBeNull();

    // HTTP 201 resolves -> onSaved -> recordInlineVersion(3) -> endSave().
    await act(async () => {
      resolveSave();
      await flushPromise;
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.live.preload).toBeNull();
    expect(result.current.live.held).toBeNull();
    expect(result.current.live.swapped).toBeNull();
    expect(result.current.live.latest).toBe(3);

    // Genuine external v4 afterwards still triggers preload normally!
    act(() => {
      events.emitVersion(artId, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.live.preload?.version).toBe(4);
  });

  it("multi-editor WS room race: R.events version N arriving before room 'saved'/'flushed' triggers zero swap/chip and zero stuck conflict", async () => {
    const artId = LANDING.id;
    const sentMessages: Array<Record<string, unknown>> = [];
    let wsInstance!: {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: ((ev: { code: number }) => void) | null;
      onerror: (() => void) | null;
      send: (data: string) => void;
      close: () => void;
    };

    const createWebSocket = () => {
      wsInstance = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (raw: string) => {
          sentMessages.push(JSON.parse(raw) as Record<string, unknown>);
        },
        close: () => {
          wsInstance.readyState = 3;
        },
      };
      return wsInstance as unknown as WebSocket;
    };

    let lastFlushReqId = "";
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn((reqId: string) => {
        lastFlushReqId = reqId;
        return true;
      }),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as unknown as Parameters<
      typeof useInlineEdit
    >[0]["getBridge"] extends () => infer B
      ? NonNullable<B>
      : never;

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
      engaged: false,
    };

    const { result } = renderHook(
      () => {
        const live = useLiveVersions({
          id: artId,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          frame: () => frameState,
          chromeOpen: () => false,
        });
        const ie = useInlineEdit({
          artifactId: artId,
          version: 2,
          currentVersion: Math.max(2, live.latest),
          eligible: true,
          getBridge: () => fakeBridge,
          onSaveStart: live.beginInlineSave,
          onSaved: (res) => live.recordInlineVersion(res.version),
          createWebSocket,
        });
        return { live, ie };
      },
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(artId)).toBe(1));

    // Enter edit mode and connect WS room.
    act(() => {
      result.current.ie.enter();
    });
    act(() => {
      wsInstance.onopen?.();
      wsInstance.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          editorKey: "ed-1",
          editSessionId: "ie-room-1",
          baseVersion: 2,
          editors: [],
          liveLeaves: [],
        }),
      });
    });

    // User types in place -> sent over WS.
    act(() => {
      result.current.ie.onFramePatches([
        {
          leafId: "leaf-1",
          locator: { kind: "oa_id", oaId: "h1-title" },
          beforeText: "Landing page",
          afterText: "Landing page ws",
        },
      ]);
    });

    // User clicks Done -> frame flush acks -> client sends { type: "flush" } over WS.
    let donePromise!: Promise<boolean>;
    act(() => {
      donePromise = result.current.ie.done();
    });
    await waitFor(() => expect(lastFlushReqId).not.toBe(""));
    act(() => {
      result.current.ie.onFrameFlushed(lastFlushReqId, false);
    });
    const flushMsg = await waitFor(() => {
      const m = sentMessages.find((x) => x.type === "flush");
      expect(m).toBeTruthy();
      return m as { requestId: string };
    });

    // Exact WS-room race: R.events broadcasts { version: 3 } BEFORE InlineEditRoom sends 'saved' + 'flushed'!
    act(() => {
      events.emitVersion(artId, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.live.preload).toBeNull();
    expect(result.current.live.held).toBeNull();

    // Now InlineEditRoom delivers 'saved' then 'flushed'.
    await act(async () => {
      wsInstance.onmessage?.({
        data: JSON.stringify({
          type: "saved",
          version: 3,
          previousVersion: 2,
          coalesced: false,
          contentHash: "d".repeat(64),
          editSessionId: "ie-room-1",
          ackedSeqs: { "ed-1": [1] },
        }),
      });
      wsInstance.onmessage?.({
        data: JSON.stringify({
          type: "flushed",
          requestId: flushMsg.requestId,
          ok: true,
          version: 3,
        }),
      });
      const ok = await donePromise;
      expect(ok).toBe(true);
    });

    await settle(DEBOUNCE_MS + 200);
    expect(result.current.ie.active).toBe(false);
    expect(result.current.live.preload).toBeNull();
    expect(result.current.live.held).toBeNull();
    expect(result.current.live.swapped).toBeNull();
    expect(result.current.live.latest).toBe(3);

    // Genuine external v4 afterwards still triggers preload normally!
    act(() => {
      events.emitVersion(artId, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.live.preload?.version).toBe(4);
  });

  it("WS room autosave race without clicking Done: R.events(N) beating room saved(N) by > DEBOUNCE_MS produces zero chip/swap, and bounded safety timer prevents wedging", async () => {
    const artId = LANDING.id;
    let wsInstance!: {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: ((ev: { code: number }) => void) | null;
      onerror: (() => void) | null;
      send: (data: string) => void;
      close: () => void;
    };

    const createWebSocket = () => {
      wsInstance = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: () => {},
        close: () => {
          wsInstance.readyState = 3;
        },
      };
      return wsInstance as unknown as WebSocket;
    };

    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as unknown as Parameters<
      typeof useInlineEdit
    >[0]["getBridge"] extends () => infer B
      ? NonNullable<B>
      : never;

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
      engaged: false,
    };

    const { result } = renderHook(
      () => {
        const live = useLiveVersions({
          id: artId,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          frame: () => frameState,
          chromeOpen: () => false,
        });
        const ie = useInlineEdit({
          artifactId: artId,
          version: 2,
          currentVersion: Math.max(2, live.latest),
          eligible: true,
          getBridge: () => fakeBridge,
          onSaveStart: live.beginInlineSave,
          onSaved: (res) => live.recordInlineVersion(res.version),
          createWebSocket,
        });
        return { live, ie };
      },
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(artId)).toBe(1));

    // Enter edit mode and connect WS room.
    act(() => {
      result.current.ie.enter();
    });
    act(() => {
      wsInstance.onopen?.();
      wsInstance.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          editorKey: "ed-1",
          editSessionId: "ie-room-auto",
          baseVersion: 2,
          editors: [],
          liveLeaves: [],
        }),
      });
    });

    // Send a room autosave patch WITHOUT clicking Done.
    act(() => {
      result.current.ie.onFramePatches([
        {
          leafId: "leaf-1",
          locator: { kind: "oa_id", oaId: "h1-title" },
          beforeText: "Landing page",
          afterText: "Landing page autosaved",
        },
      ]);
    });

    // R.events(3) arrives BEFORE room 'saved'(3) by > DEBOUNCE_MS!
    act(() => {
      events.emitVersion(artId, { version: 3 });
    });
    await settle(DEBOUNCE_MS + 500);
    expect(result.current.live.preload).toBeNull();
    expect(result.current.live.held).toBeNull();
    expect(result.current.live.swapped).toBeNull();
    expect(result.current.ie.error).toBeNull();

    // Room now emits 'saved'(3) -> recordInlineVersion(3) + releases autosave guard.
    act(() => {
      wsInstance.onmessage?.({
        data: JSON.stringify({
          type: "saved",
          version: 3,
          previousVersion: 2,
          coalesced: false,
          contentHash: "e".repeat(64),
          editSessionId: "ie-room-auto",
          ackedSeqs: { "ed-1": [1] },
        }),
      });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.live.preload).toBeNull();
    expect(result.current.live.held).toBeNull();
    expect(result.current.live.swapped).toBeNull();
    expect(result.current.live.latest).toBe(3);

    // Bounded safety timer check: a patch that triggers NO room 'saved' never wedges live updates.
    act(() => {
      result.current.ie.onFramePatches([
        {
          leafId: "leaf-1",
          locator: { kind: "oa_id", oaId: "h1-title" },
          beforeText: "Landing page autosaved",
          afterText: "Landing page autosaved",
        },
      ]);
    });
    act(() => {
      events.emitVersion(artId, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.live.preload).toBeNull();

    await settle(WS_AUTOSAVE_GUARD_TIMEOUT_MS + DEBOUNCE_MS + 200);
    expect(result.current.live.preload?.version).toBe(4);
  });

  it("WS room multi-batch autosave: saved(hasMoreDirty: true) keeps and refreshes guard so second patch R.events(N+1) before saved(N+1) produces zero preload/chip", async () => {
    const artId = LANDING.id;
    let wsInstance!: {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: ((ev: { code: number }) => void) | null;
      onerror: (() => void) | null;
      send: (data: string) => void;
      close: () => void;
    };

    const createWebSocket = () => {
      wsInstance = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: () => {},
        close: () => {
          wsInstance.readyState = 3;
        },
      };
      return wsInstance as unknown as WebSocket;
    };

    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as unknown as Parameters<
      typeof useInlineEdit
    >[0]["getBridge"] extends () => infer B
      ? NonNullable<B>
      : never;

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frameState: FrameState = {
      hello: true,
      touched: false,
      engaged: false,
    };

    const { result } = renderHook(
      () => {
        const live = useLiveVersions({
          id: artId,
          data: { ...LANDING, currentVersion: 2 },
          explicit: undefined,
          chromeless: false,
          embed: false,
          frame: () => frameState,
          chromeOpen: () => false,
        });
        const ie = useInlineEdit({
          artifactId: artId,
          version: 2,
          currentVersion: Math.max(2, live.latest),
          eligible: true,
          getBridge: () => fakeBridge,
          onSaveStart: live.beginInlineSave,
          onSaved: (res) => live.recordInlineVersion(res.version),
          createWebSocket,
        });
        return { live, ie };
      },
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => expect(events.connections(artId)).toBe(1));

    act(() => {
      result.current.ie.enter();
    });
    act(() => {
      wsInstance.onopen?.();
      wsInstance.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          editorKey: "ed-1",
          editSessionId: "ie-room-multi",
          baseVersion: 2,
          editors: [],
          liveLeaves: [],
        }),
      });
    });

    // Send two local patches over WS (seq 1 and seq 2).
    act(() => {
      result.current.ie.onFramePatches([
        {
          leafId: "leaf-1",
          locator: { kind: "oa_id", oaId: "h1-title" },
          beforeText: "Landing page",
          afterText: "Landing page batch 1",
        },
        {
          leafId: "leaf-2",
          locator: { kind: "oa_id", oaId: "p-sub" },
          beforeText: "Subtitle",
          afterText: "Subtitle batch 2",
        },
      ]);
    });

    // Advance close to the initial guard timeout before first saved arrives.
    await settle(WS_AUTOSAVE_GUARD_TIMEOUT_MS - 1_000);

    // First saved persists only seq 1 with hasMoreDirty: true -> MUST NOT release guard and MUST refresh timer!
    act(() => {
      wsInstance.onmessage?.({
        data: JSON.stringify({
          type: "saved",
          version: 3,
          previousVersion: 2,
          coalesced: false,
          contentHash: "f".repeat(64),
          editSessionId: "ie-room-multi",
          ackedSeqs: { "ed-1": [1] },
          hasMoreDirty: true,
        }),
      });
    });
    expect(result.current.ie.saving).toBe(true);

    // Second patch's R.events(4) arrives BEFORE second saved(4), even past the original guard expiry!
    act(() => {
      events.emitVersion(artId, { version: 4 });
    });
    await settle(DEBOUNCE_MS + 1_500);
    expect(result.current.live.preload).toBeNull();
    expect(result.current.live.held).toBeNull();
    expect(result.current.live.swapped).toBeNull();
    expect(result.current.ie.error).toBeNull();

    // Second saved persists seq 2 with hasMoreDirty: false -> records v4 and releases guard cleanly.
    act(() => {
      wsInstance.onmessage?.({
        data: JSON.stringify({
          type: "saved",
          version: 4,
          previousVersion: 3,
          coalesced: false,
          contentHash: "1".repeat(64),
          editSessionId: "ie-room-multi",
          ackedSeqs: { "ed-1": [2] },
          hasMoreDirty: false,
        }),
      });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.ie.saving).toBe(false);
    expect(result.current.live.preload).toBeNull();
    expect(result.current.live.held).toBeNull();
    expect(result.current.live.swapped).toBeNull();
    expect(result.current.live.latest).toBe(4);

    // Control: genuine external v5 afterwards still preloads normally.
    act(() => {
      events.emitVersion(artId, { version: 5 });
    });
    await settle(DEBOUNCE_MS + 200);
    expect(result.current.live.preload?.version).toBe(5);
  });
});

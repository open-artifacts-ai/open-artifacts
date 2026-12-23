// #4143 Slice 2: Direct In-Place HTML & Markdown Editing — flag gating, ACL,
// bridge security, silent auto-save coalescing, error/409 conflict banners, and Done flush.
import {
  type ArtifactSummary,
  type BridgeInlineEditPatch,
  INLINE_EDIT_FLAG,
  type InlineEditPatch,
  PROTOCOL_INLINE_EDIT,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBridge } from "../src/viewer/bridge";
import { frameLoad } from "../src/viewer/frame";
import { InlineEditBanner } from "../src/viewer/InlineEditBanner";
import {
  actualTextMatchesRevertTarget,
  coalesceInlinePatches,
  useInlineEdit,
} from "../src/viewer/useInlineEdit";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const LANDING = (() => {
  const found = fixtures.artifacts.find((a) => a.title === "Landing page");
  if (!found) throw new Error("Landing page fixture missing");
  return found;
})();

const DOCS_MD = (() => {
  const found = fixtures.artifacts.find((a) => a.format === "markdown");
  if (!found) throw new Error("Markdown fixture missing");
  return found;
})();

const ME = fixtures.me;

function withInlineEditFlag(on: boolean) {
  server.use(
    ...createHandlers({
      flags: { [INLINE_EDIT_FLAG]: on },
    }),
  );
}

function makeFakeIframe() {
  const postMessage = vi.fn();
  const contentWindow = { postMessage } as unknown as Window;
  const iframe = document.createElement("iframe");
  Object.defineProperty(iframe, "contentWindow", {
    value: contentWindow,
    configurable: true,
  });
  document.body.appendChild(iframe);
  return { iframe, contentWindow, postMessage };
}

function postFromFrame(source: unknown, data: unknown, origin = "null") {
  window.dispatchEvent(
    new MessageEvent("message", {
      data,
      origin,
      source: source as Window,
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("bridge two-origin security for inlineEdit messages (#4143 Slice 2)", () => {
  it("rejects untrusted origins, wrong nonce, malformed locators, and flag-off frames", () => {
    const { iframe, contentWindow, postMessage } = makeFakeIframe();
    let enabled = false;
    const onPatch = vi.fn();
    const onState = vi.fn();
    const onFlushed = vi.fn();
    const onError = vi.fn();
    const b = createBridge({
      iframe,
      url: "https://content.example.com/c/tok/a1/v1/index.html",
      artifact: LANDING,
      version: LANDING.currentVersion,
      viewer: { email: ME.user.email, name: ME.user.name },
      theme: "light",
      inlineEditEnabled: () => enabled,
      onInlineEditPatch: onPatch,
      onInlineEditState: onState,
      onInlineEditFlushed: onFlushed,
      onInlineEditError: onError,
      onPdfText: () => {},
      onThumb: () => {},
    });

    const nonce = frameLoad(iframe)?.nonce;
    expect(nonce).toBeTruthy();

    // Handshake hello with PROTOCOL_INLINE_EDIT.
    postFromFrame(contentWindow, {
      oa: 1,
      nonce,
      type: "hello",
      protocol: PROTOCOL_INLINE_EDIT,
      kind: "html",
    });

    const validPatch: InlineEditPatch = {
      locator: { kind: "oa_id", oaId: "h1-title" },
      beforeText: "Old",
      afterText: "New",
    };

    // Flag/eligibility OFF: never sends inlineEdit.mode=true and drops patches.
    b.setInlineEditMode(true);
    expect(
      postMessage.mock.calls.some((c) => c[0]?.type === "inlineEdit.mode"),
    ).toBe(false);
    postFromFrame(contentWindow, {
      oa: 1,
      nonce,
      type: "inlineEdit.patch",
      patches: [validPatch],
    });
    expect(onPatch).not.toHaveBeenCalled();

    // Enable eligibility.
    enabled = true;
    b.setInlineEditMode(true);
    expect(
      postMessage.mock.calls.some(
        (c) => c[0]?.type === "inlineEdit.mode" && c[0]?.active === true,
      ),
    ).toBe(true);

    // Untrusted non-opaque origin rejected.
    postFromFrame(
      contentWindow,
      { oa: 1, nonce, type: "inlineEdit.patch", patches: [validPatch] },
      "https://evil.example.com",
    );
    expect(onPatch).not.toHaveBeenCalled();

    // Wrong nonce rejected.
    postFromFrame(contentWindow, {
      oa: 1,
      nonce: "forged-nonce",
      type: "inlineEdit.patch",
      patches: [validPatch],
    });
    expect(onPatch).not.toHaveBeenCalled();

    // Malformed locator / non-string afterText rejected by strict Zod schema.
    postFromFrame(contentWindow, {
      oa: 1,
      nonce,
      type: "inlineEdit.patch",
      patches: [
        {
          locator: { kind: "element_path", path: "javascript:alert(1)" },
          beforeText: "Old",
          afterText: "New",
        },
      ],
    });
    postFromFrame(contentWindow, {
      oa: 1,
      nonce,
      type: "inlineEdit.patch",
      patches: [
        {
          locator: { kind: "oa_id", oaId: "h1-title" },
          beforeText: "Old",
          afterText: 12345,
        },
      ],
    });
    expect(onPatch).not.toHaveBeenCalled();

    // Valid opaque-origin + valid nonce + valid schema passes.
    postFromFrame(contentWindow, {
      oa: 1,
      nonce,
      type: "inlineEdit.patch",
      patches: [validPatch],
    });
    expect(onPatch).toHaveBeenCalledTimes(1);
    expect(onPatch).toHaveBeenCalledWith([validPatch]);

    // Frame-side validation error (e.g. text_too_long) passes with valid nonce + opaque origin.
    postFromFrame(contentWindow, {
      oa: 1,
      nonce,
      type: "inlineEdit.error",
      code: "text_too_long",
      message: "Edited text exceeds the 32,768-character limit.",
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      "text_too_long",
      "Edited text exceeds the 32,768-character limit.",
    );

    b.dispose();
    iframe.remove();
  });
});

describe("Pen icon visibility: flag gating, ACL, format, and historical versions (#4143 Slice 2)", () => {
  it("hides pen icon 100% when artifacts.inline_edit flag is OFF", async () => {
    withInlineEditFlag(false);
    mount(`/a/${LANDING.id}`);
    await screen.findByRole(
      "heading",
      { name: LANDING.title },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-inline-edit-pen]")).toBeNull();
    expect(document.querySelector("[data-inline-edit-banner]")).toBeNull();
  });

  it("shows pen icon for Owner on latest HTML artifact when flag is ON, and opens banner with exact copy", async () => {
    withInlineEditFlag(true);
    mount(`/a/${LANDING.id}`);
    await screen.findByRole(
      "heading",
      { name: LANDING.title },
      { timeout: FIRST_LOAD_MS },
    );

    const pen = document.querySelector(
      "[data-inline-edit-pen]",
    ) as HTMLButtonElement | null;
    expect(pen).not.toBeNull();
    expect(pen?.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(pen as HTMLButtonElement);
    expect(pen?.getAttribute("aria-pressed")).toBe("true");
    const banner = await screen.findByText(
      /Everyone editing sees it as you type/i,
    );
    expect(banner.closest("[data-inline-edit-banner]")?.textContent).toContain(
      "Click anywhere to type. Everyone editing sees it as you type, and it saves as you pause. Some parts can't be edited.",
    );
    expect(document.querySelector("[data-inline-edit-ask]")).not.toBeNull();
    expect(document.querySelector("[data-inline-edit-done]")).not.toBeNull();
  });

  it("shows pen icon for Owner on non-Doc Markdown artifact when flag is ON", async () => {
    withInlineEditFlag(true);
    mount(`/a/${DOCS_MD.id}`);
    await screen.findByRole(
      "heading",
      { name: DOCS_MD.title },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-inline-edit-pen]")).not.toBeNull();
  });

  it("hides pen icon for Viewers and Commenters (can.edit === false)", async () => {
    for (const role of ["viewer", "commenter"] as const) {
      server.use(
        http.get(`*/api/v1/artifacts/${LANDING.id}`, () =>
          HttpResponse.json({
            ...LANDING,
            access: "viewer",
            ...(role === "commenter"
              ? { shareRole: "commenter" as const }
              : {}),
            can: {
              edit: false,
              delete: false,
              share: false,
              setVisibility: false,
              transfer: false,
              move: false,
              comment: role === "commenter",
              dataWrite: false,
            },
          } satisfies ArtifactSummary),
        ),
        ...createHandlers({ flags: { [INLINE_EDIT_FLAG]: true } }),
      );

      mount(`/a/${LANDING.id}`);
      await screen.findByRole(
        "heading",
        { name: LANDING.title },
        { timeout: FIRST_LOAD_MS },
      );
      expect(
        document.querySelector("[data-access-label]")?.textContent,
      ).toMatch(role === "viewer" ? /Viewer/i : /Commenter/i);
      expect(
        document.querySelector("[data-inline-edit-pen]"),
        `pen icon must be hidden for ${role}`,
      ).toBeNull();
      cleanup();
    }
  });

  it("hides pen icon when viewing an older historical version", async () => {
    withInlineEditFlag(true);
    mount(`/a/${LANDING.id}/v/1`);
    await screen.findByRole(
      "heading",
      { name: LANDING.title },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-inline-edit-pen]")).toBeNull();
  });
});

describe("useInlineEdit silent auto-save, coalescing, error/409 conflict, and Done flush (#4143 Slice 2)", () => {
  it("coalesces consecutive leaf edits and drops no-op reverts", () => {
    const map = new Map<string, InlineEditPatch>();
    const loc = { kind: "oa_id" as const, oaId: "kpi-1" };
    coalesceInlinePatches(map, [
      { locator: loc, beforeText: "$1.42M", afterText: "$1.50M" },
      { locator: loc, beforeText: "$1.50M", afterText: "$1.60M" },
    ]);
    expect(Array.from(map.values())).toEqual([
      { locator: loc, beforeText: "$1.42M", afterText: "$1.60M" },
    ]);
    // Reverting back to original text drops the pending patch.
    coalesceInlinePatches(map, [
      { locator: loc, beforeText: "$1.60M", afterText: "$1.42M" },
    ]);
    expect(map.size).toBe(0);
  });

  it("debounces silent auto-save with sessionId + expectedVersion, shows ZERO success toast, surfaces 500 & 409 banners, and flushes cleanly on Done", async () => {
    const requests: Array<{
      editSessionId: string;
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    let mode: "ok" | "error500" | "conflict409" = "ok";
    let serverVersion = 2;

    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        requests.push(body);
        if (mode === "error500") {
          return HttpResponse.json(
            { error: { code: "internal", message: "Upstream error" } },
            { status: 500 },
          );
        }
        if (mode === "conflict409") {
          return HttpResponse.json(
            {
              error: {
                code: "version_conflict",
                message: "Version 5 is current.",
                details: {
                  currentVersion: 5,
                  expectedVersion: body.expectedVersion,
                },
              },
            },
            { status: 409 },
          );
        }
        const prev = body.expectedVersion;
        const coalesced = serverVersion > 2 && prev === serverVersion;
        if (!coalesced) serverVersion = prev + 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: serverVersion,
          previousVersion: prev,
          coalesced,
          editSessionId: body.editSessionId,
          contentHash: "a".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const setInlineEditMode = vi.fn();
    let lastFlushReqId: string | null = null;
    const flushInlineEdit = vi.fn((reqId: string) => {
      lastFlushReqId = reqId;
      return true;
    });
    const fakeBridge = {
      setInlineEditMode,
      flushInlineEdit,
    } as unknown as ReturnType<typeof createBridge>;
    const onSaved = vi.fn();
    const onReloadLatest = vi.fn();

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        onSaved,
        onReloadLatest,
        debounceMs: 25,
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    render(<Harness />);

    // Enter edit mode.
    act(() => apiRef.enter());
    expect(setInlineEditMode).toHaveBeenCalledWith(true);
    // #5685: an open session with nothing typed is nothing to lose.
    expect(apiRef.unsaved).toBe(false);
    act(() => apiRef.onFrameDirty(true));
    expect(apiRef.unsaved).toBe(true);
    act(() => apiRef.onFrameDirty(false));
    expect(apiRef.unsaved).toBe(false);

    // Emit two rapid edits to the same leaf -> coalesced into one silent auto-save!
    act(() => {
      apiRef.onFramePatches([
        {
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Q4 Draft",
          afterText: "Q4 Final",
        },
      ]);
      apiRef.onFramePatches([
        {
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Q4 Final",
          afterText: "Q4 Final!",
        },
      ]);
    });

    expect(apiRef.unsaved).toBe(true);

    await waitFor(() => expect(requests).toHaveLength(1));
    await waitFor(() => expect(apiRef.unsaved).toBe(false));
    expect(requests[0]?.expectedVersion).toBe(2);
    expect(requests[0]?.editSessionId).toMatch(/^ie-/);
    expect(requests[0]?.patches).toEqual([
      {
        locator: { kind: "oa_id", oaId: "title-1" },
        beforeText: "Q4 Draft",
        afterText: "Q4 Final!",
      },
    ]);
    expect(onSaved).toHaveBeenCalledTimes(1);
    // Q1 silent auto-save: ZERO error, ZERO "Saved" banner/toast!
    expect(document.querySelector("[data-inline-edit-error]")).toBeNull();
    expect(document.querySelector("[data-inline-edit-conflict]")).toBeNull();
    expect(document.body.textContent).not.toMatch(/\bSaved\b/i);

    const firstSessionId = requests[0]?.editSessionId;

    // Trigger 500 error -> error strip appears with Retry.
    mode = "error500";
    act(() => {
      apiRef.onFramePatches([
        {
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Q4 Final!",
          afterText: "Q4 Final!!",
        },
      ]);
    });
    await waitFor(() =>
      expect(document.querySelector("[data-inline-edit-error]")).not.toBeNull(),
    );
    // A failed save is still only here.
    expect(apiRef.unsaved).toBe(true);
    expect(requests[1]?.editSessionId).toBe(firstSessionId);
    expect(requests[1]?.expectedVersion).toBe(3);

    // Retry succeeds -> error strip clears.
    mode = "ok";
    fireEvent.click(
      document.querySelector("[data-inline-edit-retry]") as HTMLButtonElement,
    );
    await waitFor(() =>
      expect(document.querySelector("[data-inline-edit-error]")).toBeNull(),
    );

    // Trigger 409 version conflict -> amber conflict banner with Keep my edits (v6) & Reload latest.
    mode = "conflict409";
    act(() => {
      apiRef.onFramePatches([
        {
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Q4 Final!!",
          afterText: "Q4 Final v6",
        },
      ]);
    });
    const conflictEl = await waitFor(() => {
      const el = document.querySelector("[data-inline-edit-conflict]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(conflictEl.textContent).toContain("Version v5 was published");
    const keepBtn = document.querySelector(
      "[data-inline-edit-keep]",
    ) as HTMLButtonElement;
    expect(keepBtn.textContent).toContain("Keep my edits (v6)");

    // Clicking Keep my edits retries with expectedVersion=5 and succeeds.
    mode = "ok";
    fireEvent.click(keepBtn);
    await waitFor(() =>
      expect(document.querySelector("[data-inline-edit-conflict]")).toBeNull(),
    );
    expect(requests.at(-1)?.expectedVersion).toBe(5);

    // Done flow: requests frame flush, receives final patch + flushed ack, saves, and exits cleanly!
    const donePromise = act(async () => {
      const p = apiRef.done();
      await Promise.resolve();
      expect(flushInlineEdit).toHaveBeenCalledTimes(1);
      apiRef.onFramePatches([
        {
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Q4 Final v6",
          afterText: "Q4 Done",
        },
      ]);
      if (lastFlushReqId) apiRef.onFrameFlushed(lastFlushReqId);
      await p;
    });
    await donePromise;

    expect(requests.at(-1)?.patches[0]?.afterText).toBe("Q4 Done");
    expect(setInlineEditMode).toHaveBeenCalledWith(false);
    expect(apiRef.active).toBe(false);
  });

  it("never coalesces distinct Markdown table cells on the same row (Red -> Pink and Blue -> Navy)", () => {
    const rowLoc = {
      kind: "markdown_block" as const,
      line: 5,
      blockKind: "table_cell" as const,
    };

    // Case 1: With unique leafId discriminator from runtime (including chaining Red -> Blue and Blue -> Navy).
    const withLeafIds = new Map<string, BridgeInlineEditPatch>();
    coalesceInlinePatches(withLeafIds, [
      {
        leafId: "leaf-0",
        locator: rowLoc,
        beforeText: "Red",
        afterText: "Pink",
      },
      {
        leafId: "leaf-1",
        locator: rowLoc,
        beforeText: "Blue",
        afterText: "Navy",
      },
    ]);
    expect(Array.from(withLeafIds.values())).toEqual([
      {
        leafId: "leaf-0",
        locator: rowLoc,
        beforeText: "Red",
        afterText: "Pink",
      },
      {
        leafId: "leaf-1",
        locator: rowLoc,
        beforeText: "Blue",
        afterText: "Navy",
      },
    ]);
    // Subsequent edit to cell 0 still coalesces cleanly with cell 0 only.
    coalesceInlinePatches(withLeafIds, [
      {
        leafId: "leaf-0",
        locator: rowLoc,
        beforeText: "Pink",
        afterText: "Crimson",
      },
    ]);
    expect(Array.from(withLeafIds.values())).toEqual([
      {
        leafId: "leaf-0",
        locator: rowLoc,
        beforeText: "Red",
        afterText: "Crimson",
      },
      {
        leafId: "leaf-1",
        locator: rowLoc,
        beforeText: "Blue",
        afterText: "Navy",
      },
    ]);

    // Case 2: Without leafId, Red -> Blue + Blue -> Navy on the same table row MUST stay two distinct patches!
    const withoutLeafIds = new Map<string, BridgeInlineEditPatch>();
    coalesceInlinePatches(withoutLeafIds, [
      { locator: rowLoc, beforeText: "Red", afterText: "Blue" },
      { locator: rowLoc, beforeText: "Blue", afterText: "Navy" },
    ]);
    const patches = Array.from(withoutLeafIds.values());
    expect(patches).toEqual([
      { locator: rowLoc, beforeText: "Red", afterText: "Blue" },
      { locator: rowLoc, beforeText: "Blue", afterText: "Navy" },
    ]);
    expect(
      patches.some((p) => p.beforeText === "Red" && p.afterText === "Navy"),
    ).toBe(false);

    // Case 3: With explicit identical leafId, Red -> Blue + Blue -> Navy DO coalesce to Red -> Navy.
    const sameLeafId = new Map<string, BridgeInlineEditPatch>();
    coalesceInlinePatches(sameLeafId, [
      {
        leafId: "leaf-0",
        locator: rowLoc,
        beforeText: "Red",
        afterText: "Blue",
      },
      {
        leafId: "leaf-0",
        locator: rowLoc,
        beforeText: "Blue",
        afterText: "Navy",
      },
    ]);
    expect(Array.from(sameLeafId.values())).toEqual([
      {
        leafId: "leaf-0",
        locator: rowLoc,
        beforeText: "Red",
        afterText: "Navy",
      },
    ]);

    // Case 4 (Codex v3 #1): Without leafId, two distinct cells on the same row
    // BOTH carrying `occurrence: 0` for different `beforeText` MUST NOT collide!
    const sameRowOccZero = new Map<string, BridgeInlineEditPatch>();
    const rowLocOcc0 = { ...rowLoc, occurrence: 0 };
    coalesceInlinePatches(sameRowOccZero, [
      { locator: rowLocOcc0, beforeText: "Red", afterText: "Pink" },
      { locator: rowLocOcc0, beforeText: "Blue", afterText: "Navy" },
    ]);
    expect(Array.from(sameRowOccZero.values())).toEqual([
      { locator: rowLocOcc0, beforeText: "Red", afterText: "Pink" },
      { locator: rowLocOcc0, beforeText: "Blue", afterText: "Navy" },
    ]);
  });

  it("coalesces consecutive edits on single-leaf Markdown blocks without leafId while keeping table_cell patches distinct (Codex v4)", () => {
    // Single-leaf heading without leafId: Alpha -> Beta + Beta -> Gamma => ONE Alpha -> Gamma patch.
    const headingLoc = {
      kind: "markdown_block" as const,
      line: 1,
      blockKind: "heading" as const,
    };
    const headingMap = new Map<string, BridgeInlineEditPatch>();
    coalesceInlinePatches(headingMap, [
      { locator: headingLoc, beforeText: "Alpha", afterText: "Beta" },
      { locator: headingLoc, beforeText: "Beta", afterText: "Gamma" },
    ]);
    expect(Array.from(headingMap.values())).toEqual([
      { locator: headingLoc, beforeText: "Alpha", afterText: "Gamma" },
    ]);
    // Reverting Gamma -> Alpha drops the pending patch completely.
    coalesceInlinePatches(headingMap, [
      { locator: headingLoc, beforeText: "Gamma", afterText: "Alpha" },
    ]);
    expect(headingMap.size).toBe(0);

    // Other single-leaf block kinds (paragraph, blockquote, list_item) also coalesce without leafId.
    for (const blockKind of ["paragraph", "blockquote", "list_item"] as const) {
      const loc = { kind: "markdown_block" as const, line: 4, blockKind };
      const pending = new Map<string, BridgeInlineEditPatch>();
      coalesceInlinePatches(pending, [
        { locator: loc, beforeText: "One", afterText: "Two" },
        { locator: loc, beforeText: "Two", afterText: "Three" },
      ]);
      expect(Array.from(pending.values())).toEqual([
        { locator: loc, beforeText: "One", afterText: "Three" },
      ]);
    }

    // Table cells without leafId: Red -> Pink (occurrence: 0) + Blue -> Navy (occurrence: 0) stay TWO distinct patches.
    const cellLoc = {
      kind: "markdown_block" as const,
      line: 5,
      blockKind: "table_cell" as const,
      occurrence: 0,
    };
    const cellMap = new Map<string, BridgeInlineEditPatch>();
    coalesceInlinePatches(cellMap, [
      { locator: cellLoc, beforeText: "Red", afterText: "Pink" },
      { locator: cellLoc, beforeText: "Blue", afterText: "Navy" },
    ]);
    expect(Array.from(cellMap.values())).toEqual([
      { locator: cellLoc, beforeText: "Red", afterText: "Pink" },
      { locator: cellLoc, beforeText: "Blue", afterText: "Navy" },
    ]);

    // Line-only Markdown patches with omitted blockKind and absent leafId (Codex v5):
    // e.g. table row `| Alpha | Beta |` edits Alpha -> Beta + Beta -> Gamma MUST stay TWO distinct patches!
    const lineOnlyLoc = {
      kind: "markdown_block" as const,
      line: 5,
    };
    const lineOnlyMap = new Map<string, BridgeInlineEditPatch>();
    coalesceInlinePatches(lineOnlyMap, [
      { locator: lineOnlyLoc, beforeText: "Alpha", afterText: "Beta" },
      { locator: lineOnlyLoc, beforeText: "Beta", afterText: "Gamma" },
    ]);
    expect(Array.from(lineOnlyMap.values())).toEqual([
      { locator: lineOnlyLoc, beforeText: "Alpha", afterText: "Beta" },
      { locator: lineOnlyLoc, beforeText: "Beta", afterText: "Gamma" },
    ]);
  });

  it("preserves pending edits and shows the conflict banner when a remote version arrives during debounce", async () => {
    const requests: Array<{
      editSessionId: string;
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        requests.push(body);
        return HttpResponse.json({
          id: LANDING.id,
          version: body.expectedVersion + 1,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "b".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const setInlineEditMode = vi.fn();
    const fakeBridge = {
      setInlineEditMode,
      flushInlineEdit: vi.fn(() => true),
    } as unknown as ReturnType<typeof createBridge>;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness({
      currentVersion,
      viewingLatest,
    }: {
      currentVersion: number;
      viewingLatest: boolean;
    }) {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion,
        eligible: true,
        viewingLatest,
        getBridge: () => fakeBridge,
        debounceMs: 1_000,
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    const { rerender } = render(
      <Harness currentVersion={2} viewingLatest={true} />,
    );

    act(() => apiRef.enter());
    expect(apiRef.active).toBe(true);

    // User types a local edit; autosave debounce (1s) has not fired yet.
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Draft",
          afterText: "My local edit",
        },
      ]);
    });

    // Live remote publish advances currentVersion 2 -> 3 during debounce!
    rerender(<Harness currentVersion={3} viewingLatest={false} />);

    // Edit mode MUST stay open and surface the Version Conflict recovery banner!
    expect(apiRef.active).toBe(true);
    expect(setInlineEditMode).not.toHaveBeenCalledWith(false);
    const conflictEl = document.querySelector("[data-inline-edit-conflict]");
    expect(conflictEl).not.toBeNull();
    expect(conflictEl?.textContent).toContain(
      "Version v3 was published while you were editing. Your local edits are safe.",
    );
    expect(requests).toHaveLength(0);

    // Clicking "Keep my edits (v4)" submits the preserved pending edit against expectedVersion=3!
    const keepBtn = document.querySelector(
      "[data-inline-edit-keep]",
    ) as HTMLButtonElement;
    expect(keepBtn.textContent).toContain("Keep my edits (v4)");
    fireEvent.click(keepBtn);

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.expectedVersion).toBe(3);
    expect(requests[0]?.patches).toEqual([
      {
        locator: { kind: "oa_id", oaId: "title-1" },
        beforeText: "Draft",
        afterText: "My local edit",
      },
    ]);
    await waitFor(() =>
      expect(document.querySelector("[data-inline-edit-conflict]")).toBeNull(),
    );
  });

  it("keeps edit mode open and shows error banner when Done flush acknowledgement times out", async () => {
    const requests: Array<{ patches: InlineEditPatch[] }> = [];
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        requests.push(body);
        return HttpResponse.json({
          id: LANDING.id,
          version: body.expectedVersion + 1,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "c".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const setInlineEditMode = vi.fn();
    const flushInlineEdit = vi.fn(() => true);
    const fakeBridge = {
      setInlineEditMode,
      flushInlineEdit,
    } as unknown as ReturnType<typeof createBridge>;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 25,
        flushAckTimeoutMs: 20,
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    render(<Harness />);
    act(() => apiRef.enter());

    // Click Done, but frame NEVER sends inlineEdit.flushed -> flush times out.
    await act(async () => {
      await apiRef.done();
    });

    expect(flushInlineEdit).toHaveBeenCalledTimes(1);
    expect(apiRef.active).toBe(true);
    expect(setInlineEditMode).not.toHaveBeenCalledWith(false);
    const errEl = document.querySelector("[data-inline-edit-error]");
    expect(errEl).not.toBeNull();
    expect(errEl?.textContent).toContain(
      "Couldn't save your last edit. Keep typing or retry.",
    );

    // Late patch arriving after timeout is NOT dropped and saves cleanly!
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Before",
          afterText: "Late arrival",
        },
      ]);
    });

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.patches[0]?.afterText).toBe("Late arrival");
    await waitFor(() =>
      expect(document.querySelector("[data-inline-edit-error]")).toBeNull(),
    );
  });

  it("surfaces frame-side oversized (>32,768 char) inlineEdit.error cleanly and blocks Done exit", async () => {
    const setInlineEditMode = vi.fn();
    let lastReqId: string | null = null;
    const fakeBridge = {
      setInlineEditMode,
      flushInlineEdit: vi.fn((reqId: string) => {
        lastReqId = reqId;
        return true;
      }),
    } as unknown as ReturnType<typeof createBridge>;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 25,
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    render(<Harness />);
    act(() => apiRef.enter());

    // Frame reports text_too_long instead of silently dropping >32,768 chars.
    act(() => {
      apiRef.onFrameError(
        "text_too_long",
        "Edited text exceeds the 32,768-character limit. Shorten it to save.",
      );
    });

    const errEl = document.querySelector("[data-inline-edit-error]");
    expect(errEl).not.toBeNull();
    expect(errEl?.textContent).toContain("32,768-character limit");

    // Clicking Done while frame still reports hasError keeps edit mode open.
    await act(async () => {
      const p = apiRef.done();
      await Promise.resolve();
      if (lastReqId) apiRef.onFrameFlushed(lastReqId, true);
      await p;
    });
    expect(apiRef.active).toBe(true);
    expect(setInlineEditMode).not.toHaveBeenCalledWith(false);
  });

  it("shows conflict banner instead of advancing expectedVersion when remote publish arrives during the frame's 180ms debounce", async () => {
    const requests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        requests.push(body);
        return HttpResponse.json({
          id: LANDING.id,
          version: body.expectedVersion + 1,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "d".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const setInlineEditMode = vi.fn();
    let lastFlushReqId: string | null = null;
    const fakeBridge = {
      setInlineEditMode,
      flushInlineEdit: vi.fn((reqId: string) => {
        lastFlushReqId = reqId;
        return true;
      }),
    } as unknown as ReturnType<typeof createBridge>;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness({
      currentVersion,
      viewingLatest,
    }: {
      currentVersion: number;
      viewingLatest: boolean;
    }) {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion,
        eligible: true,
        viewingLatest,
        getBridge: () => fakeBridge,
        debounceMs: 25,
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    const { rerender } = render(
      <Harness currentVersion={2} viewingLatest={true} />,
    );
    act(() => apiRef.enter());

    // User's first edit keystroke fired inside the frame's 180ms debounce window:
    // host has received immediate `inlineEdit.dirty`, NOT `inlineEdit.patch` yet!
    act(() => apiRef.onFrameDirty(true));

    // Remote publish advances currentVersion 2 -> 3 BEFORE the 180ms frame patch arrives!
    rerender(<Harness currentVersion={3} viewingLatest={false} />);

    // Host MUST NOT silently advance expectedVersion; MUST surface the conflict banner!
    expect(apiRef.active).toBe(true);
    const conflictEl = document.querySelector("[data-inline-edit-conflict]");
    expect(conflictEl).not.toBeNull();
    expect(conflictEl?.textContent).toContain(
      "Version v3 was published while you were editing. Your local edits are safe.",
    );
    expect(requests).toHaveLength(0);

    // User clicks "Keep my edits (v4)" even before the 180ms debounce fires ->
    // host requests frame flush, receives the preserved edit, and saves against expectedVersion=3!
    await act(async () => {
      const p = apiRef.keepMine();
      await Promise.resolve();
      expect(lastFlushReqId).toBeTruthy();
      apiRef.onFramePatches([
        {
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Original",
          afterText: "Typed during 180ms debounce",
        },
      ]);
      if (lastFlushReqId) apiRef.onFrameFlushed(lastFlushReqId);
      await p;
    });

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.expectedVersion).toBe(3);
    expect(requests[0]?.patches[0]?.afterText).toBe(
      "Typed during 180ms debounce",
    );
    await waitFor(() =>
      expect(document.querySelector("[data-inline-edit-conflict]")).toBeNull(),
    );
  });

  it("keeps edit mode open and displays the save-error banner when Done flush send fails or throws", async () => {
    const setInlineEditMode = vi.fn();
    let mode: "false" | "throw" | "null" = "false";
    const fakeBridge = {
      setInlineEditMode,
      flushInlineEdit: vi.fn(() => {
        if (mode === "throw") throw new Error("iframe postMessage failed");
        return false;
      }),
    } as unknown as ReturnType<typeof createBridge>;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => (mode === "null" ? null : fakeBridge),
        debounceMs: 25,
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    render(<Harness />);
    act(() => apiRef.enter());

    for (const nextMode of ["false", "throw", "null"] as const) {
      mode = nextMode;
      await act(async () => {
        await apiRef.done();
      });
      expect(apiRef.active, nextMode).toBe(true);
      expect(setInlineEditMode, nextMode).not.toHaveBeenCalledWith(false);
      const errEl = document.querySelector("[data-inline-edit-error]");
      expect(errEl, nextMode).not.toBeNull();
      expect(errEl?.textContent, nextMode).toContain(
        "Couldn't save your last edit. Keep typing or retry.",
      );
    }
  });

  it("keeps leaf A's oversized error banner visible when leaf B saves, clearing only after leaf A is shortened and saved", async () => {
    const requests: Array<{ patches: InlineEditPatch[] }> = [];
    let ver = 2;
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        requests.push(body);
        ver += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: ver,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "e".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const setInlineEditMode = vi.fn();
    const fakeBridge = {
      setInlineEditMode,
      flushInlineEdit: vi.fn(() => true),
    } as unknown as ReturnType<typeof createBridge>;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 20,
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    render(<Harness />);
    act(() => apiRef.enter());

    // 1. User pastes >32,768 chars into Leaf A -> size error banner appears for leaf-a.
    act(() => {
      apiRef.onFrameError(
        "text_too_long",
        "Edited text exceeds the 32,768-character limit. Shorten it to save.",
        "leaf-a",
      );
    });
    expect(
      document.querySelector("[data-inline-edit-error]")?.textContent,
    ).toContain("32,768-character limit");

    // 2. User edits and saves Leaf B -> Leaf B saves 200 OK, but Leaf A's size error banner MUST stay visible!
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "leaf-b",
          locator: { kind: "oa_id", oaId: "p-b" },
          beforeText: "Beta",
          afterText: "Beta saved",
        },
      ]);
    });
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.patches[0]?.afterText).toBe("Beta saved");
    const errAfterB = document.querySelector("[data-inline-edit-error]");
    expect(errAfterB).not.toBeNull();
    expect(errAfterB?.textContent).toContain("32,768-character limit");

    // 3. User shortens Leaf A within the limit -> Leaf A saves -> size error banner clears!
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "leaf-a",
          locator: { kind: "oa_id", oaId: "p-a" },
          beforeText: "Alpha",
          afterText: "Alpha shortened",
        },
      ]);
    });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.patches[0]?.afterText).toBe("Alpha shortened");
    await waitFor(() =>
      expect(document.querySelector("[data-inline-edit-error]")).toBeNull(),
    );
  });

  it("round-trips an emptied Markdown leaf across two saves (Hello -> '' -> Replacement)", async () => {
    const requests: Array<{ patches: InlineEditPatch[] }> = [];
    let ver = 2;
    server.use(
      http.post(`*${R.inlineEdit(DOCS_MD.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        requests.push(body);
        ver += 1;
        return HttpResponse.json({
          id: DOCS_MD.id,
          version: ver,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "f".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${DOCS_MD.id}`,
        });
      }),
    );

    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
    } as unknown as ReturnType<typeof createBridge>;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: DOCS_MD.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 20,
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());

    const loc = {
      kind: "markdown_block" as const,
      line: 3,
      blockKind: "paragraph" as const,
    };

    // Save 1: Hello -> ""
    act(() => {
      apiRef.onFramePatches([
        { leafId: "leaf-0", locator: loc, beforeText: "Hello", afterText: "" },
      ]);
    });
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.patches).toEqual([
      { locator: loc, beforeText: "Hello", afterText: "" },
    ]);

    // Save 2: "" -> "Replacement"
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "leaf-0",
          locator: loc,
          beforeText: "",
          afterText: "Replacement",
        },
      ]);
    });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.patches).toEqual([
      { locator: loc, beforeText: "", afterText: "Replacement" },
    ]);
  });

  it("does not let an earlier in-flight valid save clear a newer oversized error on the same leaf (Codex v3 #4)", async () => {
    let resolveFirstSave!: () => void;
    let callCount = 0;
    let ver = 2;

    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((resolve) => {
            resolveFirstSave = resolve;
          });
        }
        ver += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: ver,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "a".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
    } as unknown as ReturnType<typeof createBridge>;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 15,
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    render(<Harness />);
    act(() => apiRef.enter());

    // 1. Start a valid save for leaf-a (holds in-flight on resolveFirstSave).
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "leaf-a",
          locator: { kind: "oa_id", oaId: "p-a" },
          beforeText: "Alpha",
          afterText: "Alpha edited",
        },
      ]);
    });
    await waitFor(() => expect(callCount).toBe(1));

    // 2. While the earlier valid save is still in-flight, user pastes >32,768 chars into leaf-a.
    act(() => {
      apiRef.onFrameError(
        "text_too_long",
        "Edited text exceeds the 32,768-character limit. Shorten it to save.",
        "leaf-a",
      );
    });
    expect(
      document.querySelector("[data-inline-edit-error]")?.textContent,
    ).toContain("32,768-character limit");

    // 3. Earlier valid save resolves 200 OK -> newer oversized error on leaf-a MUST stay visible!
    await act(async () => {
      resolveFirstSave();
      await Promise.resolve();
    });
    await waitFor(() => expect(apiRef.sessionVersion).toBe(3));
    const errAfterStaleSave = document.querySelector(
      "[data-inline-edit-error]",
    );
    expect(errAfterStaleSave).not.toBeNull();
    expect(errAfterStaleSave?.textContent).toContain("32,768-character limit");

    // 4. Shortening leaf-a emits a newer valid patch -> once saved, the error banner clears.
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "leaf-a",
          locator: { kind: "oa_id", oaId: "p-a" },
          beforeText: "Alpha edited",
          afterText: "Alpha final",
        },
      ]);
    });
    await waitFor(() => expect(callCount).toBe(2));
    await waitFor(() =>
      expect(document.querySelector("[data-inline-edit-error]")).toBeNull(),
    );
  });

  it("connects live WebSocket room, renders collaborator presence pill, relays focus & remote patches, and falls back to HTTP if WS fails (#4143 slice 3)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const sockets: MockLiveWs[] = [];
    const setInlineEditMode = vi.fn();
    const applyInlineEditRemotePatch = vi.fn();
    const setInlineEditRemoteFocus = vi.fn();
    let lastFlushReqId = "";
    const flushInlineEdit = vi.fn((reqId: string) => {
      lastFlushReqId = reqId;
      return true;
    });
    const fakeBridge = {
      setInlineEditMode,
      flushInlineEdit,
      applyInlineEditRemotePatch,
      setInlineEditRemoteFocus,
    } as never;

    const onSaved = vi.fn();
    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: "Cd5fGhJkLm6nPqRs",
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        onSaved,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return (
        <InlineEditBanner
          active={ie.active}
          flushing={ie.flushing}
          error={ie.error}
          editors={ie.editors}
          selfEditorKey={ie.selfEditorKey}
          onAskAgent={() => {}}
          onDone={() => void ie.done()}
          onRetry={() => void ie.retry()}
          onKeepMine={() => void ie.keepMine()}
          onReloadLatest={ie.reloadLatest}
        />
      );
    }

    render(<Harness />);
    act(() => apiRef.enter());

    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toContain(
      "/api/v1/artifacts/Cd5fGhJkLm6nPqRs/inline-edit/ws",
    );

    // Solo connect: no collaborator presence chip yet.
    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-lu",
        baseVersion: 2,
        editSessionId: "ie-room-sess-1",
        editors: [
          {
            editorKey: "ed-lu",
            userId: "u-lu",
            displayName: "Leo Urbina",
            initials: "LU",
            color: "#0d9488",
            focusedLeafId: null,
            focusedLocator: null,
          },
        ],
        liveLeaves: [
          {
            leafId: "leaf-0",
            locator: { kind: "oa_id", oaId: "h1" },
            baseText: "Old",
            text: "Hydrated Live Heading",
            updatedBy: "ed-ar",
          },
        ],
      });
    });

    expect(apiRef.liveConnected).toBe(true);
    expect(document.querySelector("[data-inline-edit-presence]")).toBeNull();
    expect(applyInlineEditRemotePatch).toHaveBeenCalledWith({
      leafId: "leaf-0",
      locator: { kind: "oa_id", oaId: "h1" },
      afterText: "Hydrated Live Heading",
      editorKey: "ed-ar",
    });

    // Remote collaborator Alex Rivera joins & focuses leaf-1 -> presence pill `AR LU 2 editing live` + remoteFocus pushed to iframe!
    act(() => {
      sockets[0]?.emitServer({
        type: "presence",
        editors: [
          {
            editorKey: "ed-ar",
            userId: "u-ar",
            displayName: "Alex Rivera",
            initials: "AR",
            color: "#0d9488",
            focusedLeafId: "leaf-1",
            focusedLocator: { kind: "oa_id", oaId: "p1" },
          },
          {
            editorKey: "ed-lu",
            userId: "u-lu",
            displayName: "Leo Urbina",
            initials: "LU",
            color: "#7c3aed",
            focusedLeafId: null,
            focusedLocator: null,
          },
        ],
      });
    });

    const pill = document.querySelector("[data-inline-edit-presence]");
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("AR");
    expect(pill?.textContent).toContain("LU");
    expect(pill?.textContent).toContain("2 editing live");
    expect(setInlineEditRemoteFocus).toHaveBeenLastCalledWith([
      {
        editorKey: "ed-ar",
        displayName: "Alex Rivera",
        color: "#0d9488",
        leafId: "leaf-1",
        locator: { kind: "oa_id", oaId: "p1" },
      },
    ]);

    // Local focus & patch sent immediately over WS (no HTTP POST).
    act(() => {
      apiRef.onFrameFocus("leaf-0", { kind: "oa_id", oaId: "h1" });
      apiRef.onFramePatches([
        {
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Hydrated Live Heading",
          afterText: "Live Typed Heading",
        },
      ]);
    });
    const sentMsgs = (sockets[0]?.sent ?? []).map((s) => JSON.parse(s));
    expect(sentMsgs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "focus", leafId: "leaf-0" }),
        expect.objectContaining({
          type: "patch",
          leafId: "leaf-0",
          afterText: "Live Typed Heading",
        }),
      ]),
    );

    // Server broadcasts `saved` silently -> updates sessionVersion, zero toast/error!
    act(() => {
      sockets[0]?.emitServer({
        type: "saved",
        version: 3,
        previousVersion: 2,
        coalesced: false,
        contentHash: "a".repeat(64),
        editSessionId: "ie-room-sess-1",
        ackedSeqs: { "ed-lu": [1] },
      });
    });
    expect(apiRef.sessionVersion).toBe(3);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-inline-edit-error]")).toBeNull();

    // Done flushes over WS and exits cleanly!
    await act(async () => {
      const donePromise = apiRef.done();
      await Promise.resolve();
      if (lastFlushReqId) apiRef.onFrameFlushed(lastFlushReqId);
      await Promise.resolve();
      await Promise.resolve();
      const flushSent = (sockets[0]?.sent ?? [])
        .map((s) => JSON.parse(s))
        .find((m: { type?: string }) => m.type === "flush") as
        | { requestId?: string }
        | undefined;
      expect(flushSent?.requestId).toBeTruthy();
      sockets[0]?.emitServer({
        type: "flushed",
        requestId: flushSent?.requestId ?? "",
        ok: true,
        version: 3,
      });
      await donePromise;
    });
    expect(apiRef.active).toBe(false);
    expect(setInlineEditMode).toHaveBeenCalledWith(false);
  });

  it("preserves newer and rate-limited unpersisted edits on partial-ack saved and rebases same-leaf deltas for HTTP fallback (Codex v1 #3)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    let httpVer = 3;
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        httpVer += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: httpVer,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "b".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const sockets: MockLiveWs[] = [];
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());

    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-lu",
        baseVersion: 2,
        editSessionId: "ie-ack-test-1",
        editors: [
          {
            editorKey: "ed-lu",
            userId: "u-lu",
            displayName: "Leo Urbina",
            initials: "LU",
            color: "#0d9488",
            focusedLeafId: null,
            focusedLocator: null,
          },
        ],
        liveLeaves: [],
      });
    });

    // 1. Edit h1 ("Old H1" -> "H1 Step 1", seq 1), then edit h1 again ("H1 Step 1" -> "H1 Step 2", seq 2),
    //    edit p1 ("Old P1" -> "P1 New", seq 3, e.g. newer/rate-limited), and edit p2 ("Old P2" -> "P2 Persisted", seq 4).
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Old H1",
          afterText: "H1 Step 1",
        },
      ]);
      apiRef.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "H1 Step 1",
          afterText: "H1 Step 2",
        },
        {
          leafId: "oa_id:p1:0",
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: "Old P1",
          afterText: "P1 New",
        },
        {
          leafId: "oa_id:p2:0",
          locator: { kind: "oa_id", oaId: "p2" },
          beforeText: "Old P2",
          afterText: "P2 Persisted",
        },
      ]);
    });

    // 2. Room broadcasts `saved` for ANOTHER editor first (does NOT ack any of ed-lu's seqs) ->
    //    MUST NOT wipe ed-lu's pending edits!
    act(() => {
      sockets[0]?.emitServer({
        type: "saved",
        version: 3,
        previousVersion: 2,
        coalesced: false,
        contentHash: "a".repeat(64),
        editSessionId: "ie-ack-test-1",
        ackedSeqs: { "ed-other": [1] },
      });
    });

    // 3. Room broadcasts partial-ack `saved` for ed-lu acknowledging ONLY seq 1 (h1 Step 1) and seq 4 (p2),
    //    while seq 2 (h1 Step 2) and seq 3 (p1, rate-limited/in-flight) were NOT persisted!
    act(() => {
      sockets[0]?.emitServer({
        type: "saved",
        version: 3,
        previousVersion: 3,
        coalesced: true,
        contentHash: "c".repeat(64),
        editSessionId: "ie-ack-test-1",
        ackedSeqs: { "ed-lu": [1, 4] },
      });
    });

    // 4. WebSocket drops -> HTTP fallback MUST run against expectedVersion: 3 and send:
    //    - h1 rebased to { beforeText: "H1 Step 1", afterText: "H1 Step 2" }
    //    - p1 intact as { beforeText: "Old P1", afterText: "P1 New" }
    //    - NOT p2 (already persisted in seq 4)!
    act(() => {
      sockets[0]?.close(1006, "network_drop");
    });

    await waitFor(() => expect(httpRequests).toHaveLength(1));
    expect(httpRequests[0]?.expectedVersion).toBe(3);
    expect(httpRequests[0]?.patches).toEqual([
      {
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "H1 Step 1",
        afterText: "H1 Step 2",
      },
      {
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: "Old P1",
        afterText: "P1 New",
      },
    ]);
  });

  it("chunks >128 KiB multi-block HTTP fallback edits sequentially without exceeding single-request text limits (Codex v1 #5)", async () => {
    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    let ver = 2;
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        ver += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: ver,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "d".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());

    // 6 blocks x 28 KiB (~168 KiB total > 128 KiB cap).
    const chunkPatches = Array.from({ length: 6 }, (_, i) => ({
      leafId: `oa_id:p${i}:0`,
      locator: { kind: "oa_id" as const, oaId: `p${i}` },
      beforeText: `B${i}-${"a".repeat(14_000)}`,
      afterText: `U${i}-${"b".repeat(14_000)}`,
    }));
    act(() => {
      apiRef.onFramePatches(chunkPatches);
    });

    await waitFor(() => expect(httpRequests.length).toBeGreaterThanOrEqual(2));
    const totalSent = httpRequests.reduce(
      (sum, req) => sum + req.patches.length,
      0,
    );
    expect(totalSent).toBe(6);
    for (const req of httpRequests) {
      const bytes = req.patches.reduce(
        (acc, p) => acc + p.beforeText.length + p.afterText.length,
        0,
      );
      expect(bytes).toBeLessThanOrEqual(128 * 1024);
    }
    expect(httpRequests[0]?.expectedVersion).toBe(2);
    expect(httpRequests[1]?.expectedVersion).toBe(3);
  });

  it("keeps pending A -> B -> A revert across in-flight WS flush until A is actually acked as persisted (Codex v2 #3)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    let httpVer = 3;
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        httpVer += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: httpVer,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "e".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const sockets: MockLiveWs[] = [];
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());

    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-lu",
        baseVersion: 2,
        editSessionId: "ie-revert-test-1",
        editors: [
          {
            editorKey: "ed-lu",
            userId: "u-lu",
            displayName: "Leo Urbina",
            initials: "LU",
            color: "#0d9488",
            focusedLeafId: null,
            focusedLocator: null,
          },
        ],
        liveLeaves: [],
      });
    });

    // 1. User edits A -> B (seq 1), then reverts B -> A (seq 2) while Flush 1 is in flight!
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "A",
          afterText: "B",
        },
      ]);
      apiRef.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "B",
          afterText: "A",
        },
      ]);
    });

    // 2. Server completes Flush 1 (A -> B): acks seq 1 with persistedLeaves = B!
    act(() => {
      sockets[0]?.emitServer({
        type: "saved",
        version: 3,
        previousVersion: 2,
        coalesced: false,
        contentHash: "a".repeat(64),
        editSessionId: "ie-revert-test-1",
        ackedSeqs: { "ed-lu": [1] },
        persistedLeaves: { "oa_id:h1:0": "B" },
        hasMoreDirty: true,
      });
    });

    // 3. WS drops before Flush 2 (B -> A) completes -> HTTP fallback MUST send B -> A against v3!
    act(() => {
      sockets[0]?.close(1006, "drop_before_revert_flush");
    });

    await waitFor(() => expect(httpRequests).toHaveLength(1));
    expect(httpRequests[0]?.expectedVersion).toBe(3);
    expect(httpRequests[0]?.patches).toEqual([
      {
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "B",
        afterText: "A",
      },
    ]);
  });

  it("rebases newer local edit beforeText onto actual persistedLeaves text when another editor overwrote the leaf before persistence (Codex v2 #4)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    let httpVer = 3;
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        httpVer += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: httpVer,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "f".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const sockets: MockLiveWs[] = [];
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());

    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-lu",
        baseVersion: 2,
        editSessionId: "ie-rebase-test-1",
        editors: [
          {
            editorKey: "ed-lu",
            userId: "u-lu",
            displayName: "Leo Urbina",
            initials: "LU",
            color: "#0d9488",
            focusedLeafId: null,
            focusedLocator: null,
          },
        ],
        liveLeaves: [],
      });
    });

    // 1. Editor A writes "Original" -> "Edit A1" (seq 1).
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Original",
          afterText: "Edit A1",
        },
      ]);
    });

    // 2. Editor B overwrites the same leaf with "Edit B1", and while the room flushes
    //    "Original" -> "Edit B1", Editor A makes a newer edit "Edit B1" -> "Edit A2" (seq 2).
    act(() => {
      sockets[0]?.emitServer({
        type: "patch",
        editorKey: "ed-other",
        userId: "u-other",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Edit A1",
        afterText: "Edit B1",
        clientSeq: 1,
      });
      apiRef.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Edit B1",
          afterText: "Edit A2",
        },
      ]);
    });

    // 3. Room broadcasts `saved` (v3) acking BOTH ed-lu:[1] and ed-other:[1],
    //    with actual persisted text "Edit B1" in `persistedLeaves`!
    act(() => {
      sockets[0]?.emitServer({
        type: "saved",
        version: 3,
        previousVersion: 2,
        coalesced: false,
        contentHash: "a".repeat(64),
        editSessionId: "ie-rebase-test-1",
        ackedSeqs: { "ed-lu": [1], "ed-other": [1] },
        persistedLeaves: { "oa_id:h1:0": "Edit B1" },
        hasMoreDirty: true,
      });
    });

    // 4. WS drops -> HTTP fallback MUST rebase beforeText onto ACTUAL persisted "Edit B1" (NOT "Edit A1")!
    act(() => {
      sockets[0]?.close(1006, "drop_after_cross_save");
    });

    await waitFor(() => expect(httpRequests).toHaveLength(1));
    expect(httpRequests[0]?.expectedVersion).toBe(3);
    expect(httpRequests[0]?.patches).toEqual([
      {
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Edit B1",
        afterText: "Edit A2",
      },
    ]);
  });

  it("handles server reset message by surfacing conflict at reset baseVersion and ignoring stale remote patches (Codex v2 #5)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const sockets: MockLiveWs[] = [];
    const applyInlineEditRemotePatch = vi.fn();
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch,
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 1,
        currentVersion: 1,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());

    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-lu",
        baseVersion: 1,
        editSessionId: "ie-reset-test-1",
        editors: [],
        liveLeaves: [],
      });
      sockets[0]?.emitServer({
        type: "reset",
        baseVersion: 2,
        editSessionId: "ie-reset-test-2",
      });
    });

    expect(apiRef.error).toMatchObject({
      kind: "conflict",
      currentVersion: 2,
    });

    // While in conflict, remote patches from the newer version MUST NOT clobber local DOM.
    act(() => {
      sockets[0]?.emitServer({
        type: "patch",
        editorKey: "ed-other",
        userId: "u-other",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "v2 Title",
        afterText: "v2 Edited",
        clientSeq: 1,
      });
    });
    expect(applyInlineEditRemotePatch).not.toHaveBeenCalled();
  });

  it("keeps same-leaf edits sequential instead of coalescing into an oversized >128 KiB HTTP fallback patch (Codex v2 #6)", async () => {
    const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;
    const large1 = "あ".repeat(24_000); // 72,000 UTF-8 bytes
    const large2 = "い".repeat(24_000); // 72,000 UTF-8 bytes (combined 144,000 > 131,072!)

    // Direct unit check on coalesceInlinePatches: must preserve 2 sequential entries!
    const map = new Map<string, BridgeInlineEditPatch>();
    coalesceInlinePatches(map, [
      {
        leafId: "oa_id:p1:0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: large1,
        afterText: "x",
      },
      {
        leafId: "oa_id:p1:0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: "x",
        afterText: large2,
      },
    ]);
    expect(Array.from(map.values())).toEqual([
      {
        leafId: "oa_id:p1:0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: large1,
        afterText: "x",
      },
      {
        leafId: "oa_id:p1:0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: "x",
        afterText: large2,
      },
    ]);

    // End-to-end HTTP fallback check: flushes both steps sequentially within 128 KiB!
    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    let ver = 2;
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        ver += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: ver,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "c".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());

    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "oa_id:p1:0",
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: large1,
          afterText: "x",
        },
      ]);
      apiRef.onFramePatches([
        {
          leafId: "oa_id:p1:0",
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: "x",
          afterText: large2,
        },
      ]);
    });

    await waitFor(() => expect(httpRequests).toHaveLength(2));
    expect(httpRequests[0]).toMatchObject({
      expectedVersion: 2,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: large1,
          afterText: "x",
        },
      ],
    });
    expect(httpRequests[1]).toMatchObject({
      expectedVersion: 3,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: "x",
          afterText: large2,
        },
      ],
    });
    for (const req of httpRequests) {
      const bytes = req.patches.reduce(
        (acc, p) => acc + utf8Bytes(p.beforeText) + utf8Bytes(p.afterText),
        0,
      );
      expect(bytes).toBeLessThanOrEqual(128 * 1024);
    }
  });

  it("preserves and rebases unacked WS A -> B -> A revert on HTTP fallback before saved arrives, and handles 409 already-at-A cleanly (Codex v3 #2)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    // Part A: Server coalesced B into v2 before WS dropped (no `saved` frame arrived) ->
    // HTTP fallback MUST NOT drop the A -> B -> A revert; it rebases to B -> A and succeeds!
    const httpRequestsA: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequestsA.push(body);
        return HttpResponse.json({
          id: LANDING.id,
          version: 2,
          previousVersion: 2,
          coalesced: true,
          editSessionId: body.editSessionId,
          contentHash: "a".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const socketsA: MockLiveWs[] = [];
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    let apiRefA!: ReturnType<typeof useInlineEdit>;
    function HarnessA() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          socketsA.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRefA = ie;
      return null;
    }

    const viewA = render(<HarnessA />);
    act(() => apiRefA.enter());
    act(() => {
      socketsA[0]?.emitOpen();
      socketsA[0]?.emitServer({
        type: "hello",
        editorKey: "ed-lu",
        baseVersion: 2,
        editSessionId: "ie-unacked-revert-1",
        editors: [],
        liveLeaves: [],
      });
    });

    // User sends A -> B (seq 1) and reverts B -> A (seq 2), then WS drops BEFORE any `saved` arrives!
    act(() => {
      apiRefA.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "A",
          afterText: "B",
        },
      ]);
      apiRefA.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "B",
          afterText: "A",
        },
      ]);
    });
    act(() => {
      socketsA[0]?.close(1006, "drop_before_saved");
    });

    await waitFor(() => expect(httpRequestsA).toHaveLength(1));
    expect(httpRequestsA[0]).toEqual({
      editSessionId: "ie-unacked-revert-1",
      expectedVersion: 2,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "B",
          afterText: "A",
        },
      ],
    });
    expect(apiRefA.error).toBeNull();
    viewA.unmount();

    // Part B: Server had NOT persisted B (storage at v2 still has "A"), and user also
    // edited p2 ("Old" -> "New") -> first HTTP request gets 409 before_text_mismatch with
    // actualText: "A", drops the already-satisfied revert, and retries p2 cleanly!
    const httpRequestsB: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequestsB.push(body);
        if (httpRequestsB.length === 1) {
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message: "beforeText does not match current element text.",
                details: {
                  reason: "before_text_mismatch",
                  patchIndex: 0,
                  actualText: "A",
                },
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: LANDING.id,
          version: 3,
          previousVersion: 2,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "b".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const socketsB: MockLiveWs[] = [];
    let apiRefB!: ReturnType<typeof useInlineEdit>;
    function HarnessB() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          socketsB.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRefB = ie;
      return null;
    }

    render(<HarnessB />);
    act(() => apiRefB.enter());
    act(() => {
      socketsB[0]?.emitOpen();
      socketsB[0]?.emitServer({
        type: "hello",
        editorKey: "ed-lu",
        baseVersion: 2,
        editSessionId: "ie-unacked-revert-2",
        editors: [],
        liveLeaves: [],
      });
    });

    act(() => {
      apiRefB.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "A",
          afterText: "B",
        },
      ]);
      apiRefB.onFramePatches([
        {
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "B",
          afterText: "A",
        },
        {
          leafId: "oa_id:p2:0",
          locator: { kind: "oa_id", oaId: "p2" },
          beforeText: "Old",
          afterText: "New",
        },
      ]);
    });
    act(() => {
      socketsB[0]?.close(1006, "drop_before_saved_b");
    });

    await waitFor(() => expect(httpRequestsB).toHaveLength(2));
    expect(httpRequestsB[0]?.patches).toEqual([
      {
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "B",
        afterText: "A",
      },
      {
        locator: { kind: "oa_id", oaId: "p2" },
        beforeText: "Old",
        afterText: "New",
      },
    ]);
    expect(httpRequestsB[1]?.patches).toEqual([
      {
        locator: { kind: "oa_id", oaId: "p2" },
        beforeText: "Old",
        afterText: "New",
      },
    ]);
    expect(apiRefB.error).toBeNull();
  });

  it("splits oversized >128 KiB rebased HTTP fallback patches into two sequential <=128 KiB requests (Codex v3 #3)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;
    const large1 = "あ".repeat(24_000); // 72,000 UTF-8 bytes
    const large2 = "い".repeat(24_000); // 72,000 UTF-8 bytes (combined 144,000 > 131,072!)

    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    let ver = 3;
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        ver += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: ver,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "d".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const sockets: MockLiveWs[] = [];
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());
    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-lu",
        baseVersion: 2,
        editSessionId: "ie-split-rebase-1",
        editors: [],
        liveLeaves: [],
      });
    });

    // 1. Editor A queues an edit to large2 (72 KiB) on both an HTML leaf and a Markdown table_cell.
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "oa_id:p1:0",
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: "Init",
          afterText: large2,
        },
        {
          leafId: "markdown_block:5:table_cell:c1",
          locator: {
            kind: "markdown_block",
            line: 5,
            blockKind: "table_cell",
            occurrence: 1,
          },
          beforeText: "CellInit",
          afterText: large2,
        },
      ]);
    });

    // 2. Another editor persists large1 (72 KiB) onto both leaves in v3 ->
    //    rebasing beforeText onto large1 would create 144 KiB > 128 KiB patches!
    act(() => {
      sockets[0]?.emitServer({
        type: "saved",
        version: 3,
        previousVersion: 2,
        coalesced: false,
        contentHash: "a".repeat(64),
        editSessionId: "ie-split-rebase-1",
        ackedSeqs: { "ed-other": [1] },
        persistedLeaves: {
          "oa_id:p1:0": large1,
          "markdown_block:5:table_cell:markdown_block:5:table_cell:c1": large1,
        },
        hasMoreDirty: true,
      });
    });

    // 3. WS drops -> HTTP fallback MUST split each oversized rebased patch into two
    //    sequential <=128 KiB steps (4 total HTTP requests across the 2 leaves)!
    act(() => {
      sockets[0]?.close(1006, "drop_after_large_rebase");
    });

    await waitFor(() => expect(httpRequests).toHaveLength(4));

    // HTML leaf split: large1 -> "" then "" -> large2
    expect(httpRequests[0]).toMatchObject({
      expectedVersion: 3,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: large1,
          afterText: "",
        },
      ],
    });
    expect(httpRequests[1]).toMatchObject({
      expectedVersion: 4,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: "",
          afterText: large2,
        },
      ],
    });

    // Markdown table_cell split: large1 -> non-empty intermediate (stale occurrence: 1
    // cleared after rebase onto newly persisted unique large1), then intermediate -> large2!
    const mdStep1 = httpRequests[2]?.patches[0];
    const mdStep2 = httpRequests[3]?.patches[0];
    expect(httpRequests[2]?.expectedVersion).toBe(5);
    expect(httpRequests[3]?.expectedVersion).toBe(6);
    expect(mdStep1?.locator).toEqual({
      kind: "markdown_block",
      line: 5,
      blockKind: "table_cell",
    });
    expect(mdStep1?.beforeText).toBe(large1);
    expect(mdStep1?.afterText.length).toBeGreaterThan(0);
    expect(mdStep2?.locator).toEqual({
      kind: "markdown_block",
      line: 5,
      blockKind: "table_cell",
    });
    expect(mdStep2?.beforeText).toBe(mdStep1?.afterText);
    expect(mdStep2?.afterText).toBe(large2);

    // Every single HTTP request MUST be <= 128 KiB!
    for (const req of httpRequests) {
      const bytes = req.patches.reduce(
        (acc, p) => acc + utf8Bytes(p.beforeText) + utf8Bytes(p.afterText),
        0,
      );
      expect(bytes).toBeLessThanOrEqual(128 * 1024);
    }
  });

  it("drops already-reverted Markdown heading/blockquote/list_item 409 when server actualText carries block prefix (Codex v4 #2)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    // Server has NOT persisted intermediate "B" values on lines 1/3/5:
    // storage already holds "# A", "> QuoteA", and "1. ItemA".
    const prefixedActuals = ["# A", "> QuoteA", "1. ItemA"];
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        const callIdx = httpRequests.length - 1;
        const actualText = prefixedActuals[callIdx];
        if (actualText !== undefined) {
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message: "beforeText not found on line.",
                details: {
                  reason: "before_text_mismatch",
                  patchIndex: 0,
                  actualText,
                },
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: LANDING.id,
          version: 3,
          previousVersion: 2,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "f".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const sockets: MockLiveWs[] = [];
    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());
    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-md",
        baseVersion: 2,
        editSessionId: "ie-md-revert-v4",
        editors: [],
        liveLeaves: [],
      });
    });

    // Edit and revert heading, blockquote, and list_item over WS, plus edit a paragraph.
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "markdown_block:1:heading",
          locator: { kind: "markdown_block", line: 1, blockKind: "heading" },
          beforeText: "A",
          afterText: "B",
        },
        {
          leafId: "markdown_block:3:blockquote",
          locator: {
            kind: "markdown_block",
            line: 3,
            blockKind: "blockquote",
          },
          beforeText: "QuoteA",
          afterText: "QuoteB",
        },
        {
          leafId: "markdown_block:5:list_item",
          locator: {
            kind: "markdown_block",
            line: 5,
            blockKind: "list_item",
          },
          beforeText: "ItemA",
          afterText: "ItemB",
        },
      ]);
      apiRef.onFramePatches([
        {
          leafId: "markdown_block:1:heading",
          locator: { kind: "markdown_block", line: 1, blockKind: "heading" },
          beforeText: "B",
          afterText: "A",
        },
        {
          leafId: "markdown_block:3:blockquote",
          locator: {
            kind: "markdown_block",
            line: 3,
            blockKind: "blockquote",
          },
          beforeText: "QuoteB",
          afterText: "QuoteA",
        },
        {
          leafId: "markdown_block:5:list_item",
          locator: {
            kind: "markdown_block",
            line: 5,
            blockKind: "list_item",
          },
          beforeText: "ItemB",
          afterText: "ItemA",
        },
        {
          leafId: "markdown_block:7:paragraph",
          locator: {
            kind: "markdown_block",
            line: 7,
            blockKind: "paragraph",
          },
          beforeText: "ParaOld",
          afterText: "ParaNew",
        },
      ]);
    });

    act(() => {
      sockets[0]?.close(1006, "drop_md_revert");
    });

    // Drops heading (# A), blockquote (> QuoteA), and list_item (1. ItemA) one by one,
    // then saves the paragraph edit cleanly on attempt #4 with no conflict banner!
    await waitFor(() => expect(httpRequests).toHaveLength(4));
    expect(httpRequests[3]?.patches).toEqual([
      {
        locator: { kind: "markdown_block", line: 7, blockKind: "paragraph" },
        beforeText: "ParaOld",
        afterText: "ParaNew",
      },
    ]);
    expect(apiRef.error).toBeNull();
  });

  it("preserves and rebases a newer edit queued on a split tail while its split revert prefix is in flight and gets already-at-target 409 (Codex v4 #3)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const large1 = "あ".repeat(24_000); // 72,000 UTF-8 bytes
    const large2 = "い".repeat(24_000); // 72,000 UTF-8 bytes (> 128 KiB combined)

    let resolveFirstPost!: () => void;
    const firstPostGate = new Promise<void>((resolve) => {
      resolveFirstPost = resolve;
    });
    let resolveFirstStarted!: () => void;
    const firstPostStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });

    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        if (httpRequests.length === 1) {
          resolveFirstStarted();
          await firstPostGate;
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message: "beforeText does not match current element text.",
                details: {
                  reason: "before_text_mismatch",
                  patchIndex: 0,
                  actualText: large1,
                },
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: LANDING.id,
          version: 3,
          previousVersion: 2,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "1".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const sockets: MockLiveWs[] = [];
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());
    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-split",
        baseVersion: 2,
        editSessionId: "ie-split-inflight-v4",
        editors: [],
        liveLeaves: [],
      });
    });

    // 1. Oversized unacked WS revert: large1 -> large2 -> large1 (> 128 KiB -> splits
    //    into step 1: large2 -> "" and step 2 (tail): "" -> large1).
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "oa_id:p1:0",
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: large1,
          afterText: large2,
        },
      ]);
      apiRef.onFramePatches([
        {
          leafId: "oa_id:p1:0",
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: large2,
          afterText: large1,
        },
      ]);
    });

    // 2. Drop WS -> HTTP fallback sends split step 1 (large2 -> "") and pauses in flight.
    act(() => {
      sockets[0]?.close(1006, "drop_split_revert");
    });
    await firstPostStarted;
    expect(httpRequests).toHaveLength(1);
    expect(httpRequests[0]?.patches).toEqual([
      {
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: large2,
        afterText: "",
      },
    ]);

    // 3. WHILE step 1 is in flight, user edits p1 from large1 -> "NewerEdit".
    //    This coalesces onto the queued split tail key.
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "oa_id:p1:0",
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: large1,
          afterText: "NewerEdit",
        },
      ]);
    });

    // 4. Release step 1 with 409 before_text_mismatch (actualText: large1).
    //    The hook MUST NOT delete the newer edit on the tail key; instead it rebases
    //    the tail onto storage's actual text (large1 -> "NewerEdit") and saves it!
    resolveFirstPost();
    await waitFor(() => expect(httpRequests).toHaveLength(2));
    expect(httpRequests[1]).toMatchObject({
      expectedVersion: 2,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: large1,
          afterText: "NewerEdit",
        },
      ],
    });
    expect(apiRef.error).toBeNull();
  });

  it("clears stale occurrence on rebased Markdown table_cell split step 1 and non-split patches (Codex v4 #4)", async () => {
    class MockLiveWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code = 1000, reason = "") {
        this.readyState = MockLiveWs.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
      emitOpen() {
        this.readyState = MockLiveWs.OPEN;
        this.onopen?.(new Event("open"));
      }
      emitServer(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }
    }

    const largePersisted = "あ".repeat(24_000); // 72 KiB
    const largeLocal = "い".repeat(24_000); // 72 KiB (combined > 128 KiB -> split)

    const httpRequests: Array<{
      expectedVersion: number;
      patches: InlineEditPatch[];
    }> = [];
    let ver = 3;
    server.use(
      http.post(`*${R.inlineEdit(LANDING.id)}`, async ({ request }) => {
        const body = (await request.json()) as {
          editSessionId: string;
          expectedVersion: number;
          patches: InlineEditPatch[];
        };
        httpRequests.push(body);
        ver += 1;
        return HttpResponse.json({
          id: LANDING.id,
          version: ver,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "2".repeat(64),
          appliedPatches: body.patches.length,
          url: `/a/${LANDING.id}`,
        });
      }),
    );

    const sockets: MockLiveWs[] = [];
    const fakeBridge = {
      setInlineEditMode: vi.fn(),
      flushInlineEdit: vi.fn(() => true),
      applyInlineEditRemotePatch: vi.fn(),
      setInlineEditRemoteFocus: vi.fn(),
    } as never;

    let apiRef!: ReturnType<typeof useInlineEdit>;
    function Harness() {
      const ie = useInlineEdit({
        artifactId: LANDING.id,
        version: 2,
        currentVersion: 2,
        eligible: true,
        getBridge: () => fakeBridge,
        debounceMs: 10,
        createWebSocket: (url) => {
          const s = new MockLiveWs(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      apiRef = ie;
      return null;
    }

    render(<Harness />);
    act(() => apiRef.enter());
    act(() => {
      sockets[0]?.emitOpen();
      sockets[0]?.emitServer({
        type: "hello",
        editorKey: "ed-occ",
        baseVersion: 2,
        editSessionId: "ie-occ-v4",
        editors: [],
        liveLeaves: [],
      });
    });

    // Queue edits on two duplicate-text table cells (both originally occurrence: 1):
    // c1 will rebase to >128 KiB (split step 1 + step 2); c2 will rebase to <=128 KiB (non-split).
    act(() => {
      apiRef.onFramePatches([
        {
          leafId: "markdown_block:5:table_cell:c1",
          locator: {
            kind: "markdown_block",
            line: 5,
            blockKind: "table_cell",
            occurrence: 1,
          },
          beforeText: "Dup",
          afterText: largeLocal,
        },
        {
          leafId: "markdown_block:6:table_cell:c2",
          locator: {
            kind: "markdown_block",
            line: 6,
            blockKind: "table_cell",
            occurrence: 1,
          },
          beforeText: "Dup",
          afterText: "LocalShort",
        },
      ]);
    });

    // Another editor persists unique text on both cells -> stale occurrence: 1 MUST be cleared
    // on split step 1, split step 2, AND the non-split rebased patch!
    act(() => {
      sockets[0]?.emitServer({
        type: "saved",
        version: 3,
        previousVersion: 2,
        coalesced: false,
        contentHash: "3".repeat(64),
        editSessionId: "ie-occ-v4",
        ackedSeqs: { "ed-other": [1] },
        persistedLeaves: {
          "markdown_block:5:table_cell:markdown_block:5:table_cell:c1":
            largePersisted,
          "markdown_block:6:table_cell:markdown_block:6:table_cell:c2":
            "UniquePersisted",
        },
        hasMoreDirty: true,
      });
    });

    act(() => {
      sockets[0]?.close(1006, "drop_after_occ_rebase");
    });

    // Request 1: split step 1 (largePersisted -> intermediate)
    // Request 2: split step 2 (intermediate -> largeLocal) + non-split c2 (UniquePersisted -> LocalShort)
    await waitFor(() => expect(httpRequests).toHaveLength(2));
    const step1 = httpRequests[0]?.patches[0];
    const step2 = httpRequests[1]?.patches[0];
    const nonSplit = httpRequests[1]?.patches[1];
    expect(step1?.locator).toEqual({
      kind: "markdown_block",
      line: 5,
      blockKind: "table_cell",
    });
    expect(step1?.beforeText).toBe(largePersisted);
    expect(step2?.locator).toEqual({
      kind: "markdown_block",
      line: 5,
      blockKind: "table_cell",
    });
    expect(step2?.beforeText).toBe(step1?.afterText);
    expect(step2?.afterText).toBe(largeLocal);
    expect(nonSplit).toEqual({
      locator: {
        kind: "markdown_block",
        line: 6,
        blockKind: "table_cell",
      },
      beforeText: "UniquePersisted",
      afterText: "LocalShort",
    });
    expect(apiRef.error).toBeNull();
  });

  it("strictly compares extracted leaf text for prefixed markdown_block 409 actualText (Codex v5 #2)", () => {
    const headingLoc = {
      kind: "markdown_block" as const,
      line: 1,
      blockKind: "heading" as const,
    };
    // Heading source `# A` has leaf text `A`, NOT `# A`.
    expect(actualTextMatchesRevertTarget("# A", "A", headingLoc)).toBe(true);
    expect(actualTextMatchesRevertTarget("# A", "# A", headingLoc)).toBe(false);
    expect(actualTextMatchesRevertTarget("# # A", "# A", headingLoc)).toBe(
      true,
    );
    expect(actualTextMatchesRevertTarget("## A ##", "A", headingLoc)).toBe(
      true,
    );
    expect(
      actualTextMatchesRevertTarget("## A ##", "## A ##", headingLoc),
    ).toBe(false);

    // Blockquote and list_item prefixes also compare only extracted leaf text.
    const quoteLoc = {
      kind: "markdown_block" as const,
      line: 3,
      blockKind: "blockquote" as const,
    };
    expect(actualTextMatchesRevertTarget("> Quote", "Quote", quoteLoc)).toBe(
      true,
    );
    expect(actualTextMatchesRevertTarget("> Quote", "> Quote", quoteLoc)).toBe(
      false,
    );

    const listLoc = {
      kind: "markdown_block" as const,
      line: 5,
      blockKind: "list_item" as const,
    };
    expect(actualTextMatchesRevertTarget("- Item", "Item", listLoc)).toBe(true);
    expect(actualTextMatchesRevertTarget("- Item", "- Item", listLoc)).toBe(
      false,
    );
    expect(actualTextMatchesRevertTarget("1. Item", "Item", listLoc)).toBe(
      true,
    );
    expect(actualTextMatchesRevertTarget("1. Item", "1. Item", listLoc)).toBe(
      false,
    );

    // Omitted blockKind strips detected prefix and never falls back to raw prefixed source.
    const untypedMdLoc = { kind: "markdown_block" as const, line: 1 };
    expect(actualTextMatchesRevertTarget("# A", "A", untypedMdLoc)).toBe(true);
    expect(actualTextMatchesRevertTarget("# A", "# A", untypedMdLoc)).toBe(
      false,
    );
    expect(
      actualTextMatchesRevertTarget("Plain text", "Plain text", untypedMdLoc),
    ).toBe(true);

    // Paragraph (no prefix) and HTML locators match exact text.
    expect(
      actualTextMatchesRevertTarget("Para", "Para", {
        kind: "markdown_block",
        line: 7,
        blockKind: "paragraph",
      }),
    ).toBe(true);
    expect(
      actualTextMatchesRevertTarget("# A", "# A", {
        kind: "oa_id",
        oaId: "h1",
      }),
    ).toBe(true);
  });
});

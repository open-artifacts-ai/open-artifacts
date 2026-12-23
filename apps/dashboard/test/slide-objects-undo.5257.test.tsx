import {
  R,
  SLIDES_MANIFEST_PATH,
  type SlidesEditInput,
  type SlidesManifest,
} from "@oa/shared";
import {
  act,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIELD_NOTES_HTML, FIELD_NOTES_MANIFEST } from "../e2e/fieldNotesDeck";
import type { SlideEditCommand } from "../src/viewer/bridge";
import { SlideObjectLayer } from "../src/viewer/slides/SlideObjectLayer";
import { useSlideObjects } from "../src/viewer/slides/useSlideObjects";
import { useSlidesEditor } from "../src/viewer/slides/useSlidesEditor";
import { installHarness, server } from "./harness";

installHarness();

const ID = "Cd5fGhJkLm6nPqRs";
const manifest = FIELD_NOTES_MANIFEST as unknown as SlidesManifest;
const NOTES = { tidal: "Start with the tide table." };
/** The title is as it was, so a stale change to it would find its place. */
const NEWER = FIELD_NOTES_HTML.replace("A coastal survey", "A harbour survey");

/** The server: what it holds, and whether it can be reached. */
let html: string;
let online: boolean;
let saves: SlidesEditInput[];
let sent: SlideEditCommand[];

beforeEach(() => {
  html = FIELD_NOTES_HTML;
  online = true;
  saves = [];
  sent = [];
  const file = (name: string) => `*/api/v1/artifacts/${ID}/versions/:v/${name}`;
  const reach = <T extends Response>(answer: () => T) =>
    online ? answer() : HttpResponse.error();
  server.use(
    http.get(file("files/slides.json"), () =>
      reach(() => HttpResponse.json(manifest)),
    ),
    http.get(file("files/index.html"), () =>
      reach(() => new HttpResponse(html)),
    ),
    http.get(file("presenter-notes"), () =>
      reach(() => HttpResponse.json({ notes: NOTES })),
    ),
    http.post(`*${R.slidesEdit(ID)}`, async ({ request }) => {
      if (!online) return HttpResponse.error();
      const body = (await request.json()) as SlidesEditInput;
      saves.push(body);
      html = body.files?.find((f) => f.path === "index.html")?.content ?? html;
      return HttpResponse.json(
        {
          id: ID,
          version: 1 + saves.length,
          previousVersion: saves.length,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: `hash-${saves.length}`,
          updatedFiles: [],
          fileDigests: {},
          url: `/a/${ID}`,
          presenterNotes: body.presenterNotes ?? NOTES,
        },
        { status: 201 },
      );
    }),
  );
});
afterEach(() => vi.useRealTimers());

const FILES = ["index.html", SLIDES_MANIFEST_PATH].map((path) => ({
  path,
  size: 1,
  contentType: "text/plain",
}));

/** The editor and the object tools, over a frame that answers as the real one does. */
async function open(over: { flushText?: () => Promise<boolean> } = {}) {
  const box = { x: 0, y: 0, w: 960, h: 540 };
  const selected = {
    path: "section:nth-of-type(1) > h1:nth-of-type(1)",
    tag: "h1",
    elId: null as string | null,
    text: "Tidal forms",
    kind: "text" as const,
    view: box,
    deck: box,
    can: { move: true, size: true, color: true, text: true },
    color: "#172420",
  };
  let x = 0;
  const hook = renderHook(
    (p: { locked: boolean; synced?: boolean; enabled?: boolean }) => {
      const editor = useSlidesEditor({
        artifactId: ID,
        version: 1,
        currentVersion: 1,
        entry: "index.html",
        files: FILES,
        enabled: true,
        canEdit: true,
        sourceMode: false,
      });
      const objects = useSlideObjects({
        enabled: p.enabled ?? true,
        synced: p.synced ?? true,
        locked: p.locked,
        slideIndex: 0,
        editor,
        send: (m) => {
          sent.push(m);
          if (m.type === "slideEdit.commit") {
            x += 10;
            const decls = [{ prop: "translate" as const, value: `${x}px 0px` }];
            const { path, tag, text } = selected;
            const target = { path, tag, text, elId: selected.elId };
            selected.elId ??= m.elId;
            queueMicrotask(() =>
              objectsRef.current?.onMessage({
                oa: 1,
                type: "slideEdit.change",
                requestId: m.requestId,
                slideIndex: 0,
                target,
                decls,
              }),
            );
          }
          return true;
        },
        flushText: over.flushText ?? (async () => true),
        reloadFrame: () => {},
      });
      objectsRef.current = objects;
      return { editor, objects };
    },
    {
      initialProps: { locked: false } as {
        locked: boolean;
        synced?: boolean;
        enabled?: boolean;
      },
    },
  );
  await waitFor(() => {
    expect(hook.result.current.editor.canMutateDeck).toBe(true);
    expect(hook.result.current.editor.notesLoaded).toBe(true);
  });
  act(() => {
    hook.result.current.objects.onMessage({
      oa: 1,
      type: "slideEdit.ready",
    });
    hook.result.current.objects.onMessage({
      oa: 1,
      type: "slideEdit.state",
      slideIndex: 0,
      deck: { w: 960, h: 540 },
      page: box,
      selected,
      typing: false,
      empty: false,
    });
  });
  expect(hook.result.current.objects.canEdit).toBe(true);
  return hook;
}
const objectsRef: { current: ReturnType<typeof useSlideObjects> | null } = {
  current: null,
};
type Hook = Awaited<ReturnType<typeof open>>;
const editor = (h: Hook) => h.result.current.editor;
const objects = (h: Hook) => h.result.current.objects;
const move = (h: Hook) =>
  act(async () => {
    await objects(h).apply({ op: "move", x: 10, y: 0 });
  });
const discard = (h: Hook) =>
  act(async () => {
    const was = editor(h).latest().html;
    const back = editor(h).discardUnsaved();
    const now = editor(h).latest().html;
    objects(h).discarded(was, now);
    await back;
  });

describe("undo and discard on the live slide (#5257)", () => {
  it("goes back to the last saved deck with no connection, at once, and forgets that step", async () => {
    const h = await open();
    await move(h);
    await waitFor(() => expect(saves).toHaveLength(1));
    const kept = html;
    online = false;
    await move(h);
    await waitFor(() => expect(editor(h).error?.kind).toBe("error"));
    expect(editor(h).deckHtml).toContain("translate: 20px");

    await discard(h);
    expect(editor(h).deckHtml).toBe(kept);
    expect(editor(h).deck?.slides).toEqual(
      JSON.parse(
        saves[0]?.files?.find((f) => f.path === SLIDES_MANIFEST_PATH)
          ?.content ?? "null",
      ).slides,
    );
    expect(editor(h).source.loadedByPath.get("index.html")).toMatchObject({
      text: kept,
      baseText: kept,
    });
    expect(editor(h).error).toBeNull();

    // Nothing of it is left to save, and Undo takes back the first move.
    online = true;
    await act(async () => {
      expect(await editor(h).flush()).toBe(true);
    });
    expect(saves).toHaveLength(1);
    expect(objects(h).canUndo).toBe(true);
    await act(() => objects(h).undo());
    expect(editor(h).deckHtml).toBe(FIELD_NOTES_HTML);
    expect(objects(h).canUndo).toBe(false);
  });

  it("can undo again after an undo that could not be saved was discarded", async () => {
    const h = await open();
    await move(h);
    await move(h);
    await waitFor(() => expect(html).toContain("translate: 20px"));
    const kept = html;
    online = false;
    await act(() => objects(h).undo());
    await waitFor(() => expect(editor(h).error?.kind).toBe("error"));
    await discard(h);
    expect(editor(h).deckHtml).toBe(kept);
    online = true;
    await act(() => objects(h).undo());
    expect(editor(h).deckHtml).toContain("translate: 10px");
  });

  it("keeps speaker notes typed while a slide change could not be saved", async () => {
    const h = await open();
    online = false;
    await move(h);
    await waitFor(() => expect(editor(h).error?.kind).toBe("error"));
    act(() => editor(h).setSlideNote("tidal", "Ask about the harbour."));
    await discard(h);
    expect(editor(h).notes).toEqual({ tidal: "Ask about the harbour." });
    online = true;
    await act(async () => {
      expect(await editor(h).flush()).toBe(true);
    });
    expect(saves.at(-1)?.presenterNotes).toEqual({
      tidal: "Ask about the harbour.",
    });
    expect(html).toBe(FIELD_NOTES_HTML);
  });

  it("drops the notes when they are all that could not be saved, so the deck unlocks", async () => {
    const h = await open();
    online = false;
    act(() => editor(h).setSlideNote("tidal", "Ask about the harbour."));
    await act(async () => {
      expect(await editor(h).flush()).toBe(false);
    });
    expect(editor(h).error?.kind).toBe("error");
    vi.useFakeTimers();
    await discard(h);
    // Nothing is left to fail again.
    await act(async () => {
      await vi.runAllTimersAsync();
      expect(await editor(h).flush()).toBe(true);
    });
    expect(editor(h).error).toBeNull();
    expect(editor(h).notes).toEqual(NOTES);
    expect(saves).toHaveLength(0);
  });

  it("never undoes over a newer version it had to load", async () => {
    const h = await open();
    await move(h);
    await waitFor(() => expect(saves).toHaveLength(1));
    html = NEWER;
    act(() => objects(h).discarded(editor(h).latest().html, null));
    expect(objects(h).canUndo).toBe(false);
    const before = editor(h).deckHtml;
    await act(() => objects(h).undo());
    expect(editor(h).deckHtml).toBe(before);
  });

  it("changes nothing while a failed save is unsettled, and drops a waiting arrow key", async () => {
    const h = await open();
    vi.useFakeTimers();
    act(() => objects(h).moveBy(1, 0));
    sent = [];
    h.rerender({ locked: true });
    expect(sent).toContainEqual({ type: "slideEdit.cancel" });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await objects(h).apply({ op: "color", color: "#1743b3" });
      expect(await objects(h).commit()).toBe(false);
    });
    expect(sent.map((m) => m.type)).not.toContain("slideEdit.preview");
    expect(sent.map((m) => m.type)).not.toContain("slideEdit.commit");
    expect(saves).toHaveLength(0);
  });

  it("waits for the next frame's own answer after a reload", async () => {
    const h = await open();
    const state = objects(h).state;
    if (!state) throw new Error("no state");
    h.rerender({ locked: false, synced: false });
    act(() => objects(h).onMessage(state));
    // The new frame is there but has not said anything yet.
    h.rerender({ locked: false, synced: true });
    expect(objects(h).canEdit).toBe(false);
    act(() => objects(h).onMessage(state));
    expect(objects(h).canEdit).toBe(true);
  });

  it("holds a change until the words typed before it are saved, then writes both", async () => {
    let textSaved = false;
    const h = await open({ flushText: async () => textSaved });
    await move(h);
    expect(editor(h).deckHtml).toBe(FIELD_NOTES_HTML);
    // Undo waits for the same words: it must not restore a deck without them.
    await act(() => objects(h).undo());
    expect(editor(h).deckHtml).toBe(FIELD_NOTES_HTML);

    // The words are saved, by a path of their own.
    textSaved = true;
    html = FIELD_NOTES_HTML.replace("A coastal survey", "A harbour survey");
    await act(async () => {
      await editor(h).syncAfterExternalSave(2);
    });
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(html).toContain("A harbour survey");
    expect(html).toContain("translate: 10px");
    await act(() => objects(h).undo());
    expect(editor(h).deckHtml).toContain("A harbour survey");
    expect(editor(h).deckHtml).not.toContain("translate: 10px");
  });

  it.each([
    ["the frame is replaced", { locked: false, synced: false }],
    ["Editing ends", { locked: false, enabled: false }],
    ["a newer version is loaded", null],
  ])("drops a held change when %s", async (_when, props) => {
    let textSaved = false;
    const h = await open({ flushText: async () => textSaved });
    await move(h);
    if (props) {
      h.rerender(props);
      h.rerender({ locked: false });
    } else act(() => objects(h).discarded(null, null));
    textSaved = true;
    html = NEWER;
    await act(async () => {
      await editor(h).syncAfterExternalSave(2);
      await objects(h).settle();
    });
    expect(editor(h).deckHtml).toBe(NEWER);
    expect(saves).toHaveLength(0);
  });

  it("drops a change still being answered for the version that was replaced", async () => {
    let release = (_ok: boolean) => {};
    const h = await open({
      flushText: () =>
        new Promise<boolean>((r) => {
          release = r;
        }),
    });
    let both: Promise<unknown> = Promise.resolve();
    act(() => {
      both = Promise.all([objects(h).commit(), objects(h).commit()]);
    });
    await waitFor(() =>
      expect(sent.filter((m) => m.type === "slideEdit.commit")).toHaveLength(2),
    );
    act(() => objects(h).discarded(null, null));
    html = NEWER;
    await act(async () => {
      await editor(h).syncAfterExternalSave(2);
      release(true);
      await both;
    });
    expect(editor(h).deckHtml).toBe(NEWER);
    expect(saves).toHaveLength(0);
  });

  it("holds a change made as a save failed, and writes it once the deck unlocks", async () => {
    let release = (_ok: boolean) => {};
    let wait = true;
    const h = await open({
      flushText: () =>
        wait
          ? new Promise<boolean>((r) => {
              release = r;
            })
          : Promise.resolve(true),
    });
    let done: Promise<boolean> = Promise.resolve(true);
    act(() => {
      done = objects(h).commit();
    });
    // The failed save is reported while this change is on its way.
    h.rerender({ locked: true });
    wait = false;
    await act(async () => {
      release(true);
      expect(await done).toBe(false);
    });
    expect(editor(h).deckHtml).toBe(FIELD_NOTES_HTML);
    h.rerender({ locked: false });
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(html).toContain("translate: 10px");
  });

  it("counts a change as unsaved until the deck holding it is saved (#5685)", async () => {
    let textSaved = false;
    const h = await open({ flushText: async () => textSaved });
    expect(objects(h).unsaved).toBe(false);
    expect(editor(h).unsaved).toBe(false);

    // Held behind text that could not be saved: nothing is in the deck yet.
    await move(h);
    expect(objects(h).unsaved).toBe(true);
    expect(saves).toHaveLength(0);

    textSaved = true;
    online = false;
    await act(() => objects(h).settle());
    await waitFor(() => expect(editor(h).error?.kind).toBe("error"));
    expect(objects(h).unsaved).toBe(false);
    expect(editor(h).unsaved).toBe(true);

    online = true;
    await act(async () => {
      await editor(h).retry();
    });
    expect(editor(h).unsaved).toBe(false);
  });

  it("counts a waiting arrow key and typed notes as unsaved (#5685)", async () => {
    const h = await open();
    vi.useFakeTimers();
    act(() => objects(h).moveBy(1, 0));
    expect(objects(h).unsaved).toBe(true);
    act(() => objects(h).cancel());
    expect(objects(h).unsaved).toBe(false);

    act(() => editor(h).setSlideNote("tidal", "Ask about the harbour."));
    expect(editor(h).unsaved).toBe(true);
    // Discard drops notes that are the only change, so nothing is left.
    await discard(h);
    expect(editor(h).unsaved).toBe(false);
  });
});

it("marks a drag on the live slide, so no notice offers Reload under it (#5685)", async () => {
  const h = await open();
  const view = render(<SlideObjectLayer objects={objects(h)} iframe={null} />);
  const surface = view.container.querySelector(
    "[data-slide-objects]",
  ) as HTMLElement;
  expect(surface).not.toHaveAttribute("data-dragging");
  fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 0 });
  fireEvent.pointerMove(surface, { pointerId: 1, clientX: 40 });
  expect(surface).toHaveAttribute("data-dragging");
  fireEvent.pointerCancel(surface, { pointerId: 1 });
  expect(surface).not.toHaveAttribute("data-dragging");
});

import {
  R,
  SLIDES_MANIFEST_PATH,
  type SlidesEditInput,
  type SlidesManifest,
} from "@oa/shared";
import { act, renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIELD_NOTES_HTML, FIELD_NOTES_MANIFEST } from "../e2e/fieldNotesDeck";
import type { SlideEditCommand } from "../src/viewer/bridge";
import { useSlideObjects } from "../src/viewer/slides/useSlideObjects";
import { useSlidesEditor } from "../src/viewer/slides/useSlidesEditor";
import { installHarness, server } from "./harness";

installHarness();

const ID = "Cd5fGhJkLm6nPqRs";
const manifest = FIELD_NOTES_MANIFEST as unknown as SlidesManifest;
const NOTES = { tidal: "Start with the tide table." };
const NEWER = FIELD_NOTES_HTML.replace(">Tidal forms<", ">Tidal studies<");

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
    (p: { locked: boolean; synced?: boolean }) => {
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
        enabled: true,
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
      initialProps: { locked: false } as { locked: boolean; synced?: boolean },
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
});

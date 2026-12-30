import {
  type DocJSON,
  docFragment,
  docFromJSON,
  docToYXmlFragment,
} from "@oa/doc-schema";
import {
  type ArtifactAgent,
  type CommentThread,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
} from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { api as apiClient } from "../src/api/client";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import {
  formatSmartChipDate,
  localIsoDate,
  safeArtifactHref,
} from "../src/viewer/doc/smartChips";
import type { SuggestionItem } from "../src/viewer/doc/suggestions";
import { fakeProviders } from "./doc-fake-provider";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const noRects = () => Object.assign([], { item: () => null });
Range.prototype.getClientRects ??= noRects as never;
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;
Element.prototype.scrollIntoView ??= () => {};

const MOCK_AGENTS: ArtifactAgent[] = [
  {
    key: "role:product",
    name: "Product",
    online: true,
    state: "online",
    product: "Antigravity",
    appKind: "antigravity",
    machine: "MacBook Pro",
    askState: "listening",
  },
  {
    key: "agent:claude-review",
    name: "Claude Review",
    online: true,
    state: "online",
    product: "Claude Code",
    appKind: "claude",
    askState: "listening",
  },
  {
    key: "agent:codex-idle",
    name: "Codex Builder",
    online: false,
    state: "away",
    product: "Codex",
    appKind: "codex",
  },
];

const MOCK_PEOPLE = [
  {
    id: "usr_leo",
    name: "Leonardo Urbina",
    handle: "leo",
    canRead: true,
  },
  {
    id: "usr_sam",
    name: "Sam Rivera",
    handle: "sam",
    canRead: true,
  },
];

const MOCK_ARTIFACTS = [
  {
    id: "m3SpecArtId99",
    title: "Legal E-Signing: M3 Spec",
    description: "M3 legal spec",
    format: "doc" as const,
    visibility: "team" as const,
    currentVersion: 2,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-09T09:00:00.000Z",
    owner: { id: "usr_leo", name: "Leonardo Urbina", email: "leo@x.com" },
    can: { edit: true, delete: true, share: true, comment: true },
  },
  {
    id: "memUiArtId88",
    title: "#3846 Memory UI Screens",
    description: "Design mock",
    format: "html" as const,
    visibility: "team" as const,
    currentVersion: 1,
    createdAt: "2026-12-08T08:00:00.000Z",
    updatedAt: "2026-12-08T12:00:00.000Z",
    owner: { id: "usr_leo", name: "Leonardo Urbina", email: "leo@x.com" },
    can: { edit: true, delete: true, share: true, comment: true },
  },
];

function makeThreadResponse(id: string, body: string): CommentThread {
  return {
    id,
    version: 1,
    anchor: { kind: "note" },
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-09T10:00:00.000Z",
    comments: [
      {
        id: `c-${id}`,
        body,
        author: { kind: "user", name: "Leonardo Urbina", me: true },
        createdAt: "2026-12-09T10:00:00.000Z",
        editedAt: null,
        typed: true,
        can: { edit: true, delete: true },
      },
    ],
  };
}

function seedDoc(ydoc: Y.Doc, doc: DocJSON) {
  ydoc.transact(() => {
    docToYXmlFragment(docFromJSON(doc), docFragment(ydoc));
  });
}

function getPmView(root: HTMLElement) {
  const pmEl = root.querySelector(".ProseMirror") as
    | (HTMLElement & {
        pmViewDesc?: {
          // ProseMirror stores EditorView on the DOM element under pmViewDesc or __pmView
          view?: import("@tiptap/pm/view").EditorView;
        };
      })
    | null;
  if (!pmEl) throw new Error("No .ProseMirror element");
  // ProseMirror attaches `pmViewDesc`; the EditorView is reachable via React fiber or Tiptap's `editor` property on `.ProseMirror`!
  const anyEl = pmEl as unknown as {
    editor?: import("@tiptap/core").Editor;
  };
  if (anyEl.editor) return anyEl.editor;
  throw new Error("Tiptap editor instance not attached to .ProseMirror");
}

function simulateTypeText(editor: import("@tiptap/core").Editor, text: string) {
  const { view } = editor;
  for (const ch of text) {
    const { from, to } = view.state.selection;
    let handled = false;
    view.someProp("handleTextInput", (fn) => {
      if (
        fn(view, from, to, ch, () => view.state.tr.insertText(ch, from, to))
      ) {
        handled = true;
        return true;
      }
      return false;
    });
    if (!handled) {
      view.dispatch(view.state.tr.insertText(ch, from, to));
    }
  }
}

function simulateKey(editor: import("@tiptap/core").Editor, key: string) {
  const ev = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  let handled = false;
  editor.view.someProp("handleKeyDown", (fn) => {
    if (fn(editor.view, ev)) {
      handled = true;
      return true;
    }
    return false;
  });
  return { handled, defaultPrevented: ev.defaultPrevented };
}

function mockApis(opts?: {
  agents?: ArtifactAgent[];
  artifactsImpl?: (url: string) => Promise<unknown>;
  commentPosts?: Array<{ path: string; body: unknown }>;
}) {
  const commentPosts = opts?.commentPosts ?? [];
  const getSpy = vi.spyOn(apiClient, "get").mockImplementation(((
    path: string,
  ) => {
    if (path.includes("/agents")) {
      return Promise.resolve(opts?.agents ?? MOCK_AGENTS);
    }
    if (path.startsWith("/api/v1/artifacts")) {
      if (opts?.artifactsImpl) return opts.artifactsImpl(path);
      const u = new URL(path, "http://localhost");
      const q = (u.searchParams.get("q") ?? "").trim().toLowerCase();
      const filtered = q
        ? MOCK_ARTIFACTS.filter((a) => a.title.toLowerCase().includes(q))
        : MOCK_ARTIFACTS;
      return Promise.resolve({ items: filtered, nextCursor: null });
    }
    return Promise.resolve({});
  }) as typeof apiClient.get);

  const sendSpy = vi.spyOn(apiClient, "send").mockImplementation(((
    method: string,
    path: string,
    body?: unknown,
  ) => {
    if (path.includes("/mention-candidates")) {
      const q = String((body as { q?: string } | undefined)?.q ?? "")
        .trim()
        .toLowerCase();
      const items = q
        ? MOCK_PEOPLE.filter(
            (p) =>
              p.name.toLowerCase().includes(q) ||
              p.handle.toLowerCase().includes(q),
          )
        : MOCK_PEOPLE;
      return Promise.resolve({ items });
    }
    if (method === "POST" && path.includes("/comments")) {
      commentPosts.push({ path, body });
      const b = (body as { body?: string } | undefined)?.body ?? "";
      return Promise.resolve(
        makeThreadResponse(`thr_${commentPosts.length}`, b),
      );
    }
    return Promise.resolve({});
  }) as typeof apiClient.send);

  return { getSpy, sendSpy, commentPosts };
}

function renderEditor(opts: {
  suggestingEnabled?: boolean;
  canEdit?: boolean;
  canComment?: boolean;
  canMention?: boolean;
  docMode?: "editing" | "suggesting" | "viewing";
  role?: "edit" | "suggest" | "read";
  initialDoc?: DocJSON;
  onAskPosted?: (threadId: string) => void;
  onSuggestionsChange?: (items: SuggestionItem[]) => void;
  onOpenArtifact?: (href: string, artifactId: string) => void;
}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { make, made } = fakeProviders();
  const artifactId = "art_doc_s3";
  const makeProvider = (id: string, ydoc: Y.Doc) => {
    const p = make(id, ydoc);
    p.autoHello = { role: opts.role ?? "edit" };
    if (opts.initialDoc) {
      seedDoc(ydoc, opts.initialDoc);
    }
    return p;
  };
  const view = render(
    <QueryClientProvider client={qc}>
      <DocEditor
        artifactId={artifactId}
        title="Q3 Launch Plan"
        version={1}
        canEdit={opts.canEdit ?? true}
        canComment={opts.canComment ?? true}
        canMention={opts.canMention ?? true}
        viewerId="usr_leo"
        viewer={{ name: "Leonardo Urbina", email: "leo@x.com" }}
        outsider={false}
        suggestingEnabled={opts.suggestingEnabled ?? true}
        docMode={opts.docMode ?? "editing"}
        onAskPosted={opts.onAskPosted}
        onSuggestionsChange={opts.onSuggestionsChange}
        onOpenArtifact={opts.onOpenArtifact}
        makeProvider={makeProvider}
      />
    </QueryClientProvider>,
  );

  const prov = made.last;
  if (!prov) throw new Error("Fake provider not registered");
  act(() => {
    prov.connect();
  });

  return { ...view, prov, qc };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Grouped in-doc @-mentions & smart chips (#4142 Slice 3)", () => {
  it("flag OFF: typing @ does not open the smart chip popover", async () => {
    mockApis();
    const { container } = renderEditor({
      suggestingEnabled: false,
      initialDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Hello " }] },
        ],
      },
    });
    const editor = getPmView(container);
    act(() => {
      editor.commands.focus("end");
      simulateTypeText(editor, "@");
    });
    expect(document.querySelector("[data-doc-mention-menu]")).toBeNull();
    expect(editor.getText()).toContain("Hello @");
  });

  it("flag ON: typing @ opens grouped popover with all 4 sections, supports keyboard nav + Escape without dropping focus", async () => {
    mockApis();
    const { container } = renderEditor({
      suggestingEnabled: true,
      initialDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Owner: " }] },
        ],
      },
    });
    const editor = getPmView(container);
    // Clicking into the editor prefetches live artifact agents so `@` opens
    // with the top agent selected at index 0.
    fireEvent.pointerDown(editor.view.dom);
    await waitFor(() => {
      expect(
        container.querySelector(".oa-doc[data-agents-ready]"),
      ).not.toBeNull();
    });

    act(() => {
      editor.commands.focus("end");
      simulateTypeText(editor, "@");
    });

    await waitFor(() => {
      expect(document.querySelector("[data-doc-mention-menu]")).not.toBeNull();
      expect(
        document.querySelector('[data-mention-group="agents"]'),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-mention-group="people"]'),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-mention-group="artifacts"]'),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-mention-group="dates"]'),
      ).not.toBeNull();
    });

    // Top agent at index 0 is selected immediately; ArrowDown/ArrowUp navigate cleanly.
    const firstOpt = document.querySelector('[data-mention-idx="0"]');
    const secondOpt = document.querySelector('[data-mention-idx="1"]');
    expect(firstOpt?.getAttribute("data-mention-item")).toBe("agent");
    expect(firstOpt?.getAttribute("aria-selected")).toBe("true");
    act(() => {
      simulateKey(editor, "ArrowDown");
    });
    expect(secondOpt?.getAttribute("aria-selected")).toBe("true");
    act(() => {
      simulateKey(editor, "ArrowUp");
    });
    expect(firstOpt?.getAttribute("aria-selected")).toBe("true");

    // Escape dismisses cleanly without dropping focus or deleting typed `@`.
    act(() => {
      simulateKey(editor, "Escape");
    });
    expect(document.querySelector("[data-doc-mention-menu]")).toBeNull();
    expect(editor.getText()).toContain("Owner: @");

    // Continuing to type after Escape works cleanly without reopening at the same `@`.
    act(() => {
      simulateTypeText(editor, "plain");
    });
    expect(document.querySelector("[data-doc-mention-menu]")).toBeNull();
    expect(editor.getText()).toContain("Owner: @plain");
  });

  it("inserting @Agent and @Person creates quiet chips with ZERO automatic comment POSTs", async () => {
    const commentPosts: Array<{ path: string; body: unknown }> = [];
    mockApis({ commentPosts });
    const { container } = renderEditor({
      suggestingEnabled: true,
      initialDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Review: " }] },
        ],
      },
    });
    const editor = getPmView(container);

    // Insert @Product via Enter.
    act(() => {
      editor.commands.focus("end");
      simulateTypeText(editor, "@Pro");
    });
    await waitFor(() => {
      expect(screen.getByRole("option", { name: /Product/ })).toBeTruthy();
    });
    act(() => {
      simulateKey(editor, "Enter");
    });

    // Insert @Sam Rivera via click.
    act(() => {
      simulateTypeText(editor, "@Sam");
    });
    await waitFor(() => {
      expect(screen.getByRole("option", { name: /Sam Rivera/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("option", { name: /Sam Rivera/ }));

    await waitFor(() => {
      expect(
        container.querySelector('[data-chip-kind="agent"]')?.textContent,
      ).toContain("@Product");
      expect(
        container.querySelector('[data-chip-kind="person"]')?.textContent,
      ).toContain("@Sam Rivera");
    });
    // Settled Q4: ZERO draft spam!
    expect(commentPosts).toHaveLength(0);
  });

  it("guards against debounce races: rapid Enter while async artifact search is pending never inserts a stale artifact", async () => {
    let resolveSearch: ((value: unknown) => void) | null = null;
    mockApis({
      artifactsImpl: (path) => {
        const u = new URL(path, "http://localhost");
        const q = (u.searchParams.get("q") ?? "").trim();
        if (!q) {
          return Promise.resolve({ items: MOCK_ARTIFACTS, nextCursor: null });
        }
        return new Promise((resolve) => {
          resolveSearch = resolve;
        });
      },
    });

    const { container } = renderEditor({
      suggestingEnabled: true,
      initialDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "See " }] },
        ],
      },
    });
    const editor = getPmView(container);

    // Bare `@` populates initial artifacts.
    act(() => {
      editor.commands.focus("end");
      simulateTypeText(editor, "@");
    });
    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: /Legal E-Signing: M3 Spec/ }),
      ).toBeTruthy();
    });

    // Type a query that matches NO agent/person/date and is still debouncing/fetching artifacts.
    act(() => {
      simulateTypeText(editor, "zzz");
    });
    // Stale bare artifact rows must be gone immediately, and Enter must NOT insert anything stale.
    expect(
      screen.queryByRole("option", { name: /Legal E-Signing: M3 Spec/ }),
    ).toBeNull();
    act(() => {
      simulateKey(editor, "Enter");
    });
    expect(container.querySelectorAll("[data-chip-kind]").length).toBe(0);

    // Once the async search resolves with a matching artifact, Enter inserts the right one.
    await waitFor(() => {
      expect(resolveSearch).not.toBeNull();
    });
    await act(async () => {
      resolveSearch?.({
        items: [
          {
            ...MOCK_ARTIFACTS[0],
            id: "zzzDocId42",
            title: "Zzz Rollout Checklist",
          },
        ],
        nextCursor: null,
      });
    });
    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: /Zzz Rollout Checklist/ }),
      ).toBeTruthy();
    });
    act(() => {
      simulateKey(editor, "Enter");
    });
    await waitFor(() => {
      const artChip = container.querySelector('[data-chip-kind="artifact"]');
      expect(artChip?.textContent).toContain("Zzz Rollout Checklist");
      expect(artChip?.getAttribute("data-chip-href")).toBe("/a/zzzDocId42");
    });
  });

  it("click-chip 'Ping in comment' posts an anchored comment for commenters/editors and is hidden for read-only viewers", async () => {
    const commentPosts: Array<{ path: string; body: unknown }> = [];
    const onAskPosted = vi.fn();
    mockApis({ commentPosts });

    const chipDoc: DocJSON = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Owner: " },
            {
              type: "smartChip",
              attrs: {
                kind: "agent",
                label: "Product",
                agentKey: "role:product",
                product: "Antigravity",
              },
            },
            { type: "text", text: " and " },
            {
              type: "smartChip",
              attrs: {
                kind: "person",
                label: "Sam Rivera",
                personId: "usr_sam",
                handle: "sam",
              },
            },
          ],
        },
      ],
    };

    // 1. Editor/commenter sees and triggers "Ping @Product in comment".
    const { container, unmount } = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      canComment: true,
      initialDoc: chipDoc,
      onAskPosted,
    });

    const agentChip = await waitFor(() => {
      const el = container.querySelector<HTMLButtonElement>(
        '[data-chip-kind="agent"]',
      );
      if (!el) throw new Error("Expected agent chip");
      return el;
    });
    fireEvent.click(agentChip);

    const pingBtn = await screen.findByRole("button", {
      name: /Ping @Product in comment/i,
    });
    fireEvent.click(pingBtn);

    await waitFor(() => {
      expect(commentPosts).toHaveLength(1);
    });
    expect(commentPosts[0]?.body).toMatchObject({
      body: "@Product — pinged from doc",
      mentions: [{ key: "role:product" }],
    });
    expect(onAskPosted).toHaveBeenCalledWith("thr_1");
    unmount();

    // 2. Read-only viewer (canComment=false) sees chip popover WITHOUT Ping button.
    const readonly = renderEditor({
      suggestingEnabled: true,
      canEdit: false,
      canComment: false,
      role: "read",
      docMode: "viewing",
      initialDoc: chipDoc,
    });
    const roAgentChip = await waitFor(() => {
      const el = readonly.container.querySelector<HTMLButtonElement>(
        '[data-chip-kind="agent"]',
      );
      if (!el) throw new Error("Expected read-only agent chip");
      return el;
    });
    fireEvent.click(roAgentChip);
    await waitFor(() => {
      expect(
        document.querySelector('[data-chip-popover="agent"]'),
      ).not.toBeNull();
    });
    expect(document.querySelector("[data-chip-ping]")).toBeNull();
  });

  it("artifact chip validates same-origin path and date chip supports editing when user has edit permission", async () => {
    mockApis();
    const onOpenArtifact = vi.fn();
    expect(safeArtifactHref("m3SpecArtId99")).toBe("/a/m3SpecArtId99");
    expect(safeArtifactHref("../evil")).toBeNull();
    expect(safeArtifactHref("javascript:alert(1)")).toBeNull();

    const { container } = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      initialDoc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "smartChip",
                attrs: {
                  kind: "artifact",
                  label: "Legal E-Signing: M3 Spec",
                  artifactId: "m3SpecArtId99",
                  artifactFormat: "doc",
                },
              },
              { type: "text", text: " due " },
              {
                type: "smartChip",
                attrs: {
                  kind: "date",
                  label: formatSmartChipDate("2026-12-09"),
                  date: "2026-12-09",
                },
              },
            ],
          },
        ],
      },
      onOpenArtifact,
    });

    // Artifact chip click calls safe same-origin handler.
    const artChip = await waitFor(() => {
      const el = container.querySelector<HTMLAnchorElement>(
        '[data-chip-kind="artifact"]',
      );
      if (!el) throw new Error("Expected artifact chip");
      return el;
    });
    expect(artChip.getAttribute("href")).toBe("/a/m3SpecArtId99");
    fireEvent.click(artChip);
    expect(onOpenArtifact).toHaveBeenCalledWith(
      "/a/m3SpecArtId99",
      "m3SpecArtId99",
    );

    // Date chip click opens editable date popover and updates ISO date & label.
    const dateChip = container.querySelector<HTMLButtonElement>(
      '[data-chip-kind="date"]',
    );
    if (!dateChip) throw new Error("Expected date chip");
    expect(dateChip.textContent).toContain("Dec 9, 2026");
    expect(dateChip.getAttribute("title")).toBe("2026-12-09");
    fireEvent.click(dateChip);

    const dateInput = await screen.findByLabelText("Edit date");
    fireEvent.change(dateInput, { target: { value: "2026-12-25" } });
    await waitFor(() => {
      expect(
        container.querySelector('[data-chip-kind="date"]')?.textContent,
      ).toContain("Dec 25, 2026");
    });
    expect(
      container
        .querySelector('[data-chip-kind="date"]')
        ?.getAttribute("data-chip-date"),
    ).toBe("2026-12-25");
  });

  it("Suggesting mode (Commenter): inserting a chip wraps it as a tracked suggestion", async () => {
    mockApis();
    const seenSuggestions: SuggestionItem[][] = [];
    const { container } = renderEditor({
      suggestingEnabled: true,
      canEdit: false,
      canComment: true,
      role: "suggest",
      docMode: "suggesting",
      initialDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Target: " }] },
        ],
      },
      onSuggestionsChange: (items) => seenSuggestions.push(items),
    });

    const editor = getPmView(container);
    act(() => {
      editor.commands.focus("end");
      simulateTypeText(editor, "@Today");
    });

    await waitFor(() => {
      expect(screen.getByRole("option", { name: /Today's date/ })).toBeTruthy();
    });
    act(() => {
      simulateKey(editor, "Enter");
    });

    const todayIso = localIsoDate(0);
    await waitFor(() => {
      const chipWrap = container.querySelector(".oa-chip-wrap.oa-sug-ins");
      expect(chipWrap).not.toBeNull();
      expect(chipWrap?.getAttribute("data-suggestion-id")).toBeTruthy();
      expect(
        container
          .querySelector('[data-chip-kind="date"]')
          ?.getAttribute("data-chip-date"),
      ).toBe(todayIso);
    });

    await waitFor(() => {
      const latest = seenSuggestions.at(-1) ?? [];
      expect(latest.some((s) => s.kind === "insert")).toBe(true);
    });
  });

  it("rejects invalid pasted span[data-smart-chip] attributes and ignores chip HTML paste when flag is OFF", async () => {
    mockApis();

    // 1. Flag ON: invalid chip attributes (bad kind, bad date, unsafe artifactId) are rejected.
    const on = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      initialDoc: {
        type: "doc",
        content: [{ type: "paragraph" }],
      },
    });
    const onEditor = getPmView(on.container);
    act(() => {
      onEditor.commands.setContent(
        '<p><span data-smart-chip data-chip-kind="bogus" data-chip-label="Bad">@Bad</span> ' +
          '<span data-smart-chip data-chip-kind="date" data-chip-date="not-a-date" data-chip-label="BadDate">BadDate</span> ' +
          '<span data-smart-chip data-chip-kind="artifact" data-artifact-id="../evil" data-chip-label="Evil">Evil</span></p>',
      );
    });
    let chipCount = 0;
    onEditor.state.doc.descendants((n) => {
      if (n.type.name === "smartChip") chipCount++;
    });
    expect(chipCount).toBe(0);
    expect(onEditor.state.doc.textContent).toContain("@Bad");
    expect(onEditor.state.doc.textContent).toContain("BadDate");
    expect(onEditor.state.doc.textContent).toContain("Evil");

    // Valid chip HTML is accepted and strips forged suggestion attributes.
    act(() => {
      onEditor.commands.setContent(
        '<p><span data-smart-chip data-chip-kind="date" data-chip-date="2026-12-09" data-chip-label="Dec 9, 2026" data-suggestion-type="delete" data-suggestion-id="forged_1" data-author-id="victim">Dec 9, 2026</span></p>',
      );
    });
    let parsedChipAttrs: Record<string, unknown> | null = null;
    onEditor.state.doc.descendants((n) => {
      if (n.type.name === "smartChip") parsedChipAttrs = { ...n.attrs };
    });
    expect(parsedChipAttrs).toMatchObject({
      kind: "date",
      date: "2026-12-09",
      suggestionType: null,
      suggestionId: null,
      authorId: null,
    });
    on.unmount();

    // 2. Flag OFF: pasting even a valid span[data-smart-chip] does NOT insert a smartChip node.
    const off = renderEditor({
      suggestingEnabled: false,
      canEdit: true,
      initialDoc: {
        type: "doc",
        content: [{ type: "paragraph" }],
      },
    });
    const offEditor = getPmView(off.container);
    act(() => {
      offEditor.commands.setContent(
        '<p><span data-smart-chip data-chip-kind="agent" data-chip-label="Product" data-agent-key="role:product">@Product</span></p>',
      );
    });
    let offChipCount = 0;
    offEditor.state.doc.descendants((n) => {
      if (n.type.name === "smartChip") offChipCount++;
    });
    expect(offChipCount).toBe(0);
    expect(offEditor.state.doc.textContent).toContain("@Product");
    off.unmount();
  });

  it("hides Ping when canMention is false or when DocRoom grants read-only role despite canComment=true", async () => {
    const commentPosts: Array<{ path: string; body: unknown }> = [];
    mockApis({ commentPosts });

    const chipDoc: DocJSON = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "smartChip",
              attrs: {
                kind: "agent",
                label: "Product",
                agentKey: "role:product",
                product: "Antigravity",
              },
            },
            { type: "text", text: " " },
            {
              type: "smartChip",
              attrs: {
                kind: "person",
                label: "Sam Rivera",
                personId: "usr_sam",
                handle: "sam",
              },
            },
          ],
        },
      ],
    };

    // 1. canComment=true, canMention=false -> Ping button is hidden for agent chip.
    const noMention = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      canComment: true,
      canMention: false,
      role: "edit",
      initialDoc: chipDoc,
    });
    const agentChipNoMention = await waitFor(() => {
      const el = noMention.container.querySelector<HTMLButtonElement>(
        '[data-chip-kind="agent"]',
      );
      if (!el) throw new Error("Expected agent chip");
      return el;
    });
    fireEvent.click(agentChipNoMention);
    await waitFor(() => {
      expect(
        document.querySelector('[data-chip-popover="agent"]'),
      ).not.toBeNull();
    });
    expect(document.querySelector("[data-chip-ping]")).toBeNull();
    noMention.unmount();

    // 2. Page-level canComment=true & canMention=true, but DocRoom role="read" -> Ping is hidden.
    const roomReadOnly = renderEditor({
      suggestingEnabled: true,
      canEdit: false,
      canComment: true,
      canMention: true,
      role: "read",
      initialDoc: chipDoc,
    });
    const agentChipReadOnly = await waitFor(() => {
      const el = roomReadOnly.container.querySelector<HTMLButtonElement>(
        '[data-chip-kind="agent"]',
      );
      if (!el) throw new Error("Expected agent chip");
      return el;
    });
    fireEvent.click(agentChipReadOnly);
    await waitFor(() => {
      expect(
        document.querySelector('[data-chip-popover="agent"]'),
      ).not.toBeNull();
    });
    expect(document.querySelector("[data-chip-ping]")).toBeNull();
    expect(commentPosts).toHaveLength(0);
    roomReadOnly.unmount();
  });

  it("keeps highlighted Today's date stable when async artifacts arrive above it", async () => {
    let resolveArtifacts: ((val: unknown) => void) | null = null;
    mockApis({
      artifactsImpl: () =>
        new Promise((res) => {
          resolveArtifacts = res;
        }),
    });

    const { container } = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      canMention: false,
      initialDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Due " }] },
        ],
      },
    });
    const editor = getPmView(container);

    act(() => {
      editor.commands.focus("end");
      simulateTypeText(editor, "@");
    });

    // Dates render immediately while artifacts are pending; navigate to Today's date
    // (ArrowDown -> Tomorrow, ArrowUp -> Today) so activeKey locks onto "date:today".
    const todayOpt = await screen.findByRole("option", {
      name: /Today's date/,
    });
    act(() => {
      simulateKey(editor, "ArrowDown");
      simulateKey(editor, "ArrowUp");
    });
    expect(todayOpt.getAttribute("aria-selected")).toBe("true");

    // Async artifacts arrive ABOVE Dates in the list.
    await waitFor(() => {
      expect(resolveArtifacts).not.toBeNull();
    });
    await act(async () => {
      resolveArtifacts?.({
        items: MOCK_ARTIFACTS,
        nextCursor: null,
      });
    });

    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: /Legal E-Signing: M3 Spec/ }),
      ).toBeTruthy();
    });

    // Today's date MUST still be selected, not shifted to an artifact!
    expect(
      screen
        .getByRole("option", { name: /Today's date/ })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      screen
        .getByRole("option", { name: /Legal E-Signing: M3 Spec/ })
        .getAttribute("aria-selected"),
    ).toBe("false");

    // Pressing Enter inserts Today's date, not the newly arrived artifact.
    act(() => {
      simulateKey(editor, "Enter");
    });
    const todayIso = localIsoDate(0);
    await waitFor(() => {
      const dateChip = container.querySelector('[data-chip-kind="date"]');
      expect(dateChip?.getAttribute("data-chip-date")).toBe(todayIso);
    });
    expect(container.querySelector('[data-chip-kind="artifact"]')).toBeNull();
  });

  it("locks initial activeKey before Arrow keys so async artifacts arriving above Today's date do not hijack Enter", async () => {
    let resolveArtifacts: ((val: unknown) => void) | null = null;
    mockApis({
      artifactsImpl: () =>
        new Promise((res) => {
          resolveArtifacts = res;
        }),
    });

    const { container } = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      canMention: false,
      initialDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Due " }] },
        ],
      },
    });
    const editor = getPmView(container);

    act(() => {
      editor.commands.focus("end");
      simulateTypeText(editor, "@");
    });

    // Only Dates are loaded initially; do NOT press any Arrow keys.
    const todayOpt = await screen.findByRole("option", {
      name: /Today's date/,
    });
    expect(todayOpt.getAttribute("aria-selected")).toBe("true");

    // Resolve async artifacts above Dates in the list.
    await waitFor(() => {
      expect(resolveArtifacts).not.toBeNull();
    });
    await act(async () => {
      resolveArtifacts?.({
        items: MOCK_ARTIFACTS,
        nextCursor: null,
      });
    });

    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: /Legal E-Signing: M3 Spec/ }),
      ).toBeTruthy();
    });

    // Today's date must remain highlighted even though no Arrow keys were pressed.
    expect(
      screen
        .getByRole("option", { name: /Today's date/ })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      screen
        .getByRole("option", { name: /Legal E-Signing: M3 Spec/ })
        .getAttribute("aria-selected"),
    ).toBe("false");

    // Pressing Enter inserts Today's date, not the newly arrived artifact.
    act(() => {
      simulateKey(editor, "Enter");
    });
    const todayIso = localIsoDate(0);
    await waitFor(() => {
      const dateChip = container.querySelector('[data-chip-kind="date"]');
      expect(dateChip?.getAttribute("data-chip-date")).toBe(todayIso);
    });
    expect(container.querySelector('[data-chip-kind="artifact"]')).toBeNull();
  });

  it("#6138: Doc @mention menu prioritizes personalized @Monito with custom avatar, matches fallback @Assistant, and inserts personalized smart chip", async () => {
    const monitoAvatarUrl = "/api/v1/assistant/avatars/usr_leo?v=2";
    const personalizedAgents: ArtifactAgent[] = [
      ...MOCK_AGENTS,
      {
        key: "role:design",
        name: "Design",
        online: true,
        state: "online",
        product: "Claude Code",
        appKind: "claude",
        askState: "listening",
      },
      {
        key: "role:security",
        name: "Security",
        online: true,
        state: "online",
        product: "Codex",
        appKind: "codex",
        askState: "listening",
      },
      {
        key: HOSTED_AI_AGENT_KEY,
        name: "Monito",
        online: true,
        state: "online",
        hosted: true,
        product: "Hosted · DeepSeek v4.1 Flash",
        model: "deepseek-v4.1-flash",
        avatar: { kind: "upload", url: monitoAvatarUrl, version: 2 },
        fallbackHandle: HOSTED_AI_AGENT_HANDLE,
        askState: "listening",
      },
    ];
    mockApis({ agents: personalizedAgents });

    const { container } = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      canMention: true,
      initialDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Review " }] },
        ],
      },
    });
    const editor = getPmView(container);

    // 1. Bare `@` keeps personalized @Monito first in Agents even with 3+ live roles
    act(() => {
      editor.commands.focus("end");
      simulateTypeText(editor, "@");
    });

    await waitFor(() => {
      const opt = document.querySelector("[data-hosted-ai-option]");
      expect(opt).toBeTruthy();
      expect(opt?.textContent).toContain("Monito");
      expect(opt?.textContent).toContain("Your assistant · also @Assistant");
      expect(opt?.querySelector(`img[src="${monitoAvatarUrl}"]`)).toBeTruthy();
    });

    // 2. Typing fallback `@Ass` surfaces @Monito with matched-fallback copy
    act(() => {
      simulateTypeText(editor, "Ass");
    });
    await waitFor(() => {
      const opt = document.querySelector("[data-hosted-ai-option]");
      expect(opt?.textContent).toContain("Monito");
      expect(opt?.textContent).toContain("Matched fallback alias @Assistant");
    });

    // 3. Clearing back to `@Mo` matches @Monito and pressing Enter inserts a smart chip with custom photo
    act(() => {
      const { from } = editor.state.selection;
      editor.view.dispatch(editor.state.tr.delete(from - 3, from));
      simulateTypeText(editor, "Mo");
    });
    await waitFor(() => {
      const opt = document.querySelector("[data-hosted-ai-option]");
      expect(opt?.textContent).toContain("Monito");
      expect(opt?.getAttribute("aria-selected")).toBe("true");
    });

    act(() => {
      simulateKey(editor, "Enter");
    });

    await waitFor(() => {
      const chip = container.querySelector('[data-chip-kind="agent"]');
      expect(chip).toBeTruthy();
      expect(chip?.getAttribute("data-agent-key")).toBe(HOSTED_AI_AGENT_KEY);
      expect(chip?.textContent).toContain("@Monito");
      expect(chip?.querySelector(`img[src="${monitoAvatarUrl}"]`)).toBeTruthy();
    });
  });

  it("#6138: existing hosted assistant smart chip dynamically renders live handle + avatar and pings current handle without mutating stored node attrs", async () => {
    const monitoAvatarUrl = "/api/v1/assistant/avatars/usr_leo?v=4";
    const commentPosts: Array<{ path: string; body: unknown }> = [];
    mockApis({
      commentPosts,
      agents: [
        ...MOCK_AGENTS,
        {
          key: HOSTED_AI_AGENT_KEY,
          name: "Monito",
          online: true,
          state: "online",
          hosted: true,
          product: "Hosted · DeepSeek v4.1 Flash",
          avatar: { kind: "upload", url: monitoAvatarUrl, version: 4 },
          fallbackHandle: HOSTED_AI_AGENT_HANDLE,
          askState: "listening",
        },
      ],
    });

    const initialDoc: DocJSON = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Owner: " },
            {
              type: "smartChip",
              attrs: {
                kind: "agent",
                label: "Jarvis",
                agentKey: HOSTED_AI_AGENT_KEY,
                product: "Hosted · DeepSeek v4.1 Flash",
              },
            },
          ],
        },
      ],
    };

    const { container } = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      canComment: true,
      canMention: true,
      initialDoc,
    });
    const editor = getPmView(container);

    // Chip resolves live hosted assistant handle + uploaded avatar instead of stale stored label "Jarvis"
    const chip = await waitFor(() => {
      const el = container.querySelector<HTMLButtonElement>(
        '[data-chip-kind="agent"]',
      );
      expect(el?.textContent).toContain("@Monito");
      expect(el?.querySelector(`img[src="${monitoAvatarUrl}"]`)).toBeTruthy();
      return el as HTMLButtonElement;
    });

    // Opening popover shows live handle + avatar and pings @Monito
    fireEvent.click(chip);
    const pop = await waitFor(() => {
      const el = document.querySelector('[data-chip-popover="agent"]');
      expect(el?.textContent).toContain("Monito");
      expect(el?.querySelector(`img[src="${monitoAvatarUrl}"]`)).toBeTruthy();
      return el;
    });
    expect(pop).toBeTruthy();

    const pingBtn = await screen.findByRole("button", {
      name: /Ping @Monito in comment/i,
    });
    fireEvent.click(pingBtn);

    await waitFor(() => {
      expect(commentPosts).toHaveLength(1);
    });
    expect(commentPosts[0]?.body).toMatchObject({
      body: "@Monito — pinged from doc",
      mentions: [{ key: HOSTED_AI_AGENT_KEY }],
    });

    // Stored doc node attrs remain untouched ("Jarvis") — live resolution never silently rewrites doc content
    const storedJson = editor.getJSON();
    const paragraph = storedJson.content?.[0];
    const chipNode = paragraph?.content?.find((n) => n.type === "smartChip");
    expect(
      chipNode && "attrs" in chipNode ? chipNode.attrs?.label : undefined,
    ).toBe("Jarvis");
  });

  it("#6138: already-mounted hosted assistant smart chip updates live when roster renames Jarvis -> Monito without remounting or mutating stored attrs", async () => {
    const monitoAvatarUrl = "/api/v1/assistant/avatars/usr_leo?v=5";
    const commentPosts: Array<{ path: string; body: unknown }> = [];
    let currentAgents: ArtifactAgent[] = [
      ...MOCK_AGENTS,
      {
        key: HOSTED_AI_AGENT_KEY,
        name: "Jarvis",
        online: true,
        state: "online",
        hosted: true,
        product: "Hosted · DeepSeek v4.1 Flash",
        avatar: { kind: "animal", animal: "fox", color: 8 },
        animal: { id: "fox", color: 8 },
        fallbackHandle: HOSTED_AI_AGENT_HANDLE,
        askState: "listening",
      },
    ];

    vi.spyOn(apiClient, "get").mockImplementation(((path: string) => {
      if (path.includes("/agents")) {
        return Promise.resolve(currentAgents);
      }
      if (path.startsWith("/api/v1/artifacts")) {
        return Promise.resolve({ items: MOCK_ARTIFACTS, nextCursor: null });
      }
      return Promise.resolve({});
    }) as typeof apiClient.get);
    vi.spyOn(apiClient, "send").mockImplementation(((
      method: string,
      path: string,
      body?: unknown,
    ) => {
      if (method === "POST" && path.includes("/comments")) {
        commentPosts.push({ path, body });
        const b = (body as { body?: string } | undefined)?.body ?? "";
        return Promise.resolve(
          makeThreadResponse(`thr_${commentPosts.length}`, b),
        );
      }
      return Promise.resolve({ items: MOCK_PEOPLE });
    }) as typeof apiClient.send);

    const initialDoc: DocJSON = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Owner: " },
            {
              type: "smartChip",
              attrs: {
                kind: "agent",
                label: "Jarvis",
                agentKey: HOSTED_AI_AGENT_KEY,
                product: "Hosted · DeepSeek v4.1 Flash",
              },
            },
          ],
        },
      ],
    };

    const { container, qc } = renderEditor({
      suggestingEnabled: true,
      canEdit: true,
      canComment: true,
      canMention: true,
      initialDoc,
    });
    const editor = getPmView(container);

    // 1. Mounted chip initially renders @Jarvis with fox mark
    await waitFor(() => {
      const el = container.querySelector<HTMLButtonElement>(
        '[data-chip-kind="agent"]',
      );
      expect(el?.textContent).toContain("@Jarvis");
      expect(el?.querySelector('[data-animal="fox"]')).toBeTruthy();
    });

    // 2. Roster updates in place to @Monito + uploaded photo (e.g. after cross-tab save)
    currentAgents = [
      ...MOCK_AGENTS,
      {
        key: HOSTED_AI_AGENT_KEY,
        name: "Monito",
        online: true,
        state: "online",
        hosted: true,
        product: "Hosted · DeepSeek v4.1 Flash",
        avatar: { kind: "upload", url: monitoAvatarUrl, version: 5 },
        fallbackHandle: HOSTED_AI_AGENT_HANDLE,
        askState: "listening",
      },
    ];
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["comment-agents"] });
    });

    // 3. Same mounted chip updates live to @Monito + uploaded photo and pings @Monito
    const updatedChip = await waitFor(() => {
      const el = container.querySelector<HTMLButtonElement>(
        '[data-chip-kind="agent"]',
      );
      expect(el?.textContent).toContain("@Monito");
      expect(el?.querySelector(`img[src="${monitoAvatarUrl}"]`)).toBeTruthy();
      return el as HTMLButtonElement;
    });

    fireEvent.click(updatedChip);
    const pingBtn = await screen.findByRole("button", {
      name: /Ping @Monito in comment/i,
    });
    fireEvent.click(pingBtn);

    await waitFor(() => {
      expect(commentPosts).toHaveLength(1);
    });
    expect(commentPosts[0]?.body).toMatchObject({
      body: "@Monito — pinged from doc",
      mentions: [{ key: HOSTED_AI_AGENT_KEY }],
    });

    // Stored doc node attrs remain untouched ("Jarvis")
    const storedJson = editor.getJSON();
    const paragraph = storedJson.content?.[0];
    const chipNode = paragraph?.content?.find((n) => n.type === "smartChip");
    expect(
      chipNode && "attrs" in chipNode ? chipNode.attrs?.label : undefined,
    ).toBe("Jarvis");
  });
});

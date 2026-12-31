import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  docFragment,
  docToMarkdown,
  docToYXmlFragment,
  markdownToDoc,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocBottomBar } from "../src/viewer/doc/DocBottomBar";
import {
  buildCodeBlockDecorations,
  codeLangLabel,
  DOC_CODE_HIGHLIGHT_KEY,
  DOC_CODE_REFRESH_META,
  DOC_FENCE_HIGHLIGHT_MAX_BYTES,
  DOC_HIGHLIGHT_MAX_BYTES,
  filterCodeLanguages,
  normalizeCodeLang,
  preloadCodeLanguages,
  setCodeHighlightModuleForTest,
} from "../src/viewer/doc/DocCodeBlock";
import { contentExtensions } from "../src/viewer/doc/extensions";

const viewerCss = readFileSync(
  join(import.meta.dirname, "../src/viewer/viewer.css"),
  "utf8",
);

const editorsToClean: Editor[] = [];

afterEach(() => {
  while (editorsToClean.length > 0) {
    editorsToClean.pop()?.destroy();
  }
  setCodeHighlightModuleForTest(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createCollabEditor(
  md: string,
  opts?: { directEditing?: boolean; editable?: boolean },
) {
  const ydoc = new Y.Doc();
  const { doc } = markdownToDoc(md);
  docToYXmlFragment(doc, docFragment(ydoc));
  const directEditingRef = { current: opts?.directEditing ?? true };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    editable: opts?.editable ?? true,
    extensions: [
      ...contentExtensions({ directEditingRef }),
      Collaboration.configure({ document: ydoc, field: "default" }),
    ],
  });
  editorsToClean.push(editor);
  return { editor, ydoc, host, directEditingRef };
}

describe("#6159 Doc fenced code blocks — highlighting, header, language picker, Copy, and DocBottomBar", () => {
  it("normalizes languages, aliases, unknown fences, and filters picker options cleanly", () => {
    expect(normalizeCodeLang("ts")).toBe("typescript");
    expect(normalizeCodeLang("sh")).toBe("bash");
    expect(normalizeCodeLang("py")).toBe("python");
    expect(normalizeCodeLang("unknown-lang")).toBe("plaintext");
    expect(normalizeCodeLang(null)).toBe("plaintext");

    expect(codeLangLabel("ts")).toBe("TypeScript");
    expect(codeLangLabel("bash")).toBe("Bash");
    expect(codeLangLabel("unknown-lang")).toBe("Plain text");
    expect(codeLangLabel(null)).toBe("Plain text");

    expect(filterCodeLanguages("py").map((l) => l.id)).toContain("python");
    expect(filterCodeLanguages("sh").map((l) => l.id)).toContain("bash");
    expect(filterCodeLanguages("zzzzzz")).toEqual([]);
  });

  it("renders Shiki syntax-highlighting decorations without mutating ProseMirror/Yjs text nodes", async () => {
    await preloadCodeLanguages(["typescript", "bash"]);
    const md = [
      "```typescript",
      "// Verify signature",
      "export function verify(x: string): boolean { return x.length === 42; }",
      "```",
      "",
      "```unknownlang",
      "unchanged plain text",
      "```",
      "",
    ].join("\n");
    const { editor, ydoc, host } = createCollabEditor(md);
    // Trigger decoration build now that grammars are loaded
    editor.view.dispatch(editor.state.tr.setMeta(DOC_CODE_HIGHLIGHT_KEY, true));

    const blocks = host.querySelectorAll<HTMLElement>(".oa-cb");
    expect(blocks).toHaveLength(2);

    const tsBlock = blocks[0] as HTMLElement;
    expect(tsBlock.getAttribute("data-lang")).toBe("typescript");
    expect(tsBlock.querySelector(".oa-cb-lang-text")?.textContent).toBe(
      "TypeScript",
    );
    expect(tsBlock.querySelector(".tok-c")?.textContent).toBe(
      "// Verify signature",
    );
    expect(tsBlock.querySelector(".tok-k")?.textContent).toBe("export");
    expect(tsBlock.querySelector(".tok-f")?.textContent).toBe("verify");
    expect(tsBlock.querySelector(".tok-t")?.textContent).toBe("string");
    expect(tsBlock.querySelector(".tok-n")?.textContent).toBe("42");

    // Unknown fence falls back to plain monospace with "Plain text" label and zero token spans,
    // while keeping the underlying Yjs attribute untouched!
    const unknownBlock = blocks[1] as HTMLElement;
    expect(unknownBlock.getAttribute("data-lang")).toBe("plaintext");
    expect(unknownBlock.querySelector(".oa-cb-lang-text")?.textContent).toBe(
      "Plain text",
    );
    expect(unknownBlock.querySelectorAll("[class^='tok-']")).toHaveLength(0);

    // Yjs and Markdown round-trip stay 100% lossless
    const roundTripped = docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)));
    expect(roundTripped).toContain("```typescript\n// Verify signature");
    expect(roundTripped).toContain("```unknownlang\nunchanged plain text\n```");
    host.remove();
  });

  it("enforces per-block (64 KB) and per-doc (256 KB) syntax highlight byte caps", async () => {
    await preloadCodeLanguages(["typescript"]);
    const hugeLine = `const x = "${"a".repeat(DOC_FENCE_HIGHLIGHT_MAX_BYTES + 100)}";`;
    const { doc: overBlockDoc } = markdownToDoc(
      `\`\`\`typescript\n${hugeLine}\n\`\`\`\n`,
    );
    const missing1 = new Set<string>();
    const overBlockDecos = buildCodeBlockDecorations(overBlockDoc, missing1);
    expect(overBlockDecos.find()).toHaveLength(0);

    // Five 60 KB blocks = 300 KB > 256 KB doc budget: first 4 highlight (240 KB), 5th falls back to plain
    const chunk = `const k = 1;\n${"// ".padEnd(59 * 1024, "x")}`;
    const fiveBlocksMd = Array.from(
      { length: 5 },
      () => `\`\`\`typescript\n${chunk}\n\`\`\``,
    ).join("\n\n");
    expect(new TextEncoder().encode(chunk).length * 4).toBeLessThanOrEqual(
      DOC_HIGHLIGHT_MAX_BYTES,
    );
    expect(new TextEncoder().encode(chunk).length * 5).toBeGreaterThan(
      DOC_HIGHLIGHT_MAX_BYTES,
    );
    const { doc: fiveDoc } = markdownToDoc(fiveBlocksMd);
    const missing2 = new Set<string>();
    const fiveDecos = buildCodeBlockDecorations(fiveDoc, missing2);
    // Find the 5th block's range and verify it has 0 decorations while the 1st has decorations
    const blockRanges: Array<[number, number]> = [];
    fiveDoc.descendants((n, pos) => {
      if (n.type.name === "codeBlock") {
        blockRanges.push([pos, pos + n.nodeSize]);
        return false;
      }
      return true;
    });
    expect(blockRanges).toHaveLength(5);
    const firstRange = blockRanges[0] as [number, number];
    const fifthRange = blockRanges[4] as [number, number];
    expect(fiveDecos.find(firstRange[0], firstRange[1]).length).toBeGreaterThan(
      0,
    );
    expect(fiveDecos.find(fifthRange[0], fifthRange[1])).toHaveLength(0);
  });

  it("changes language via searchable picker, syncs to Yjs, supports undo/redo, and sets null for Plain text", async () => {
    await preloadCodeLanguages(["typescript", "python"]);
    const { editor, ydoc, host } = createCollabEditor(
      "```typescript\nconst a = 1;\n```\n",
    );
    const block = host.querySelector<HTMLElement>(".oa-cb") as HTMLElement;
    const langBtn = block.querySelector<HTMLButtonElement>(
      ".oa-cb-lang-btn",
    ) as HTMLButtonElement;
    const menu = block.querySelector<HTMLElement>(".oa-cb-menu") as HTMLElement;
    const search = block.querySelector<HTMLInputElement>(
      ".oa-cb-search",
    ) as HTMLInputElement;

    fireEvent.click(langBtn);
    expect(menu.classList.contains("is-open")).toBe(true);
    expect(langBtn.getAttribute("aria-expanded")).toBe("true");

    // Search for Python
    fireEvent.input(search, { target: { value: "py" } });
    const pyOpt = menu.querySelector<HTMLButtonElement>(
      '[data-lang-id="python"]',
    );
    expect(pyOpt).not.toBeNull();
    fireEvent.click(pyOpt as HTMLButtonElement);

    expect(menu.classList.contains("is-open")).toBe(false);
    expect(block.getAttribute("data-lang")).toBe("python");
    expect(block.querySelector(".oa-cb-lang-text")?.textContent).toBe("Python");
    expect(docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)))).toContain(
      "```python\nconst a = 1;\n```",
    );

    // Undo restores TypeScript; redo restores Python
    editor.commands.undo();
    expect(block.getAttribute("data-lang")).toBe("typescript");
    editor.commands.redo();
    expect(block.getAttribute("data-lang")).toBe("python");

    // Selecting Plain text sets language: null -> clean bare ``` fence
    fireEvent.click(langBtn);
    fireEvent.input(search, { target: { value: "plain" } });
    const plainOpt = menu.querySelector<HTMLButtonElement>(
      '[data-lang-id="plaintext"]',
    ) as HTMLButtonElement;
    fireEvent.click(plainOpt);
    expect(block.getAttribute("data-lang")).toBe("plaintext");
    expect(docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)))).toBe(
      "```\nconst a = 1;\n```\n",
    );
    host.remove();
  });

  it("hides language picker in read-only/suggesting modes while keeping Copy working with optimistic Copied state", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { editor, host, directEditingRef } = createCollabEditor(
      "```bash\necho hello\n```\n",
      { directEditing: true },
    );
    const block = host.querySelector<HTMLElement>(".oa-cb") as HTMLElement;
    const langBtn = block.querySelector<HTMLButtonElement>(
      ".oa-cb-lang-btn",
    ) as HTMLButtonElement;
    const menu = block.querySelector<HTMLElement>(".oa-cb-menu") as HTMLElement;
    const copyBtn = block.querySelector<HTMLButtonElement>(
      ".oa-cb-copy",
    ) as HTMLButtonElement;

    // WebKit touch safety: touch pointerdown must NOT call preventDefault
    const touchDown = new Event("pointerdown", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(touchDown, "pointerType", { value: "touch" });
    copyBtn.dispatchEvent(touchDown);
    expect(touchDown.defaultPrevented).toBe(false);

    // Open menu in Edit mode, then switch to Read-Only / Suggesting
    fireEvent.click(langBtn);
    expect(menu.classList.contains("is-open")).toBe(true);

    directEditingRef.current = false;
    editor.setEditable(false);
    editor.view.dispatch(
      editor.state.tr.setMeta(DOC_CODE_REFRESH_META, { directEditing: false }),
    );
    expect(block.getAttribute("data-cb-editable")).toBe("false");
    expect(menu.classList.contains("is-open")).toBe(false);
    expect(block.querySelector(".oa-cb-lang-static")?.textContent).toBe("Bash");

    // Copy still works in read-only mode with optimistic "Copied" state
    fireEvent.click(copyBtn);
    expect(copyBtn.getAttribute("data-copied")).toBe("true");
    expect(copyBtn.querySelector(".copy-label")?.textContent).toBe("Copied");
    expect(writeText).toHaveBeenCalledWith("echo hello");

    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(1800);
    expect(copyBtn.getAttribute("data-copied")).toBeNull();
    expect(copyBtn.querySelector(".copy-label")?.textContent).toBe("Copy");
    host.remove();
  });

  it("rolls back optimistic Copied state on clipboard failure, surfaces accessible error feedback, and restores focus", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });

    const { host } = createCollabEditor("```bash\necho fail\n```\n", {
      directEditing: false,
      editable: false,
    });
    const block = host.querySelector<HTMLElement>(".oa-cb") as HTMLElement;
    const copyBtn = block.querySelector<HTMLButtonElement>(
      ".oa-cb-copy",
    ) as HTMLButtonElement;
    const statusEl = block.querySelector<HTMLElement>(
      "[data-cb-copy-status]",
    ) as HTMLElement;

    // Focus the Copy button as a keyboard/touch user would before activating
    copyBtn.focus();
    expect(document.activeElement).toBe(copyBtn);

    fireEvent.click(copyBtn);
    // Immediate optimistic confirmation before async rejection settles
    expect(copyBtn.getAttribute("data-copied")).toBe("true");
    expect(copyBtn.querySelector(".copy-label")?.textContent).toBe("Copied");

    // Flush rejected clipboard writeText + synchronous execCommand fallback
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith("echo fail");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(copyBtn.getAttribute("data-copied")).toBeNull();
    expect(copyBtn.getAttribute("data-copy-error")).toBe("true");
    expect(copyBtn.querySelector(".copy-label")?.textContent).toBe(
      "Copy failed",
    );
    expect(copyBtn.getAttribute("aria-label")).toBe("Copy failed");
    expect(statusEl.textContent).toBe("Copy failed");
    // Focus must be restored to copyBtn rather than stranded on document.body
    expect(document.activeElement).toBe(copyBtn);

    // Resets back to idle Copy after COPY_RESET_MS
    vi.advanceTimersByTime(1800);
    expect(copyBtn.getAttribute("data-copy-error")).toBeNull();
    expect(copyBtn.querySelector(".copy-label")?.textContent).toBe("Copy");
    expect(copyBtn.getAttribute("aria-label")).toBe("Copy code");
    expect(statusEl.textContent).toBe("");
    host.remove();
  });

  it("preserves backward selection direction (anchor/focus) across clipboard execCommand fallback failure", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });

    const { host } = createCollabEditor("```typescript\nabcdef\n```\n", {
      directEditing: true,
      editable: true,
    });
    const block = host.querySelector<HTMLElement>(".oa-cb") as HTMLElement;
    const codeText = block.querySelector("pre code")?.firstChild as Text;
    expect(codeText).toBeInstanceOf(Text);
    const copyBtn = block.querySelector<HTMLButtonElement>(
      ".oa-cb-copy",
    ) as HTMLButtonElement;

    const sel = window.getSelection() as Selection;
    expect(sel).not.toBeNull();
    // Create a backward selection: anchor=5, focus=1 ("bcde" selected right-to-left)
    if (typeof sel.setBaseAndExtent === "function") {
      sel.setBaseAndExtent(codeText, 5, codeText, 1);
    } else {
      sel.collapse(codeText, 5);
      sel.extend(codeText, 1);
    }
    expect(sel.anchorNode).toBe(codeText);
    expect(sel.anchorOffset).toBe(5);
    expect(sel.focusNode).toBe(codeText);
    expect(sel.focusOffset).toBe(1);

    const setBaseAndExtentSpy =
      typeof sel.setBaseAndExtent === "function"
        ? vi.spyOn(sel, "setBaseAndExtent")
        : null;

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copyBtn.getAttribute("data-copy-error")).toBe("true");
    });

    if (setBaseAndExtentSpy) {
      expect(setBaseAndExtentSpy).toHaveBeenCalledWith(
        codeText,
        5,
        codeText,
        1,
      );
    }
    expect(sel.anchorNode).toBe(codeText);
    expect(sel.anchorOffset).toBe(5);
    expect(sel.focusNode).toBe(codeText);
    expect(sel.focusOffset).toBe(1);
    expect(document.activeElement).toBe(copyBtn);
    host.remove();
  });

  it("settles cleanly in plain text on failed grammar import and mixed success/failure batches with zero refresh loops", async () => {
    const loaded = new Set<string>();
    const loadCalls: string[][] = [];
    setCodeHighlightModuleForTest({
      isLanguageLoaded: (lang) => loaded.has(lang),
      loadLanguages: async (langs) => {
        const batch = [...langs];
        loadCalls.push(batch);
        // Simulate python grammar chunk rejection (swallowed by loadLanguages),
        // while typescript loads cleanly.
        for (const l of batch) {
          if (l === "typescript") loaded.add(l);
        }
      },
      tokenizeSync: (src, lang) => {
        if (!loaded.has(lang)) return null;
        const idx = src.indexOf("export");
        return idx >= 0 ? [{ from: idx, to: idx + 6, cls: "tok-k" }] : [];
      },
    });

    // Case 1: pure failure (python only) -> 0 decoration refresh dispatches, 1 load attempt
    const { editor: pyEditor, host: pyHost } = createCollabEditor(
      "```python\ndef f(): return 1\n```\n",
    );
    let pyRefreshCount = 0;
    const origPyDispatch = pyEditor.view.dispatch.bind(pyEditor.view);
    pyEditor.view.dispatch = (tr) => {
      if (tr.getMeta(DOC_CODE_HIGHLIGHT_KEY)) pyRefreshCount++;
      origPyDispatch(tr);
    };

    await waitFor(() => {
      expect(loadCalls).toEqual([["python"]]);
    });
    // Flush any queued microtasks to confirm zero runaway dispatches
    await Promise.resolve();
    await Promise.resolve();
    expect(pyRefreshCount).toBe(0);
    expect(pyHost.querySelectorAll(".tok-k")).toHaveLength(0);

    // Subsequent edits in the same editor must not re-enqueue the failed grammar
    pyEditor.commands.insertContentAt(2, "# ");
    await Promise.resolve();
    await Promise.resolve();
    expect(loadCalls).toEqual([["python"]]);
    expect(pyRefreshCount).toBe(0);
    pyHost.remove();

    // Case 2: mixed batch (typescript succeeds, python fails) -> exactly 1 refresh dispatch
    loadCalls.length = 0;
    loaded.clear();
    const { editor: mixEditor, host: mixHost } = createCollabEditor(
      "```typescript\nexport const x = 1;\n```\n\n```python\ndef g(): return 2\n```\n",
    );
    let mixRefreshCount = 0;
    const origMixDispatch = mixEditor.view.dispatch.bind(mixEditor.view);
    mixEditor.view.dispatch = (tr) => {
      if (tr.getMeta(DOC_CODE_HIGHLIGHT_KEY)) mixRefreshCount++;
      origMixDispatch(tr);
    };

    await waitFor(() => {
      expect(mixHost.querySelector(".tok-k")?.textContent).toBe("export");
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]?.sort()).toEqual(["python", "typescript"]);
    expect(mixRefreshCount).toBe(1);
    const blocks = mixHost.querySelectorAll<HTMLElement>(".oa-cb");
    expect(blocks[0]?.querySelectorAll(".tok-k")).toHaveLength(1);
    expect(blocks[1]?.querySelectorAll("[class^='tok-']")).toHaveLength(0);
    mixHost.remove();
  });

  it("renders Code block button in DocBottomBar with anchored Insert code block popover", async () => {
    const { editor, ydoc, host } = createCollabEditor("Hello world\n");
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container, unmount } = render(
      <QueryClientProvider client={qc}>
        <DocBottomBar
          editor={editor}
          artifactId="art_6159"
          title="Webhook guide"
          directEditing={true}
          editable={true}
          docMode="editing"
          canComment={true}
          canMention={false}
          synced={true}
        />
      </QueryClientProvider>,
    );

    const codeBtn = container.querySelector<HTMLButtonElement>(
      '[data-tool="codeBlock"]',
    );
    const tableBtn = container.querySelector<HTMLButtonElement>(
      '[data-tool="table"]',
    );
    expect(codeBtn).not.toBeNull();
    expect(tableBtn).not.toBeNull();
    expect(tableBtn?.nextElementSibling).toBe(codeBtn);

    fireEvent.click(codeBtn as HTMLButtonElement);
    await waitFor(() => {
      expect(
        document.querySelector("[data-code-insert-popover]"),
      ).not.toBeNull();
    });

    const pop = document.querySelector<HTMLElement>(
      "[data-code-insert-popover]",
    ) as HTMLElement;
    expect(pop.textContent).toContain("Insert code block");
    const search = pop.querySelector<HTMLInputElement>(
      ".oa-cb-search",
    ) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "sql" } });
    const sqlOpt = pop.querySelector<HTMLButtonElement>(
      '[data-insert-lang="sql"]',
    ) as HTMLButtonElement;
    expect(sqlOpt).not.toBeNull();
    fireEvent.click(sqlOpt);

    expect(editor.isActive("codeBlock")).toBe(true);
    expect(editor.getAttributes("codeBlock").language).toBe("sql");
    expect(docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)))).toContain(
      "```sql",
    );

    unmount();
    host.remove();
  });

  it("matches DoR v2 light (#f6f7f9) and dark (#161b22) surfaces and shiki-themes.ts palette in viewer.css", () => {
    expect(viewerCss).toContain("--oa-cb-bg: #f6f7f9;");
    expect(viewerCss).toContain("--oa-cb-head: #f1f3f6;");
    expect(viewerCss).toContain("--oa-cb-border: #e2e6ec;");
    expect(viewerCss).toContain("--oa-cb-bg: #161b22;");
    expect(viewerCss).toContain("--oa-cb-head: #1c222b;");
    expect(viewerCss).toContain("--oa-cb-border: #2a313c;");
    expect(viewerCss).toContain("--tok-keyword: #1d45b8;");
    expect(viewerCss).toContain("--tok-string: #157a3a;");
    expect(viewerCss).toContain("--tok-func: #6a3fa5;");
    expect(viewerCss).toContain("--tok-type: #0e6b73;");
    expect(viewerCss).toContain("--tok-keyword: #a3b8ff;");
    expect(viewerCss).toContain("--tok-string: #6fd08f;");
    expect(viewerCss).toContain("--tok-func: #c8a8ff;");
    expect(viewerCss).toContain("--tok-type: #62c6cc;");
  });
});

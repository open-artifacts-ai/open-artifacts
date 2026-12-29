import {
  type ArtifactToShell,
  InlineEditPatchSchema,
  PROTOCOL_INLINE_EDIT,
  parseArtifactMessage,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stampBlockIds } from "../src/block-ids.js";
import { createRuntime } from "../src/index.js";
import {
  buildInlineEditLocator,
  collectEditableLeaves,
  computeElementPath,
  createInlineEdit,
  isSafeLeafTextElement,
} from "../src/inline-edit.js";
import * as schemas from "../src/schemas.js";

const flushMicrotasks = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

let parent: { postMessage: ReturnType<typeof vi.fn> };
let ctl: AbortController;
const realParent = window.parent;

const APP_ORIGIN = "https://app.example.com";

const inlineMsgs = (): ArtifactToShell[] =>
  parent.postMessage.mock.calls
    .map((c) => c[0] as ArtifactToShell)
    .filter((m) => m.type.startsWith("inlineEdit."));

const fromShell = (
  data: unknown,
  source: unknown = parent,
  origin: string = APP_ORIGIN,
) =>
  window.dispatchEvent(
    new MessageEvent("message", { data, source: source as Window, origin }),
  );

const sendShell = async (data: object, origin: string = APP_ORIGIN) => {
  fromShell({ oa: 1, ...data }, parent, origin);
  await flushMicrotasks();
};

async function bootRuntime(
  kind: "html" | "markdown" = "html",
  appOrigin: string | null = APP_ORIGIN,
) {
  document.head.innerHTML =
    kind === "markdown" ? '<meta name="oa-format" content="markdown">' : "";
  createRuntime({
    loadSchemas: () => Promise.resolve(schemas),
    signal: ctl.signal,
    ...(appOrigin !== null ? { appOrigin } : {}),
  });
  await flushMicrotasks();
  await sendShell({
    type: "welcome",
    capabilities: { db: false, viewer: false, storage: false },
    viewer: null,
    theme: "light",
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  parent = { postMessage: vi.fn() };
  Object.defineProperty(window, "parent", {
    value: parent,
    configurable: true,
  });
  ctl = new AbortController();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  for (const n of Array.from(
    document.documentElement.querySelectorAll("[data-oa-inline-edit-overlay]"),
  )) {
    n.remove();
  }
});

afterEach(() => {
  ctl.abort();
  vi.useRealTimers();
  Object.defineProperty(window, "parent", {
    value: realParent,
    configurable: true,
  });
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  for (const n of Array.from(
    document.documentElement.querySelectorAll("[data-oa-inline-edit-overlay]"),
  )) {
    n.remove();
  }
});

describe("safe leaf-text walker (#4143 Slice 2)", () => {
  it("selects strictly safe leaf text elements and skips forbidden tags, non-leaves, and handlers", () => {
    document.body.innerHTML = `
      <main>
        <h1 data-oa-id="hero-title">Q4 Revenue</h1>
        <p>Plain summary text</p>
        <div class="wrapper"><span id="kpi">$1.42M</span></div>
        <div class="non-leaf">Text with <strong>nested</strong> child</div>
        <div class="empty-box">   </div>
        <ul><li>First item</li></ul>
        <table><tr><th>Metric</th><td>1,284</td></tr></table>
        <dl><dt>Term</dt><dd>Definition</dd></dl>
        <blockquote>Quoted note</blockquote>
        <figure><figcaption>Caption text</figcaption></figure>
        <script>window.__untouched = 1;</script>
        <style>.x { color: red; }</style>
        <svg viewBox="0 0 10 10"><text>Chart</text></svg>
        <canvas>Fallback</canvas>
        <button type="button">Export CSV</button>
        <input value="field" />
        <textarea>area</textarea>
        <select><option>Opt 1</option></select>
        <iframe src="about:blank"></iframe>
        <video><p>fallback</p></video>
        <audio><p>fallback</p></audio>
        <a href="https://example.com"><span>Link text</span></a>
        <p onclick="evil()">Clickable paragraph</p>
        <div data-oa-ask="q1"><p>Ask slot text</p></div>
        <div data-oa-readonly=""><p>Readonly text</p></div>
        <p data-oa-editable="false">Locked text</p>
      </main>
    `;

    const leaves = collectEditableLeaves(document.body, { format: "html" });
    const texts = leaves.map((el) => el.textContent?.trim());

    expect(texts).toEqual([
      "Q4 Revenue",
      "Plain summary text",
      "$1.42M",
      "First item",
      "Metric",
      "1,284",
      "Term",
      "Definition",
      "Quoted note",
      "Caption text",
    ]);

    // Verify every forbidden element is rejected by isSafeLeafTextElement.
    for (const sel of [
      "script",
      "style",
      "svg",
      "svg text",
      "canvas",
      "button",
      "input",
      "textarea",
      "select",
      "option",
      "iframe",
      ".non-leaf",
      ".empty-box",
      "a span",
      "p[onclick]",
      "[data-oa-ask] p",
      "[data-oa-readonly] p",
      '[data-oa-editable="false"]',
    ]) {
      const el = document.querySelector(sel);
      expect(el, `missing ${sel}`).not.toBeNull();
      expect(
        isSafeLeafTextElement(el as Element, { format: "html" }),
        `expected ${sel} to be non-editable`,
      ).toBe(false);
    }
  });

  it("uses author data-oa-id when genuine and canonical element_path for runtime-stamped data-oa-id", () => {
    document.body.innerHTML = `
      <article>
        <h1 data-oa-id="author-h1">Author Heading</h1>
        <p>Unmarked paragraph</p>
      </article>
    `;
    // Simulate comments runtime stamping `data-oa-id` onto the unmarked <p>.
    stampBlockIds(document.body);

    const h1 = document.querySelector("h1") as HTMLElement;
    const p = document.querySelector("p") as HTMLElement;
    expect(p.getAttribute("data-oa-id")).toMatch(/^oa-b-/);

    const leaves = collectEditableLeaves(document.body, { format: "html" });
    expect(
      buildInlineEditLocator(h1, "html", leaves, "Author Heading"),
    ).toEqual({
      kind: "oa_id",
      oaId: "author-h1",
    });
    expect(
      buildInlineEditLocator(p, "html", leaves, "Unmarked paragraph"),
    ).toEqual({
      kind: "element_path",
      path: "body > article:nth-of-type(1) > p:nth-of-type(1)",
    });
    expect(computeElementPath(p)).toBe(
      "body > article:nth-of-type(1) > p:nth-of-type(1)",
    );
  });

  it("skips dynamically script-mutated nodes", async () => {
    document.body.innerHTML = `
      <main>
        <h1>Static Title</h1>
        <div id="live-counter">0</div>
      </main>
    `;
    await bootRuntime("html");

    // Simulate page script mutating #live-counter and inserting a dynamic <p>.
    const counter = document.getElementById("live-counter") as HTMLElement;
    counter.textContent = "42";
    const dynamicP = document.createElement("p");
    dynamicP.textContent = "Injected by script";
    document.body.querySelector("main")?.appendChild(dynamicP);
    await flushMicrotasks();

    await sendShell({ type: "inlineEdit.mode", active: true });

    const h1 = document.querySelector("h1") as HTMLElement;
    expect(h1.hasAttribute("contenteditable")).toBe(true);
    expect(counter.hasAttribute("contenteditable")).toBe(false);
    expect(dynamicP.hasAttribute("contenteditable")).toBe(false);
  });
});

describe("iframe inline-edit bridge protocol & paste sanitization (#4143 Slice 2)", () => {
  it("stays completely inert until shell sends inlineEdit.mode active=true", async () => {
    document.body.innerHTML = `<h1>Hello</h1><p>World</p>`;
    await bootRuntime("html");

    expect(document.querySelector("[contenteditable]")).toBeNull();
    expect(document.querySelector("[data-oa-inline-leaf]")).toBeNull();
    expect(inlineMsgs()).toEqual([]);
  });

  it("emits valid Slice 1 patches on edit/flush and cleanly tears down on exit", async () => {
    document.body.innerHTML = `
      <style>.keep { color: blue; }</style>
      <main>
        <h1 data-oa-id="title-1">Q4 Snapshot</h1>
        <p>Original body</p>
        <button type="button">Run</button>
      </main>
      <script>window.__scriptKept = true;</script>
    `;
    await bootRuntime("html");

    await sendShell({ type: "inlineEdit.mode", active: true });

    const stateOn = inlineMsgs().find((m) => m.type === "inlineEdit.state");
    expect(stateOn).toMatchObject({
      oa: 1,
      type: "inlineEdit.state",
      active: true,
      editableCount: 2,
    });

    const h1 = document.querySelector("h1") as HTMLElement;
    const p = document.querySelector("p") as HTMLElement;
    const btn = document.querySelector("button") as HTMLElement;
    expect(h1.hasAttribute("data-oa-inline-leaf")).toBe(true);
    expect(p.hasAttribute("data-oa-inline-leaf")).toBe(true);
    expect(btn.hasAttribute("data-oa-inline-protected")).toBe(true);
    expect(btn.hasAttribute("contenteditable")).toBe(false);

    // Edit heading and request immediate flush (Done flow).
    h1.textContent = "Q4 Final Snapshot";
    h1.dispatchEvent(new Event("input", { bubbles: true }));
    await sendShell({ type: "inlineEdit.flush", requestId: "req-1" });

    const patchMsg = inlineMsgs().find((m) => m.type === "inlineEdit.patch");
    expect(patchMsg).toBeDefined();
    expect(parseArtifactMessage(patchMsg)).not.toBeNull();
    if (patchMsg && patchMsg.type === "inlineEdit.patch") {
      expect(patchMsg.patches).toEqual([
        {
          leafId: expect.any(String),
          locator: { kind: "oa_id", oaId: "title-1" },
          beforeText: "Q4 Snapshot",
          afterText: "Q4 Final Snapshot",
        },
      ]);
      const firstPatch = patchMsg.patches[0];
      expect(firstPatch).toBeDefined();
      if (firstPatch) {
        const { leafId: _leafId, ...wirePatch } = firstPatch;
        expect(InlineEditPatchSchema.safeParse(wirePatch).success).toBe(true);
      }
    }
    const flushedMsg = inlineMsgs().find(
      (m) => m.type === "inlineEdit.flushed",
    );
    expect(flushedMsg).toMatchObject({
      type: "inlineEdit.flushed",
      requestId: "req-1",
    });

    // Exit edit mode -> clean teardown preserving <style>, <script>, and DOM.
    await sendShell({ type: "inlineEdit.mode", active: false });
    expect(document.querySelector("[contenteditable]")).toBeNull();
    expect(document.querySelector("[data-oa-inline-leaf]")).toBeNull();
    expect(document.querySelector("[data-oa-inline-protected]")).toBeNull();
    expect(document.querySelector("style")?.textContent).toBe(
      ".keep { color: blue; }",
    );
    expect(document.querySelector("script")?.textContent).toBe(
      "window.__scriptKept = true;",
    );
    expect(PROTOCOL_INLINE_EDIT).toBeGreaterThanOrEqual(15);
  });

  it("strips HTML markup on paste so pasted markup can never inject DOM nodes", async () => {
    document.body.innerHTML = `<p>Start</p>`;
    await bootRuntime("html");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const p = document.querySelector("p") as HTMLElement;
    p.focus();
    const pasteEvent = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        getData: (type: string) =>
          type === "text/plain"
            ? " safe text <img src=x onerror=alert(1)>"
            : "<b>bold</b><script>alert(1)</script>",
      },
    });
    p.dispatchEvent(pasteEvent);
    expect(pasteEvent.defaultPrevented).toBe(true);
    // Zero child elements injected into <p>.
    expect(p.children.length).toBe(0);
    expect(p.querySelector("img")).toBeNull();
    expect(p.querySelector("script")).toBeNull();
    expect(p.textContent).toContain("safe text <img src=x onerror=alert(1)>");
  });

  it("edits Markdown blocks with markdown_block locators while protecting frontmatter and code fences", async () => {
    document.body.innerHTML = `
      <article class="oa-doc">
        <p data-oa-editable="false">title: Locked Frontmatter</p>
        <h1 data-oa-md-line="5" data-oa-md-kind="heading">Release Notes</h1>
        <p data-oa-md-line="7" data-oa-md-kind="paragraph">Initial summary</p>
        <div class="oa-codeblock" data-lang="ts" data-oa-editable="false"><pre><code>const x = 1;</code></pre></div>
      </article>
    `;
    await bootRuntime("markdown");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const fm = document.querySelector(
      '[data-oa-editable="false"]',
    ) as HTMLElement;
    const h1 = document.querySelector("h1") as HTMLElement;
    const p = document.querySelector('p[data-oa-md-line="7"]') as HTMLElement;
    const code = document.querySelector(".oa-codeblock code") as HTMLElement;

    expect(fm.hasAttribute("contenteditable")).toBe(false);
    expect(code.hasAttribute("contenteditable")).toBe(false);
    expect(h1.hasAttribute("contenteditable")).toBe(true);
    expect(p.hasAttribute("contenteditable")).toBe(true);

    p.textContent = "Updated summary";
    p.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    const patchMsg = inlineMsgs().find((m) => m.type === "inlineEdit.patch");
    expect(patchMsg).toBeDefined();
    if (patchMsg && patchMsg.type === "inlineEdit.patch") {
      expect(patchMsg.patches).toEqual([
        {
          leafId: expect.any(String),
          locator: { kind: "markdown_block", line: 7, blockKind: "paragraph" },
          beforeText: "Initial summary",
          afterText: "Updated summary",
        },
      ]);
    }
  });

  it("ignores inlineEdit commands from untrusted event.origin even when source === window.parent", async () => {
    document.body.innerHTML = `<h1>Protected Title</h1>`;
    await bootRuntime("html", APP_ORIGIN);

    // Untrusted embedding parent origin (e.g. EMBED_ORIGINS partner), empty origin, and opaque null.
    for (const badOrigin of [
      "https://evil-embedder.example.com",
      "",
      "null",
      "http://app.example.com",
    ]) {
      await sendShell({ type: "inlineEdit.mode", active: true }, badOrigin);
      await sendShell(
        { type: "inlineEdit.flush", requestId: "forged-flush" },
        badOrigin,
      );
    }

    expect(document.querySelector("[contenteditable]")).toBeNull();
    expect(document.querySelector("[data-oa-inline-leaf]")).toBeNull();
    expect(inlineMsgs()).toEqual([]);

    // Trusted app origin activates edit mode cleanly.
    await sendShell({ type: "inlineEdit.mode", active: true }, APP_ORIGIN);
    expect(document.querySelector("h1")?.hasAttribute("contenteditable")).toBe(
      true,
    );
    expect(
      inlineMsgs().some(
        (m) => m.type === "inlineEdit.state" && m.active === true,
      ),
    ).toBe(true);
  });

  it("fails closed when no trusted appOrigin is configured", async () => {
    document.body.innerHTML = `<h1>No Origin</h1>`;
    await bootRuntime("html", null);

    await sendShell({ type: "inlineEdit.mode", active: true }, APP_ORIGIN);
    await sendShell({ type: "inlineEdit.mode", active: true }, "");
    expect(document.querySelector("[contenteditable]")).toBeNull();
    expect(inlineMsgs()).toEqual([]);
  });

  it("assigns distinct leafIds to distinct Markdown table cells on the same row", async () => {
    document.body.innerHTML = `
      <article class="oa-doc">
        <table>
          <tbody>
            <tr>
              <td data-oa-md-line="5" data-oa-md-kind="table_cell">Red</td>
              <td data-oa-md-line="5" data-oa-md-kind="table_cell">Blue</td>
            </tr>
          </tbody>
        </table>
      </article>
    `;
    await bootRuntime("markdown");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const cells = Array.from(document.querySelectorAll("td"));
    expect(cells).toHaveLength(2);
    const redCell = cells[0] as HTMLElement;
    const blueCell = cells[1] as HTMLElement;

    redCell.textContent = "Pink";
    redCell.dispatchEvent(new Event("input", { bubbles: true }));
    blueCell.textContent = "Navy";
    blueCell.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    const patchMsg = inlineMsgs().find((m) => m.type === "inlineEdit.patch");
    expect(patchMsg).toBeDefined();
    expect(parseArtifactMessage(patchMsg)).not.toBeNull();
    if (patchMsg && patchMsg.type === "inlineEdit.patch") {
      expect(patchMsg.patches).toHaveLength(2);
      expect(patchMsg.patches[0]?.beforeText).toBe("Red");
      expect(patchMsg.patches[0]?.afterText).toBe("Pink");
      expect(patchMsg.patches[1]?.beforeText).toBe("Blue");
      expect(patchMsg.patches[1]?.afterText).toBe("Navy");
      expect(patchMsg.patches[0]?.leafId).toBeTruthy();
      expect(patchMsg.patches[1]?.leafId).toBeTruthy();
      expect(patchMsg.patches[0]?.leafId).not.toBe(patchMsg.patches[1]?.leafId);
    }
  });

  it("rejects oversized (>32,768 chars) edits with inlineEdit.error without clearing dirty state or advancing lastSentText", async () => {
    document.body.innerHTML = `<p data-oa-id="body-p">Original</p>`;
    await bootRuntime("html");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const p = document.querySelector("p") as HTMLElement;
    p.textContent = "x".repeat(32_769);
    p.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    // Must NOT emit an oversized inlineEdit.patch that would be silently dropped.
    expect(inlineMsgs().filter((m) => m.type === "inlineEdit.patch")).toEqual(
      [],
    );
    const errMsg = inlineMsgs().find((m) => m.type === "inlineEdit.error");
    expect(errMsg).toBeDefined();
    expect(parseArtifactMessage(errMsg)).not.toBeNull();
    expect(errMsg).toMatchObject({
      oa: 1,
      type: "inlineEdit.error",
      code: "text_too_long",
      leafId: expect.any(String),
    });

    // Flushing while still oversized keeps dirty state and reports hasError: true.
    await sendShell({ type: "inlineEdit.flush", requestId: "fl-over" });
    const flushedOver = inlineMsgs().find(
      (m) => m.type === "inlineEdit.flushed" && m.requestId === "fl-over",
    );
    expect(flushedOver).toMatchObject({
      type: "inlineEdit.flushed",
      requestId: "fl-over",
      hasError: true,
    });

    // Shortening back within the limit emits a valid patch anchored to "Original".
    p.textContent = "Shortened replacement";
    p.dispatchEvent(new Event("input", { bubbles: true }));
    await sendShell({ type: "inlineEdit.flush", requestId: "fl-ok" });

    const patchMsg = inlineMsgs().find((m) => m.type === "inlineEdit.patch");
    expect(patchMsg).toBeDefined();
    if (patchMsg && patchMsg.type === "inlineEdit.patch") {
      expect(patchMsg.patches).toEqual([
        {
          leafId: expect.any(String),
          locator: { kind: "oa_id", oaId: "body-p" },
          beforeText: "Original",
          afterText: "Shortened replacement",
        },
      ]);
    }
    const flushedOk = inlineMsgs().find(
      (m) => m.type === "inlineEdit.flushed" && m.requestId === "fl-ok",
    );
    expect(flushedOk).toEqual({
      oa: 1,
      type: "inlineEdit.flushed",
      requestId: "fl-ok",
    });
  });

  it("supports editing a Markdown leaf to empty text and back to non-empty text cleanly (Hello -> '' -> Replacement)", async () => {
    document.body.innerHTML = `
      <article class="oa-doc">
        <p data-oa-md-line="3" data-oa-md-kind="paragraph">Hello</p>
      </article>
    `;
    await bootRuntime("markdown");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const p = document.querySelector("p") as HTMLElement;

    // Step 1: Hello -> ""
    p.textContent = "";
    p.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    // Step 2: "" -> "Replacement"
    p.textContent = "Replacement";
    p.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    const patchMsgs = inlineMsgs().filter(
      (m): m is Extract<ArtifactToShell, { type: "inlineEdit.patch" }> =>
        m.type === "inlineEdit.patch",
    );
    expect(patchMsgs).toHaveLength(2);
    expect(patchMsgs[0]?.patches).toEqual([
      {
        leafId: expect.any(String),
        locator: { kind: "markdown_block", line: 3, blockKind: "paragraph" },
        beforeText: "Hello",
        afterText: "",
      },
    ]);
    expect(patchMsgs[1]?.patches).toEqual([
      {
        leafId: patchMsgs[0]?.patches[0]?.leafId,
        locator: { kind: "markdown_block", line: 3, blockKind: "paragraph" },
        beforeText: "",
        afterText: "Replacement",
      },
    ]);
  });

  it("emits immediate zero-debounce inlineEdit.dirty on the very first input keystroke before the 180ms patch timer", async () => {
    document.body.innerHTML = `<p data-oa-id="body-p">Initial</p>`;
    await bootRuntime("html");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const p = document.querySelector("p") as HTMLElement;
    p.textContent = "Initial!";
    p.dispatchEvent(new Event("input", { bubbles: true }));
    await flushMicrotasks();

    // Zero timer advancement: dirty signal is emitted immediately while patch is still debounced.
    const dirtyMsgs = inlineMsgs().filter((m) => m.type === "inlineEdit.dirty");
    expect(dirtyMsgs).toHaveLength(1);
    expect(dirtyMsgs[0]).toMatchObject({
      oa: 1,
      type: "inlineEdit.dirty",
      dirty: true,
    });
    expect(inlineMsgs().filter((m) => m.type === "inlineEdit.patch")).toEqual(
      [],
    );

    // After 180ms, patch arrives with a non-optional leafId.
    vi.advanceTimersByTime(180);
    await flushMicrotasks();
    const patchMsgs = inlineMsgs().filter((m) => m.type === "inlineEdit.patch");
    expect(patchMsgs).toHaveLength(1);
    if (patchMsgs[0]?.type === "inlineEdit.patch") {
      expect(patchMsgs[0].patches[0]?.leafId).toBeTruthy();
    }
  });

  it("emits per-leaf inlineEdit.error and inlineEdit.errorCleared when an oversized leaf reverts without blocking other leaves", async () => {
    document.body.innerHTML = `
      <p data-oa-id="leaf-a">Alpha</p>
      <p data-oa-id="leaf-b">Beta</p>
    `;
    await bootRuntime("html");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const a = document.querySelector('[data-oa-id="leaf-a"]') as HTMLElement;
    const b = document.querySelector('[data-oa-id="leaf-b"]') as HTMLElement;

    a.textContent = "x".repeat(32_769);
    a.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(200);
    await flushMicrotasks();

    const errA = inlineMsgs().find((m) => m.type === "inlineEdit.error");
    expect(errA?.type).toBe("inlineEdit.error");
    const leafAId =
      errA && errA.type === "inlineEdit.error" ? errA.leafId : undefined;
    expect(leafAId).toBeTruthy();

    // Edit Leaf B while Leaf A is still oversized -> Leaf B emits its patch with a distinct leafId.
    b.textContent = "Beta updated";
    b.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(200);
    await flushMicrotasks();

    const patchB = inlineMsgs().find((m) => m.type === "inlineEdit.patch");
    expect(patchB?.type).toBe("inlineEdit.patch");
    if (patchB?.type === "inlineEdit.patch") {
      expect(patchB.patches[0]?.leafId).toBeTruthy();
      expect(patchB.patches[0]?.leafId).not.toBe(leafAId);
    }

    // Reverting Leaf A back to its original text clears its per-leaf error cleanly.
    a.textContent = "Alpha";
    a.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(200);
    await flushMicrotasks();

    const cleared = inlineMsgs().find(
      (m) => m.type === "inlineEdit.errorCleared",
    );
    expect(cleared).toMatchObject({
      oa: 1,
      type: "inlineEdit.errorCleared",
      leafId: leafAId,
    });
  });

  it("refills two empty Markdown table cells on the same row in one batch with sequential occurrences (Codex v3 #5)", async () => {
    document.body.innerHTML = `
      <article class="oa-doc">
        <table>
          <tbody>
            <tr>
              <td data-oa-md-line="3" data-oa-md-kind="table_cell">Red</td>
              <td data-oa-md-line="3" data-oa-md-kind="table_cell">Blue</td>
            </tr>
            <tr>
              <td data-oa-md-line="4" data-oa-md-kind="table_cell">One</td>
              <td data-oa-md-line="4" data-oa-md-kind="table_cell">Two</td>
              <td data-oa-md-line="4" data-oa-md-kind="table_cell">Three</td>
            </tr>
          </tbody>
        </table>
      </article>
    `;
    await bootRuntime("markdown");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const row3Cells = Array.from(
      document.querySelectorAll('td[data-oa-md-line="3"]'),
    ) as HTMLElement[];
    const [r3c0, r3c1] = row3Cells as [HTMLElement, HTMLElement];

    // Step 1: Empty both cells on line 3 in one batch.
    r3c0.textContent = "";
    r3c0.dispatchEvent(new Event("input", { bubbles: true }));
    r3c1.textContent = "";
    r3c1.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    // Step 2: Refill BOTH empty cells on line 3 in ONE batch ("" -> "Alpha", "" -> "Beta").
    r3c0.textContent = "Alpha";
    r3c0.dispatchEvent(new Event("input", { bubbles: true }));
    r3c1.textContent = "Beta";
    r3c1.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    const patchMsgs = inlineMsgs().filter(
      (m): m is Extract<ArtifactToShell, { type: "inlineEdit.patch" }> =>
        m.type === "inlineEdit.patch",
    );
    expect(patchMsgs).toHaveLength(2);
    expect(patchMsgs[1]?.patches).toEqual([
      {
        leafId: expect.any(String),
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 0,
        },
        beforeText: "",
        afterText: "Alpha",
      },
      {
        leafId: expect.any(String),
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
        },
        beforeText: "",
        afterText: "Beta",
      },
    ]);
    expect(patchMsgs[1]?.patches[0]?.leafId).not.toBe(
      patchMsgs[1]?.patches[1]?.leafId,
    );

    // Step 3: On a 3-cell row emptied to | | | |, refilling cell 0 and cell 2
    // in one batch emits occurrence: 0 (of 3) then occurrence: 1 (of 2 remaining).
    const row4Cells = Array.from(
      document.querySelectorAll('td[data-oa-md-line="4"]'),
    ) as HTMLElement[];
    const [r4c0, r4c1, r4c2] = row4Cells as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    for (const c of [r4c0, r4c1, r4c2]) {
      c.textContent = "";
      c.dispatchEvent(new Event("input", { bubbles: true }));
    }
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    r4c0.textContent = "First";
    r4c0.dispatchEvent(new Event("input", { bubbles: true }));
    r4c2.textContent = "Third";
    r4c2.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();

    const allPatchMsgs = inlineMsgs().filter(
      (m): m is Extract<ArtifactToShell, { type: "inlineEdit.patch" }> =>
        m.type === "inlineEdit.patch",
    );
    expect(allPatchMsgs.at(-1)?.patches).toEqual([
      {
        leafId: expect.any(String),
        locator: {
          kind: "markdown_block",
          line: 4,
          blockKind: "table_cell",
          occurrence: 0,
        },
        beforeText: "",
        afterText: "First",
      },
      {
        leafId: expect.any(String),
        locator: {
          kind: "markdown_block",
          line: 4,
          blockKind: "table_cell",
          occurrence: 1,
        },
        beforeText: "",
        afterText: "Third",
      },
    ]);
  });

  it("emits inlineEdit.focus on leaf focus/blur, applies remotePatch cleanly without clobbering active typing, and renders remoteFocus cues (#4143 slice 3)", async () => {
    document.body.innerHTML = `
      <main>
        <h1 data-oa-id="h1">Original Heading</h1>
        <p data-oa-id="p1">Original Paragraph</p>
      </main>
    `;
    await bootRuntime("html");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const h1 = document.querySelector("h1") as HTMLElement;
    const p = document.querySelector("p") as HTMLElement;

    // 1. Focus & blur emit lightweight inlineEdit.focus messages.
    h1.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushMicrotasks();
    const focusOn = inlineMsgs().find(
      (m): m is Extract<ArtifactToShell, { type: "inlineEdit.focus" }> =>
        m.type === "inlineEdit.focus" && m.leafId !== null,
    );
    expect(focusOn).toMatchObject({
      type: "inlineEdit.focus",
      leafId: "oa_id:h1:0",
      locator: { kind: "oa_id", oaId: "h1" },
    });

    h1.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
    await flushMicrotasks();
    const focusOff = inlineMsgs()
      .filter(
        (m): m is Extract<ArtifactToShell, { type: "inlineEdit.focus" }> =>
          m.type === "inlineEdit.focus",
      )
      .at(-1);
    expect(focusOff).toMatchObject({
      type: "inlineEdit.focus",
      leafId: null,
    });

    // 2. Remote patch on unfocused leaf updates text & lastSentText cleanly without emitting a local patch.
    const patchCountBefore = inlineMsgs().filter(
      (m) => m.type === "inlineEdit.patch",
    ).length;
    await sendShell({
      type: "inlineEdit.remotePatch",
      leafId: "leaf-1",
      locator: { kind: "oa_id", oaId: "p1" },
      afterText: "Remote Updated Paragraph",
      editorKey: "ed-alex",
    });
    expect(p.textContent).toBe("Remote Updated Paragraph");
    vi.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(
      inlineMsgs().filter((m) => m.type === "inlineEdit.patch").length,
    ).toBe(patchCountBefore);

    // Subsequent local edit on p uses "Remote Updated Paragraph" as beforeText!
    p.textContent = "Remote Updated Paragraph + Local";
    p.dispatchEvent(new Event("input", { bubbles: true }));
    await sendShell({
      type: "inlineEdit.flush",
      requestId: "req-after-remote",
    });
    const afterRemotePatch = inlineMsgs()
      .filter(
        (m): m is Extract<ArtifactToShell, { type: "inlineEdit.patch" }> =>
          m.type === "inlineEdit.patch",
      )
      .at(-1);
    expect(afterRemotePatch?.patches[0]).toMatchObject({
      beforeText: "Remote Updated Paragraph",
      afterText: "Remote Updated Paragraph + Local",
    });

    // 3. Remote patch does NOT clobber actively-focused local typing while dirty.
    h1.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    h1.textContent = "Typing locally...";
    h1.dispatchEvent(new Event("input", { bubbles: true }));
    await sendShell({
      type: "inlineEdit.remotePatch",
      leafId: "leaf-0",
      locator: { kind: "oa_id", oaId: "h1" },
      afterText: "Remote Clobber Attempt",
      editorKey: "ed-alex",
    });
    expect(h1.textContent).toBe("Typing locally...");

    // 4. Remote focus renders collaborator outline attribute & Shadow DOM name pill, and clears on deactivate.
    await sendShell({
      type: "inlineEdit.remoteFocus",
      editors: [
        {
          editorKey: "ed-alex",
          displayName: "Alex Rivera",
          color: "#0d9488",
          leafId: "leaf-1",
          locator: { kind: "oa_id", oaId: "p1" },
        },
      ],
    });
    expect(p.getAttribute("data-oa-inline-remote-focus")).toBe("ed-alex");
    const overlay = document.querySelector("[data-oa-inline-edit-overlay]");
    const tag = overlay?.shadowRoot?.querySelector(".remote-tag");
    expect(tag?.textContent).toBe("Alex Rivera · editing");

    // Clearing remote focus removes both attribute and pill.
    await sendShell({ type: "inlineEdit.remoteFocus", editors: [] });
    expect(p.hasAttribute("data-oa-inline-remote-focus")).toBe(false);
    expect(overlay?.shadowRoot?.querySelector(".remote-tag")).toBeNull();

    // Untrusted origin remotePatch/remoteFocus are ignored.
    await sendShell(
      {
        type: "inlineEdit.remotePatch",
        leafId: "leaf-1",
        locator: { kind: "oa_id", oaId: "p1" },
        afterText: "Evil Untrusted",
      },
      "https://evil.example.com",
    );
    expect(p.textContent).toBe("Remote Updated Paragraph + Local");
  });

  it("assigns deterministic canonical leafIds across re-activations and matches remote edits/focus by canonical locator even when leafId is mismatched (Codex v1 #2)", async () => {
    document.body.innerHTML = `
      <main>
        <h1 data-oa-id="h1">Heading One</h1>
        <p data-oa-id="p1">Paragraph One</p>
      </main>
    `;
    await bootRuntime("html");

    // Activate -> deactivate -> re-activate (simulating different activation history).
    await sendShell({ type: "inlineEdit.mode", active: true });
    const h1 = document.querySelector("h1") as HTMLElement;
    const p1 = document.querySelector("p") as HTMLElement;
    h1.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushMicrotasks();
    const firstLeafId = inlineMsgs()
      .filter(
        (m): m is Extract<ArtifactToShell, { type: "inlineEdit.focus" }> =>
          m.type === "inlineEdit.focus" && m.leafId !== null,
      )
      .at(-1)?.leafId;
    expect(firstLeafId).toBe("oa_id:h1:0");

    await sendShell({ type: "inlineEdit.mode", active: false });
    await sendShell({ type: "inlineEdit.mode", active: true });
    h1.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushMicrotasks();
    const secondLeafId = inlineMsgs()
      .filter(
        (m): m is Extract<ArtifactToShell, { type: "inlineEdit.focus" }> =>
          m.type === "inlineEdit.focus" && m.leafId !== null,
      )
      .at(-1)?.leafId;
    expect(secondLeafId).toBe(firstLeafId);

    // Send a remote patch whose leafId collides with h1 ("oa_id:h1:0") while
    // its locator targets p1 -> MUST update p1 and leave h1 untouched!
    await sendShell({
      type: "inlineEdit.remotePatch",
      leafId: "oa_id:h1:0",
      locator: { kind: "oa_id", oaId: "p1" },
      afterText: "Updated Via Locator",
      editorKey: "ed-peer",
    });
    expect(p1.textContent).toBe("Updated Via Locator");
    expect(h1.textContent).toBe("Heading One");

    // Send remote focus whose leafId collides with h1 while its locator targets p1 ->
    // MUST highlight p1 and NOT h1!
    await sendShell({
      type: "inlineEdit.remoteFocus",
      editors: [
        {
          editorKey: "ed-peer",
          displayName: "Peer Editor",
          color: "#0d9488",
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "p1" },
        },
      ],
    });
    expect(p1.getAttribute("data-oa-inline-remote-focus")).toBe("ed-peer");
    expect(h1.hasAttribute("data-oa-inline-remote-focus")).toBe(false);

    // Unknown locator with a colliding leafId MUST NOT fall back to mutating h1!
    await sendShell({
      type: "inlineEdit.remotePatch",
      leafId: "oa_id:h1:0",
      locator: { kind: "oa_id", oaId: "does-not-exist" },
      afterText: "Should Not Clobber H1",
      editorKey: "ed-peer",
    });
    expect(h1.textContent).toBe("Heading One");
  });

  it("matches Markdown table_cell remote refills by stable row/column leafId even when occurrence changes (Codex v2 #2)", async () => {
    document.body.innerHTML = `
      <article class="oa-doc">
        <table>
          <tbody>
            <tr>
              <td data-oa-md-line="5" data-oa-md-kind="table_cell">Alpha</td>
              <td data-oa-md-line="5" data-oa-md-kind="table_cell">Alpha</td>
            </tr>
          </tbody>
        </table>
      </article>
    `;
    await bootRuntime("markdown");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const cells = Array.from(
      document.querySelectorAll('td[data-oa-md-line="5"]'),
    ) as HTMLElement[];
    const [col0, col1] = cells as [HTMLElement, HTMLElement];

    // Focus col 0 and col 1 to verify stable occurrence-independent column leafIds.
    col0.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushMicrotasks();
    col1.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushMicrotasks();
    col1.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
    await flushMicrotasks();

    const focusLeafIds = inlineMsgs()
      .filter(
        (m): m is Extract<ArtifactToShell, { type: "inlineEdit.focus" }> =>
          m.type === "inlineEdit.focus" && m.leafId !== null,
      )
      .map((m) => m.leafId);
    expect(focusLeafIds).toEqual([
      "markdown_block:5:table_cell:c0",
      "markdown_block:5:table_cell:c1",
    ]);

    // Peer empties col 1 ("Alpha" -> "", occurrence: 1) then refills it
    // ("" -> "Gamma", occurrence omitted -> 0, which matches col 0's locatorKey!).
    // Runtime MUST update col 1 via its stable row/column leafId and leave col 0 untouched!
    await sendShell({
      type: "inlineEdit.remotePatch",
      leafId: "markdown_block:5:table_cell:c1",
      locator: {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
        occurrence: 1,
      },
      afterText: "",
      editorKey: "ed-peer",
    });
    expect(col0.textContent).toBe("Alpha");
    expect(col1.textContent).toBe("");

    await sendShell({
      type: "inlineEdit.remotePatch",
      leafId: "markdown_block:5:table_cell:c1",
      locator: {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
      },
      afterText: "Gamma",
      editorKey: "ed-peer",
    });
    expect(col0.textContent).toBe("Alpha");
    expect(col1.textContent).toBe("Gamma");

    // A non-existent column leafId on the same row MUST NOT fall back to mutating col 0!
    await sendShell({
      type: "inlineEdit.remotePatch",
      leafId: "markdown_block:5:table_cell:c9",
      locator: {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
      },
      afterText: "Should Not Clobber Col 0",
      editorKey: "ed-peer",
    });
    expect(col0.textContent).toBe("Alpha");
    expect(col1.textContent).toBe("Gamma");
  });

  it("injects mobile/coarse-pointer >=16px guard for sub-16px contenteditable leaves without shrinking headings", async () => {
    const replacedCss: string[] = [];
    const origReplaceSync =
      typeof CSSStyleSheet !== "undefined"
        ? CSSStyleSheet.prototype.replaceSync
        : undefined;
    const replaceSpy = origReplaceSync
      ? vi
          .spyOn(CSSStyleSheet.prototype, "replaceSync")
          .mockImplementation(function (this: CSSStyleSheet, text: string) {
            replacedCss.push(text);
            return origReplaceSync.call(this, text);
          })
      : null;

    try {
      document.body.innerHTML = `
        <style>
          body { font-size: 14px; }
          h1 { font-size: 28px; }
          p.body-copy { font-size: 14px; }
          p.base-copy { font-size: 16px; }
        </style>
        <main>
          <h1>Executive Summary</h1>
          <p class="body-copy">Compact paragraph that would auto-zoom on iOS Safari.</p>
          <p class="base-copy">Already 16px paragraph.</p>
          <span style="font-size: 12px">Tiny badge label</span>
        </main>
      `;
      await bootRuntime("html");
      await sendShell({ type: "inlineEdit.mode", active: true });

      const h1 = document.querySelector("h1") as HTMLElement;
      const smallP = document.querySelector("p.body-copy") as HTMLElement;
      const baseP = document.querySelector("p.base-copy") as HTMLElement;
      const tinySpan = document.querySelector("span") as HTMLElement;

      const fallbackCss =
        document.querySelector("style[data-oa-inline-edit-style]")
          ?.textContent ?? "";
      const injectedCss = [...replacedCss, fallbackCss].join("\n");

      expect(injectedCss).toContain(
        "@media (pointer: coarse), (hover: none), (max-width: 767px)",
      );
      expect(injectedCss).toMatch(
        /\[data-oa-inline-leaf\]\[data-oa-inline-min-font\]\[contenteditable\]:not\(\[contenteditable="false"\]\)\s*\{\s*font-size:\s*max\(16px,\s*1em\)\s*!important/,
      );

      const guardSelector =
        '[data-oa-inline-leaf][data-oa-inline-min-font][contenteditable]:not([contenteditable="false"])';
      expect(smallP.matches(guardSelector)).toBe(true);
      expect(tinySpan.matches(guardSelector)).toBe(true);
      // Larger headings and >=16px paragraphs must NOT be forced/shrunk.
      expect(h1.matches(guardSelector)).toBe(false);
      expect(h1.hasAttribute("data-oa-inline-min-font")).toBe(false);
      expect(baseP.matches(guardSelector)).toBe(false);
      expect(baseP.hasAttribute("data-oa-inline-min-font")).toBe(false);

      // Dynamic font-size changes on resize re-sync the guard attribute cleanly.
      baseP.style.fontSize = "13px";
      window.dispatchEvent(new Event("resize"));
      expect(baseP.matches(guardSelector)).toBe(true);
      baseP.style.fontSize = "20px";
      window.dispatchEvent(new Event("resize"));
      expect(baseP.matches(guardSelector)).toBe(false);

      // Exiting inline-edit mode removes both the guard attribute and injected stylesheet.
      await sendShell({ type: "inlineEdit.mode", active: false });
      expect(document.querySelector("[data-oa-inline-min-font]")).toBeNull();
      expect(
        document.querySelector("style[data-oa-inline-edit-style]"),
      ).toBeNull();
      const remainingInlineEditRules = Array.from(
        document.adoptedStyleSheets ?? [],
      ).some((sheet) =>
        Array.from(sheet.cssRules ?? []).some((r) =>
          r.cssText.includes("data-oa-inline-leaf"),
        ),
      );
      expect(remainingInlineEditRules).toBe(false);
    } finally {
      replaceSpy?.mockRestore();
    }
  });

  it("measures computed fontSize after setting contenteditable so edit-mode-only 12px is floored and edit-mode-only 28px headings are never shrunk", async () => {
    const origInnerWidth = window.innerWidth;
    const matchMediaSpy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      configurable: true,
    });

    try {
      document.body.innerHTML = `
        <style>
          p.edit-small { font-size: 18px; }
          p.edit-small[contenteditable="true"],
          p.edit-small[contenteditable="plaintext-only"] { font-size: 12px; }
          h1.edit-heading { font-size: 14px; }
          h1.edit-heading[contenteditable="true"],
          h1.edit-heading[contenteditable="plaintext-only"] { font-size: 28px; }
        </style>
        <main>
          <h1 class="edit-heading">Edit Mode Heading</h1>
          <p class="edit-small">Shrinks to 12px only while editable.</p>
        </main>
      `;
      await bootRuntime("html");
      await sendShell({ type: "inlineEdit.mode", active: true });

      const h1 = document.querySelector("h1.edit-heading") as HTMLElement;
      const smallP = document.querySelector("p.edit-small") as HTMLElement;

      // Edit-mode-only 12px leaf MUST be caught after contenteditable is set and floored to 16px!
      expect(smallP.hasAttribute("data-oa-inline-min-font")).toBe(true);
      expect(smallP.style.getPropertyValue("font-size")).toBe("16px");
      expect(smallP.style.getPropertyPriority("font-size")).toBe("important");
      expect(window.getComputedStyle(smallP).fontSize).toBe("16px");

      // Edit-mode-only 28px heading (even though 14px before edit mode) MUST NOT be guarded or shrunk!
      expect(h1.hasAttribute("data-oa-inline-min-font")).toBe(false);
      expect(h1.style.getPropertyValue("font-size")).toBe("");
      expect(window.getComputedStyle(h1).fontSize).toBe("28px");

      // Exiting edit mode cleanly restores inline styles and removes the style attribute if absent before.
      await sendShell({ type: "inlineEdit.mode", active: false });
      expect(smallP.hasAttribute("data-oa-inline-min-font")).toBe(false);
      expect(smallP.style.getPropertyValue("font-size")).toBe("");
      expect(smallP.hasAttribute("style")).toBe(false);
      expect(window.getComputedStyle(smallP).fontSize).toBe("18px");
      expect(window.getComputedStyle(h1).fontSize).toBe("14px");
    } finally {
      matchMediaSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", {
        value: origInnerWidth,
        configurable: true,
      });
    }
  });

  it("beats inline font-size:13px!important on coarse/mobile viewports without touching desktop or >=16px elements, re-evaluates on resize, and restores on exit", async () => {
    const origInnerWidth = window.innerWidth;
    let mobileOrCoarse = false;
    const matchMediaSpy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query: string) => ({
        matches: mobileOrCoarse,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    const setViewport = (width: number, coarseOrMobile: boolean) => {
      mobileOrCoarse = coarseOrMobile;
      Object.defineProperty(window, "innerWidth", {
        value: width,
        configurable: true,
      });
    };

    try {
      setViewport(1280, false);
      document.body.innerHTML = `
        <style>
          p#css-small { font-size: 13px; }
        </style>
        <main>
          <span id="inline-important" style="font-size: 13px !important">Tiny inline important</span>
          <span id="inline-large" style="font-size: 22px !important">Large inline important</span>
          <p id="css-small" style="color: rgb(10, 20, 30)">Small styled paragraph</p>
        </main>
      `;
      await bootRuntime("html");
      await sendShell({ type: "inlineEdit.mode", active: true });

      const inlineImportant = document.getElementById(
        "inline-important",
      ) as HTMLElement;
      const inlineLarge = document.getElementById(
        "inline-large",
      ) as HTMLElement;
      const cssSmall = document.getElementById("css-small") as HTMLElement;

      // Desktop (1280px, fine pointer): inline styles MUST stay untouched!
      expect(inlineImportant.style.getPropertyValue("font-size")).toBe("13px");
      expect(inlineImportant.style.getPropertyPriority("font-size")).toBe(
        "important",
      );
      expect(window.getComputedStyle(inlineImportant).fontSize).toBe("13px");
      expect(cssSmall.style.getPropertyValue("font-size")).toBe("");
      expect(inlineLarge.style.getPropertyValue("font-size")).toBe("22px");
      expect(inlineLarge.style.getPropertyPriority("font-size")).toBe(
        "important",
      );
      expect(inlineLarge.hasAttribute("data-oa-inline-min-font")).toBe(false);

      // Resize to mobile (390px): inline 16px !important beats inline 13px !important without shrinking 22px!
      setViewport(390, true);
      window.dispatchEvent(new Event("resize"));
      expect(inlineImportant.style.getPropertyValue("font-size")).toBe("16px");
      expect(inlineImportant.style.getPropertyPriority("font-size")).toBe(
        "important",
      );
      expect(window.getComputedStyle(inlineImportant).fontSize).toBe("16px");
      expect(cssSmall.style.getPropertyValue("font-size")).toBe("16px");
      expect(cssSmall.style.getPropertyPriority("font-size")).toBe("important");
      expect(cssSmall.style.color).toBe("rgb(10, 20, 30)");
      expect(inlineLarge.style.getPropertyValue("font-size")).toBe("22px");
      expect(inlineLarge.style.getPropertyPriority("font-size")).toBe(
        "important",
      );
      expect(window.getComputedStyle(inlineLarge).fontSize).toBe("22px");

      // Resize back to desktop (1280px): prior inline value & priority are cleanly restored!
      setViewport(1280, false);
      window.dispatchEvent(new Event("resize"));
      expect(inlineImportant.style.getPropertyValue("font-size")).toBe("13px");
      expect(inlineImportant.style.getPropertyPriority("font-size")).toBe(
        "important",
      );
      expect(window.getComputedStyle(inlineImportant).fontSize).toBe("13px");
      expect(cssSmall.style.getPropertyValue("font-size")).toBe("");
      expect(cssSmall.style.color).toBe("rgb(10, 20, 30)");

      // Coarse pointer at tablet width (1024px): also applies the 16px !important floor.
      setViewport(1024, true);
      window.dispatchEvent(new Event("resize"));
      expect(inlineImportant.style.getPropertyValue("font-size")).toBe("16px");
      expect(inlineImportant.style.getPropertyPriority("font-size")).toBe(
        "important",
      );
      expect(window.getComputedStyle(inlineImportant).fontSize).toBe("16px");

      // Exit inline-edit mode while guarded -> restores original inline font-size value & priority!
      await sendShell({ type: "inlineEdit.mode", active: false });
      expect(inlineImportant.style.getPropertyValue("font-size")).toBe("13px");
      expect(inlineImportant.style.getPropertyPriority("font-size")).toBe(
        "important",
      );
      expect(window.getComputedStyle(inlineImportant).fontSize).toBe("13px");
      expect(cssSmall.style.getPropertyValue("font-size")).toBe("");
      expect(cssSmall.style.color).toBe("rgb(10, 20, 30)");
      expect(inlineLarge.style.getPropertyValue("font-size")).toBe("22px");
      expect(inlineLarge.style.getPropertyPriority("font-size")).toBe(
        "important",
      );
      expect(document.querySelector("[data-oa-inline-min-font]")).toBeNull();
    } finally {
      matchMediaSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", {
        value: origInnerWidth,
        configurable: true,
      });
    }
  });

  it("scopes editable leaves strictly to the active .os-page, blocks slide HUD/widgets, and isolates navigation keys while editing (#5250 Phase 1)", async () => {
    document.body.innerHTML = `
      <div id="os-frame" class="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0">
          <section data-slide-id="s1">
            <h1>Slide One Title</h1>
            <p>Slide one body copy.</p>
            <svg viewBox="0 0 10 10"><text>Icon</text></svg>
            <button type="button">Slide Action</button>
            <div id="os-hud"><span>HUD Label</span></div>
          </section>
        </div>
        <div class="os-page" data-idx="1" hidden>
          <section data-slide-id="s2">
            <h1>Slide Two Title</h1>
            <p>Slide two body copy.</p>
          </section>
        </div>
      </div>
      <div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">2</span></div>
    `;
    await bootRuntime("html");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const s1Title = document.querySelector(
      '.os-page[data-idx="0"] h1',
    ) as HTMLElement;
    const s1Body = document.querySelector(
      '.os-page[data-idx="0"] p',
    ) as HTMLElement;
    const s2Title = document.querySelector(
      '.os-page[data-idx="1"] h1',
    ) as HTMLElement;
    const button = document.querySelector("button") as HTMLElement;
    const hudSpan = document.querySelector("#os-hud span") as HTMLElement;
    const curCounter = document.querySelector("#os-cur") as HTMLElement;

    expect(s1Title.hasAttribute("data-oa-inline-leaf")).toBe(true);
    expect(s1Body.hasAttribute("data-oa-inline-leaf")).toBe(true);
    expect(s2Title.hasAttribute("data-oa-inline-leaf")).toBe(false);
    expect(s2Title.hasAttribute("contenteditable")).toBe(false);
    expect(button.hasAttribute("data-oa-inline-leaf")).toBe(false);
    expect(hudSpan.hasAttribute("data-oa-inline-leaf")).toBe(false);
    expect(curCounter.hasAttribute("data-oa-inline-leaf")).toBe(false);

    // Capture-phase and bubble-phase slide player listeners on window must NOT fire
    // for navigation keys pressed inside an active editable slide leaf.
    const seenCapture: string[] = [];
    const seenBubble: string[] = [];
    const onCapture = (e: Event) => seenCapture.push((e as KeyboardEvent).key);
    const onBubble = (e: Event) => seenBubble.push((e as KeyboardEvent).key);
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onBubble, false);
    try {
      s1Title.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      for (const key of [
        "ArrowLeft",
        "ArrowRight",
        " ",
        "Home",
        "End",
        "Backspace",
      ]) {
        s1Title.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
      expect(seenBubble).toEqual([]);
      // Synthetic deck navigation dispatched directly on window (installSlideFrame) still works.
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }),
      );
      expect(seenCapture).toContain("ArrowRight");
      expect(seenBubble).toContain("ArrowRight");

      // Escape blurs the leaf cleanly without triggering slide player Escape handler.
      seenBubble.length = 0;
      const blurSpy = vi.spyOn(s1Title, "blur");
      s1Title.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(blurSpy).toHaveBeenCalledTimes(1);
      expect(seenBubble).toEqual([]);
    } finally {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onBubble, false);
    }

    // Editing slide 1 and switching active .os-page flushes slide 1 BEFORE rebinding to slide 2.
    s1Title.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    s1Title.textContent = "Slide One Edited";
    s1Title.dispatchEvent(new Event("input", { bubbles: true }));

    const p0 = document.querySelector('.os-page[data-idx="0"]') as HTMLElement;
    const p1 = document.querySelector('.os-page[data-idx="1"]') as HTMLElement;
    p0.setAttribute("hidden", "");
    p1.removeAttribute("hidden");
    await flushMicrotasks();

    const patches = inlineMsgs().filter(
      (m): m is Extract<ArtifactToShell, { type: "inlineEdit.patch" }> =>
        m.type === "inlineEdit.patch",
    );
    expect(patches.length).toBeGreaterThanOrEqual(1);
    expect(patches.at(-1)?.patches[0]).toMatchObject({
      beforeText: "Slide One Title",
      afterText: "Slide One Edited",
    });

    // Bindings moved strictly to slide 2.
    expect(s1Title.hasAttribute("data-oa-inline-leaf")).toBe(false);
    expect(s1Title.hasAttribute("contenteditable")).toBe(false);
    expect(s2Title.hasAttribute("data-oa-inline-leaf")).toBe(true);
    expect(s2Title.getAttribute("contenteditable")).not.toBeNull();
  });

  it("returns inactive no-op when AbortSignal is already aborted (#5250 review)", async () => {
    document.body.innerHTML = `<main><h1>Hello</h1></main>`;
    const ac = new AbortController();
    ac.abort();
    const sent: unknown[] = [];
    const ie = createInlineEdit(
      {
        appOrigin: APP_ORIGIN,
        on: () => () => {},
        send: (m) => sent.push(m),
      },
      "html",
      ac.signal,
    );
    ie.setActive(true);
    expect(ie.isActive()).toBe(false);
    expect(sent).toEqual([]);
    expect(document.querySelector("h1")?.hasAttribute("contenteditable")).toBe(
      false,
    );
  });

  it("scopes non-#os-frame custom .slide decks with hidden and isolates navigation keys (#5250 review)", async () => {
    document.body.innerHTML = `
      <div class="deck">
        <section class="slide"><h1>Custom One</h1><p>First body</p></section>
        <section class="slide" hidden><h1>Custom Two</h1><p>Second body</p></section>
      </div>
    `;
    await bootRuntime("html");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const s1 = document.querySelector(".slide:nth-of-type(1)") as HTMLElement;
    const s2 = document.querySelector(".slide:nth-of-type(2)") as HTMLElement;
    const h1 = s1.querySelector("h1") as HTMLElement;
    const h2 = s2.querySelector("h1") as HTMLElement;

    expect(h1.hasAttribute("data-oa-inline-leaf")).toBe(true);
    expect(h2.hasAttribute("data-oa-inline-leaf")).toBe(false);

    const seenBubble: string[] = [];
    const onBubble = (e: Event) => seenBubble.push((e as KeyboardEvent).key);
    window.addEventListener("keydown", onBubble, false);
    try {
      h1.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      h1.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(seenBubble).toEqual([]);
    } finally {
      window.removeEventListener("keydown", onBubble, false);
    }

    // Switching hidden attribute moves bindings to custom slide 2.
    s1.setAttribute("hidden", "");
    s2.removeAttribute("hidden");
    await flushMicrotasks();
    expect(h1.hasAttribute("data-oa-inline-leaf")).toBe(false);
    expect(h2.hasAttribute("data-oa-inline-leaf")).toBe(true);
  });

  it("clears oversized text_too_long error and dirty state on slide switch (#5250 review)", async () => {
    document.body.innerHTML = `
      <div id="os-frame" class="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><p>Short</p></div>
        <div class="os-page" data-idx="1" hidden><p>Next slide</p></div>
      </div>
    `;
    await bootRuntime("html");
    await sendShell({ type: "inlineEdit.mode", active: true });

    const p0 = document.querySelector('.os-page[data-idx="0"]') as HTMLElement;
    const p1 = document.querySelector('.os-page[data-idx="1"]') as HTMLElement;
    const textEl = p0.querySelector("p") as HTMLElement;

    textEl.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    textEl.textContent = "x".repeat(40_000);
    textEl.dispatchEvent(new Event("input", { bubbles: true }));
    await sendShell({ type: "inlineEdit.flush", requestId: "fl-over-1" });

    const errs = inlineMsgs().filter((m) => m.type === "inlineEdit.error");
    expect(errs.length).toBeGreaterThanOrEqual(1);

    p0.setAttribute("hidden", "");
    p1.removeAttribute("hidden");
    await flushMicrotasks();

    const cleared = inlineMsgs().filter(
      (m) => m.type === "inlineEdit.errorCleared",
    );
    expect(cleared.length).toBeGreaterThanOrEqual(1);
    const dirtyMsgs = inlineMsgs().filter(
      (m): m is Extract<ArtifactToShell, { type: "inlineEdit.dirty" }> =>
        m.type === "inlineEdit.dirty",
    );
    expect(dirtyMsgs.at(-1)?.dirty).toBe(false);
  });
});

describe("early inlineEdit.flush queue before schema initialization", () => {
  function deferredSchemas() {
    let resolve!: (s: typeof schemas) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<typeof schemas>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /**
   * Bridge resolves schemas immediately so it can parse shell messages and invoke
   * `bridge.on` listeners, while the inline-edit initializer awaits `ieSchemas`.
   */
  function makeSplitLoader(ieSchemas: Promise<typeof schemas>) {
    let calls = 0;
    return () => {
      calls += 1;
      // Call 1: createBridge(), Call 2: createComments(), Call 3: createInlineEdit()
      return calls >= 3 ? ieSchemas : Promise.resolve(schemas);
    };
  }

  it("replays multiple queued requestIds through the initialized editor's real flush handler", async () => {
    document.body.innerHTML = "<p>Hello</p>";
    const ieDef = deferredSchemas();
    const realFlushCalls: Array<string | undefined> = [];
    createRuntime({
      loadSchemas: makeSplitLoader(ieDef.promise),
      signal: ctl.signal,
      appOrigin: APP_ORIGIN,
    });
    await flushMicrotasks();

    await sendShell({ type: "inlineEdit.mode", active: true });
    await sendShell({ type: "inlineEdit.flush", requestId: "early-1" });
    await sendShell({ type: "inlineEdit.flush", requestId: "early-2" });
    expect(inlineMsgs().filter((m) => m.type === "inlineEdit.flushed")).toEqual(
      [],
    );

    // Wrap createInlineEdit so we prove queued IDs flow through ie.flush()
    // (including propagating real flush errors rather than synthetic ok replies).
    ieDef.resolve({
      ...schemas,
      createInlineEdit: (...args) => {
        const ie = schemas.createInlineEdit(...args);
        return {
          ...ie,
          flush: (requestId?: string) => {
            realFlushCalls.push(requestId);
            if (requestId === "early-2") {
              args[0].send({
                oa: 1,
                type: "inlineEdit.flushed",
                requestId,
                hasError: true,
              });
              return;
            }
            ie.flush(requestId);
          },
        };
      },
    });
    await flushMicrotasks();

    expect(realFlushCalls).toEqual(["early-1", "early-2"]);
    const flushed = inlineMsgs().filter((m) => m.type === "inlineEdit.flushed");
    expect(flushed).toEqual([
      { oa: 1, type: "inlineEdit.flushed", requestId: "early-1" },
      {
        oa: 1,
        type: "inlineEdit.flushed",
        requestId: "early-2",
        hasError: true,
      },
    ]);
  });

  it("bounds early queue to 8 entries and explicitly fails overflow requests", async () => {
    document.body.innerHTML = "<p>Overflow test</p>";
    const ieDef = deferredSchemas();
    createRuntime({
      loadSchemas: makeSplitLoader(ieDef.promise),
      signal: ctl.signal,
      appOrigin: APP_ORIGIN,
    });
    await flushMicrotasks();

    for (let i = 1; i <= 10; i++) {
      await sendShell({ type: "inlineEdit.flush", requestId: `q-${i}` });
    }

    // Overflow entries (9 and 10) fail immediately with hasError: true.
    expect(inlineMsgs().filter((m) => m.type === "inlineEdit.flushed")).toEqual(
      [
        { oa: 1, type: "inlineEdit.flushed", requestId: "q-9", hasError: true },
        {
          oa: 1,
          type: "inlineEdit.flushed",
          requestId: "q-10",
          hasError: true,
        },
      ],
    );

    ieDef.resolve(schemas);
    await flushMicrotasks();

    const flushed = inlineMsgs().filter((m) => m.type === "inlineEdit.flushed");
    expect(flushed).toHaveLength(10);
    expect(
      flushed
        .slice(2)
        .map((m) => (m.type === "inlineEdit.flushed" ? m.requestId : "")),
    ).toEqual(["q-1", "q-2", "q-3", "q-4", "q-5", "q-6", "q-7", "q-8"]);
  });

  it("explicitly fails queued flush requests when loadSchemas() rejects", async () => {
    document.body.innerHTML = "<p>Reject test</p>";
    const ieDef = deferredSchemas();
    createRuntime({
      loadSchemas: makeSplitLoader(ieDef.promise),
      signal: ctl.signal,
      appOrigin: APP_ORIGIN,
    });
    await flushMicrotasks();

    await sendShell({ type: "inlineEdit.flush", requestId: "rej-1" });
    await sendShell({ type: "inlineEdit.flush", requestId: "rej-2" });
    expect(inlineMsgs().filter((m) => m.type === "inlineEdit.flushed")).toEqual(
      [],
    );

    ieDef.reject(new Error("chunk failed"));
    await flushMicrotasks();

    expect(inlineMsgs().filter((m) => m.type === "inlineEdit.flushed")).toEqual(
      [
        {
          oa: 1,
          type: "inlineEdit.flushed",
          requestId: "rej-1",
          hasError: true,
        },
        {
          oa: 1,
          type: "inlineEdit.flushed",
          requestId: "rej-2",
          hasError: true,
        },
      ],
    );
  });

  it("discards queued flush requests on runtime abort and never posts inlineEdit.flushed after disposal", async () => {
    document.body.innerHTML = "<p>Abort test</p>";
    const ieDef = deferredSchemas();
    createRuntime({
      loadSchemas: makeSplitLoader(ieDef.promise),
      signal: ctl.signal,
      appOrigin: APP_ORIGIN,
    });
    await flushMicrotasks();

    await sendShell({ type: "inlineEdit.mode", active: true });
    await sendShell({ type: "inlineEdit.flush", requestId: "ab-1" });
    await sendShell({ type: "inlineEdit.flush", requestId: "ab-2" });

    ctl.abort();
    ieDef.resolve(schemas);
    await flushMicrotasks();

    expect(inlineMsgs().filter((m) => m.type === "inlineEdit.flushed")).toEqual(
      [],
    );
  });
});

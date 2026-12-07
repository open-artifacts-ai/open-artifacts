import {
  type ArtifactToShell,
  PROTOCOL_BLOCK_ANCHORS,
  PROTOCOL_VERSION,
  parseArtifactMessage,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHELL_BLOCK_ANCHORS } from "../src/comments.js";
import { createRuntime } from "../src/index.js";
import * as schemas from "../src/schemas.js";

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

let parent: { postMessage: ReturnType<typeof vi.fn> };
let ctl: AbortController;
const realParent = window.parent;
const roots: ShadowRoot[] = [];
let rafQueue: FrameRequestCallback[] = [];
let highlights: Map<string, { ranges: Range[] }>;
const rect = {
  top: 240,
  left: 32,
  right: 320,
  bottom: 272,
  width: 288,
  height: 32,
};

const msgs = (): ArtifactToShell[] =>
  parent.postMessage.mock.calls
    .map((c) => c[0] as ArtifactToShell)
    .filter((m) => m.type.startsWith("comment."));
const last = (type: string) =>
  msgs()
    .filter((m) => m.type === type)
    .at(-1);
const fromShell = (data: unknown, source: unknown = parent) =>
  window.dispatchEvent(
    new MessageEvent("message", { data, source: source as Window }),
  );
const send = async (data: object) => {
  fromShell({ oa: 1, ...data });
  await flush();
};
const frames = () => {
  const q = rafQueue;
  rafQueue = [];
  for (const cb of q) cb(0);
};
const button = () =>
  roots.at(-1)?.querySelector<HTMLButtonElement>(".btn") ?? null;

function select(node: Node, a: number, node2: Node = node, b: number = a) {
  const r = document.createRange();
  r.setStart(node, a);
  r.setEnd(node2, b);
  const s = getSelection();
  s?.removeAllRanges();
  s?.addRange(r);
  document.dispatchEvent(new Event("selectionchange"));
  frames();
}

async function start(
  mode: "select" | "view" = "select",
  shellProtocol: number | null = PROTOCOL_VERSION,
) {
  createRuntime({
    loadSchemas: async () => schemas,
    signal: ctl.signal,
  });
  await send({ type: "welcome", theme: "light", protocol: 8 });
  if (shellProtocol !== null) {
    await send({ type: "shell.protocol", protocol: shellProtocol });
  }
  await send({ type: "comments.mode", mode });
}

beforeEach(() => {
  ctl = new AbortController();
  parent = { postMessage: vi.fn() };
  Object.defineProperty(window, "parent", {
    value: parent,
    configurable: true,
  });
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  rafQueue = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
    rafQueue.push(cb),
  );
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("scrollTo", vi.fn());
  highlights = new Map();
  vi.stubGlobal("CSS", {
    highlights,
    escape: (s: string) => s.replace(/([.:\\"])/g, "\\$1"),
  });
  vi.stubGlobal(
    "Highlight",
    class {
      ranges: Range[];
      constructor(...r: Range[]) {
        this.ranges = r;
      }
    },
  );
  roots.length = 0;
  const origAttach = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (
    this: Element,
    init: ShadowRootInit,
  ) {
    const r = origAttach.call(this, init);
    roots.push(r);
    return r;
  });
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(
    () => rect as DOMRect,
  );
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(
    () => [rect as DOMRect] as unknown as DOMRectList,
  );
});

afterEach(() => {
  ctl.abort();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(window, "parent", {
    value: realParent,
    configurable: true,
  });
});

describe("block-level anchor fallback across v1 -> v2 edits (#3999)", () => {
  it("captures blockId on text selection and prefers exact match when v2 text still matches", async () => {
    document.body.innerHTML = `
      <h2>Pricing</h2>
      <p>Starter plan costs $10 per month.</p>
    `;
    await start("select");
    const pText = document.querySelector("p")?.firstChild as Text;
    select(pText, 0, pText, 12);
    button()?.click();
    await flush();

    const selected = last("comment.select");
    expect(selected?.type).toBe("comment.select");
    const anchor =
      selected?.type === "comment.select" ? selected.anchor : undefined;
    expect(anchor?.exact).toBe("Starter plan");
    expect(anchor?.blockId).toBe("oa-b-pricing-p-1");
    expect(parseArtifactMessage(selected)).not.toBeNull();

    // When text still matches, exact match wins over blockId.
    await send({
      type: "comments.set",
      threads: [{ id: "t1", anchor: { ...anchor, version: 1 } }],
    });
    const pos = last("comment.positions");
    expect(pos?.type === "comment.positions" ? pos.positions : []).toEqual([
      { id: "t1", state: "exact", top: 240 },
    ]);
    expect(highlights.get("oa-comment")?.ranges).toHaveLength(1);
    expect(highlights.get("oa-comment-block")?.ranges).toHaveLength(0);
  });

  it("falls back cleanly to [data-oa-id] when a v1 sentence is completely reworded in v2", async () => {
    // v2: sentence and surrounding words in the block are completely rewritten.
    document.body.innerHTML = `
      <h2>Pricing</h2>
      <p>Enterprise tiers now include annual volume discounts.</p>
    `;
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "t-reworded",
          anchor: {
            kind: "text",
            version: 1,
            exact: "Starter plan costs $10",
            prefix: "Old intro ",
            suffix: " per month.",
            blockId: "oa-b-pricing-p-1",
          },
        },
      ],
    });

    const pos = last("comment.positions");
    expect(pos?.type === "comment.positions" ? pos.positions : []).toEqual([
      { id: "t-reworded", state: "block", top: 240 },
    ]);
    expect(parseArtifactMessage(pos)).not.toBeNull();
    // Highlights the updated block and draws a clickable block-bar indicator.
    expect(highlights.get("oa-comment-block")?.ranges).toHaveLength(1);
    const bar = roots.at(-1)?.querySelector<HTMLElement>(".block-bar");
    expect(bar).not.toBeNull();
    expect(bar?.title).toBe("Anchored to updated block");

    // Clicking the block-bar opens the thread.
    bar?.click();
    await flush();
    expect(last("comment.open")).toMatchObject({
      type: "comment.open",
      id: "t-reworded",
    });

    // Clicking the thread in the shell scrolls to the block and flashes active.
    await send({ type: "comments.focus", id: "t-reworded" });
    expect(scrollTo).toHaveBeenCalled();
    expect(highlights.get("oa-comment-active")?.ranges).toHaveLength(1);
  });

  it("preserves author-supplied data-oa-id='sec-pricing' across v1 -> v2 rewording", async () => {
    document.body.innerHTML = `
      <section data-oa-id="sec-pricing">
        <p>Totally rewritten pricing copy.</p>
      </section>
    `;
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "t-author",
          anchor: {
            kind: "text",
            version: 1,
            exact: "Old v1 quote gone",
            prefix: "",
            suffix: "",
            blockId: "sec-pricing",
          },
        },
      ],
    });

    const pos = last("comment.positions");
    expect(pos?.type === "comment.positions" ? pos.positions : []).toEqual([
      { id: "t-author", state: "block", top: 240 },
    ]);
  });

  it("degrades cleanly to orphan when the anchored block was deleted in v2", async () => {
    document.body.innerHTML = `
      <h2>Summary</h2>
      <p>Only summary remains.</p>
    `;
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "t-deleted",
          anchor: {
            kind: "text",
            version: 1,
            exact: "Starter plan costs $10",
            prefix: "",
            suffix: "",
            blockId: "oa-b-pricing-p-1",
          },
        },
      ],
    });

    const pos = last("comment.positions");
    expect(pos?.type === "comment.positions" ? pos.positions : []).toEqual([
      { id: "t-deleted", state: "orphan", top: null },
    ]);
    expect(roots.at(-1)?.querySelector(".block-bar") ?? null).toBeNull();
  });

  it("works identically on rendered Markdown artifacts and never revives Pin mode", async () => {
    const meta = document.createElement("meta");
    meta.name = "oa-format";
    meta.content = "markdown";
    document.head.append(meta);
    document.body.innerHTML = `<article class="oa-doc"><h2>Architecture</h2><p>Updated architecture description in v2.</p></article>`;

    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "t-md",
          anchor: {
            kind: "text",
            version: 1,
            exact: "Original v1 architecture sentence",
            prefix: "",
            suffix: "",
            blockId: "oa-b-architecture-p-1",
          },
        },
      ],
    });

    const pos = last("comment.positions");
    expect(pos?.type === "comment.positions" ? pos.positions : []).toEqual([
      { id: "t-md", state: "block", top: 240 },
    ]);

    // Pin mode is never enabled on Markdown or HTML.
    await send({ type: "comments.mode", mode: "pin" });
    document
      .querySelector("p")
      ?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, clientX: 40, clientY: 250 }),
      );
    await flush();
    expect(last("comment.pin")).toBeUndefined();
  });

  it("keeps .block-bar as a visual div and leaves .askchip as the single Ask button", async () => {
    document.body.innerHTML = `
      <h2>Pricing</h2>
      <p>Enterprise tiers now include annual volume discounts.</p>
    `;
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "t-ask",
          ask: true,
          anchor: {
            kind: "text",
            version: 1,
            exact: "Old v1 sentence gone",
            prefix: "",
            suffix: "",
            blockId: "oa-b-pricing-p-1",
          },
        },
      ],
    });
    const root = roots.at(-1);
    const bar = root?.querySelector<HTMLElement>(".block-bar");
    expect(bar).not.toBeNull();
    expect(bar?.tagName).toBe("DIV");
    expect(bar?.getAttribute("aria-label")).toBeNull();
    const askButtons = root?.querySelectorAll(
      'button[aria-label="Ask: answer here"]',
    );
    expect(askButtons).toHaveLength(1);
    expect(askButtons?.[0]?.classList.contains("askchip")).toBe(true);
  });

  it("matches shared PROTOCOL_BLOCK_ANCHORS and gates blockId / state:'block' for older shells", async () => {
    expect(SHELL_BLOCK_ANCHORS).toBe(PROTOCOL_BLOCK_ANCHORS);

    document.body.innerHTML = `
      <h2>Pricing</h2>
      <p>Starter plan costs $10 per month.</p>
    `;
    // Pre-deploy shell announcing protocol 11 (< PROTOCOL_BLOCK_ANCHORS).
    await start("select", PROTOCOL_BLOCK_ANCHORS - 1);

    const pText = document.querySelector("p")?.firstChild as Text;
    select(pText, 0, pText, 12);
    button()?.click();
    await flush();
    const selected = last("comment.select");
    expect(selected?.type).toBe("comment.select");
    const anchor =
      selected?.type === "comment.select" ? selected.anchor : undefined;
    expect(anchor?.exact).toBe("Starter plan");
    expect(anchor && "blockId" in anchor).toBe(false);

    // Block-fallback thread degrades to orphan on comment.positions for older shells.
    await send({
      type: "comments.set",
      threads: [
        {
          id: "t-old-shell",
          anchor: {
            kind: "text",
            version: 1,
            exact: "Completely deleted text",
            prefix: "",
            suffix: "",
            blockId: "oa-b-pricing-p-1",
          },
        },
      ],
    });
    const pos = last("comment.positions");
    expect(pos?.type === "comment.positions" ? pos.positions : []).toEqual([
      { id: "t-old-shell", state: "orphan", top: null },
    ]);
  });
});

import type { ArtifactToShell, ShellToArtifact } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createComments } from "../src/comments.js";

// The frame half of comments with the smallest harness: a bridge double and a
// page of text. What the paint does when the page has no highlight surface at
// all (#1473).

let ctl: AbortController;
const realParent = window.parent;

beforeEach(() => {
  ctl = new AbortController();
  document.body.innerHTML = "<p>The quick brown fox.</p>";
  Object.defineProperty(window, "parent", {
    value: { postMessage: () => {} },
    configurable: true,
  });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  ctl.abort();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(window, "parent", {
    value: realParent,
    configurable: true,
  });
  document.body.replaceChildren();
});

const bridge = () => {
  const listeners: ((m: ShellToArtifact) => void)[] = [];
  const sent: ArtifactToShell[] = [];
  return {
    sent,
    on: (l: (m: ShellToArtifact) => void) => {
      listeners.push(l);
      return () => {};
    },
    send: (m: ArtifactToShell) => sent.push(m),
    emit: (m: ShellToArtifact) => {
      for (const l of [...listeners]) l(m);
    },
  };
};

const THREAD = {
  id: "t1",
  anchor: {
    kind: "text" as const,
    version: 1,
    exact: "quick",
    prefix: "The ",
    suffix: " brown fox.",
  },
};

describe("comments: no highlight surface (#1473)", () => {
  it("reports positions and does not throw when CSS.highlights is missing", () => {
    // Older browsers: `CSS` exists, the highlight registry does not.
    vi.stubGlobal("CSS", {});
    const b = bridge();
    const comments = createComments(b, ctl.signal);
    expect(() => {
      b.emit({ oa: 1, type: "comments.mode", mode: "select" });
      b.emit({ oa: 1, type: "comments.set", threads: [THREAD] });
      comments.flush();
    }).not.toThrow();
    // The missing registry drops styling only; the shell still gets the spots.
    const positions = b.sent.filter((m) => m.type === "comment.positions");
    expect(positions.length).toBeGreaterThan(0);
  });
});

describe("comments: highlight resolve & smooth focus (#3999)", () => {
  it("immediately clears inline highlights from CSS.highlights when a thread resolves with zero scroll jump", () => {
    const map = new Map<string, Set<Range>>();
    class FakeHighlight extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    }
    vi.stubGlobal("Highlight", FakeHighlight);
    vi.stubGlobal("CSS", { highlights: map });
    const scrollSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});

    const b = bridge();
    const comments = createComments(b, ctl.signal);
    b.emit({ oa: 1, type: "comments.mode", mode: "select" });
    b.emit({ oa: 1, type: "comments.set", threads: [THREAD] });
    comments.flush();
    expect(map.get("oa-comment")?.size).toBe(1);

    // Resolving immediately clears the inline highlight ranges and does not scroll.
    b.emit({
      oa: 1,
      type: "comments.set",
      threads: [{ ...THREAD, resolved: true }],
    });
    comments.flush();
    expect(map.get("oa-comment")?.size ?? 0).toBe(0);
    expect(map.get("oa-comment-active")?.size ?? 0).toBe(0);
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  it("scrolls smoothly to the anchored passage on comments.focus", () => {
    const scrollSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    // Give the paragraph a concrete bounding rect so the thread has a top.
    const p = document.querySelector("p") as HTMLParagraphElement;
    p.getBoundingClientRect = () =>
      ({
        top: 600,
        bottom: 620,
        left: 0,
        right: 200,
        width: 200,
        height: 20,
        x: 0,
        y: 600,
        toJSON: () => ({}),
      }) as DOMRect;
    Range.prototype.getBoundingClientRect = () => p.getBoundingClientRect();
    Range.prototype.getClientRects = () =>
      [p.getBoundingClientRect()] as unknown as DOMRectList;

    const b = bridge();
    const comments = createComments(b, ctl.signal);
    b.emit({ oa: 1, type: "comments.mode", mode: "select" });
    b.emit({ oa: 1, type: "comments.set", threads: [THREAD] });
    comments.flush();

    b.emit({ oa: 1, type: "comments.focus", id: "t1" });
    expect(scrollSpy).toHaveBeenCalledWith({
      top: expect.any(Number),
      behavior: "smooth",
    });
  });
});

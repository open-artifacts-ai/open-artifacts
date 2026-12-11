// "Comment" over a selection in a doc (#1100). Was e2e/doc-comments.spec.ts:
// the quote of several lines, a reader's chip, and the chip below the
// selection on a touch screen (#2711).
import type { SelectionAnchor } from "@oa/shared";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelectionComment } from "../src/viewer/doc/SelectionComment";

const rect = (top: number, bottom: number) =>
  ({
    top,
    bottom,
    left: 50,
    right: 150,
    width: 100,
    height: bottom - top,
    x: 50,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

function setup(
  anchorOf: (s: Selection) => SelectionAnchor | null = () => null,
) {
  const onComment = vi.fn();
  const page = createRef<HTMLDivElement>();
  const editor = createRef<HTMLDivElement>();
  render(
    <div ref={page}>
      <div ref={editor}>
        <p>We ship the landing page.</p>
        <p>Second line.</p>
      </div>
      <SelectionComment
        page={page}
        root={() => editor.current}
        onComment={onComment}
        anchorOf={anchorOf}
      />
    </div>,
  );
  vi.spyOn(
    page.current as HTMLElement,
    "getBoundingClientRect",
  ).mockReturnValue(rect(0, 800));
  // jsdom has no layout: the selection sits at 100..120.
  Range.prototype.getBoundingClientRect = () => rect(100, 120);
  const select = (from = 0, to = 1) => {
    const ps = editor.current?.querySelectorAll("p") as NodeListOf<HTMLElement>;
    const r = document.createRange();
    r.setStart(ps[from]?.firstChild as Node, 0);
    r.setEnd(ps[to]?.firstChild as Node, 5);
    act(() => {
      const s = document.getSelection();
      s?.removeAllRanges();
      s?.addRange(r);
      document.dispatchEvent(new Event("selectionchange"));
    });
  };
  return { onComment, select };
}

const matchMedia = window.matchMedia;
afterEach(() => {
  vi.restoreAllMocks();
  window.matchMedia = matchMedia;
  // biome-ignore lint/performance/noDelete: jsdom has no such method
  delete (Range.prototype as { getBoundingClientRect?: unknown })
    .getBoundingClientRect;
  document.getSelection()?.removeAllRanges();
});

describe("SelectionComment", () => {
  it("shows nothing until something in the doc is selected", () => {
    setup();
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
  });

  it("passes the live text anchor from anchorOf once and hides the chip", () => {
    const sample: SelectionAnchor = {
      kind: "text",
      exact: "Checklist\n\nFinal copy",
      prefix: "",
      suffix: "",
      yjs: { from: "AQID", to: "BAUG" },
    };
    const { onComment, select } = setup(() => sample);
    select(0, 1);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(onComment).toHaveBeenCalledExactlyOnceWith(sample);
    // The chip goes once it has been used.
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
  });

  it("falls back to a DOM text anchor when anchorOf returns null", () => {
    const { onComment, select } = setup();
    select(0, 0);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(onComment).toHaveBeenCalledWith({
      kind: "text",
      exact: "We sh",
      prefix: "",
      suffix: "",
    });
  });

  it("sits above the selection with a mouse, below it on a touch screen", () => {
    const { select } = setup();
    select();
    expect(
      (
        screen.getByRole("button", { name: "Comment" })
          .parentElement as HTMLElement
      ).style.top,
    ).toBe("60px");
    document.getSelection()?.removeAllRanges();
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
    window.matchMedia = ((q: string) =>
      ({
        matches: q === "(pointer: coarse)",
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList) as typeof window.matchMedia;
    select();
    // Below: the selection's bottom (120) plus 8.
    expect(
      (
        screen.getByRole("button", { name: "Comment" })
          .parentElement as HTMLElement
      ).style.top,
    ).toBe("128px");
  });

  it("ignores a selection outside the doc", () => {
    setup();
    const out = document.createElement("p");
    out.textContent = "Elsewhere";
    document.body.append(out);
    const r = document.createRange();
    r.selectNodeContents(out);
    act(() => {
      document.getSelection()?.addRange(r);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
    out.remove();
  });

  it("uses an opaque elevated surface background in both light and dark modes (#4139)", () => {
    const { select } = setup();
    select(0, 0);
    const button = screen.getByRole("button", { name: "Comment" });
    expect(button.className).toContain("bg-[var(--oa-surface)]");
    expect(button.className).toContain("dark:bg-[var(--oa-surface)]");
    expect(button.className).toContain("hover:bg-[var(--oa-surface-2)]");
    expect(button.className).toContain("dark:hover:bg-[var(--oa-surface-2)]");
    expect(button.className).not.toContain("dark:bg-input/30");
    expect(button.className).not.toContain("dark:hover:bg-input/50");
  });
});

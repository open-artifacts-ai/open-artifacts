import type { ArtifactAgent } from "@oa/shared";
import { type RefObject, useLayoutEffect, useRef } from "react";
import { mentionSpans, unmatchedMentionSpans } from "./asks";

/** Style the mirror copies from the textarea so both wrap the same way. */
const COPIED = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariantLigatures",
  "fontFeatureSettings",
  "fontVariationSettings",
  "fontKerning",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textTransform",
  "textIndent",
  "tabSize",
  "direction",
  "whiteSpace",
  "overflowWrap",
  "wordBreak",
  "paddingTop",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderRightWidth",
] as const;

/** Split the text into plain runs, matched mention pills, and unmatched `@Name` dashed pills. */
function mirrorSegments(
  text: string,
  agents: readonly (ArtifactAgent & { invited?: boolean; me?: boolean })[],
): { text: string; key?: string; dashed?: boolean }[] {
  const spans: {
    key?: string;
    dashed?: boolean;
    start: number;
    end: number;
  }[] = [
    ...mentionSpans(text, agents).map((s) => ({
      key: s.key,
      start: s.start,
      end: s.end,
    })),
    ...unmatchedMentionSpans(text, agents).map((s) => ({
      dashed: true,
      start: s.start,
      end: s.end,
    })),
  ].sort((a, b) => a.start - b.start);
  const out: { text: string; key?: string; dashed?: boolean }[] = [];
  let last = 0;
  for (const s of spans) {
    if (s.start < last) continue;
    if (s.start > last) out.push({ text: text.slice(last, s.start) });
    out.push({
      text: text.slice(s.start, s.end),
      ...(s.key ? { key: s.key } : { dashed: s.dashed }),
    });
    last = s.end;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/**
 * #2317: an aria-hidden layer behind the comment box. It repeats the text with
 * the box's own metrics and paints the same token tint as the posted mention
 * (blue/yellow pill, or a dashed one for an invited or unmatched `@Name`).
 * Keep font-weight identical to the textarea (no `font-semibold`) so glyph
 * advance widths match 1:1 and the textarea's caret never drifts (#3974).
 * The textarea stays the source of truth for typing, IME and screen readers,
 * its own text made transparent so this layer is what the reader sees; this
 * layer never takes input.
 */
export function MentionMirror({
  field,
  text,
  agents,
  presence,
}: {
  presence?: boolean;
  field: RefObject<HTMLTextAreaElement | null>;
  text: string;
  agents: readonly (ArtifactAgent & { invited?: boolean; me?: boolean })[];
}) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);

  const sync = useRef(() => {});
  sync.current = () => {
    const ta = field.current;
    const b = box.current;
    const i = inner.current;
    if (!ta || !b || !i) return;
    const cs = getComputedStyle(ta);
    for (const k of COPIED) b.style[k] = cs[k];
    // Match the content box, scrollbar included.
    const bar =
      ta.offsetWidth -
      ta.clientWidth -
      (Number.parseFloat(cs.borderLeftWidth) || 0) -
      (Number.parseFloat(cs.borderRightWidth) || 0);
    b.style.width = `${ta.offsetWidth}px`;
    b.style.paddingRight = `${(Number.parseFloat(cs.paddingRight) || 0) + Math.max(0, bar)}px`;
    i.style.transform = `translateY(${-ta.scrollTop}px)`;
  };

  // Every render: the text, or a field-sizing change, may move the lines.
  useLayoutEffect(() => {
    sync.current();
  });

  useLayoutEffect(() => {
    const ta = field.current;
    if (!ta) return;
    const run = () => sync.current();
    ta.addEventListener("scroll", run, { passive: true });
    ta.addEventListener("input", run);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(run);
      ro.observe(ta);
    }
    let live = true;
    document.fonts?.ready.then(() => live && run());
    window.addEventListener("resize", run);
    return () => {
      live = false;
      ta.removeEventListener("scroll", run);
      ta.removeEventListener("input", run);
      window.removeEventListener("resize", run);
      ro?.disconnect();
    };
  }, [field]);

  const invitedKeys = new Set(
    agents.filter((a) => a.invited).map((a) => a.key),
  );
  const meKeys = new Set(agents.filter((a) => a.me).map((a) => a.key));
  const segs = mirrorSegments(text, agents);
  return (
    <div
      ref={box}
      aria-hidden="true"
      data-oa-mirror=""
      data-presence-mentions={presence || undefined}
      className="pointer-events-none absolute top-0 left-0 z-0 box-border h-full overflow-hidden border-transparent border-solid text-foreground"
    >
      <div ref={inner} data-oa-mirror-inner="">
        {segs.map((s, n) => {
          if (!s.key && !s.dashed) return s.text;
          const me = s.key ? meKeys.has(s.key) : false;
          const invited = s.key ? invitedKeys.has(s.key) : false;
          const dashed = s.dashed || invited;
          return (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
              key={n}
              data-oa-pill={
                me ? "me" : invited ? "invited" : dashed ? "unmatched" : ""
              }
              className={
                me
                  ? "rounded-[4px] bg-[var(--oa-me-soft)] px-[3px] -mx-[3px] text-[var(--oa-me)] [box-decoration-break:clone]"
                  : dashed
                    ? "rounded-[4px] bg-transparent px-[3px] -mx-[3px] text-[var(--oa-accent-fg)] outline-1 outline-dashed -outline-offset-1 outline-[var(--oa-accent)] [box-decoration-break:clone]"
                    : "rounded-[4px] bg-[var(--oa-accent-soft)] px-[3px] -mx-[3px] text-[var(--oa-accent-fg)] [box-decoration-break:clone]"
              }
            >
              {s.text}
            </span>
          );
        })}
        {/* A trailing newline needs a character to open its line. */}
        {"\u200b"}
      </div>
    </div>
  );
}

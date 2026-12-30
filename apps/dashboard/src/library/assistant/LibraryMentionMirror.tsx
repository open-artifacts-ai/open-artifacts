// #6043: Library composer mention mirror reproducing Comments' MentionMirror
// visuals verbatim while using the ONE shared `@oa/shared` mention tokenizer
// (`libraryMentionSpans`) so preview pills and server routing never diverge.
import { type RefObject, useLayoutEffect, useRef } from "react";
import {
  type LibraryRosterEntry,
  libraryMentionSpans,
} from "./libraryRecipients";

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

function mirrorSegments(
  text: string,
  pool: readonly LibraryRosterEntry[],
  multiWordCandidates?: readonly string[],
  assistantHandle?: string | null,
): { text: string; key?: string; dashed?: boolean }[] {
  const { matched, unmatched } = libraryMentionSpans(
    text,
    pool,
    multiWordCandidates,
    assistantHandle,
  );
  const spans: {
    key?: string;
    dashed?: boolean;
    start: number;
    end: number;
  }[] = [
    ...matched.map((s) => ({ key: s.key, start: s.start, end: s.end })),
    ...unmatched.map((s) => ({ dashed: true, start: s.start, end: s.end })),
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

export function LibraryMentionMirror({
  field,
  text,
  pool,
  multiWordCandidates,
  assistantHandle,
  syncRef,
}: {
  field: RefObject<HTMLTextAreaElement | null>;
  text: string;
  pool: readonly LibraryRosterEntry[];
  multiWordCandidates?: readonly string[];
  assistantHandle?: string | null;
  syncRef?: RefObject<(() => void) | null>;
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
    const bar =
      ta.offsetWidth -
      ta.clientWidth -
      (Number.parseFloat(cs.borderLeftWidth) || 0) -
      (Number.parseFloat(cs.borderRightWidth) || 0);
    b.style.width = `${ta.offsetWidth}px`;
    b.style.paddingRight = `${(Number.parseFloat(cs.paddingRight) || 0) + Math.max(0, bar)}px`;
    i.style.transform = `translateY(${-ta.scrollTop}px)`;
  };

  useLayoutEffect(() => {
    if (!syncRef) return;
    syncRef.current = () => sync.current();
    return () => {
      syncRef.current = null;
    };
  }, [syncRef]);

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

  const segs = mirrorSegments(text, pool, multiWordCandidates, assistantHandle);
  return (
    <div
      ref={box}
      aria-hidden="true"
      data-oa-mirror=""
      className="pointer-events-none absolute top-0 left-0 z-0 box-border h-full overflow-hidden border-transparent border-solid text-foreground"
    >
      <div
        ref={inner}
        data-oa-mirror-inner=""
        style={{ willChange: "transform" }}
      >
        {segs.map((s, n) => {
          if (!s.key && !s.dashed) return s.text;
          return (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
              key={n}
              data-oa-pill={s.dashed ? "unmatched" : ""}
              className={
                s.dashed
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

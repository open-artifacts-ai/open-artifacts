import { useLayoutEffect, useRef, useState } from "react";
import type { FindBridge, FindUpdate } from "../../preload/find.ts";
import "../styles/find.css";

function Icon({ path, search }: { path: string; search?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {search && <circle cx="10.5" cy="10.5" r="6.8" />}
      <path d={path} />
    </svg>
  );
}

export function FindBar({ bridge }: { bridge: FindBridge }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] =
    useState<Extract<FindUpdate, { kind: "result" }>>();
  const [compact, setCompact] = useState(false);
  const [focus, setFocus] = useState(0);

  useLayoutEffect(() => {
    return bridge.observe((update) => {
      if (update.kind === "result") {
        setResult(update);
        return;
      }
      if (update.kind === "open") setQuery(update.query);
      if (update.kind !== "focus") setCompact(update.compact);
      if (update.kind !== "layout") setFocus((n) => n + 1);
    });
  }, [bridge]);
  useLayoutEffect(() => {
    if (!focus) return;
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, [focus]);

  const count = query && result?.query === query ? result : undefined;
  useLayoutEffect(() => {
    // When the result arrives the input shrinks. Keep the end of a long
    // query visible without disturbing a selection or edits in its middle.
    const term = input.current;
    if (count && term && term.selectionStart === term.value.length)
      term.scrollLeft = term.scrollWidth;
  }, [count]);

  return (
    // biome-ignore lint/a11y/useSemanticElements: keep the mock's explicit search landmark in clients without <search> semantics.
    <div
      role="search"
      className="oa-find"
      aria-label="Find in page"
      data-compact={compact || undefined}
    >
      <label className="oa-find-field">
        <Icon path="m16 16 5 5" search />
        <input
          ref={input}
          placeholder="Find in page"
          aria-label="Find in page"
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
          value={query}
          onChange={(event) => {
            const query = event.currentTarget.value;
            setQuery(query);
            setResult(undefined);
            bridge.request({ query });
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") bridge.request("close");
            else if (event.key === "Enter" && count?.matches)
              bridge.request(event.shiftKey ? "previous" : "next");
            else return;
            event.preventDefault();
          }}
        />
        <output
          aria-live="polite"
          aria-atomic="true"
          className={count?.matches === 0 ? "none" : undefined}
        >
          {count && `${count.activeMatchOrdinal} / ${count.matches}`}
        </output>
      </label>
      <button
        type="button"
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
        disabled={!count?.matches}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => bridge.request("previous")}
      >
        <Icon path="m6 15 6-6 6 6" />
      </button>
      <button
        type="button"
        aria-label="Next match"
        title="Next match (Enter)"
        disabled={!count?.matches}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => bridge.request("next")}
      >
        <Icon path="m6 9 6 6 6-6" />
      </button>
      <span className="oa-find-sep" />
      <button
        type="button"
        aria-label="Close Find"
        title="Close Find (Esc)"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => bridge.request("close")}
      >
        <Icon path="M6 6l12 12M6 18 18 6" />
      </button>
    </div>
  );
}

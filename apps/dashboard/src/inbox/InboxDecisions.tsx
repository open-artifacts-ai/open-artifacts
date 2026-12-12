import {
  formatInboxQuery,
  type InboxFacetItem,
  type InboxSearchItem,
  parseInboxQuery,
} from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { FileText } from "lucide-react";
import {
  type MouseEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiClientError } from "../api/client";
import {
  useInboxFacets,
  useInboxPresetCounts,
  useInboxSearchPages,
} from "../api/inbox-search";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { agoText, askQuestion, safePath } from "../foryou/model";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AuthorFace } from "../viewer/comments/AuthorFace";
import { versionDate } from "../viewer/versionDate";
import { askerLabel } from "./askerLabel";
import { InboxTabBar } from "./InboxTabBar";
import {
  applyAutocompleteInsertion,
  applyDecisionPill,
  chipParts,
  composeInboxQuery,
  DECISION_PILLS,
  type DecisionPill,
  decisionPillOf,
  formatQualifierToken,
  getAutocompleteContext,
  type InboxQueryChip,
  type InboxUrlSearch,
  promoteCompletedQualifiers,
  resolveInboxSearchState,
  splitInboxQuery,
  toInboxUrlSearch,
} from "./searchModel";
import "./inbox-decisions.css";

/** Rows per server page; "Show more" appends the next one. */
export const DECISIONS_PAGE_SIZE = 20;

const PILL_QUERIES = DECISION_PILLS.map((p) => ({
  id: p.id,
  query: p.query,
  scope: "decisions" as const,
}));

const QUALIFIER_CHIPS = ["is:open", "is:decided", "is:changed"] as const;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}

/** Wrap the first case-insensitive match of `needle` in <mark>. */
function highlight(text: string, needle: string): ReactNode {
  const n = needle.trim();
  if (!n) return text;
  const at = text.toLowerCase().indexOf(n.toLowerCase());
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + n.length)}</mark>
      {text.slice(at + n.length)}
    </>
  );
}

/** Stable React keys for a list that may repeat: `label#1`, `label#2`... */
function keyed<T>(
  list: readonly T[],
  label: (x: T) => string,
): { x: T; key: string; idx: number }[] {
  const seen = new Map<string, number>();
  return list.map((x, idx) => {
    const l = label(x);
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return { x, key: `${l}#${n}`, idx };
  });
}

function decisionWord(n: number): string {
  return `${n} ${n === 1 ? "decision" : "decisions"}`;
}

function actorLabel(item: InboxSearchItem): string {
  const d = item.decision;
  if (d?.status !== "decided") return `Asked by ${askerLabel(item.actor)}`;
  if (d.decidedByMe) return "You decided";
  return `${item.actor?.name ?? "Someone"} decided`;
}

function DecisionRow({
  item,
  onOpen,
}: {
  item: InboxSearchItem;
  onOpen: (e: MouseEvent, href: string) => void;
}) {
  const d = item.decision;
  const isOpen = d?.status !== "decided";
  const href =
    safePath(item.href) ??
    (item.artifact ? `/a/${encodeURIComponent(item.artifact.id)}` : "/");
  const question =
    d?.question || (item.kind === "ask" ? askQuestion(item) : item.text);
  return (
    <li
      className={`oa-ibd-row${isOpen ? " is-open" : ""}`}
      data-decision-entry={item.id}
    >
      {item.actor ? (
        <AuthorFace a={item.actor} />
      ) : (
        <span aria-hidden="true" className="oa-ibd-glyph">
          {isOpen ? "?" : "✓"}
        </span>
      )}
      <div className="oa-ibd-row-body">
        <a href={href} className="oa-ibd-q" onClick={(e) => onOpen(e, href)}>
          {question}
        </a>
        <div className="oa-ibd-badges">
          {isOpen ? (
            <span className="oa-ibd-badge-open">Waiting on you</span>
          ) : (
            <span className="oa-ibd-badge-decided" data-decision-answer="">
              ✓ {d?.answer || "Decided"}
            </span>
          )}
          {d?.changed && (
            <span className="oa-ibd-badge-changed" data-decision-changed="">
              Changed
            </span>
          )}
          {d?.ownWords && <span className="oa-ibd-badge-own">Own words</span>}
          {d?.was && (
            <span className="oa-ibd-was" data-decision-was="">
              Was: {d.was.label}, {versionDate(d.was.at)}
            </span>
          )}
        </div>
        <div className="oa-ibd-meta">
          {item.artifact && (
            <>
              <span className="oa-ibd-meta-page">{item.artifact.title}</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <span>{actorLabel(item)}</span>
          <span aria-hidden="true">·</span>
          <span>{agoText(item.createdAt)}</span>
        </div>
      </div>
    </li>
  );
}

/**
 * #4358: Inbox > Decisions (design of record fLCuN8YEirGdSwqj). Full decision
 * history plus open asks, searched on the server through `inbox.search_v2`
 * with `scope=decisions`: tokens (`page:`, `is:`, `from:`, `folder:`, dates,
 * free text), live `page:` autocomplete, quick pills tied to the `is:` token,
 * and "Show more" server paging.
 */
export function InboxDecisions({ urlSearch }: { urlSearch: InboxUrlSearch }) {
  useDocumentTitle("Inbox");
  const navigate = useNavigate();
  const foldersEnabled = useFlag("folders.enabled");
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const state = useMemo(() => resolveInboxSearchState(urlSearch), [urlSearch]);
  const listboxId = useId();

  const [chips, setChips] = useState<InboxQueryChip[]>(
    () => splitInboxQuery(state.q).chips,
  );
  const [text, setText] = useState(() => splitInboxQuery(state.q).freeText);
  const [cursor, setCursor] = useState(text.length);
  const [focused, setFocused] = useState(false);
  const [acOpen, setAcOpen] = useState(false);
  const [acIdx, setAcIdx] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef(chips);
  chipsRef.current = chips;
  const textRef = useRef(text);
  textRef.current = text;
  const fullQuery = composeInboxQuery(chips, text);
  const fullRef = useRef(fullQuery);
  fullRef.current = fullQuery;

  const setFromRaw = useCallback((raw: string) => {
    const split = splitInboxQuery(raw);
    chipsRef.current = split.chips;
    textRef.current = split.freeText;
    fullRef.current = composeInboxQuery(split.chips, split.freeText);
    setChips(split.chips);
    setText(split.freeText);
    setCursor(split.freeText.length);
  }, []);

  // Follow the URL (Back/Forward, pills, chip removal) without fighting typing.
  useEffect(() => {
    if (fullRef.current.trim() === state.q.trim()) return;
    setFromRaw(state.q);
  }, [state.q, setFromRaw]);

  const commit = useCallback(
    (q: string, opts?: { replace?: boolean }) => {
      void navigate({
        to: "/inbox",
        search: toInboxUrlSearch({ ...state, q, page: 1 }) as never,
        replace: opts?.replace ?? false,
      });
    },
    [navigate, state],
  );

  // Debounce free typing into the URL and the search call.
  useEffect(() => {
    if (fullQuery.trim() === state.q.trim()) return;
    const id = window.setTimeout(
      () => commit(fullQuery, { replace: true }),
      180,
    );
    return () => window.clearTimeout(id);
  }, [fullQuery, state.q, commit]);

  const list = useInboxSearchPages(
    {
      q: state.q,
      scope: "decisions",
      group: "date",
      limit: DECISIONS_PAGE_SIZE,
    },
    true,
  );
  const pillCounts = useInboxPresetCounts(PILL_QUERIES, true);
  const activePill = decisionPillOf(state.q);

  // `page:` autocomplete, fetched live from the server's page facets.
  const ctx = useMemo(
    () => getAutocompleteContext(text, cursor, foldersEnabled),
    [text, cursor, foldersEnabled],
  );
  const pageMode = ctx.mode === "value" && ctx.qualifier === "page";
  const needle = pageMode ? ctx.valuePrefix : "";
  const debouncedNeedle = useDebounced(needle, 140);
  const showAc = acOpen && focused && pageMode;
  const pageFacets = useInboxFacets(
    { kind: "page", q: debouncedNeedle, scope: "decisions" },
    showAc,
  );
  const fromFacets = useInboxFacets(
    { kind: "from", q: "", scope: "decisions" },
    showAc,
  );
  const facets = pageFacets.data?.facets ?? [];
  const topFrom = fromFacets.data?.facets[0];
  const qualifierChips = [
    ...QUALIFIER_CHIPS,
    ...(topFrom ? [formatQualifierToken("from", topFrom.value)] : []),
  ];

  const applyChipsAndText = (
    nextChips: InboxQueryChip[],
    nextText: string,
    opts?: { replace?: boolean },
  ) => {
    const q = composeInboxQuery(nextChips, nextText);
    chipsRef.current = nextChips;
    textRef.current = nextText;
    fullRef.current = q;
    setChips(nextChips);
    setText(nextText);
    setCursor(nextText.length);
    commit(q, opts);
  };

  /** The typed text with the token under the cursor removed. */
  const textWithoutToken = () =>
    applyAutocompleteInsertion(
      textRef.current,
      ctx,
      "",
      false,
    ).nextValue.trim();

  const pickPage = (facet: InboxFacetItem) => {
    const tok = formatQualifierToken("page", facet.value, ctx.negated);
    const inserted = applyAutocompleteInsertion(
      textRef.current,
      ctx,
      tok,
      true,
    ).nextValue;
    const promoted = promoteCompletedQualifiers(
      chipsRef.current,
      inserted,
      "all",
    );
    setAcOpen(false);
    applyChipsAndText(promoted.chips, promoted.freeText);
  };

  const pickQualifier = (code: string) => {
    const rest = composeInboxQuery(chipsRef.current, textWithoutToken());
    setAcOpen(false);
    const q = code.startsWith("is:")
      ? applyDecisionPill(rest, decisionPillOf(code))
      : [rest, code].filter(Boolean).join(" ");
    setFromRaw(q);
    commit(q);
  };

  const selectPill = (pill: DecisionPill) => {
    const q = applyDecisionPill(fullRef.current, pill);
    setAcOpen(false);
    setFromRaw(q);
    commit(q);
  };

  const removeChip = (idx: number) => {
    const next = chipsRef.current.filter((_, i) => i !== idx);
    applyChipsAndText(next, textRef.current);
    inputRef.current?.focus();
  };

  const clearAll = () => {
    setAcOpen(false);
    applyChipsAndText([], "");
  };

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (showAc && facets.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAcIdx((i) => (i + 1) % facets.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAcIdx((i) => (i - 1 + facets.length) % facets.length);
        return;
      }
      if (e.key === "Enter") {
        const f = facets[Math.min(acIdx, facets.length - 1)];
        if (f) {
          e.preventDefault();
          pickPage(f);
          return;
        }
      }
    }
    if (e.key === "Escape" && showAc) {
      e.preventDefault();
      setAcOpen(false);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const promoted = promoteCompletedQualifiers(
        chipsRef.current,
        textRef.current,
        "all",
      );
      setAcOpen(false);
      applyChipsAndText(promoted.chips, promoted.freeText);
      return;
    }
    if (
      e.key === "Backspace" &&
      e.currentTarget.selectionStart === 0 &&
      e.currentTarget.selectionEnd === 0 &&
      chipsRef.current.length > 0
    ) {
      e.preventDefault();
      removeChip(chipsRef.current.length - 1);
    }
  };

  const openHref = (e: MouseEvent, href: string) => {
    const to = safePath(href);
    if (!to) {
      e.preventDefault();
      return;
    }
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return;
    }
    e.preventDefault();
    void navigate({ href: to });
  };

  const pages = list.data?.pages ?? [];
  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: InboxSearchItem[] = [];
    for (const p of list.data?.pages ?? []) {
      for (const it of p.items) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        out.push(it);
      }
    }
    return out;
  }, [list.data]);
  const total = pages[0]?.total ?? 0;
  const filtered = state.q.trim().length > 0;
  const settled = list.isSuccess;
  const allCount = pillCounts.all;
  const hasAnyInput = chips.length > 0 || text.trim().length > 0;

  const summary = !settled
    ? null
    : filtered
      ? `${total} ${total === 1 ? "match" : "matches"}`
      : total === 0
        ? "0 decisions"
        : `Showing 1-${items.length} of ${total}`;
  const pagerLabel = list.hasNextPage
    ? `Showing 1-${items.length} of ${decisionWord(total)}`
    : filtered
      ? `Showing all ${total} matching ${total === 1 ? "decision" : "decisions"}`
      : `Showing all ${decisionWord(total)}`;

  const errStatus =
    list.error instanceof ApiClientError && list.error.status > 0
      ? list.error.status
      : null;

  const parsedTokens = parseInboxQuery(state.q).tokens;

  return (
    <div
      className="oa-ib-wrap oa-ibd"
      data-inbox-page=""
      data-inbox-search-v2=""
      data-inbox-decisions=""
    >
      <div className="oa-ib-head">
        <h1 className="oa-ib-title">Inbox</h1>
      </div>

      <InboxTabBar
        scope="decisions"
        needsYouCount={me?.inbox?.needsYou}
        updatesCount={
          me?.inbox && me.inbox.unreadUpdates > 0
            ? me.inbox.unreadUpdates
            : undefined
        }
        openDecisionsCount={me?.inbox?.openDecisions}
        onSelect={(id) =>
          void navigate({
            to: "/inbox",
            search: toInboxUrlSearch({
              q: "",
              scope: id,
              group: "date",
              page: 1,
            }) as never,
          })
        }
      />

      <section aria-label="Decisions">
        <div className="oa-ibd-search-wrap" ref={wrapRef}>
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: the box forwards clicks to its input */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: click delegates focus to the input */}
          <div
            className={`oa-ibd-search-box${focused ? " is-focused" : ""}`}
            onClick={() => inputRef.current?.focus()}
          >
            <span className="oa-ibd-search-icon" aria-hidden="true">
              <svg
                viewBox="0 0 16 16"
                width="15"
                height="15"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                aria-hidden="true"
              >
                <circle cx="7" cy="7" r="4.5" />
                <path d="m10.5 10.5 3 3" />
              </svg>
            </span>
            {keyed(chips, (c) => c.label).map(({ x: chip, key: k, idx }) => {
              const { key, value } = chipParts(chip.label);
              return (
                <span
                  key={k}
                  className="oa-ibd-token"
                  data-decisions-token={chip.label}
                >
                  <span className="oa-ibd-token-key">{key}:</span>
                  <span className="oa-ibd-token-val">{value}</span>
                  <button
                    type="button"
                    className="oa-ibd-token-rm"
                    aria-label={`Remove ${chip.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeChip(idx);
                    }}
                  >
                    ×
                  </button>
                </span>
              );
            })}
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-label="Search decisions"
              aria-autocomplete="list"
              aria-expanded={showAc}
              aria-controls={showAc ? listboxId : undefined}
              className="oa-ibd-search-input"
              data-decisions-search=""
              value={text}
              placeholder="Search decisions, or filter with page:, is:, from:..."
              onFocus={(e) => {
                setFocused(true);
                setAcOpen(true);
                setCursor(e.currentTarget.selectionStart ?? text.length);
              }}
              onBlur={(e) => {
                const next = e.relatedTarget;
                if (next instanceof Node && wrapRef.current?.contains(next)) {
                  return;
                }
                setFocused(false);
                setAcOpen(false);
              }}
              onChange={(e) => {
                const val = e.currentTarget.value;
                const promoted = promoteCompletedQualifiers(
                  chipsRef.current,
                  val,
                  "trailing-space",
                );
                setAcOpen(true);
                setAcIdx(0);
                if (promoted.promoted) {
                  applyChipsAndText(promoted.chips, promoted.freeText, {
                    replace: true,
                  });
                  return;
                }
                textRef.current = val;
                fullRef.current = composeInboxQuery(chipsRef.current, val);
                setText(val);
                setCursor(e.currentTarget.selectionStart ?? val.length);
              }}
              onKeyUp={(e) =>
                setCursor(e.currentTarget.selectionStart ?? text.length)
              }
              onClick={(e) =>
                setCursor(e.currentTarget.selectionStart ?? text.length)
              }
              onKeyDown={onInputKeyDown}
            />
            {hasAnyInput && (
              <button
                type="button"
                className="oa-ibd-search-clear"
                data-decisions-clear=""
                onClick={(e) => {
                  e.stopPropagation();
                  clearAll();
                }}
              >
                Clear
              </button>
            )}
          </div>

          {showAc && (
            // biome-ignore lint/a11y/noStaticElementInteractions: keeps input focus while picking
            <div
              className="oa-ibd-ac"
              data-decisions-autocomplete=""
              onMouseDown={(e) => e.preventDefault()}
            >
              <div className="oa-ibd-ac-head">
                <span>
                  Matching pages
                  {pageFacets.data?.indexed !== undefined &&
                    ` (server-fetched · ${pageFacets.data.indexed.toLocaleString("en")} artifacts indexed)`}
                </span>
                <span>page:{needle}</span>
              </div>
              <div
                id={listboxId}
                role="listbox"
                aria-label="Matching pages"
                className="oa-ibd-ac-list"
              >
                {facets.length === 0 ? (
                  <div className="oa-ibd-ac-state">
                    {pageFacets.isPending || needle !== debouncedNeedle
                      ? "Loading pages…"
                      : "No matching pages"}
                  </div>
                ) : (
                  facets.map((f, i) => (
                    <button
                      key={f.id ?? f.value}
                      type="button"
                      role="option"
                      aria-selected={i === acIdx}
                      data-decisions-page-option={f.id ?? f.value}
                      className={`oa-ibd-ac-item${i === acIdx ? " is-selected" : ""}`}
                      onMouseEnter={() => setAcIdx(i)}
                      onClick={() => pickPage(f)}
                    >
                      <span className="oa-ibd-ac-left">
                        <span className="oa-ibd-ac-icon" aria-hidden="true">
                          <FileText size={13} />
                        </span>
                        <span className="oa-ibd-ac-text">
                          <span className="oa-ibd-ac-title">
                            {highlight(f.label, needle)}
                          </span>
                          {(f.folder || f.latestAt) && (
                            <span className="oa-ibd-ac-sub">
                              {[
                                f.folder,
                                f.latestAt
                                  ? `updated ${agoText(f.latestAt)}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="oa-ibd-ac-count">
                        {decisionWord(f.count)}
                      </span>
                    </button>
                  ))
                )}
              </div>
              <div className="oa-ibd-ac-foot">
                <div className="oa-ibd-ac-quals">
                  {qualifierChips.map((code) => (
                    <button
                      key={code}
                      type="button"
                      className="oa-ibd-ac-qual"
                      data-decisions-qualifier={code}
                      onClick={() => pickQualifier(code)}
                    >
                      {code}
                    </button>
                  ))}
                </div>
                <span>↑↓ navigate · ↵ apply · Esc close</span>
              </div>
            </div>
          )}
        </div>

        <div className="oa-ibd-filter-row">
          {/* biome-ignore lint/a11y/useSemanticElements: pill group without a fieldset border */}
          <div
            className="oa-ibd-pills"
            role="group"
            aria-label="Decision filter"
          >
            {DECISION_PILLS.map((p) => {
              const n = pillCounts[p.id];
              return (
                <button
                  key={p.id}
                  type="button"
                  className="oa-ibd-pill"
                  data-decision-filter={p.id}
                  aria-pressed={activePill === p.id}
                  onClick={() => selectPill(p.id)}
                >
                  <span>{p.label}</span>
                  {n !== undefined && (
                    <span className="oa-ibd-pill-count">{n}</span>
                  )}
                </button>
              );
            })}
          </div>
          {summary && (
            <div className="oa-ibd-summary" data-decisions-summary="">
              {summary}
            </div>
          )}
        </div>

        {list.isError && items.length === 0 ? (
          <div
            className="oa-ibd-error-card"
            role="alert"
            data-decisions-error=""
          >
            <div className="oa-ibd-error-badge">
              {errStatus ? `Load failed · ${errStatus}` : "Load failed"}
            </div>
            <p className="oa-ibd-empty-title">Couldn't load decisions.</p>
            <p className="oa-ibd-empty-sub">
              Your search filters are preserved. Retry to fetch the latest page
              from <code>inbox.search_v2</code>.
            </p>
            <button
              type="button"
              className="oa-ibd-btn"
              onClick={() => void list.refetch()}
            >
              Try again
            </button>
          </div>
        ) : list.isPending ? (
          <div className="oa-ibd-card" aria-busy="true">
            <span className="oa-sr">Loading…</span>
            <div className="oa-ibd-loading">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-[60px] rounded-md" />
              ))}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="oa-ibd-empty-card" data-decisions-empty="">
            {filtered ? (
              <>
                <p className="oa-ibd-empty-title">
                  No decisions match your current filters
                </p>
                <p className="oa-ibd-empty-sub">
                  Nothing matched{" "}
                  {keyed(parsedTokens, (t) => t.raw).map(
                    ({ x: tok, key, idx }) => (
                      <span key={key}>
                        {idx > 0 && " and "}
                        <code>{formatInboxQuery({ tokens: [tok] })}</code>
                      </span>
                    ),
                  )}
                  {allCount !== undefined
                    ? ` across ${decisionWord(allCount)}.`
                    : "."}
                </p>
                <button
                  type="button"
                  className="oa-ibd-btn"
                  data-decisions-clear-filters=""
                  onClick={clearAll}
                >
                  Clear filters
                </button>
              </>
            ) : (
              <p className="oa-ibd-empty-title">
                No decisions or open asks yet.
              </p>
            )}
          </div>
        ) : (
          <div className="oa-ibd-card">
            <ul className="oa-ibd-list" aria-label="Decisions">
              {items.map((item) => (
                <DecisionRow key={item.id} item={item} onOpen={openHref} />
              ))}
            </ul>
            <div className="oa-ibd-pager" data-decisions-pager="">
              <span>{pagerLabel}</span>
              {list.hasNextPage && (
                <button
                  type="button"
                  className="oa-ibd-btn"
                  data-decisions-more=""
                  disabled={list.isFetchingNextPage}
                  onClick={() => void list.fetchNextPage()}
                >
                  Show more
                </button>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

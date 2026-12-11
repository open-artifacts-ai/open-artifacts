import type { DecisionEntry } from "@oa/shared";
import { Button, Skeleton } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { type MouseEvent, useMemo, useState } from "react";
import { agoText, safePath } from "../foryou/model";
import { askerLabel } from "../inbox/askerLabel";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { MEASURE } from "../settings/ui";
import { AuthorFace } from "../viewer/comments/AuthorFace";
import { versionDate } from "../viewer/versionDate";
import { useDecisions } from "./api";

export type DecisionFilter = "all" | "mine" | "open" | "changed";

const FILTERS: { id: DecisionFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "mine", label: "Decided by me" },
  { id: "open", label: "Open asks" },
  { id: "changed", label: "Changed" },
];

/** Pure filter + instant search for the Decisions view (#2456 Phase 2 Slice A). */
export function filterDecisions(
  items: readonly DecisionEntry[],
  opts: {
    filter: DecisionFilter;
    query: string;
    artifactId?: string;
  },
): DecisionEntry[] {
  const q = opts.query.trim().toLowerCase();
  return items.filter((item) => {
    if (opts.artifactId && item.artifact.id !== opts.artifactId) return false;
    if (
      opts.filter === "mine" &&
      !(item.status === "decided" && item.decidedByMe)
    )
      return false;
    if (opts.filter === "open" && item.status !== "open") return false;
    if (opts.filter === "changed" && !(item.status === "decided" && item.was))
      return false;
    if (!q) return true;
    const haystack = [
      item.question,
      item.answer ?? "",
      item.artifact.title,
      item.was?.label ?? "",
      item.actor?.name ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

function useOpenHref() {
  const navigate = useNavigate();
  return (e: MouseEvent, href: string) => {
    const to = safePath(href);
    if (!to) {
      e.preventDefault();
      return;
    }
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    void navigate({ href: to });
  };
}

/**
 * Full decision history with client-side filters. Since #4358 it no longer has
 * its own route: it renders inside the legacy Inbox's Decisions tab when
 * `inbox.search_v2` is off (`embedded`), and Inbox > Decisions replaces it
 * when search is on.
 */
export function DecisionsPage({ embedded = false }: { embedded?: boolean }) {
  return embedded ? <DecisionsBody embedded /> : <DecisionsStandalone />;
}

function DecisionsStandalone() {
  useDocumentTitle("Decisions");
  return <DecisionsBody embedded={false} />;
}

function DecisionsBody({ embedded }: { embedded: boolean }) {
  const openHref = useOpenHref();
  const q = useDecisions(true);
  const [filter, setFilter] = useState<DecisionFilter>("all");
  const [query, setQuery] = useState("");
  const [artifactId, setArtifactId] = useState("");

  const items = q.data?.items ?? [];

  const pages = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      if (!map.has(item.artifact.id))
        map.set(item.artifact.id, item.artifact.title);
    }
    return [...map.entries()]
      .map(([id, title]) => ({ id, title }))
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [items]);

  const counts = useMemo(
    () => ({
      all: items.length,
      mine: items.filter((i) => i.status === "decided" && i.decidedByMe).length,
      open: items.filter((i) => i.status === "open").length,
      changed: items.filter((i) => i.status === "decided" && !!i.was).length,
    }),
    [items],
  );

  const visible = useMemo(
    () =>
      filterDecisions(items, {
        filter,
        query,
        artifactId: artifactId || undefined,
      }),
    [items, filter, query, artifactId],
  );

  return (
    <div className={embedded ? undefined : MEASURE} data-decisions-page="">
      {!embedded && (
        <div className="flex items-center gap-[var(--oa-space-3)]">
          <h1 className="text-[length:var(--oa-text-xl)] font-semibold">
            Decisions
          </h1>
        </div>
      )}

      <div
        className={`${embedded ? "" : "mt-[var(--oa-space-3)] "}mb-[var(--oa-space-3)] flex flex-col gap-2 sm:flex-row sm:items-center`}
      >
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search decisions, answers, or pages…"
          aria-label="Search decisions"
          data-decisions-search=""
          className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--oa-border)] bg-[var(--oa-surface)] px-3 text-[13.5px] text-[var(--oa-text)] placeholder:text-[var(--oa-text-muted)] focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)]"
        />
        {pages.length > 1 && (
          <select
            aria-label="Filter by page"
            data-decisions-page-filter=""
            value={artifactId}
            onChange={(e) => setArtifactId(e.target.value)}
            className="h-9 max-w-full rounded-lg border border-[var(--oa-border)] bg-[var(--oa-surface)] px-2.5 text-[13.5px] text-[var(--oa-text)] focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] sm:max-w-[220px]"
          >
            <option value="">All pages</option>
            {pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* biome-ignore lint/a11y/useSemanticElements: filter pill group without fieldset border */}
      <div
        role="group"
        aria-label="Decision filters"
        className="mb-[var(--oa-space-4)] flex flex-wrap gap-[var(--oa-space-2)]"
      >
        {FILTERS.map((f) => {
          const active = filter === f.id;
          const n = counts[f.id];
          return (
            <button
              key={f.id}
              type="button"
              data-decision-filter={f.id}
              aria-pressed={active}
              onClick={() => setFilter(f.id)}
              className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] ${
                active
                  ? "border-transparent bg-[var(--oa-accent)] text-[var(--oa-accent-text)]"
                  : "border-[var(--oa-border)] bg-[var(--oa-surface)] text-[var(--oa-text-2)] hover:bg-[var(--oa-sunken)] hover:text-[var(--oa-text)]"
              }`}
            >
              <span>{f.label}</span>
              {q.isSuccess && (
                <span className="font-[family-name:var(--oa-font-mono)] text-[11px] tabular-nums opacity-80">
                  {n}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {q.isError ? (
        <div
          role="alert"
          className="rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] px-5 py-8 text-center text-[var(--oa-text-2)]"
        >
          <p className="m-0 mb-3">Couldn't load decisions.</p>
          <Button variant="outline" size="sm" onClick={() => void q.refetch()}>
            Try again
          </Button>
        </div>
      ) : q.isPending ? (
        <div className="grid gap-2" aria-busy="true">
          <span className="sr-only">Loading…</span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-[76px] rounded-lg" />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <p
          data-decisions-empty=""
          className="m-0 rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] px-5 py-8 text-center text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]"
        >
          {items.length === 0
            ? "No decisions or open asks yet."
            : "No decisions match your current search or filter."}
        </p>
      ) : (
        <ul
          aria-label="Decisions"
          className="m-0 list-none overflow-hidden rounded-xl border border-[var(--oa-border)] bg-[var(--oa-surface)] p-0"
        >
          {visible.map((item) => {
            const href = safePath(item.href) ?? "/";
            const isOpen = item.status === "open";
            return (
              <li
                key={item.id}
                data-decision-entry={item.id}
                className="relative grid grid-cols-[24px_1fr] gap-3 border-b border-[var(--oa-divider)] px-4 py-3 text-[14px] last:border-b-0 hover:bg-[var(--oa-sunken)]"
                style={
                  isOpen
                    ? { boxShadow: "inset 3px 0 0 var(--oa-for-you-gold)" }
                    : undefined
                }
              >
                {item.actor ? (
                  <AuthorFace a={item.actor} />
                ) : (
                  <span
                    aria-hidden="true"
                    className="grid size-6 place-items-center rounded-full bg-[var(--oa-sunken)] text-[12px] text-[var(--oa-text-2)]"
                  >
                    {isOpen ? "?" : "✓"}
                  </span>
                )}
                <div className="min-w-0">
                  <a
                    href={href}
                    onClick={(e) => openHref(e, item.href)}
                    className="block leading-[1.35] font-medium text-[var(--oa-text)] no-underline outline-none break-words after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-[var(--oa-focus)] focus-visible:after:ring-inset"
                  >
                    {item.question}
                  </a>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    {isOpen ? (
                      <span className="inline-flex items-center rounded bg-[var(--oa-sunken)] px-1.5 py-px text-[12px] font-semibold text-[var(--oa-text-2)]">
                        Waiting on you
                      </span>
                    ) : (
                      <span
                        data-decision-answer=""
                        className="inline-flex items-center rounded bg-[var(--oa-success-soft)] px-1.5 py-px text-[12px] font-semibold text-[var(--oa-success-fg)] break-words"
                      >
                        ✓ {item.answer}
                      </span>
                    )}
                    {item.ownWords && (
                      <span className="inline-flex items-center rounded bg-[var(--oa-sunken)] px-1.5 py-px font-[family-name:var(--oa-font-mono)] text-[11px] text-[var(--oa-text-2)]">
                        Own words
                      </span>
                    )}
                    {item.was && (
                      <span
                        data-decision-was=""
                        className="text-[12px] text-[var(--oa-text-muted)]"
                      >
                        Was: {item.was.label}, {versionDate(item.was.at)}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] text-[var(--oa-text-muted)]">
                    <span className="font-medium text-[var(--oa-text-2)]">
                      {item.artifact.title}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {isOpen
                        ? askerLabel(item.actor)
                        : item.decidedByMe
                          ? "You decided"
                          : `${item.actor?.name ?? "Someone"} decided`}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{agoText(item.at)}</span>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

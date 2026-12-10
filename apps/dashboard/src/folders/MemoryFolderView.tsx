import {
  type ArtifactSummary,
  type Folder,
  type FolderDetail,
  MEMORY_LIMITS,
} from "@oa/shared";
import { Button, Skeleton } from "@oa/ui/shadcn";
import {
  ChevronRight,
  FileText,
  Folder as FolderIcon,
  Lock,
} from "lucide-react";
import { useRef, useState } from "react";
import { LoadError } from "../layout/LoadError";
import { AppLink } from "../library/AppLink";
import { relativeTime } from "../library/time";
import { PAGE } from "../library/ui";
import { MemoryLockedShare } from "./MemoryLockedShare";
import "./memoryUi.css";

function formatKb(bytes: number): string {
  const kb = bytes / 1024;
  return kb === Math.floor(kb) ? String(kb) : kb.toFixed(1);
}

function fillTone(pct: number): "" | " warn" | " danger" {
  if (pct >= 95) return " danger";
  if (pct >= 80) return " warn";
  return "";
}

/**
 * #3846 Sealed Library > Memory folder view (DoR K1HXhLzgqsb4pV48).
 * Rendered inside FolderView when `memory.enabled` is ON and `folder.kind === "sealed"`.
 */
export function MemoryFolderView({
  folder,
  spaceLabel,
  spaceRootHref,
  subfolders,
  pages,
  childrenPending,
  childrenError,
  childrenErrorObj,
  onRetryChildren,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
}: {
  folder: FolderDetail;
  spaceLabel: string;
  spaceRootHref: string;
  subfolders: readonly Folder[];
  pages: readonly ArtifactSummary[];
  childrenPending: boolean;
  childrenError: boolean;
  childrenErrorObj: unknown;
  onRetryChildren: () => void;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
}) {
  const [shareOpen, setShareOpen] = useState(false);
  const shareBtnRef = useRef<HTMLButtonElement>(null);

  const meta = folder.memory;
  const scope =
    meta?.scope ?? (folder.parentId === null ? "global" : "project");
  const alwaysOnCount = meta?.alwaysOnCount ?? 0;
  const alwaysOnChars = meta?.alwaysOnChars ?? 0;
  const alwaysOnLimit = meta?.alwaysOnLimit ?? MEMORY_LIMITS.alwaysOnChars;
  const itemCount = meta?.itemCount ?? pages.length;
  const itemLimit = meta?.itemLimit ?? MEMORY_LIMITS.scopeItems;
  const bytes = meta?.bytes ?? 0;
  const bytesLimit =
    meta?.bytesLimit ??
    (scope === "global"
      ? MEMORY_LIMITS.globalBytes
      : MEMORY_LIMITS.projectBytes);
  const projectKey = meta?.projectKey;
  const subStatsMap = meta?.subfolders;

  const alwaysPct = Math.min(
    100,
    Math.round((alwaysOnChars / Math.max(1, alwaysOnLimit)) * 100),
  );
  const scopePct = Math.min(
    100,
    Math.round(
      Math.max(
        itemCount / Math.max(1, itemLimit),
        bytes / Math.max(1, bytesLimit),
      ) * 100,
    ),
  );
  const scopeFull = itemCount >= itemLimit || bytes >= bytesLimit;
  const isEmpty =
    !childrenPending &&
    !childrenError &&
    subfolders.length === 0 &&
    pages.length === 0;

  return (
    <section
      className={PAGE}
      data-folder-view={folder.id}
      data-memory-folder={scope}
    >
      <div className="oa-mem-folder-card">
        {/* Breadcrumb trail */}
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center gap-1 text-[12.5px] text-[var(--oa-text-muted)]"
        >
          <AppLink
            href={spaceRootHref}
            className="rounded-[4px] px-[5px] py-[2px] text-[var(--oa-text-muted)] no-underline hover:bg-[var(--oa-surface-2)] hover:text-[var(--oa-text)]"
          >
            {spaceLabel}
          </AppLink>
          {folder.breadcrumb.map((crumb, idx) => {
            const isLast = idx === folder.breadcrumb.length - 1;
            return (
              <span
                key={crumb.id}
                className="inline-flex min-w-0 items-center gap-1"
              >
                <ChevronRight
                  className="size-3.5 flex-none"
                  aria-hidden="true"
                />
                {isLast ? (
                  <span
                    aria-current="page"
                    className="truncate px-1 py-[2px] font-medium text-[var(--oa-text)]"
                  >
                    {crumb.name}
                  </span>
                ) : (
                  <AppLink
                    href={`/f/${encodeURIComponent(crumb.id)}`}
                    className="truncate rounded-[4px] px-[5px] py-[2px] text-[var(--oa-text-muted)] no-underline hover:bg-[var(--oa-surface-2)] hover:text-[var(--oa-text)]"
                  >
                    {crumb.name}
                  </AppLink>
                )}
              </span>
            );
          })}
        </nav>

        {/* Sealed Memory header bar */}
        <div className="oa-mem-folder-bar" data-folder-header="">
          <div className="oa-mem-folder-title-wrap">
            <FolderIcon
              className="size-5 flex-none text-[var(--oa-text-muted)]"
              aria-hidden="true"
            />
            <h1>{folder.name}</h1>
            <span
              className="oa-mem-badge oa-mem-badge-sealed"
              data-memory-sealed-badge=""
            >
              <Lock aria-hidden="true" />
              Private to you, never shared
            </span>
          </div>
          <button
            ref={shareBtnRef}
            type="button"
            className="oa-mem-btn"
            aria-expanded={shareOpen}
            data-memory-share-btn=""
            onClick={() => setShareOpen((v) => !v)}
          >
            <Lock className="size-[13px] flex-none" aria-hidden="true" />
            Share
          </button>
        </div>

        {/* Locked Share popover */}
        {shareOpen && (
          <MemoryLockedShare
            variant="folder"
            returnFocusTo={shareBtnRef}
            onClose={() => setShareOpen(false)}
          />
        )}

        {/* Capacity / Always-on meter */}
        {scope === "global" ? (
          <div className="oa-mem-meter-box" data-memory-always-on-meter="">
            <div className="oa-mem-meter-top">
              <b>Always-on rules</b>
              <span
                className={`oa-mem-meter-nums${alwaysPct >= 95 ? " danger" : ""}`}
              >
                {alwaysOnChars.toLocaleString("en-US")} /{" "}
                {alwaysOnLimit.toLocaleString("en-US")} chars
              </span>
            </div>
            <div
              className="oa-mem-meter-track"
              role="progressbar"
              aria-label="Always-on memory characters"
              aria-valuenow={alwaysOnChars}
              aria-valuemin={0}
              aria-valuemax={alwaysOnLimit}
            >
              <div
                className={`oa-mem-meter-fill${fillTone(alwaysPct)}`}
                style={{ width: `${alwaysPct}%` }}
              />
            </div>
            <div className="oa-mem-meter-foot">
              <span>
                {alwaysOnChars >= alwaysOnLimit
                  ? `Always-on limit reached (${alwaysOnLimit.toLocaleString("en-US")} chars). Save as regular memory or trim an existing rule first.`
                  : `${alwaysOnCount} ${alwaysOnCount === 1 ? "rule" : "rules"} loaded at every session start`}
              </span>
              <span className="font-mono" data-memory-scope-count="">
                {itemCount} / {itemLimit} items · {formatKb(bytes)} /{" "}
                {formatKb(bytesLimit)} KB
              </span>
            </div>
          </div>
        ) : (
          <div className="oa-mem-meter-box" data-memory-project-meter="">
            <div className="oa-mem-meter-top">
              <b>Project scope capacity</b>
              <span
                className={`oa-mem-meter-nums${scopePct >= 95 ? " danger" : ""}`}
              >
                {itemCount} / {itemLimit} items · {formatKb(bytes)} /{" "}
                {formatKb(bytesLimit)} KB
              </span>
            </div>
            <div
              className="oa-mem-meter-track"
              role="progressbar"
              aria-label="Project memory capacity"
              aria-valuenow={scopePct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={`oa-mem-meter-fill${fillTone(scopePct)}`}
                style={{ width: `${scopePct}%` }}
              />
            </div>
            <div className="oa-mem-meter-foot">
              <span className="font-mono">{projectKey ?? folder.name}</span>
              <span>Project rules win on conflict with global rules</span>
            </div>
          </div>
        )}

        {/* Scope full refusal banner */}
        {scopeFull && (
          <div
            className="oa-mem-warn-strip"
            role="status"
            data-memory-scope-full=""
          >
            <b>
              Scope full: {itemCount} / {itemLimit} items ({formatKb(bytes)} /{" "}
              {formatKb(bytesLimit)} KB)
            </b>
            <span>
              Forget older memories in <code>{folder.name}</code> before saving
              new ones.
            </span>
          </div>
        )}

        {/* Error / loading / empty / lists */}
        {childrenError && (
          <LoadError
            title="Couldn't load memory contents."
            error={childrenErrorObj}
            onRetry={onRetryChildren}
          />
        )}

        {childrenPending && !childrenError && (
          <div
            className="grid gap-2"
            role="status"
            aria-busy="true"
            aria-label="Loading memory contents"
          >
            <Skeleton className="h-11" />
            <Skeleton className="h-11" />
            <Skeleton className="h-11" />
          </div>
        )}

        {isEmpty && (
          <div className="oa-mem-empty-box" data-memory-empty="">
            <b>No memories yet</b>
            <p>
              Connect an agent to <code>/memory/mcp</code> and ask it to
              remember a rule or project decision. Everything saved here stays
              private to you.
            </p>
          </div>
        )}

        {scope === "global" && subfolders.length > 0 && (
          <>
            <div className="oa-mem-sub-label">
              Projects ({subfolders.length})
            </div>
            <ul
              className="oa-mem-item-list"
              aria-label="Project memory folders"
              data-memory-projects=""
            >
              {subfolders.map((sub) => {
                const st = subStatsMap?.[sub.id];
                return (
                  <li
                    key={sub.id}
                    className="oa-mem-item-row oa-mem-item-row-link"
                    data-folder-row={sub.id}
                  >
                    <AppLink
                      href={`/f/${encodeURIComponent(sub.id)}`}
                      className="oa-mem-item-link"
                    >
                      <div className="oa-mem-item-left">
                        <FolderIcon aria-hidden="true" />
                        <div className="oa-mem-item-text">
                          <div className="oa-mem-item-title-line">
                            <span className="oa-mem-item-title">
                              {sub.name}
                            </span>
                            <span className="oa-mem-badge oa-mem-badge-sealed">
                              <Lock aria-hidden="true" />
                              Sealed
                            </span>
                          </div>
                          {st?.projectKey && (
                            <span className="oa-mem-item-sub font-mono">
                              {st.projectKey}
                            </span>
                          )}
                        </div>
                      </div>
                      {st && (
                        <span className="oa-mem-item-right">
                          {st.itemCount} {st.itemCount === 1 ? "item" : "items"}{" "}
                          · {formatKb(st.bytes)} KB
                        </span>
                      )}
                    </AppLink>
                  </li>
                );
              })}
            </ul>
          </>
        )}

        {pages.length > 0 && (
          <>
            <div className="oa-mem-sub-label">
              {scope === "global"
                ? `Global memories (${itemCount > pages.length ? `${pages.length} shown of ${itemCount}` : pages.length})`
                : `Project memories (${Math.max(itemCount, pages.length)})`}
            </div>
            <ul
              className="oa-mem-item-list"
              aria-label={
                scope === "global" ? "Global memories" : "Project memories"
              }
              data-memory-items=""
            >
              {pages.map((p) => {
                const itemMeta = meta?.items?.[p.id];
                const isAlwaysOn =
                  scope === "global" &&
                  Boolean(p.alwaysOn ?? itemMeta?.alwaysOn);
                const chars = p.chars ?? itemMeta?.chars;
                return (
                  <li
                    key={p.id}
                    className="oa-mem-item-row oa-mem-item-row-link"
                    data-memory-item={p.id}
                    data-memory-always-on={isAlwaysOn ? "true" : undefined}
                  >
                    <AppLink
                      href={`/a/${encodeURIComponent(p.id)}`}
                      className="oa-mem-item-link"
                    >
                      <div className="oa-mem-item-left">
                        <FileText aria-hidden="true" />
                        <div className="oa-mem-item-text">
                          <div className="oa-mem-item-title-line">
                            <span className="oa-mem-item-title">{p.title}</span>
                            {isAlwaysOn && (
                              <span
                                className="oa-mem-badge oa-mem-badge-memory"
                                data-memory-always-on-badge=""
                              >
                                Always-on
                              </span>
                            )}
                          </div>
                          <span className="oa-mem-item-sub">
                            {isAlwaysOn && typeof chars === "number"
                              ? `${chars.toLocaleString("en-US")} chars · `
                              : ""}
                            {p.description ? `${p.description} · ` : ""}v
                            {p.currentVersion} · Updated{" "}
                            {relativeTime(p.updatedAt)}
                          </span>
                        </div>
                      </div>
                    </AppLink>
                  </li>
                );
              })}
            </ul>
          </>
        )}

        {hasNextPage && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start"
            disabled={isFetchingNextPage}
            onClick={onLoadMore}
          >
            {isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        )}
      </div>
    </section>
  );
}

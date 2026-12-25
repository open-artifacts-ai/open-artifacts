import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap.ts";
import type { DesktopOs, QuickOpenItem } from "../types.ts";
import { UiIcon } from "./Icons.tsx";

export interface QuickOpenModalProps {
  os: DesktopOs;
  open: boolean;
  initialQuery?: string;
  items: readonly QuickOpenItem[];
  search?: (query: string) => Promise<QuickOpenItem[]>;
  onSelect: (id: string) => void;
  onClose: () => void;
}

const LISTBOX_ID = "oa-quickopen-list";

/**
 * Spotlight Quick Open palette (`⌘K` / `Ctrl+K`) matching Primary DoR v6 Screen 4.
 */
export function QuickOpenModal({
  os,
  open,
  initialQuery = "",
  search,
  items,
  onSelect,
  onClose,
}: QuickOpenModalProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useDialogFocusTrap(dialogRef, open, onClose);

  useEffect(() => {
    if (open) {
      setQuery(initialQuery);
      setSelectedIdx(0);
      inputRef.current?.focus();
    }
  }, [open, initialQuery]);

  const [results, setResults] = useState<QuickOpenItem[]>([]);
  const [status, setStatus] = useState("");
  useEffect(() => {
    setResults([]);
    setStatus("");
    const term = query.trim();
    if (!open || !search || !term) return;
    let live = true;
    setStatus("Searching workspace...");
    const timer = setTimeout(
      () =>
        void search(term).then(
          (rows) => {
            if (live) {
              setResults(rows);
              setStatus("");
            }
          },
          () => {
            if (live) setStatus("Workspace search unavailable.");
          },
        ),
      180,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, query, open]);
  if (!open) return null;

  const trimmed = query.trim().toLowerCase();
  const local = trimmed
    ? items.filter(
        (item) =>
          item.title.toLowerCase().includes(trimmed) ||
          (item.subtitle?.toLowerCase().includes(trimmed) ?? false),
      )
    : items;
  const filtered = [...local, ...results];
  const activeIdx =
    filtered.length > 0 ? Math.min(selectedIdx, filtered.length - 1) : -1;
  const activeDescendantId =
    activeIdx >= 0 ? `oa-quickopen-opt-${activeIdx}` : undefined;

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length > 0) {
        const step = e.key === "ArrowDown" ? 1 : -1;
        const next = (activeIdx + step + filtered.length) % filtered.length;
        setSelectedIdx(next);
        dialogRef.current
          ?.querySelectorAll('[role="option"]')
          [next]?.scrollIntoView?.({ block: "nearest" });
      }
      return;
    }
    if (e.key === "Enter" && activeIdx >= 0) {
      e.preventDefault();
      const target = filtered[activeIdx];
      if (target) onSelect(target.id);
    }
  };

  const shortcutLabel = os === "mac" ? "⌘K" : "Ctrl+K";

  return (
    <div className="oa-glass-scrim">
      <div
        ref={dialogRef}
        className="oa-spotlight"
        role="dialog"
        aria-modal="true"
        aria-label="Quick Open"
      >
        <div className="oa-spotlight-input-row">
          <UiIcon
            name="search"
            size={15}
            style={{ color: "var(--oa-text-muted)" }}
          />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            className="oa-spotlight-input"
            aria-label="Quick Open"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={LISTBOX_ID}
            aria-activedescendant={activeDescendantId}
            maxLength={200}
            placeholder="Search artifacts, tabs, folders, and commands..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={handleKeyDown}
          />
          <span className="oa-kbd">{shortcutLabel}</span>
        </div>

        <div id={LISTBOX_ID} role="listbox" aria-label="Quick Open results">
          {filtered.length === 0 ? (
            <div
              className="oa-sp-row"
              style={{ color: "var(--oa-text-muted)" }}
            >
              {status || "No matching artifacts or commands"}
            </div>
          ) : (
            filtered.map((item, idx) => {
              const iconName =
                item.kind === "tab"
                  ? "doc"
                  : item.kind === "export"
                    ? "share"
                    : item.kind === "instance"
                      ? "lib"
                      : "folder";
              const iconColor =
                item.kind === "tab" || item.kind === "instance"
                  ? "var(--oa-accent-fg)"
                  : item.kind === "folder" || item.kind === "artifact"
                    ? "var(--oa-success)"
                    : undefined;
              const isSelected = idx === activeIdx;
              return (
                <div
                  key={item.id}
                  id={`oa-quickopen-opt-${idx}`}
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  className={`oa-sp-row${isSelected ? " hi" : ""}`}
                  style={{
                    width: "100%",
                    borderLeft: 0,
                    borderRight: 0,
                    borderTop: 0,
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => onSelect(item.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect(item.id);
                    }
                  }}
                >
                  <span className="oa-sp-label">
                    <UiIcon
                      name={iconName}
                      size={14}
                      style={iconColor ? { color: iconColor } : undefined}
                    />
                    <span
                      className={
                        item.kind === "folder"
                          ? "oa-sp-folder"
                          : "oa-sp-command"
                      }
                    >
                      <strong>{item.title}</strong>
                      {item.subtitle && (
                        <span style={{ color: "var(--oa-text-muted)" }}>
                          {item.kind !== "folder" && "· "}
                          {item.subtitle}
                        </span>
                      )}
                      {item.version && (
                        <span className="oa-sp-version">· v{item.version}</span>
                      )}
                    </span>
                  </span>
                  {item.kind === "artifact" && !item.badge && isSelected && (
                    <span className="oa-kbd">↵</span>
                  )}
                  {item.badge &&
                    (item.badge === "Synced" ? (
                      <span className="oa-pill ok">{item.badge}</span>
                    ) : (
                      <span className="oa-kbd">{item.badge}</span>
                    ))}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

// #4513: the Global Command Palette (Cmd+K / Ctrl+K), behind `app.command_palette`.
// Design of record: artifact qa4kyjboqSssYV3C v1. Everything mounts only while
// the flag is on; off, none of this renders and no key listener exists.

import {
  CAPTURE_MEETINGS_FLAG,
  CAPTURE_URL_FLAG,
  type Me,
  PageSchema,
  R,
  SearchHitSchema,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  useCanUseChromeExtensionStatus,
  useChromeExtensionStatus,
} from "../api/chromeExtension";
import { api } from "../api/client";
import { useTopFolders } from "../api/folders";
import { useInboxSearch } from "../api/inbox-search";
import { useFlag, useOptionalFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { inboxTotalCount, safePath } from "../foryou/model";
import { isDecisionSearch } from "../inbox/searchModel";
import {
  useCreateDesign,
  useCreateDoc,
  useCreateSlides,
} from "../library/CreateArtifactMenu";
import { canMeCreate, useDocsCreationAllowed } from "../library/NewDoc";
import { Snippet } from "../library/Snippet";
import { relativeTime } from "../library/time";
import { useLibraryQuery } from "../library/useLibraryQuery";
import { toggleTheme } from "./actions";
import { desktopProviders } from "./desktop";
import {
  artifactItem,
  buildGroups,
  desktopItem,
  flatItems,
  folderItem,
  formatVisible,
  navItems,
  type PaletteAccess,
  type PaletteItem,
  quickActionItems,
  viewerItems,
} from "./groups";
import { PaletteIcon } from "./icons";
import { inLinkEdit, isMacPlatform, isPaletteKey } from "./shortcut";
import {
  closePalette,
  dismissPalette,
  mountPaletteHost,
  togglePalette,
  useCreateHost,
  usePaletteState,
  useViewerActions,
} from "./store";
import "./commandPalette.css";
import { canUseBus } from "../bus/access";
import {
  canRunChromeExtension,
  openChromeExtensionStore,
} from "../capture/chromeExtensionBrowser";
import { openMeetingCapture } from "../capture/meetingCaptureStore";
import { openUrlCapture } from "../capture/store";
import { usePaletteEnabled } from "../layout/shortcuts";

/** Typing waits this long before GET /api/v1/search (#4513). */
export const PALETTE_DEBOUNCE_MS = 150;

const SearchPage = PageSchema(SearchHitSchema);

/** The flag gate: off, nothing below mounts, so no listener exists. */
export function PaletteHost() {
  const on = usePaletteEnabled();
  return on ? <PaletteGate /> : null;
}

function PaletteGate() {
  const state = useMe();
  return state.status === "authed" ? <PaletteRoot me={state.me} /> : null;
}

/** What creating needs: the Library shell's context, and the real create flows. */
type PaletteCreate = {
  docs?: "on" | "needs_paid";
  canCreateArtifacts: boolean;
  canCreateFolder: boolean;
  newDoc: (title?: string) => void;
  newSlides: () => void;
  newDesign: () => void;
  newFolder?: () => void;
  upload?: () => void;
};

function PaletteRoot({ me }: { me: Me }) {
  const { open } = usePaletteState();
  const docsEnabled = useDocsCreationAllowed();
  // Where + New would create: the Library shell's context, else the caller's default.
  const host = useCreateHost();
  const canCreate = canMeCreate(me);
  const where = host ?? {
    docs: canCreate ? me.instance.docs : undefined,
    canCreateArtifacts: canCreate,
    canCreateFolder: false,
  };
  // The same create flows the + New menu runs. They live here, not in the dialog,
  // so a create (and Design's move-confirm) outlives the palette closing.
  const doc = useCreateDoc(where);
  const slides = useCreateSlides(where);
  const design = useCreateDesign(where);
  const create: PaletteCreate = {
    docs: docsEnabled ? where.docs : undefined,
    canCreateArtifacts: where.canCreateArtifacts !== false,
    canCreateFolder: where.canCreateFolder !== false && host !== null,
    newDoc: (title) => void doc.createDoc(title),
    newSlides: () => void slides.createSlides(),
    newDesign: () => void design.createDesign(),
    newFolder: host?.onNewFolder,
    upload: host?.onUploadFiles,
  };
  useEffect(() => mountPaletteHost(), []);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // An editor (Insert Link) or a page that handled the key keeps it.
      if (e.defaultPrevented || !isPaletteKey(e)) return;
      if (inLinkEdit(e.target)) return;
      e.preventDefault();
      if (e.target instanceof HTMLElement) togglePalette(e.target);
      else togglePalette();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <>
      {open ? <CommandPalette me={me} create={create} /> : null}
      {design.folderConfirm}
    </>
  );
}

function Highlight({ text, q }: { text: string; q: string }): ReactNode {
  const needle = q.trim();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const n = needle.toLowerCase();
  const out: ReactNode[] = [];
  let at = 0;
  for (let i = lower.indexOf(n); i !== -1; i = lower.indexOf(n, at)) {
    if (i > at) out.push(text.slice(at, i));
    out.push(<mark key={i}>{text.slice(i, i + n.length)}</mark>);
    at = i + n.length;
  }
  out.push(text.slice(at));
  return out;
}

function Row({
  item,
  index,
  active,
  q,
  onHover,
  onChoose,
}: {
  item: PaletteItem;
  index: number;
  active: boolean;
  q: string;
  onHover: (i: number) => void;
  onChoose: (i: number, newTab: boolean) => void;
}) {
  return (
    <button
      type="button"
      id={`oa-cp-row-${index}`}
      tabIndex={-1}
      role="option"
      aria-selected={active}
      data-row-idx={index}
      className={`oa-cp-row${active ? " active" : ""}`}
      onMouseMove={() => onHover(index)}
      onClick={(e) => onChoose(index, e.metaKey || e.ctrlKey)}
    >
      <span
        className={`oa-cp-row-icon${item.fmt ? ` ${item.fmt}` : ""}`}
        aria-hidden="true"
      >
        <PaletteIcon name={item.icon} />
      </span>
      <span className="oa-cp-row-main">
        <span className="oa-cp-row-title-line">
          <span className="oa-cp-row-title">
            <Highlight text={item.title} q={q} />
          </span>
          {item.folder && (
            <span className="oa-cp-folder-pill">{item.folder}</span>
          )}
        </span>
        {item.snippet ? (
          <span className="oa-cp-row-sub">
            <Snippet text={item.snippet} />
          </span>
        ) : item.sub ? (
          <span className="oa-cp-row-sub">
            <Highlight text={item.sub} q={q} />
          </span>
        ) : null}
      </span>
      <span className="oa-cp-row-right">
        {item.asks ? (
          <span className="oa-cp-ask-badge">{item.asks} ask</span>
        ) : null}
        {item.updatedAt && (
          <span className="oa-cp-time">{relativeTime(item.updatedAt)}</span>
        )}
        {item.shortcut && (
          <span
            className="oa-cp-shortcut"
            data-nav={item.kind === "nav" || undefined}
          >
            {item.shortcut.map((k) => (
              <kbd key={k} className="oa-cp-kbd">
                {k}
              </kbd>
            ))}
          </span>
        )}
        <span className="oa-cp-enter-hint" aria-hidden="true">
          ↵
        </span>
      </span>
    </button>
  );
}

function CommandPalette({ me, create }: { me: Me; create: PaletteCreate }) {
  const navigate = useNavigate();
  const mac = useMemo(isMacPlatform, []);
  // The phone sheet (< 640px) has a shorter prompt, as in the DoR.
  const phone = useMemo(
    () => window.matchMedia?.("(max-width: 639px)").matches ?? false,
    [],
  );
  const viewerActions = useViewerActions();
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [active, setActive] = useState(0);

  const guest = me.user.role === "guest";
  const designEnabled = useOptionalFlag("design.enabled");
  const unifyMarkdown = useOptionalFlag("docs.unify_markdown");
  const captureUrlEnabled = useOptionalFlag(CAPTURE_URL_FLAG);
  const meetingsCaptureEnabled = useFlag(CAPTURE_MEETINGS_FLAG);
  const canUseExt = useCanUseChromeExtensionStatus();
  const isChromeDesktop = useMemo(() => canRunChromeExtension(), []);
  const extEligible = create.canCreateArtifacts && canUseExt && isChromeDesktop;
  const extStatus = useChromeExtensionStatus(extEligible);
  const chromeExtensionOfferEnabled =
    extEligible && extStatus.data?.connected === false;
  const access: PaletteAccess = {
    guest,
    canUseBus: canUseBus(me),
    canCreateArtifacts: create.canCreateArtifacts,
    canCreateFolder: create.canCreateFolder,
    docs: create.docs,
    // Guests never see internal folders.
    foldersEnabled: !guest,
    designEnabled,
    unifyMarkdown,
    captureUrlEnabled,
    chromeExtensionOfferEnabled,
    meetingsCaptureEnabled,
  };

  useEffect(() => {
    input.current?.focus();
  }, []);

  // The search waits for typing to settle (fake timers drive this in tests).
  useEffect(() => {
    const t = query.trim();
    if (!t) {
      setDebounced("");
      return;
    }
    const id = setTimeout(() => setDebounced(t), PALETTE_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [query]);

  const trimmed = query.trim();
  const recentQ = useLibraryQuery({ scope: guest ? "shared" : "all" });
  const searchQ = useQuery({
    queryKey: ["palette", "search", debounced],
    enabled: debounced !== "",
    queryFn: ({ signal }) =>
      api.get(
        `${R.search}?${new URLSearchParams({ q: debounced, limit: "8" })}`,
        SearchPage,
        signal,
      ),
  });
  const searchDecisions = !guest && debounced !== "";
  const decisionsQ = useInboxSearch(
    {
      q: isDecisionSearch(debounced) ? debounced : `is:decided ${debounced}`,
      scope: "decisions",
      group: "date",
      page: 1,
      limit: 5,
    },
    searchDecisions,
  );
  const foldersQ = useTopFolders(undefined, {
    enabled: access.foldersEnabled,
  });
  const folders = foldersQ.data?.pages.flatMap((p) => p.items) ?? [];

  const settled = debounced === trimmed;
  const loading =
    trimmed !== "" &&
    (!settled || (searchQ.data === undefined && !searchQ.isError));

  const go = (href: string) => {
    const [to, qs] = href.split("?");
    void navigate({
      to,
      ...(qs ? { search: Object.fromEntries(new URLSearchParams(qs)) } : {}),
    } as never);
  };

  const [desktopRows, setDesktopRows] = useState<
    { id: string; label: string; items: PaletteItem[] }[]
  >([]);
  useEffect(() => {
    let live = true;
    const providers = desktopProviders();
    if (!providers.length) {
      setDesktopRows([]);
      return;
    }
    void Promise.all(
      providers.map(async (p) => {
        try {
          const items = await p.items(trimmed);
          return { id: p.id, label: p.label, items: items.map(desktopItem) };
        } catch {
          return { id: p.id, label: p.label, items: [] };
        }
      }),
    ).then((rows) => {
      if (live) setDesktopRows(rows);
    });
    return () => {
      live = false;
    };
  }, [trimmed]);

  const groups = (() => {
    const hits =
      trimmed && settled && (searchQ.data || searchQ.isError)
        ? (searchQ.data?.items ?? [])
            .filter((h) => formatVisible(h.format, access))
            .map((h) =>
              artifactItem(h, {
                snippet: h.snippet,
                folders: access.foldersEnabled,
              }),
            )
        : undefined;
    return buildGroups({
      query,
      inViewer: viewerActions.length > 0,
      viewer: viewerItems(viewerActions, mac),
      recent: (recentQ.data?.pages[0]?.items ?? [])
        .filter((a) => formatVisible(a.format, access))
        .map((a) => artifactItem(a, { folders: access.foldersEnabled })),
      hits,
      decisions:
        settled && searchDecisions && !decisionsQ.isPlaceholderData
          ? decisionsQ.data?.items.flatMap((item): PaletteItem[] => {
              const href = safePath(item.href);
              const d = item.decision;
              if (!href || d?.status !== "decided") return [];
              return [
                {
                  id: `past-${item.id}`,
                  kind: "nav",
                  icon: "history",
                  title: d.question,
                  sub: [item.artifact?.title, d.answer]
                    .filter(Boolean)
                    .join(" · "),
                  href,
                },
              ];
            })
          : undefined,
      loading,
      folders: folders.map(folderItem),
      desktop: desktopRows,
      nav: navItems(access, inboxTotalCount(me.inbox)),
      quick: quickActionItems(access, {
        newDoc: () => create.newDoc(),
        newSlides: create.newSlides,
        newDesign: create.newDesign,
        captureUrl: captureUrlEnabled ? () => openUrlCapture() : undefined,
        getChromeExtension: chromeExtensionOfferEnabled
          ? () => openChromeExtensionStore()
          : undefined,
        newFolder: create.newFolder,
        upload: create.upload,
        captureMeeting: meetingsCaptureEnabled
          ? () => {
              closePalette();
              openMeetingCapture();
            }
          : undefined,
        toggleTheme,
      }),
    });
  })();

  const empty =
    groups.length === 0 &&
    !loading &&
    !(searchDecisions && decisionsQ.isFetching);
  const fallbacks: PaletteItem[] = (() => {
    if (!empty) return [];
    const label = trimmed || "your query";
    const rows: PaletteItem[] = [
      {
        id: "fb-search",
        kind: "fallback",
        icon: "search",
        title: `Search full content for "${label}"`,
        sub: "Open /search with full-text indexing",
        href: `/search?q=${encodeURIComponent(trimmed)}`,
      },
    ];
    if (access.canCreateArtifacts && access.docs === "on" && trimmed)
      rows.push({
        id: "fb-new",
        kind: "fallback",
        icon: "plus",
        title: `Create new Doc "${label}"`,
        sub: "Start a blank document with this title",
        run: () => create.newDoc(trimmed),
      });
    return rows;
  })();

  const items = empty ? fallbacks : flatItems(groups);
  const at = Math.min(active, Math.max(items.length - 1, 0));
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query starts at the top
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    document
      .getElementById(`oa-cp-row-${at}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [at]);

  const choose = (i: number, newTab: boolean) => {
    const item = items[i];
    if (!item) return;
    closePalette();
    if (item.href) {
      if (newTab) window.open(item.href, "_blank", "noopener");
      else go(item.href);
    } else item.run?.(newTab);
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      dismissPalette();
    } else if (e.key === "ArrowDown" && items.length) {
      e.preventDefault();
      setActive((at + 1) % items.length);
    } else if (e.key === "ArrowUp" && items.length) {
      e.preventDefault();
      setActive((at - 1 + items.length) % items.length);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      // A focused button (Clear, Esc, Cancel) keeps its own Enter.
      if (e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      choose(at, e.metaKey || e.ctrlKey);
    } else if (e.key === "Tab") {
      // The dialog is modal: Tab cycles inside it.
      const f = [
        ...(dialog.current?.querySelectorAll<HTMLElement>(
          "input, button:not([tabindex='-1'])",
        ) ?? []),
      ];
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? i <= 0
          ? f.length - 1
          : i - 1
        : (i + 1) % f.length;
      e.preventDefault();
      f[next]?.focus();
    }
  };

  let row = 0;
  const footer = loading
    ? "Searching..."
    : empty
      ? "0 matches"
      : viewerActions.length > 0 && !trimmed
        ? mac
          ? "⌘⇧K in Docs editor"
          : "Ctrl+⇧K in Docs editor"
        : trimmed
          ? `${items.length} results`
          : `${Math.min(groups.find((g) => g.id === "recent")?.items.length ?? 0, 5)} recent`;

  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: the scrim click is a pointer shortcut; Esc is handled on the dialog
    <div
      className="oa-cp-backdrop"
      role="presentation"
      data-testid="command-palette-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) dismissPalette();
      }}
    >
      <div
        ref={dialog}
        className="oa-cp-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={onKeyDown}
      >
        <div className="oa-cp-input-row">
          <span className="oa-cp-input-icon" aria-hidden="true">
            <PaletteIcon name="search" />
          </span>
          <input
            ref={input}
            className="oa-cp-input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="oa-cp-body"
            aria-activedescendant={items.length ? `oa-cp-row-${at}` : undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              phone
                ? "Search or run a command..."
                : "Search artifacts, folders, or run a command..."
            }
            aria-label="Search artifacts, folders, or run a command"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query.length > 0 && (
            <button
              type="button"
              className="oa-cp-clear-btn"
              aria-label="Clear query"
              onClick={() => {
                setQuery("");
                input.current?.focus();
              }}
            >
              <svg
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className="oa-cp-esc-chip"
            aria-label="Close command palette"
            onClick={dismissPalette}
          >
            Esc
          </button>
          <button
            type="button"
            className="oa-cp-cancel-mobile"
            onClick={dismissPalette}
          >
            Cancel
          </button>
          {loading && (
            <div
              className="oa-cp-loading-bar active"
              data-testid="palette-loading-bar"
              aria-hidden="true"
            />
          )}
        </div>

        <div
          id="oa-cp-body"
          className="oa-cp-body"
          role="listbox"
          aria-label="Command palette results"
          aria-busy={loading}
        >
          {empty ? (
            <div className="oa-cp-empty" data-testid="palette-no-matches">
              <div className="oa-cp-empty-ico">
                <PaletteIcon name="search" />
              </div>
              <div className="oa-cp-empty-title">
                No matches for "{trimmed}"
              </div>
              <div className="oa-cp-empty-sub">
                Try a shorter keyword, check spelling, or run a full content
                search across all artifacts.
              </div>
              <div className="oa-cp-empty-actions">
                {fallbacks.map((item, i) => (
                  <Row
                    key={item.id}
                    item={item}
                    index={i}
                    active={i === at}
                    q=""
                    onHover={setActive}
                    onChoose={choose}
                  />
                ))}
              </div>
            </div>
          ) : (
            groups.map((g) => (
              <div className="oa-cp-group" key={g.id} data-group={g.id}>
                <div className="oa-cp-group-head">
                  <span>{g.label}</span>
                  {g.badge && (
                    <span className="oa-cp-group-badge">{g.badge}</span>
                  )}
                </div>
                {g.skeleton
                  ? [72, 58, 65].map((w) => (
                      <div
                        className="oa-cp-skel-row"
                        data-testid="palette-skeleton-row"
                        aria-hidden="true"
                        key={w}
                      >
                        <div
                          className="oa-cp-skel"
                          style={{
                            width: 24,
                            height: 24,
                            borderRadius: 5,
                            flex: "none",
                          }}
                        />
                        <div
                          style={{
                            flex: 1,
                            display: "flex",
                            flexDirection: "column",
                            gap: 5,
                          }}
                        >
                          <div
                            className="oa-cp-skel"
                            style={{ width: `${w}%`, height: 11 }}
                          />
                          <div
                            className="oa-cp-skel"
                            style={{
                              width: `${Math.max(30, w - 26)}%`,
                              height: 9,
                            }}
                          />
                        </div>
                      </div>
                    ))
                  : g.items.map((item) => {
                      const i = row++;
                      return (
                        <Row
                          key={item.id}
                          item={item}
                          index={i}
                          active={i === at}
                          q={trimmed}
                          onHover={setActive}
                          onChoose={choose}
                        />
                      );
                    })}
              </div>
            ))
          )}
        </div>

        <footer className="oa-cp-footer">
          <div className="oa-cp-footer-hints">
            <span className="oa-cp-footer-item">
              <kbd className="oa-cp-kbd">↑↓</kbd> Navigate
            </span>
            <span className="oa-cp-footer-item">
              <kbd className="oa-cp-kbd">↵</kbd> Open
            </span>
            <span className="oa-cp-footer-item">
              <kbd className="oa-cp-kbd">{mac ? "⌘↵" : "Ctrl ↵"}</kbd> New tab
            </span>
            <span className="oa-cp-footer-item">
              <kbd className="oa-cp-kbd">Esc</kbd> Close
            </span>
          </div>
          <span className="oa-cp-footer-meta">{footer}</span>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

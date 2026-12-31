// #4513: what the palette lists, as pure functions of its inputs (so the
// ordering, the access gates and the flag gates are testable without a DOM).
import {
  type ArtifactSummary,
  type Folder,
  type Format,
  NAV_SHORTCUT,
  viewerPath,
} from "@oa/shared";
import type { PaletteProviderItem } from "./desktop";
import type { ViewerAction } from "./store";

export type IconName =
  | "doc"
  | "slides"
  | "html"
  | "design"
  | "folder"
  | "nav"
  | "plus"
  | "share"
  | "pdf"
  | "link"
  | "comment"
  | "history"
  | "theme"
  | "tab"
  | "search"
  | "meeting"
  | "browser-clip";

export type PaletteItem = {
  id: string;
  kind: "artifact" | "folder" | "nav" | "action" | "desktop" | "fallback";
  icon: IconName;
  /** Format colour class for artifact rows. */
  fmt?: string;
  title: string;
  /** Plain secondary line. */
  sub?: string;
  /** Server snippet carrying SNIPPET_MARK runs (artifact hits). */
  snippet?: string;
  updatedAt?: string;
  /** Folder pill (artifact rows; never for guests). */
  folder?: string;
  /** Open asks for the caller: the "N ask" badge. */
  asks?: number;
  shortcut?: string[];
  /** An in-app path: Enter navigates, Cmd/Ctrl+Enter opens it in a new tab. */
  href?: string;
  /** Anything else; `newTab` is true for Cmd/Ctrl+Enter. */
  run?: (newTab: boolean) => void;
  /** Only shown when the search query matches; omitted from the empty-query list (#6011). */
  searchOnly?: boolean;
};

export type PaletteGroup = {
  id: string;
  label: string;
  badge?: string;
  items: PaletteItem[];
  /** Shimmer rows stand in for items still loading. */
  skeleton?: boolean;
};

export type PaletteAccess = {
  guest: boolean;
  canUseBus: boolean;
  /** What the + New menu would offer here (its own gates, #4513). */
  canCreateArtifacts: boolean;
  canCreateFolder: boolean;
  docs?: "on" | "needs_paid";
  foldersEnabled: boolean;
  designEnabled: boolean;
  captureUrlEnabled?: boolean;
  chromeExtensionOfferEnabled?: boolean;
  meetingsCaptureEnabled?: boolean;
  unifyMarkdown?: boolean;
};

const FMT_ICON: Partial<Record<Format, IconName>> = {
  doc: "doc",
  slides: "slides",
  html: "html",
  design: "design",
};

export const formatIcon = (f: Format): IconName => FMT_ICON[f] ?? "doc";

/** Design rows obey their flag; a hit in a gated format is dropped. */
export const formatVisible = (f: Format, a: PaletteAccess): boolean =>
  f !== "design" || a.designEnabled;

/** Go-to rows. Guests only get their shared home; flags and roles gate the rest. */
export function navItems(
  a: Pick<PaletteAccess, "guest" | "canUseBus">,
  inboxCount?: number,
): PaletteItem[] {
  const go = (
    id: string,
    title: string,
    sub: string,
    href: string,
  ): PaletteItem => ({
    id: `nav-${id}`,
    shortcut: NAV_SHORTCUT[id],
    kind: "nav",
    icon: "nav",
    title,
    sub,
    href,
  });
  if (a.guest)
    return [
      go("shared", "Go to Shared with you", "Pages shared with you", "/shared"),
    ];
  const out: PaletteItem[] = [
    go("library", "Go to Library", "All artifacts and folders", "/"),
    go(
      "inbox",
      "Go to Inbox",
      inboxCount
        ? `${inboxCount} item${inboxCount === 1 ? "" : "s"} in your inbox`
        : "Asks, updates and decisions",
      "/inbox",
    ),
    go(
      "decisions",
      "Go to Decisions",
      "Recorded decisions across artifacts",
      "/inbox?q=is%3Adecided",
    ),
  ];
  if (a.canUseBus)
    out.push(
      go(
        "agents",
        "Go to Agents",
        "Connected coding agents and status",
        "/agents",
      ),
    );
  out.push(
    go(
      "settings",
      "Go to Settings",
      "Members, billing, and workspace",
      "/settings/profile",
    ),
  );
  out.push(
    go("memory", "Go to Memory", "Shared memory for your agents", "/memory"),
  );
  out.push(go("archived", "Go to Archived", "Archived artifacts", "/archived"));
  out.push(
    go("trash", "Go to Trash", "Deleted items kept for 30 days", "/trash"),
  );
  return out;
}

export type QuickActionHandlers = {
  newDoc: () => void;
  newSlides: () => void;
  newDesign: () => void;
  /** Present only where the Library shell can open its New folder dialog. */
  newFolder?: () => void;
  /** Present only where the Library shell can open its file picker. */
  upload?: () => void;
  /** #5722: open the URL Quick Capture dialog when `capture.url` is on. */
  captureUrl?: () => void;
  /** #6011: open the Chrome Web Store listing when `capture.chrome_extension` is on. */
  getChromeExtension?: () => void;
  /** Present only while `capture.meetings` is on. */
  captureMeeting?: () => void;
  toggleTheme: () => void;
};

/**
 * Quick actions, in the DoR's order, each under the gate the + New menu puts on
 * it: Doc (docs on), Slides, Design (`design.enabled`), New
 * folder (may create folders, shell present), Upload (may
 * create, shell present). Theme is for anyone.
 */
export function quickActionItems(
  a: PaletteAccess,
  h: QuickActionHandlers,
): PaletteItem[] {
  const out: PaletteItem[] = [];
  const row = (
    id: string,
    icon: IconName,
    title: string,
    sub: string,
    run: () => void,
  ) => out.push({ id, kind: "action", icon, title, sub, run });
  if (a.canCreateArtifacts && a.docs === "on")
    row(
      "qa-doc",
      "plus",
      "New Doc",
      "Start a collaborative document",
      h.newDoc,
    );
  if (a.canCreateArtifacts)
    row(
      "qa-slides",
      "plus",
      "New Slides",
      "Create a presentation deck",
      h.newSlides,
    );
  if (a.canCreateArtifacts && a.designEnabled)
    row(
      "qa-design",
      "plus",
      "New Design",
      "Open an HTML artboard canvas",
      h.newDesign,
    );
  if (a.canCreateArtifacts && a.captureUrlEnabled && h.captureUrl)
    row(
      "qa-capture-url",
      "link",
      "Save from URL",
      "Save an article or PDF privately",
      h.captureUrl,
    );
  if (
    a.canCreateArtifacts &&
    a.chromeExtensionOfferEnabled &&
    h.getChromeExtension
  )
    out.push({
      id: "qa-chrome-extension",
      kind: "action",
      icon: "browser-clip",
      title: "Get the Chrome extension",
      sub: "Clip pages from your browser",
      searchOnly: true,
      run: h.getChromeExtension,
    });
  if (a.canCreateArtifacts && a.meetingsCaptureEnabled && h.captureMeeting)
    row(
      "qa-meeting",
      "meeting",
      "Meeting transcript",
      "Paste text or import a transcript",
      h.captureMeeting,
    );
  if (a.foldersEnabled && a.canCreateFolder && h.newFolder)
    row(
      "qa-folder",
      "folder",
      "New Folder",
      "Organize artifacts in your library",
      h.newFolder,
    );
  if (a.canCreateArtifacts && h.upload)
    row(
      "qa-upload",
      "pdf",
      "Upload files",
      a.unifyMarkdown
        ? "Import PDF, HTML, Docs (.md), or images"
        : "Import PDF, HTML, Markdown, or images",
      h.upload,
    );
  row(
    "qa-theme",
    "theme",
    "Toggle Light / Dark theme",
    "Switch appearance",
    h.toggleTheme,
  );
  return out;
}

export function viewerItems(
  actions: readonly ViewerAction[],
  mac: boolean,
): PaletteItem[] {
  return actions.map((v) => ({
    id: `va-${v.id}`,
    kind: "action" as const,
    icon: v.icon,
    title: v.title,
    sub: v.sub,
    shortcut: v.shortcut
      ? mac
        ? v.shortcut.mac
        : v.shortcut.other
      : undefined,
    run: () => v.run(),
  }));
}

export const artifactItem = (
  a: ArtifactSummary,
  opts: { snippet?: string; folders?: boolean } = {},
): PaletteItem => ({
  id: `art-${a.id}`,
  kind: "artifact",
  icon: formatIcon(a.format),
  fmt: `fmt-${formatIcon(a.format)}`,
  title: a.title,
  snippet: opts.snippet,
  updatedAt: a.updatedAt,
  folder: opts.folders ? a.folder?.name : undefined,
  asks: a.asksForYou || undefined,
  href: viewerPath(a.id),
});

export const folderItem = (f: Folder): PaletteItem => ({
  id: `fld-${f.id}`,
  kind: "folder",
  icon: "folder",
  title: f.name,
  sub: "Folder",
  href: `/f/${encodeURIComponent(f.id)}`,
});

export const desktopItem = (p: PaletteProviderItem): PaletteItem => ({
  id: `dt-${p.id}`,
  kind: "desktop",
  icon: "tab",
  title: p.title,
  sub: p.sub,
  run: (newTab) => p.onSelect(newTab),
});

const match = (q: string, ...parts: (string | undefined)[]) =>
  parts.some((p) => p?.toLowerCase().includes(q));

export type BuildInput = {
  query: string;
  /** In the artifact viewer: its actions come first. */
  viewer: PaletteItem[];
  inViewer: boolean;
  recent: PaletteItem[];
  /** Server hits for the (debounced) query; undefined until they arrive. */
  hits: PaletteItem[] | undefined;
  decisions?: PaletteItem[];
  /** The query is waiting on the debounce or the request. */
  loading: boolean;
  folders: PaletteItem[];
  desktop: { id: string; label: string; items: PaletteItem[] }[];
  nav: PaletteItem[];
  quick: PaletteItem[];
};

/** The visible groups, in order. Empty means "No Matches". */
export function buildGroups(i: BuildInput): PaletteGroup[] {
  const q = i.query.trim().toLowerCase();
  const groups: PaletteGroup[] = [];
  const add = (g: PaletteGroup) => {
    if (g.skeleton || g.items.length) groups.push(g);
  };

  if (!q) {
    add({
      id: "viewer",
      label: "Current artifact",
      badge: "Contextual",
      items: i.viewer,
    });
    add({
      id: "recent",
      label: "Recent artifacts",
      items: i.recent.slice(0, i.inViewer ? 3 : 5),
    });
    for (const d of i.desktop)
      add({ id: `desktop-${d.id}`, label: d.label, items: d.items });
    if (!i.inViewer)
      add({
        id: "quick",
        label: "Quick actions",
        items: i.quick.filter((item) => !item.searchOnly).slice(0, 4),
      });
    add({ id: "nav", label: "Navigation", items: i.nav.slice(0, 5) });
    return groups;
  }

  add({
    id: "viewer",
    label: "Current artifact",
    badge: "Contextual",
    items: i.viewer.filter((v) => match(q, v.title, v.sub)),
  });
  if (i.loading && !i.hits) {
    groups.push({
      id: "artifacts",
      label: "Artifacts",
      badge: "Searching...",
      items: [],
      skeleton: true,
    });
  } else {
    const hits = i.hits ?? [];
    add({
      id: "artifacts",
      label: "Artifacts",
      badge: i.loading
        ? "Searching..."
        : `${hits.length} match${hits.length === 1 ? "" : "es"}`,
      items: hits,
    });
  }
  add({ id: "decisions", label: "Past decisions", items: i.decisions ?? [] });
  add({
    id: "folders",
    label: "Folders",
    items: i.folders.filter((f) => match(q, f.title)),
  });
  for (const d of i.desktop)
    add({ id: `desktop-${d.id}`, label: d.label, items: d.items });
  add({
    id: "nav",
    label: "Navigation",
    items: i.nav.filter((n) => match(q, n.title, n.sub)),
  });
  add({
    id: "quick",
    label: "Quick actions",
    items: i.quick.filter((n) => match(q, n.title, n.sub)),
  });
  return groups;
}

export const flatItems = (groups: PaletteGroup[]): PaletteItem[] =>
  groups.flatMap((g) => g.items);

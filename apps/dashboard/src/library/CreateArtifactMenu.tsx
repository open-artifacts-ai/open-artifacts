// Shared Create Artifact Menu (Design of Record v2: Vi3h2zUWV3yYwz5R).
// Leo's recorded decisions (2026-12-09):
// - Thread NnNPrp6JoY2XZVvi: opt_a_sidebar_plus -> Sidebar Library [+] + Library Header v2 + New
// - Thread S8cHEBtsNa6jTysa: upload_and_folder -> Upload files + New folder below hairline divider
import {
  type AccessChangePreview,
  PublishResultSchema,
  R,
  SLIDES_MANIFEST_PATH,
  type SlidesManifest,
} from "@oa/shared";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Palette } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { api } from "../api/client";
import {
  fileCreatedArtifactInFolder,
  fk,
  isAccessChangePreview,
  moveArtifactFolderRequest,
} from "../api/folders";
import { qk } from "../api/queries";
import { useFlag, useOptionalFlag } from "../api/useFlag";
import {
  AccessPreviewBox,
  folderPreviewError,
  hasAccessChanges,
} from "../folders/accessSummary";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { markFresh, NEW_DOC_TOAST } from "../viewer/doc/fresh";
import { DOCS_GATE_TITLE, DocsGateBody } from "./NewDoc";
import "./createArtifactMenu.css";

/** Native Design creation endpoint matching PR #4221 (`DESIGN_CREATE_PATH`). */
const DESIGN_CREATE_PATH = "/api/v1/design";

/** Native Design creation response matching PR #4221 (`DesignCommitSchema`). */
const DesignCreateResultSchema = z.object({
  format: z.literal("design"),
  id: z.string(),
  version: z.number().int().positive(),
  url: z.string(),
});

const STARTER_SLIDES_MANIFEST: SlidesManifest = {
  schemaVersion: 1,
  assets: [],
  slides: [
    {
      id: "title",
      title: "Untitled slides",
      text: "Add slides or ask an agent to build your deck.",
      alt: [],
    },
  ],
};

const STARTER_SLIDES_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Untitled slides</title>
<style>
  :root { color-scheme: light dark; --bg: #ffffff; --fg: #15181c; --muted: #5f6670; --accent: #ea580c; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #17191d; --fg: #e9ebee; --muted: #9097a1; --accent: #fb923c; } }
  :root[data-theme="dark"] { --bg: #17191d; --fg: #e9ebee; --muted: #9097a1; --accent: #fb923c; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--fg); font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { height: 100%; display: grid; place-items: center; padding: 8vw; text-align: center; }
  h1 { margin: 0 0 12px; font-size: clamp(28px, 5vw, 56px); font-weight: 650; letter-spacing: -0.025em; }
  p { margin: 0; font-size: clamp(15px, 2vw, 22px); color: var(--muted); max-width: 42ch; }
</style>
</head>
<body>
  <main>
    <section data-slide-id="title">
      <h1>Untitled slides</h1>
      <p>Add slides or ask an agent to build your deck.</p>
    </section>
  </main>
</body>
</html>`;

const PlusSvg = ({
  size,
  strokeWidth,
}: {
  size: number;
  strokeWidth: number;
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    aria-hidden="true"
  >
    <path d="M8 3v10M3 8h10" />
  </svg>
);

const DocSvg = () => (
  <svg
    width="15"
    height="15"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4 2h5.5L13 5.5V14H4V2Z" />
    <path d="M9.5 2v3.5H13M6 8h4.5M6 10.5h3.5" />
  </svg>
);

const SlidesSvg = () => (
  <svg
    width="15"
    height="15"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="2" y="3" width="12" height="8" rx="1.5" />
    <path d="M8 11v3M5.5 14h5M5 6.5h6" />
  </svg>
);

/**
 * Quiet right-aligned Beta pill on the "New design" item in every + New menu
 * (Design of Record r46pc5wLrD73YuFX).
 */
export function DesignBetaPill() {
  // The leading space keeps the accessible name "New design Beta".
  return (
    <>
      {" "}
      <span className="oa-beta-pill" data-beta-pill="">
        Beta
      </span>
    </>
  );
}

const UploadSvg = () => (
  <svg
    width="15"
    height="15"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M8 11V3M5 6l3-3 3 3M3 12.5h10" />
  </svg>
);

const FolderSvg = () => (
  <svg
    width="15"
    height="15"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5Z" />
  </svg>
);

function useIsPhoneViewport(maxWidth = 520): boolean {
  const [phone, setPhone] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(`(max-width: ${maxWidth}px)`).matches
      : false,
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia(`(max-width: ${maxWidth}px)`);
    const update = () => setPhone(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [maxWidth]);
  return phone;
}

type MenuItemDef = {
  id: "doc" | "slides" | "design" | "upload" | "folder" | "browse-examples";
  group: "primary" | "secondary" | "tertiary";
  iconClass: "doc" | "slides" | "design" | "util";
  icon: ReactNode;
  name: string;
  /** Short name for the trigger tooltip ("New Doc, Slides, Design..."). Defaults to `name`. */
  tooltipName?: string;
  hint: string;
  /** Right-aligned pill after the text (the Design item's Beta pill). */
  badge?: ReactNode;
  ariaDisabled?: boolean;
  onSelect: () => void;
};

export interface CreateArtifactMenuSharedProps {
  /** Instance docs availability from `/me` (`"on"`, `"needs_paid"`, or undefined when off). */
  docs?: "on" | "needs_paid";
  /** Whether the user is allowed to create new artifacts (Doc, Slides, Design) here. Defaults to `true`. */
  canCreateArtifacts?: boolean;
  /** Target space when publishing new artifacts. */
  spaceId?: string;
  /** Target folder when creating inside an open folder. */
  folderId?: string;
  /** Folder display name for the bottom context footer ("Creates in <folder>"). */
  folderName?: string;
  /** Whether the user is allowed to create folders (combined with `folders.enabled` flag). */
  canCreateFolder?: boolean;
  /** Called when `docs === "needs_paid"` and an inline DocsGate note is mounted on the page. */
  onGate?: () => void;
  /** Called when the user picks Upload files. */
  onUploadFiles?: () => void;
  /** Called when the user picks New folder. */
  onNewFolder?: () => void;
  /** Optional custom handler for Design creation when `design.enabled` is ON. */
  onCreateDesign?: () => void | Promise<void>;
}

export interface CreateArtifactMenuProps extends CreateArtifactMenuSharedProps {
  /** Entry point variant: inline sidebar `[+]` or Library Header v2 `+ New ▾`. */
  trigger: "sidebar" | "header";
  /**
   * Mobile sidebar drawer override: opens the layout-level bottom sheet while
   * keeping the trigger mounted until an item is chosen so Escape can restore
   * focus directly to the sidebar `[+]` button.
   */
  onMobileSidebarOpen?: (triggerEl: HTMLButtonElement | null) => void;
  /** Whether the layout-hosted mobile sheet opened from this sidebar trigger is currently open. */
  mobileSidebarExpanded?: boolean;
}

/**
 * Creates a native Design ("Untitled design") and files it into `folderId`
 * when given, asking before a move would widen access. Shared by every + New
 * menu: the header/sidebar CreateArtifactMenu and FolderView's legacy menu
 * and mobile sheet (Design of Record r46pc5wLrD73YuFX).
 */
export function useCreateDesign({
  spaceId,
  folderId,
  folderName,
  onCreateDesign,
}: Pick<
  CreateArtifactMenuSharedProps,
  "spaceId" | "folderId" | "folderName" | "onCreateDesign"
>) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [pendingFolderConfirm, setPendingFolderConfirm] =
    useState<PendingFolderConfirm | null>(null);

  const createDesign = useCallback(async () => {
    if (onCreateDesign) {
      await onCreateDesign();
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const made = await api.send(
        "POST",
        DESIGN_CREATE_PATH,
        {
          requestId: crypto.randomUUID(),
          title: "Untitled design",
          template: "blank",
          ...(spaceId ? { spaceId: spaceId } : {}),
        },
        DesignCreateResultSchema,
      );
      let fileError: unknown = null;
      if (folderId) {
        try {
          const filed = await fileCreatedArtifactInFolder(made.id, folderId);
          if (filed.status === "needs_confirm") {
            void qc.invalidateQueries({ queryKey: ["artifacts"] });
            setPendingFolderConfirm({
              artifactId: made.id,
              title: "Untitled design",
              folderId: folderId,
              folderName: folderName,
              preview: filed.preview,
            });
            return;
          }
        } catch (err) {
          fileError = err;
        }
      }
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      if (folderId) {
        void qc.invalidateQueries({ queryKey: fk.all });
        void qc.invalidateQueries({ queryKey: qk.artifact(made.id) });
        void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
      }
      await navigate({ to: `/a/${made.id}` } as never);
      if (fileError) {
        toast({
          title: "Created design canvas, but couldn't file it into the folder.",
          description: folderPreviewError(fileError).message,
          tone: "warning",
        });
      } else {
        toast({
          title: "Created design canvas.",
          tone: "neutral",
        });
      }
    } catch (e) {
      toast({
        title: "Couldn't create the design.",
        description: e instanceof Error ? e.message : undefined,
        tone: "danger",
      });
    } finally {
      setBusy(false);
    }
  }, [busy, folderId, folderName, navigate, onCreateDesign, qc, spaceId]);

  const folderConfirm = pendingFolderConfirm ? (
    <PendingFolderConfirmModal
      key={pendingFolderConfirm.artifactId}
      pending={pendingFolderConfirm}
      onPreviewChange={(preview) =>
        setPendingFolderConfirm((cur) => (cur ? { ...cur, preview } : null))
      }
      onClear={() => setPendingFolderConfirm(null)}
    />
  ) : null;

  return {
    createDesign,
    busy,
    pendingFolderConfirm,
    setPendingFolderConfirm,
    folderConfirm,
  };
}

/**
 * Creates a blank Doc (in the target space and folder when given) and opens it.
 * Shared by the + New menus and the command palette (#4513). A needs_paid
 * instance never creates: it calls `props.onGate` or `openGate` instead.
 */
export function useCreateDoc(
  props: Pick<
    CreateArtifactMenuSharedProps,
    "docs" | "spaceId" | "folderId" | "onGate"
  >,
  openGate: () => void = () => {},
) {
  const docsEnabled = useFlag("docs.enabled");
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const createDoc = useCallback(
    async (title = "Untitled") => {
      if (props.docs === "needs_paid") {
        if (props.onGate) {
          props.onGate();
          toast({
            title: "New doc is off on this instance. The note says why.",
            tone: "warning",
          });
        } else {
          openGate();
        }
        return;
      }
      if (!docsEnabled || props.docs !== "on") return;
      if (busy) return;
      setBusy(true);
      try {
        const made = await api.send(
          "POST",
          R.artifacts,
          {
            format: "doc",
            title,
            content: "",
            ...(props.spaceId ? { spaceId: props.spaceId } : {}),
            ...(props.folderId ? { folderId: props.folderId } : {}),
          },
          PublishResultSchema,
        );
        void qc.invalidateQueries({ queryKey: ["artifacts"] });
        if (props.folderId)
          void qc.invalidateQueries({ queryKey: ["folders"] });
        markFresh(made.id);
        await navigate({ to: `/a/${made.id}` } as never);
        toast({
          title: "Type a title, then press Enter to start writing.",
          tone: "neutral",
          id: NEW_DOC_TOAST,
        });
      } catch (e) {
        toast({
          title: "Couldn't create the doc.",
          description: e instanceof Error ? e.message : undefined,
          tone: "danger",
        });
      } finally {
        setBusy(false);
      }
    },
    [busy, docsEnabled, navigate, openGate, props, qc],
  );
  return { createDoc, busy };
}

/** Creates a starter Slides deck and opens it (shared with the command palette, #4513). */
export function useCreateSlides(
  props: Pick<CreateArtifactMenuSharedProps, "spaceId" | "folderId">,
) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const createSlides = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const made = await api.send(
        "POST",
        R.artifacts,
        {
          format: "slides",
          title: "Untitled slides",
          entry: "index.html",
          files: {
            "index.html": STARTER_SLIDES_HTML,
            [SLIDES_MANIFEST_PATH]: JSON.stringify(
              STARTER_SLIDES_MANIFEST,
              null,
              2,
            ),
          },
          ...(props.spaceId ? { spaceId: props.spaceId } : {}),
          ...(props.folderId ? { folderId: props.folderId } : {}),
        },
        PublishResultSchema,
      );
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      if (props.folderId) void qc.invalidateQueries({ queryKey: ["folders"] });
      await navigate({ to: `/a/${made.id}` } as never);
      toast({
        title: "Created slide deck.",
        tone: "neutral",
      });
    } catch (e) {
      toast({
        title: "Couldn't create the slide deck.",
        description: e instanceof Error ? e.message : undefined,
        tone: "danger",
      });
    } finally {
      setBusy(false);
    }
  }, [busy, navigate, props.folderId, props.spaceId, qc]);
  return { createSlides, busy };
}

function useCreateArtifactItems(
  props: CreateArtifactMenuSharedProps,
  onSelectClose: () => void,
) {
  const slidesEnabled = useFlag("slides.enabled");
  const docsEnabled = useFlag("docs.enabled");
  const foldersEnabled = useFlag("folders.enabled");
  const designEnabled = useOptionalFlag("design.enabled");
  const [docsGateOpen, setDocsGateOpen] = useState(false);
  const { createDoc, busy: docBusy } = useCreateDoc(props, () =>
    setDocsGateOpen(true),
  );
  const { createSlides, busy: slidesBusy } = useCreateSlides(props);
  const {
    createDesign,
    busy: designBusy,
    pendingFolderConfirm,
    setPendingFolderConfirm,
  } = useCreateDesign(props);
  const busy = docBusy || slidesBusy || designBusy;
  const canCreateArtifacts = props.canCreateArtifacts !== false;

  const primaryItems = useMemo<MenuItemDef[]>(() => {
    if (!canCreateArtifacts) return [];
    const list: MenuItemDef[] = [];
    if (props.docs && (docsEnabled || props.docs === "needs_paid")) {
      list.push({
        id: "doc",
        group: "primary",
        iconClass: "doc",
        icon: <DocSvg />,
        name: "Doc",
        hint: "Write a document or spec",
        ariaDisabled: props.docs === "needs_paid" ? true : undefined,
        onSelect: () => {
          onSelectClose();
          void createDoc();
        },
      });
    }
    if (slidesEnabled) {
      list.push({
        id: "slides",
        group: "primary",
        iconClass: "slides",
        icon: <SlidesSvg />,
        name: "Slides",
        hint: "Build a slide deck",
        onSelect: () => {
          onSelectClose();
          void createSlides();
        },
      });
    }
    if (designEnabled) {
      list.push({
        id: "design",
        group: "primary",
        iconClass: "design",
        icon: <Palette className="size-4" aria-hidden="true" />,
        name: "New design",
        tooltipName: "Design",
        hint: "Mockup or visual canvas",
        badge: <DesignBetaPill />,
        onSelect: () => {
          onSelectClose();
          void createDesign();
        },
      });
    }
    return list;
  }, [
    canCreateArtifacts,
    createDesign,
    createDoc,
    createSlides,
    designEnabled,
    docsEnabled,
    onSelectClose,
    props.docs,
    slidesEnabled,
  ]);

  const secondaryItems = useMemo<MenuItemDef[]>(() => {
    const list: MenuItemDef[] = [];
    if (canCreateArtifacts && props.onUploadFiles) {
      list.push({
        id: "upload",
        group: "secondary",
        iconClass: "util",
        icon: <UploadSvg />,
        name: "Upload files",
        hint: "HTML, PDF, Markdown, images",
        onSelect: () => {
          onSelectClose();
          props.onUploadFiles?.();
        },
      });
    }
    if (
      foldersEnabled &&
      props.canCreateFolder !== false &&
      props.onNewFolder
    ) {
      list.push({
        id: "folder",
        group: "secondary",
        iconClass: "util",
        icon: <FolderSvg />,
        name: "New folder",
        hint: "Organize artifacts",
        onSelect: () => {
          onSelectClose();
          props.onNewFolder?.();
        },
      });
    }
    return list;
  }, [
    canCreateArtifacts,
    foldersEnabled,
    onSelectClose,
    props.canCreateFolder,
    props.onNewFolder,
    props.onUploadFiles,
  ]);

  const tooltipTitle = useMemo(() => {
    const names = primaryItems.map((it) => it.tooltipName ?? it.name);
    if (names.length === 0) return "Create new artifact";
    return `New ${names.join(", ")}...`;
  }, [primaryItems]);

  const inspirationEnabled = useFlag("onboarding.inspiration_v1");

  const tertiaryItems = useMemo<MenuItemDef[]>(() => {
    if (!inspirationEnabled) return [];
    return [
      {
        id: "browse-examples",
        group: "tertiary",
        iconClass: "util",
        icon: (
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" />
            <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
          </svg>
        ),
        name: "Browse examples",
        hint: "Templates",
        onSelect: () => {
          onSelectClose();
          document.dispatchEvent(new CustomEvent("oa-open-browse-examples"));
        },
      },
    ];
  }, [inspirationEnabled, onSelectClose]);

  return {
    primaryItems,
    secondaryItems,
    tertiaryItems,
    busy,
    tooltipTitle,
    docsGateOpen,
    setDocsGateOpen,
    pendingFolderConfirm,
    setPendingFolderConfirm,
  };
}

function CreateArtifactMenuList({
  primaryItems,
  secondaryItems,
  tertiaryItems = [],
  folderName,
  mobile = false,
  busy = false,
  onEscape,
  menuRef,
}: {
  primaryItems: readonly MenuItemDef[];
  secondaryItems: readonly MenuItemDef[];
  tertiaryItems?: readonly MenuItemDef[];
  folderName?: string;
  mobile?: boolean;
  busy?: boolean;
  onEscape: () => void;
  menuRef: React.RefObject<HTMLDivElement | null>;
}) {
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const root = menuRef.current;
    if (!root) return;
    const items = Array.from(
      root.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ),
    );
    if (items.length === 0) return;

    const currentIndex = items.indexOf(
      document.activeElement as HTMLButtonElement,
    );

    switch (e.key) {
      case "ArrowDown": {
        e.preventDefault();
        const next = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
        items[next]?.focus();
        break;
      }
      case "ArrowUp": {
        e.preventDefault();
        const prev = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
        items[prev]?.focus();
        break;
      }
      case "Home": {
        e.preventDefault();
        items[0]?.focus();
        break;
      }
      case "End": {
        e.preventDefault();
        items[items.length - 1]?.focus();
        break;
      }
      case "Escape": {
        e.preventDefault();
        e.stopPropagation();
        onEscape();
        break;
      }
      default:
        break;
    }
  };

  const renderItem = (item: MenuItemDef) => (
    <button
      key={item.id}
      type="button"
      role="menuitem"
      className="oa-cm-item"
      data-create-item={item.id}
      disabled={busy}
      aria-disabled={item.ariaDisabled}
      onClick={item.onSelect}
    >
      <span className={`oa-cm-ic ${item.iconClass}`}>{item.icon}</span>
      <span className="oa-cm-text">
        <span className="oa-cm-name">{item.name}</span>
        {(!mobile || item.group === "primary") && (
          <>
            {" "}
            <span className="oa-cm-hint">{item.hint}</span>
          </>
        )}
      </span>
      {item.badge}
    </button>
  );

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Create artifact"
      data-create-artifact-menu=""
      onKeyDown={handleKeyDown}
    >
      {mobile && <div className="oa-sheet-grab" aria-hidden="true" />}
      {primaryItems.length > 0 && (
        <>
          {mobile ? (
            <SheetTitle className="oa-cm-section-lbl m-0 font-mono">
              Create Artifact
            </SheetTitle>
          ) : (
            <div className="oa-cm-section-lbl">Create</div>
          )}
          {primaryItems.map(renderItem)}
        </>
      )}
      {primaryItems.length === 0 && mobile && (
        <SheetTitle className="oa-cm-section-lbl m-0 font-mono">
          Create Artifact
        </SheetTitle>
      )}
      {primaryItems.length > 0 && secondaryItems.length > 0 && (
        <hr className="oa-cm-sep" />
      )}
      {secondaryItems.map(renderItem)}
      {tertiaryItems.length > 0 &&
        (secondaryItems.length > 0 || primaryItems.length > 0) && (
          <hr className="oa-cm-sep" />
        )}
      {tertiaryItems.map(renderItem)}
      {folderName && (
        <div className="oa-cm-folder-foot" data-create-folder-context="">
          <FolderSvg />
          <span>Creates in {folderName}</span>
        </div>
      )}
    </div>
  );
}

type PendingFolderConfirm = {
  artifactId: string;
  title: string;
  folderId: string;
  folderName?: string;
  preview: AccessChangePreview;
};

function PendingFolderConfirmModal({
  pending,
  onPreviewChange,
  onClear,
}: {
  pending: PendingFolderConfirm;
  onPreviewChange: (preview: AccessChangePreview) => void;
  onClear: () => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [error, setError] = useState<{
    stale: boolean;
    message: string;
  } | null>(null);

  const destLabel = pending.folderName ?? "this folder";
  const overBound = Boolean(pending.preview.overBound);
  const showDetailedPreview = !overBound || hasAccessChanges(pending.preview);

  const invalidateFiled = (artifactId: string) => {
    void qc.invalidateQueries({ queryKey: ["artifacts"] });
    void qc.invalidateQueries({ queryKey: fk.all });
    void qc.invalidateQueries({ queryKey: qk.artifact(artifactId) });
    void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
  };

  const handleKeepPrivate = async () => {
    if (confirmBusy) return;
    const { artifactId, folderName } = pending;
    setError(null);
    onClear();
    await navigate({ to: `/a/${artifactId}` } as never);
    toast({
      title: "Created private design canvas.",
      description: folderName
        ? `Kept outside "${folderName}" so folder access wasn't changed.`
        : "Kept outside the folder so access wasn't changed.",
      tone: "neutral",
    });
  };

  const handleConfirmMove = async () => {
    if (confirmBusy || !pending.preview.confirmToken) return;
    setConfirmBusy(true);
    setError(null);
    try {
      const res = await moveArtifactFolderRequest(pending.artifactId, {
        folderId: pending.folderId,
        confirmToken: pending.preview.confirmToken,
      });
      if (isAccessChangePreview(res)) {
        onPreviewChange(res);
        return;
      }
      invalidateFiled(pending.artifactId);
      const artifactId = pending.artifactId;
      onClear();
      await navigate({ to: `/a/${artifactId}` } as never);
      toast({
        title: "Created design canvas.",
        tone: "neutral",
      });
    } catch (err) {
      const info = folderPreviewError(err);
      setError({ stale: info.stale, message: info.message });
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleRefreshPreview = async () => {
    if (confirmBusy) return;
    setConfirmBusy(true);
    setError(null);
    try {
      const res = await moveArtifactFolderRequest(pending.artifactId, {
        folderId: pending.folderId,
      });
      if (!isAccessChangePreview(res)) {
        invalidateFiled(pending.artifactId);
        const artifactId = pending.artifactId;
        onClear();
        await navigate({ to: `/a/${artifactId}` } as never);
        toast({
          title: "Created design canvas.",
          tone: "neutral",
        });
        return;
      }
      onPreviewChange(res);
    } catch (err) {
      const info = folderPreviewError(err);
      setError({ stale: info.stale, message: info.message });
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <Modal
      onClose={() => {
        if (!confirmBusy) void handleKeepPrivate();
      }}
      title={`Move "${pending.title}" into ${destLabel}?`}
      description="Moving this design into a shared folder changes who can open it. Confirm before filing, or keep it private outside the folder."
      sheetOnPhone
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={confirmBusy}
            onClick={() => void handleKeepPrivate()}
          >
            Keep private
          </Button>
          {error?.stale ? (
            <Button
              type="button"
              disabled={confirmBusy}
              aria-busy={confirmBusy}
              onClick={() => void handleRefreshPreview()}
            >
              {confirmBusy ? "Refreshing…" : "Refresh preview"}
            </Button>
          ) : (
            <Button
              type="button"
              disabled={confirmBusy || !pending.preview.confirmToken}
              aria-busy={confirmBusy}
              onClick={() => void handleConfirmMove()}
            >
              {confirmBusy ? "Moving…" : "Move & update access"}
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-[var(--oa-space-3)]">
        {showDetailedPreview && <AccessPreviewBox preview={pending.preview} />}
        {overBound && (
          <div
            role="alert"
            data-access-preview-overbound=""
            className="rounded-md border border-[var(--oa-warning)] bg-[var(--oa-warning-soft)] p-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]"
          >
            <p className="m-0 font-medium text-[var(--oa-warning)]">
              Access preview incomplete
            </p>
            <p className="mt-[var(--oa-space-1)] mb-0 text-foreground">
              This folder has too many items or members to preview every access
              change. Moving this design into {destLabel} may widen access to
              existing folder members.
            </p>
          </div>
        )}
        {error && (
          <p
            role="alert"
            className="m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
          >
            {error.message}
          </p>
        )}
      </div>
    </Modal>
  );
}

function DocsGateModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <Modal
      onClose={onClose}
      title={DOCS_GATE_TITLE}
      sheetOnPhone
      footer={
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      }
    >
      <DocsGateBody />
    </Modal>
  );
}

/**
 * Standalone mobile bottom sheet for Create Artifact (used when tapping
 * Sidebar `Library [+]` inside the mobile drawer so the sheet can outlive
 * closing the drawer when an item is selected while keeping the trigger
 * mounted for clean Escape focus restoration).
 */
export function CreateArtifactSheet({
  open,
  onOpenChange,
  onActionSelect,
  onEscapeReturnFocus,
  ...sharedProps
}: CreateArtifactMenuSharedProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called only when the user actually selects an item (used to dismiss the mobile drawer). */
  onActionSelect?: () => void;
  /** Called when closing via Escape / dismissal so focus restores to the sidebar `[+]` trigger. */
  onEscapeReturnFocus?: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const returnFocusOnCloseRef = useRef(false);
  const selectClose = useCallback(() => {
    returnFocusOnCloseRef.current = false;
    onOpenChange(false);
    onActionSelect?.();
  }, [onActionSelect, onOpenChange]);
  const escapeClose = useCallback(() => {
    returnFocusOnCloseRef.current = true;
    onOpenChange(false);
    onEscapeReturnFocus?.();
  }, [onEscapeReturnFocus, onOpenChange]);
  const {
    primaryItems,
    secondaryItems,
    tertiaryItems,
    busy,
    docsGateOpen,
    setDocsGateOpen,
    pendingFolderConfirm,
    setPendingFolderConfirm,
  } = useCreateArtifactItems(sharedProps, selectClose);

  const focusFirst = useCallback(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    first?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    focusFirst();
  }, [open, focusFirst]);

  if (
    primaryItems.length === 0 &&
    secondaryItems.length === 0 &&
    !docsGateOpen &&
    !pendingFolderConfirm
  )
    return null;

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          className="oa-create-sheet-host z-[60] border-0 bg-transparent p-0 shadow-none"
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            escapeClose();
          }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            focusFirst();
          }}
          onCloseAutoFocus={(e) => {
            if (returnFocusOnCloseRef.current) {
              e.preventDefault();
              returnFocusOnCloseRef.current = false;
              onEscapeReturnFocus?.();
            }
          }}
        >
          <div className="oa-create-sheet">
            <CreateArtifactMenuList
              primaryItems={primaryItems}
              secondaryItems={secondaryItems}
              tertiaryItems={tertiaryItems}
              folderName={sharedProps.folderName}
              mobile
              busy={busy}
              onEscape={escapeClose}
              menuRef={menuRef}
            />
          </div>
        </SheetContent>
      </Sheet>
      <DocsGateModal
        open={docsGateOpen}
        onClose={() => setDocsGateOpen(false)}
      />
      {pendingFolderConfirm && (
        <PendingFolderConfirmModal
          key={pendingFolderConfirm.artifactId}
          pending={pendingFolderConfirm}
          onPreviewChange={(preview) =>
            setPendingFolderConfirm((cur) => (cur ? { ...cur, preview } : null))
          }
          onClear={() => setPendingFolderConfirm(null)}
        />
      )}
    </>
  );
}

export function CreateArtifactMenu(props: CreateArtifactMenuProps) {
  const {
    trigger,
    onMobileSidebarOpen,
    mobileSidebarExpanded = false,
    ...sharedProps
  } = props;
  const isMobileSidebar = useIsPhoneViewport(767);
  const isPhone = useIsPhoneViewport(520);
  const useSheet = trigger === "header" ? isPhone : isMobileSidebar;

  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const returnFocusOnCloseRef = useRef(false);

  const closeMenu = useCallback(() => {
    setOpen(false);
  }, []);

  const closeAndReturnFocus = useCallback(() => {
    returnFocusOnCloseRef.current = true;
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const {
    primaryItems,
    secondaryItems,
    tertiaryItems,
    busy,
    tooltipTitle,
    docsGateOpen,
    setDocsGateOpen,
    pendingFolderConfirm,
    setPendingFolderConfirm,
  } = useCreateArtifactItems(sharedProps, closeMenu);

  const focusFirst = useCallback(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    first?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    focusFirst();
  }, [open, focusFirst]);

  if (
    primaryItems.length === 0 &&
    secondaryItems.length === 0 &&
    !docsGateOpen &&
    !pendingFolderConfirm
  )
    return null;

  const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      if (trigger === "sidebar" && isMobileSidebar && onMobileSidebarOpen) {
        onMobileSidebarOpen(triggerRef.current);
      } else {
        setOpen(true);
      }
    }
  };

  // Mobile sidebar drawer: tapping Library [+] opens the layout-hosted bottom
  // sheet directly while keeping this button mounted so Escape restores focus.
  if (trigger === "sidebar" && isMobileSidebar && onMobileSidebarOpen) {
    return (
      <button
        ref={triggerRef}
        type="button"
        className="oa-sidebar-plus-btn group-data-[collapsible=icon]:hidden"
        data-sidebar="menu-action"
        data-create-artifact-trigger="sidebar"
        aria-label="Create new artifact"
        aria-haspopup="menu"
        aria-expanded={mobileSidebarExpanded}
        title={tooltipTitle}
        onClick={(e) => {
          e.stopPropagation();
          onMobileSidebarOpen(triggerRef.current);
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <PlusSvg size={14} strokeWidth={1.8} />
      </button>
    );
  }

  const triggerButton =
    trigger === "sidebar" ? (
      <button
        ref={triggerRef}
        type="button"
        className="oa-sidebar-plus-btn group-data-[collapsible=icon]:hidden"
        data-sidebar="menu-action"
        data-create-artifact-trigger="sidebar"
        aria-label="Create new artifact"
        aria-haspopup="menu"
        aria-expanded={open}
        title={tooltipTitle}
        onKeyDown={handleTriggerKeyDown}
      >
        <PlusSvg size={14} strokeWidth={1.8} />
      </button>
    ) : (
      <button
        ref={triggerRef}
        type="button"
        className="libv2-btn libv2-btn-primary libv2-btn-mob-xs"
        data-create-artifact-trigger="header"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onKeyDown={handleTriggerKeyDown}
      >
        <PlusSvg size={13} strokeWidth={2} />
        <span>New</span>
        <span aria-hidden="true" className="opacity-80">
          ▾
        </span>
      </button>
    );

  if (useSheet) {
    return (
      <>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger asChild>{triggerButton}</SheetTrigger>
          <SheetContent
            side="bottom"
            showCloseButton={false}
            className="oa-create-sheet-host border-0 bg-transparent p-0 shadow-none"
            onEscapeKeyDown={() => {
              returnFocusOnCloseRef.current = true;
            }}
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              focusFirst();
            }}
            onCloseAutoFocus={(e) => {
              if (returnFocusOnCloseRef.current) {
                e.preventDefault();
                returnFocusOnCloseRef.current = false;
                triggerRef.current?.focus();
              }
            }}
          >
            <div className="oa-create-sheet">
              <CreateArtifactMenuList
                primaryItems={primaryItems}
                secondaryItems={secondaryItems}
                folderName={sharedProps.folderName}
                mobile
                busy={busy}
                onEscape={closeAndReturnFocus}
                menuRef={menuRef}
              />
            </div>
          </SheetContent>
        </Sheet>
        <DocsGateModal
          open={docsGateOpen}
          onClose={() => setDocsGateOpen(false)}
        />
        {pendingFolderConfirm && (
          <PendingFolderConfirmModal
            key={pendingFolderConfirm.artifactId}
            pending={pendingFolderConfirm}
            onPreviewChange={(preview) =>
              setPendingFolderConfirm((cur) =>
                cur ? { ...cur, preview } : null,
              )
            }
            onClear={() => setPendingFolderConfirm(null)}
          />
        )}
      </>
    );
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
        <PopoverContent
          side={trigger === "sidebar" ? "right" : "bottom"}
          align={trigger === "sidebar" ? "start" : "end"}
          sideOffset={6}
          alignOffset={trigger === "sidebar" ? -4 : 0}
          collisionPadding={12}
          className="oa-create-popover-host w-auto border-0 bg-transparent p-0 shadow-none"
          onEscapeKeyDown={() => {
            returnFocusOnCloseRef.current = true;
          }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            focusFirst();
          }}
          onCloseAutoFocus={(e) => {
            if (returnFocusOnCloseRef.current) {
              e.preventDefault();
              returnFocusOnCloseRef.current = false;
              triggerRef.current?.focus();
            }
          }}
        >
          <div className="oa-create-menu">
            <CreateArtifactMenuList
              primaryItems={primaryItems}
              secondaryItems={secondaryItems}
              tertiaryItems={tertiaryItems}
              folderName={sharedProps.folderName}
              busy={busy}
              onEscape={closeAndReturnFocus}
              menuRef={menuRef}
            />
          </div>
        </PopoverContent>
      </Popover>
      <DocsGateModal
        open={docsGateOpen}
        onClose={() => setDocsGateOpen(false)}
      />
      {pendingFolderConfirm && (
        <PendingFolderConfirmModal
          key={pendingFolderConfirm.artifactId}
          pending={pendingFolderConfirm}
          onPreviewChange={(preview) =>
            setPendingFolderConfirm((cur) => (cur ? { ...cur, preview } : null))
          }
          onClear={() => setPendingFolderConfirm(null)}
        />
      )}
    </>
  );
}

// Shared Create Artifact Menu (Design of Record v2: Vi3h2zUWV3yYwz5R).
// Leo's recorded decisions (2026-12-09):
// - Thread NnNPrp6JoY2XZVvi: opt_a_sidebar_plus -> Sidebar Library [+] + Library Header v2 + New
// - Thread S8cHEBtsNa6jTysa: upload_and_folder -> Upload files + New folder below hairline divider
import {
  PublishResultSchema,
  R,
  SLIDES_MANIFEST_PATH,
  type SlidesManifest,
} from "@oa/shared";
import {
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
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api/client";
import { useFlag, useOptionalFlag } from "../api/useFlag";
import { toast } from "../layout/toast";
import { markFresh, NEW_DOC_TOAST } from "../viewer/doc/fresh";
import "./createArtifactMenu.css";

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
  @media (prefers-color-scheme: dark) { :root { --bg: #17191d; --fg: #e9ebee; --muted: #9097a1; --accent: #fb923c; } }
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

const STARTER_DESIGN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Untitled design</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f7f9; --fg: #15181c; --muted: #5f6670; --card: #ffffff; --border: #e0e3e8; }
  @media (prefers-color-scheme: dark) { :root { --bg: #131518; --fg: #e9ebee; --muted: #9097a1; --card: #1c1f23; --border: #2c3037; } }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--fg); font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; display: grid; place-items: center; padding: 24px; }
  section { max-width: 520px; width: 100%; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 28px; text-align: center; }
  h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
  p { margin: 0; font-size: 14px; color: var(--muted); }
</style>
</head>
<body>
  <section>
    <h1>Untitled design</h1>
    <p>Ask an agent to iterate on this visual mockup or edit it directly.</p>
  </section>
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

const DesignSvg = () => (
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
    <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
    <circle cx="6" cy="6" r="1.2" />
    <path d="M13.5 10.5L10 7 4.5 13.5" />
  </svg>
);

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
  id: "doc" | "slides" | "design" | "upload" | "folder";
  group: "primary" | "secondary";
  iconClass: "doc" | "slides" | "design" | "util";
  icon: ReactNode;
  name: string;
  hint: string;
  ariaDisabled?: boolean;
  onSelect: () => void;
};

export interface CreateArtifactMenuSharedProps {
  /** Instance docs availability from `/me` (`"on"`, `"needs_paid"`, or undefined when off). */
  docs?: "on" | "needs_paid";
  /** Target space when publishing new artifacts. */
  spaceId?: string;
  /** Target folder when creating inside an open folder. */
  folderId?: string;
  /** Folder display name for the bottom context footer ("Creates in <folder>"). */
  folderName?: string;
  /** Whether the user is allowed to create folders (combined with `folders.enabled` flag). */
  canCreateFolder?: boolean;
  /** Called when `docs === "needs_paid"` and the user picks Doc. */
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
   * Mobile sidebar drawer override: closes the drawer and opens a layout-level
   * bottom sheet so closing the drawer doesn't unmount the sheet.
   */
  onMobileSidebarOpen?: () => void;
}

function useCreateArtifactItems(
  props: CreateArtifactMenuSharedProps,
  onClose: () => void,
) {
  const slidesEnabled = useFlag("slides.enabled");
  const foldersEnabled = useFlag("folders.enabled");
  const designEnabled = useOptionalFlag("design.enabled");
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);

  const createDoc = useCallback(async () => {
    if (props.docs === "needs_paid") {
      props.onGate?.();
      toast({
        title: "New doc is off on this instance. The note says why.",
        tone: "warning",
      });
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const made = await api.send(
        "POST",
        R.artifacts,
        {
          format: "doc",
          title: "Untitled",
          content: "",
          ...(props.spaceId ? { spaceId: props.spaceId } : {}),
          ...(props.folderId ? { folderId: props.folderId } : {}),
        },
        PublishResultSchema,
      );
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      if (props.folderId) void qc.invalidateQueries({ queryKey: ["folders"] });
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
  }, [busy, navigate, props, qc]);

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

  const createDesign = useCallback(async () => {
    if (props.onCreateDesign) {
      await props.onCreateDesign();
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const made = await api.send(
        "POST",
        R.artifacts,
        {
          format: "html",
          title: "Untitled design",
          content: STARTER_DESIGN_HTML,
          ...(props.spaceId ? { spaceId: props.spaceId } : {}),
          ...(props.folderId ? { folderId: props.folderId } : {}),
        },
        PublishResultSchema,
      );
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      if (props.folderId) void qc.invalidateQueries({ queryKey: ["folders"] });
      await navigate({ to: `/a/${made.id}` } as never);
      toast({
        title: "Created design canvas.",
        tone: "neutral",
      });
    } catch (e) {
      toast({
        title: "Couldn't create the design.",
        description: e instanceof Error ? e.message : undefined,
        tone: "danger",
      });
    } finally {
      setBusy(false);
    }
  }, [busy, navigate, props, qc]);

  const primaryItems = useMemo<MenuItemDef[]>(() => {
    const list: MenuItemDef[] = [];
    if (props.docs) {
      list.push({
        id: "doc",
        group: "primary",
        iconClass: "doc",
        icon: <DocSvg />,
        name: "Doc",
        hint: "Write a document or spec",
        ariaDisabled: props.docs === "needs_paid" ? true : undefined,
        onSelect: () => {
          onClose();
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
          onClose();
          void createSlides();
        },
      });
    }
    if (designEnabled) {
      list.push({
        id: "design",
        group: "primary",
        iconClass: "design",
        icon: <DesignSvg />,
        name: "Design",
        hint: "Mockup or visual canvas",
        onSelect: () => {
          onClose();
          void createDesign();
        },
      });
    }
    return list;
  }, [
    createDesign,
    createDoc,
    createSlides,
    designEnabled,
    onClose,
    props.docs,
    slidesEnabled,
  ]);

  const secondaryItems = useMemo<MenuItemDef[]>(() => {
    const list: MenuItemDef[] = [];
    if (props.onUploadFiles) {
      list.push({
        id: "upload",
        group: "secondary",
        iconClass: "util",
        icon: <UploadSvg />,
        name: "Upload files",
        hint: "HTML, PDF, Markdown, images",
        onSelect: () => {
          onClose();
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
          onClose();
          props.onNewFolder?.();
        },
      });
    }
    return list;
  }, [
    foldersEnabled,
    onClose,
    props.canCreateFolder,
    props.onNewFolder,
    props.onUploadFiles,
  ]);

  const tooltipTitle = useMemo(() => {
    const names = primaryItems.map((it) => it.name);
    if (names.length === 0) return "Create new artifact";
    return `New ${names.join(", ")}...`;
  }, [primaryItems]);

  return { primaryItems, secondaryItems, busy, tooltipTitle };
}

function CreateArtifactMenuList({
  primaryItems,
  secondaryItems,
  folderName,
  mobile = false,
  busy = false,
  onEscape,
  menuRef,
}: {
  primaryItems: readonly MenuItemDef[];
  secondaryItems: readonly MenuItemDef[];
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
      {folderName && (
        <div className="oa-cm-folder-foot" data-create-folder-context="">
          <FolderSvg />
          <span>Creates in {folderName}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Standalone mobile bottom sheet for Create Artifact (used when tapping
 * Sidebar `Library [+]` inside the mobile drawer so closing the drawer
 * transitions directly to the bottom sheet).
 */
export function CreateArtifactSheet({
  open,
  onOpenChange,
  ...sharedProps
}: CreateArtifactMenuSharedProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { primaryItems, secondaryItems, busy } = useCreateArtifactItems(
    sharedProps,
    close,
  );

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

  if (primaryItems.length === 0 && secondaryItems.length === 0) return null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        className="oa-create-sheet-host border-0 bg-transparent p-0 shadow-none"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          focusFirst();
        }}
      >
        <div className="oa-create-sheet">
          <CreateArtifactMenuList
            primaryItems={primaryItems}
            secondaryItems={secondaryItems}
            folderName={sharedProps.folderName}
            mobile
            busy={busy}
            onEscape={close}
            menuRef={menuRef}
          />
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function CreateArtifactMenu(props: CreateArtifactMenuProps) {
  const { trigger, onMobileSidebarOpen, ...sharedProps } = props;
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

  const { primaryItems, secondaryItems, busy, tooltipTitle } =
    useCreateArtifactItems(sharedProps, closeMenu);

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

  if (primaryItems.length === 0 && secondaryItems.length === 0) return null;

  const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      if (trigger === "sidebar" && isMobileSidebar && onMobileSidebarOpen) {
        onMobileSidebarOpen();
      } else {
        setOpen(true);
      }
    }
  };

  // Mobile sidebar drawer: tapping Library [+] closes the drawer and opens
  // the layout-hosted bottom sheet directly.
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
        aria-expanded={false}
        title={tooltipTitle}
        onClick={(e) => {
          e.stopPropagation();
          onMobileSidebarOpen();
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
    );
  }

  return (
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
            folderName={sharedProps.folderName}
            busy={busy}
            onEscape={closeAndReturnFocus}
            menuRef={menuRef}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

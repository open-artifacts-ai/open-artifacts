import type { MySpace } from "@oa/shared";
import { useSidebar } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDown, ChevronRight, FolderUsers } from "lucide-react";
import {
  type DragEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useHosted } from "../auth/permissions";
import { type DropTargetInfo, useFolderDnd } from "./FolderDndContext";
import { compactRailInvalidReason } from "./FolderTree";

export function SharedFolderRow({
  root,
  active,
  inActivePath,
  children,
  loading,
  retry,
}: {
  root: MySpace;
  active: boolean;
  inActivePath: boolean;
  children: ReactNode;
  loading: boolean;
  retry?: () => void;
}) {
  const { id, name: label } = root;
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  const dnd = useFolderDnd();
  const hosted = useHosted();
  const [toggled, setToggled] = useState<boolean | null>(null);
  // Reveal a newly opened descendant even after a manual collapse.
  const [wasInPath, setWasInPath] = useState(inActivePath);
  if (wasInPath !== inActivePath) {
    setWasInPath(inActivePath);
    if (inActivePath) setToggled(null);
  }
  const expanded = toggled ?? inActivePath;
  const [dropState, setDropState] = useState<{
    kind: "valid" | "invalid";
    reason?: string;
  } | null>(null);
  const [springArmed, setSpringArmed] = useState(false);
  const springTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSpring = useCallback(() => {
    if (springTimerRef.current !== null) {
      clearTimeout(springTimerRef.current);
      springTimerRef.current = null;
    }
    setSpringArmed(false);
  }, []);

  useEffect(() => clearSpring, [clearSpring]);
  useEffect(() => {
    if (!dnd.dragging) {
      clearSpring();
      setDropState(null);
    }
  }, [dnd.dragging, clearSpring]);

  const href = `/?space=${encodeURIComponent(id)}`;
  const go = (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    setOpenMobile(false);
    void navigate({ to: "/", search: { space: id } } as never);
  };
  const dropInfo: DropTargetInfo = {
    folderId: null,
    name: label,
    spaceId: id,
    readOnly: hosted.cap !== null || root.myRole !== "manager",
    isRail: true,
  };
  const activeDrop = dnd.enabled && dnd.dragging ? dropState : null;

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!dnd.enabled || !dnd.ownsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const res = dnd.validateDrop(dropInfo);
    if (res.valid) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      if (dropState?.kind !== "valid") setDropState({ kind: "valid" });
      if (children && !expanded && springTimerRef.current === null) {
        setSpringArmed(true);
        springTimerRef.current = setTimeout(() => {
          springTimerRef.current = null;
          setSpringArmed(false);
          setToggled(true);
        }, 600);
      }
    } else {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      if (dropState?.kind !== "invalid" || dropState.reason !== res.reason) {
        setDropState({ kind: "invalid", reason: res.reason });
      }
      clearSpring();
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDropState(null);
    clearSpring();
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!dnd.enabled || !dnd.ownsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropState(null);
    clearSpring();
    void dnd.dropOnTarget(dropInfo);
  };

  return (
    <li data-folder-rail-item={id}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: drag-and-drop drop target wrapper around interactive shared root link */}
      <div
        data-drop-target={dnd.enabled ? `space:${id}` : undefined}
        data-drop-state={activeDrop?.kind}
        onDragOver={dnd.enabled ? handleDragOver : undefined}
        onDragLeave={dnd.enabled ? handleDragLeave : undefined}
        onDrop={dnd.enabled ? handleDrop : undefined}
        style={{ paddingLeft: 4 }}
        className={`oa-ft-row${active ? " oa-ft-active" : ""}${
          dnd.enabled
            ? ` oa-dnd-tree-row${
                activeDrop?.kind === "valid"
                  ? " oa-dnd-tree-over"
                  : activeDrop?.kind === "invalid"
                    ? " oa-dnd-tree-invalid"
                    : ""
              }`
            : ""
        }`}
      >
        {children ? (
          <button
            type="button"
            aria-label={expanded ? `Collapse ${label}` : `Expand ${label}`}
            aria-expanded={expanded}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setToggled(!expanded);
            }}
            className="oa-ft-caret"
          >
            {expanded ? (
              <ChevronDown className="size-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3" aria-hidden="true" />
            )}
          </button>
        ) : (
          <span className="oa-ft-caret-spacer" aria-hidden="true" />
        )}
        <a
          className="oa-ft-link"
          draggable={false}
          href={href}
          aria-current={active ? "page" : undefined}
          onClick={go}
        >
          <FolderUsers className="oa-ft-folder-icon" aria-hidden="true" />
          <span className="oa-ft-name" title={label}>
            {label}
          </span>
        </a>
        {springArmed && !expanded ? (
          <span
            className="oa-dnd-rail-hint oa-ft-drag-pill"
            data-spring-hint=""
          >
            Spring 600ms
          </span>
        ) : activeDrop?.kind === "valid" ? (
          <span className="oa-ft-drop-badge oa-ft-drag-pill">Drop</span>
        ) : activeDrop?.kind === "invalid" && activeDrop.reason ? (
          <span
            className="oa-dnd-rail-hint oa-dnd-rail-hint-bad oa-ft-drag-pill oa-ft-drag-pill-shrink"
            data-drop-tag="invalid"
            title={activeDrop.reason}
          >
            {compactRailInvalidReason(activeDrop.reason)}
          </span>
        ) : null}
      </div>
      {loading && (
        <div
          className="oa-ft-loading"
          role="status"
          aria-label="Loading folders"
        >
          <div />
          <div />
        </div>
      )}
      {retry && (
        <div className="oa-ft-err-sub" style={{ paddingLeft: 40 }}>
          Couldn’t load{" "}
          <button type="button" className="oa-ft-retry-link" onClick={retry}>
            Retry
          </button>
        </div>
      )}
      {expanded && children}
    </li>
  );
}

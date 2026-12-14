// The sidebar's Spaces section (Design D1/D2, Spaces A): Personal, then every
// shared space the caller has a role in, by name. Past 8, the first 8 and an
// inline "Show all (N)" that expands in place. Each opens the Library
// filtered to it (`/?space=<id>`); Library stays the view across spaces.
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@oa/ui/shadcn";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  type DragEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { hasFeature } from "../api/contract";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { type DropTargetInfo, useFolderDnd } from "../folders/FolderDndContext";
import { FolderTree, useActiveFolderPath } from "../folders/FolderTree";
import { DesktopSidebar } from "../layout/DesktopSidebar";
import { isOrgAdmin } from "../settings/spaces/access";
import { sharedSpaceName } from "./label";
import {
  isHostedSolo,
  SEE_PLANS,
  SOLO_SPACES_LINE,
  SOLO_SPACES_TITLE,
} from "./solo";

const VISIBLE = 8;

function SpaceLink({
  id,
  label,
  active,
  foldersEnabled,
  defaultExpanded = false,
  activeFolderId,
  activeSpaceId,
  ancestorIds,
  readOnlyDrop = false,
}: {
  id: string;
  label: string;
  active: boolean;
  foldersEnabled: boolean;
  defaultExpanded?: boolean;
  activeFolderId?: string;
  activeSpaceId?: string;
  ancestorIds: ReadonlySet<string>;
  readOnlyDrop?: boolean;
}) {
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  const dnd = useFolderDnd();
  const inActiveFolderSpace = activeSpaceId === id;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded =
    toggled ?? (defaultExpanded || active || inActiveFolderSpace);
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
  if (!foldersEnabled) {
    return (
      <SidebarMenuItem>
        <SidebarMenuButton asChild isActive={active}>
          <a
            href={href}
            aria-current={active ? "page" : undefined}
            onClick={go}
          >
            <span className="truncate">{label}</span>
          </a>
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  }

  const dropInfo: DropTargetInfo = {
    folderId: null,
    name: label,
    spaceId: id,
    readOnly: readOnlyDrop,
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
      if (!expanded && springTimerRef.current === null) {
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
    <SidebarMenuItem>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: drag-and-drop drop target wrapper around interactive space link */}
      <div
        data-drop-target={dnd.enabled ? `space:${id}` : undefined}
        data-drop-state={activeDrop?.kind}
        onDragOver={dnd.enabled ? handleDragOver : undefined}
        onDragLeave={dnd.enabled ? handleDragLeave : undefined}
        onDrop={dnd.enabled ? handleDrop : undefined}
        className={`flex w-full min-w-0 items-center gap-0.5${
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
        <button
          type="button"
          aria-label={expanded ? `Collapse ${label}` : `Expand ${label}`}
          aria-expanded={expanded}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setToggled(!expanded);
          }}
          className="grid size-5 flex-none place-items-center rounded-sm text-muted-foreground hover:bg-[var(--oa-surface-2)] hover:text-foreground"
        >
          {expanded ? (
            <ChevronDown className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5" aria-hidden="true" />
          )}
        </button>
        <SidebarMenuButton asChild isActive={active} className="min-w-0 flex-1">
          <a
            href={href}
            aria-current={active ? "page" : undefined}
            onClick={go}
          >
            <span className="truncate">{label}</span>
          </a>
        </SidebarMenuButton>
        {springArmed && !expanded && (
          <span className="oa-dnd-rail-hint mr-1" data-spring-hint="">
            Spring 600ms
          </span>
        )}
        {activeDrop?.kind === "invalid" && activeDrop.reason && (
          <span className="oa-dnd-rail-hint oa-dnd-rail-hint-bad mr-1">
            {activeDrop.reason}
          </span>
        )}
      </div>
      {expanded && (
        <FolderTree
          spaceId={id}
          activeFolderId={activeFolderId}
          ancestorIds={ancestorIds}
        />
      )}
    </SidebarMenuItem>
  );
}

export function SpaceSwitcher({ path }: { path: string }) {
  const state = useMe();
  const { space: current } = useSearch({ strict: false }) as {
    space?: string;
  };
  const [all, setAll] = useState(false);
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  const foldersEnabled = useFlag("folders.enabled");
  const { activeFolderId, activeSpaceId, ancestorIds } =
    useActiveFolderPath(path);
  const me = state.status === "authed" ? state.me : null;
  if (!me || me.user.role === "guest" || !hasFeature(me, "spaces")) return null;
  // Any Library tab with ?space= counts as being in that space.
  const inLibrary = ["/", "/mine", "/shared", "/team"].includes(path);
  const here = (id: string) => inLibrary && current === id;
  const spaces = [...(me.spaces ?? [])].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const shown = all ? spaces : spaces.slice(0, VISIBLE);
  const admin = isOrgAdmin(me);
  // Hosted Solo (#2472): spaces come with Team. Admins are told so and
  // pointed at the plans; members see no empty note at all.
  const solo = isHostedSolo(me);
  const go = (to: string) => (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    setOpenMobile(false);
    void navigate({ to } as never);
  };
  const emptyNotice = (
    <>
      {spaces.length === 0 && solo && admin && (
        <div className="grid gap-[6px] px-[var(--oa-space-2)] pt-[var(--oa-space-1)] text-[length:var(--oa-text-xs)] text-muted-foreground">
          <b className="font-medium text-foreground">{SOLO_SPACES_TITLE}</b>
          <span>{SOLO_SPACES_LINE}</span>
          <a
            href={SEE_PLANS.to}
            className="w-fit underline underline-offset-2"
            onClick={go(SEE_PLANS.to)}
          >
            {SEE_PLANS.label}
          </a>
        </div>
      )}
      {spaces.length === 0 && !solo && (
        <div className="grid gap-[6px] px-[var(--oa-space-2)] pt-[var(--oa-space-1)] text-[length:var(--oa-text-xs)] text-muted-foreground">
          <b className="font-medium text-foreground">No spaces yet</b>
          <span>
            {admin
              ? "You haven't set up spaces. What you publish stays in Personal until you do."
              : "Your admin hasn't set up spaces. What you publish stays in Personal until they do."}
          </span>
          {admin && (
            <a
              href="/settings/spaces"
              className="w-fit underline underline-offset-2"
              onClick={go("/settings/spaces")}
            >
              Set up spaces
            </a>
          )}
        </div>
      )}
    </>
  );

  const showAllItem = spaces.length > VISIBLE && !all && (
    <SidebarMenuItem>
      <SidebarMenuButton
        aria-expanded={false}
        className="text-muted-foreground"
        onClick={() => setAll(true)}
      >
        Show all ({spaces.length})
      </SidebarMenuButton>
    </SidebarMenuItem>
  );

  if (!foldersEnabled) {
    return (
      <nav aria-label="Spaces">
        <SidebarGroup>
          <SidebarGroupLabel>Spaces</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {me.personalSpaceId && (
                <SpaceLink
                  id={me.personalSpaceId}
                  label="Personal"
                  active={here(me.personalSpaceId)}
                  foldersEnabled={false}
                  activeFolderId={activeFolderId}
                  activeSpaceId={activeSpaceId}
                  ancestorIds={ancestorIds}
                />
              )}
              {shown.map((s) => (
                <SpaceLink
                  key={s.id}
                  id={s.id}
                  label={sharedSpaceName(s.name)}
                  active={here(s.id)}
                  foldersEnabled={false}
                  activeFolderId={activeFolderId}
                  activeSpaceId={activeSpaceId}
                  ancestorIds={ancestorIds}
                />
              ))}
              {showAllItem}
            </SidebarMenu>
            {emptyNotice}
          </SidebarGroupContent>
        </SidebarGroup>
      </nav>
    );
  }

  return (
    <>
      {me.personalSpaceId && (
        <nav aria-label="My Artifacts">
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                <SpaceLink
                  id={me.personalSpaceId}
                  label="My Artifacts"
                  active={here(me.personalSpaceId)}
                  foldersEnabled
                  defaultExpanded
                  activeFolderId={activeFolderId}
                  activeSpaceId={activeSpaceId}
                  ancestorIds={ancestorIds}
                />
              </SidebarMenu>
              <DesktopSidebar />
            </SidebarGroupContent>
          </SidebarGroup>
        </nav>
      )}
      <nav aria-label="Team folders">
        <SidebarGroup>
          <SidebarGroupLabel>Team folders</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {shown.map((s) => (
                <SpaceLink
                  key={s.id}
                  id={s.id}
                  label={sharedSpaceName(s.name)}
                  active={here(s.id)}
                  foldersEnabled
                  activeFolderId={activeFolderId}
                  activeSpaceId={activeSpaceId}
                  ancestorIds={ancestorIds}
                  readOnlyDrop={s.myRole !== "manager"}
                />
              ))}
              {showAllItem}
            </SidebarMenu>
            {emptyNotice}
          </SidebarGroupContent>
        </SidebarGroup>
      </nav>
    </>
  );
}

import type { ArtifactSummary, Capabilities } from "@oa/shared";
import {
  Button,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import { Clock, Paperclip, X } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { TabStrip } from "../../layout/TabStrip";
import { AttachmentsTab } from "../attachments/AttachmentsTab";
import { useAttachments } from "../attachments/useAttachments";
import { SheetBackdrop, SheetHandle, usePhone } from "../comments/surfaces";
import { useCommentsApi } from "../comments/useComments";
import { useWide } from "../comments/useWide";
import {
  keyboardInset,
  onViewport,
  syncViewportVar,
  trackViewportVar,
} from "../comments/viewport";
import { ConnectionsPanel } from "../connections/ConnectionsPanel";
import { TXT } from "../ui";
import { Details } from "./Details";
import { Share } from "./Share";
import { refocusPending, VERSIONS_PANEL_ID, Versions } from "./Versions";

export const PANEL_TABS = [
  "comments",
  "versions",
  "properties",
  "share",
  "details",
  "attachments",
  "connections",
] as const;
export type PanelTab = (typeof PANEL_TABS)[number];
export const isPanelTab = (t: unknown): t is PanelTab =>
  PANEL_TABS.includes(t as PanelTab);

const LABELS: Record<PanelTab, string> = {
  versions: "Versions",
  properties: "Properties",
  share: "Share",
  details: "Details",
  comments: "Comments",
  attachments: "Attachments",
  connections: "Connections",
};

/** Focus moved in on open is programmatic, so :focus-visible may not match. */
const PROGRAMMATIC =
  "data-[focus=programmatic]:focus:outline-2 data-[focus=programmatic]:focus:-outline-offset-2 data-[focus=programmatic]:focus:outline-solid data-[focus=programmatic]:focus:outline-ring";

/** Whatever opened the panel; kept across a remount (row clicks change the route). */
let opener: HTMLElement | null = null;

// Direct Files and Info keep the original inspector. Once Comments opens the
// phone sheet, keep its height through tab switches until the panel closes.
function useCommentsSheet(flat: boolean, tab: PanelTab) {
  const phone = usePhone();
  const inspector =
    flat &&
    phone &&
    (tab === "comments" || tab === "attachments" || tab === "details");
  const [height, setHeight] = useState<"half" | "full">();
  const active = inspector && (tab === "comments" || height !== undefined);
  useEffect(() => {
    if (!inspector) setHeight(undefined);
    else if (tab === "comments") setHeight((h) => h ?? "half");
  }, [inspector, tab]);

  // Follow the visual viewport even for a reply or quote without a page note.
  const [keyboard, setKeyboard] = useState<"tiny" | "short" | "open">();
  useLayoutEffect(() => {
    if (!active) {
      setKeyboard(undefined);
      return;
    }
    const untrack = trackViewportVar();
    const sync = () => {
      const room = window.visualViewport?.height ?? window.innerHeight;
      setKeyboard(
        !keyboardInset()
          ? undefined
          : room < 320
            ? "tiny"
            : room < 420
              ? "short"
              : "open",
      );
    };
    sync();
    const off = onViewport(sync);
    return () => {
      off();
      untrack();
    };
  }, [active]);
  return {
    active,
    height: active ? (height ?? "half") : undefined,
    setHeight,
    keyboard,
  };
}

export function SidePanel({
  artifact,
  version,
  authed = true,
  tab,
  onTab,
  onClose,
  returnFocus,
  comments,
  properties,
  commentsCount,
  usedCaps,
  attachmentsEnabled = false,
  connectionsEnabled = false,
  outsider = false,
  hosted = false,
  canManageChannelRules = false,
  flat = false,
  onLatest,
}: {
  /** The Comments tab's body; without it the tab is not offered. */
  comments?: ReactNode;
  /** #2486: the open count, shown on the Comments tab (between phones and wide windows). */
  commentsCount?: number;
  /** #3037: the live data boxes this page's code has used, for the Share panel. */
  usedCaps?: ReadonlySet<keyof Capabilities>;
  properties?: ReactNode;
  artifact: ArtifactSummary;
  /** The version the viewer shows. */
  version: number;
  /** Signed-out viewers get the Comments tab alone. */
  authed?: boolean;
  tab: PanelTab;
  onTab: (t: PanelTab) => void;
  onClose: () => void;
  returnFocus?: () => HTMLElement | null | undefined;
  /** #4363: show the Attachments tab (signed-in viewers only). */
  attachmentsEnabled?: boolean;
  /** #5718: show the Connections panel (strictly gated behind knowledge.graph). */
  connectionsEnabled?: boolean;
  outsider?: boolean;
  hosted?: boolean;
  canManageChannelRules?: boolean;
  flat?: boolean;
  onLatest?: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const cmt = useCommentsApi();
  const phone = usePhone();
  const sheet = useCommentsSheet(flat, tab);
  const connSheet =
    flat && phone && tab === "connections" && connectionsEnabled;
  const attachmentsQuery = useAttachments(
    artifact.id,
    attachmentsEnabled && authed,
  );
  const attachmentsCount = attachmentsQuery.data?.items.length ?? 0;
  const tabs = PANEL_TABS.filter((t) =>
    t === "comments"
      ? comments !== undefined
      : t === "attachments"
        ? attachmentsEnabled && authed
        : t === "connections"
          ? connectionsEnabled && authed
          : authed && (t !== "properties" || properties !== undefined),
  );
  // #2381: Decisions joins the row after Comments under 960px (wider, the comments body has its own tabs).
  const wide = useWide();
  // #2590: never for an outsider.
  const withDecisions =
    !flat &&
    comments !== undefined &&
    !wide &&
    !cmt.outsider &&
    cmt.enabled !== false;
  const shown =
    tab === "comments" && cmt.view === "decisions" && withDecisions
      ? cmt.view
      : tab;
  const returnFocusRef = useRef(returnFocus);
  returnFocusRef.current = returnFocus;
  const sheetOpen = useRef(sheet.active);
  sheetOpen.current = sheet.active;
  // Focus moves to the active tab's search, else the active tab, on open (the
  // container itself shows no ring) and back to whatever opened the panel on
  // close; if that remounted, to the version chip.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on open only
  useEffect(() => {
    const host = ref.current?.closest(".oa-viewer");
    const was = document.activeElement as HTMLElement | null;
    if (was && was !== document.body && !was.closest("aside")) opener = was;
    // A row click remounts the panel; the rows (child effects run first) may
    // already have put focus back on the clicked row.
    const target =
      refocusPending(artifact.id) || ref.current?.contains(was)
        ? null
        : ((ref.current?.hasAttribute("data-flat-shelf")
            ? ref.current.querySelector<HTMLElement>("[data-autofocus]")
            : null) ??
          ref.current?.querySelector<HTMLElement>(
            '[role="tabpanel"][data-state="active"] [data-autofocus]',
          ) ??
          ref.current?.querySelector<HTMLElement>(
            '[role="tab"][data-state="active"]',
          ) ??
          ref.current);
    if (target) {
      target.dataset.focus = "programmatic";
      target.addEventListener("blur", () => delete target.dataset.focus, {
        once: true,
      });
      target.focus();
    }
    return () => {
      // A remount (row click) unmounts first and finds focus inside the panel.
      queueMicrotask(() => {
        if (
          document.querySelector(
            "aside[aria-label='Side panel']:not([inert] *)",
          )
        )
          return;
        const to =
          returnFocusRef.current?.() ??
          (opener?.isConnected
            ? opener
            : sheetOpen.current
              ? host?.querySelector<HTMLElement>(
                  '[data-topnav-mobile] button[title="Comments"]',
                )
              : null) ??
          host?.querySelector<HTMLElement>(
            "[data-versions-chip], [data-viewer-more]",
          );
        if (host?.closest("[inert]")) return;
        to?.focus();
      });
    };
  }, []);
  const panel = (
    <aside
      data-oa-keep-selection=""
      ref={ref}
      tabIndex={-1}
      // Below 960px the panel covers the frame unless it is a phone sheet.
      className="relative flex w-[var(--oa-comments-w)] flex-none flex-col overflow-hidden border-0 border-l border-l-[var(--oa-border)] bg-card outline-none max-[959.98px]:absolute max-[959.98px]:inset-0 max-[959.98px]:z-10 max-[959.98px]:w-auto max-[959.98px]:border-l-0"
      data-flat-shelf={flat ? "" : undefined}
      data-conn-sheet={connSheet ? "" : undefined}
      data-sheet-height={sheet.height}
      data-shelf-keyboard={sheet.keyboard}
      onFocusCapture={(e) => {
        if (!sheet.active || !e.target.matches("textarea, input")) return;
        sheet.setHeight("full");
        syncViewportVar();
      }}
      aria-label="Side panel"
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          !e.defaultPrevented &&
          (!sheet.active || !e.nativeEvent.isComposing)
        ) {
          if (sheet.active) e.stopPropagation();
          onClose();
        }
      }}
    >
      {sheet.active && (
        <SheetHandle
          full={sheet.height === "full"}
          setFull={(full) => sheet.setHeight(full ? "full" : "half")}
          preview={ref}
        />
      )}
      {flat ? (
        <FlatShelf
          sheet={sheet.active}
          connSheet={connSheet}
          {...{
            artifact,
            version,
            authed,
            outsider,
            hosted,
            canManageChannelRules,
            comments,
            properties,
            commentsCount,
            attachmentsCount,
            tab,
            onTab,
            onClose,
            tabs,
            onLatest,
          }}
        />
      ) : (
        <>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                {/* Centred on the 34px tabs below the 11px top padding (the row adds 5px under them for the active line). */}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="absolute top-[12px] right-4 z-10"
                  aria-label="Close panel"
                  onClick={onClose}
                >
                  <X aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Close panel</TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <Tabs
            value={shown}
            onValueChange={(t) => {
              if (t === "decisions") {
                cmt.setView(t);
                onTab("comments");
              } else if (isPanelTab(t)) {
                if (t === "comments") cmt.setView("comments");
                onTab(t);
              }
            }}
            className="min-h-0 min-w-0 flex-1 gap-0"
          >
            {/* The tabs end before the close button (mr-9) and scroll sideways
            when the panel is too narrow for all tabs, never running under it. */}
            <div className="min-w-0 px-4 pt-[11px]">
              <div className="min-w-0 border-b border-border">
                <TabStrip
                  tab={shown}
                  count={tabs.length + (withDecisions ? 1 : 0)}
                >
                  <TabsList
                    variant="line"
                    className="flex h-auto w-full min-w-0 max-w-full justify-start group-data-[orientation=horizontal]/tabs:h-auto gap-0 overflow-x-auto overflow-y-hidden border-0 p-0 pb-[5px] [scrollbar-width:none]"
                  >
                    {tabs.flatMap((t) => {
                      const trigger = (v: string) => (
                        <TabsTrigger
                          key={v}
                          value={v}
                          className={`h-[34px] flex-none rounded-sm px-2 focus-visible:-outline-offset-2 ${TXT} ${PROGRAMMATIC}`}
                          aria-label={
                            v === "comments" && commentsCount
                              ? `Comments, ${commentsCount} open`
                              : v === "attachments" && attachmentsCount
                                ? `Attachments, ${attachmentsCount}`
                                : undefined
                          }
                        >
                          {v === "attachments" && (
                            <Paperclip
                              className="mr-1 inline size-3"
                              aria-hidden
                            />
                          )}
                          {v === "decisions" ? "Decisions" : LABELS[t]}
                          {v === "comments" && !!commentsCount && " "}
                          {v === "comments" && !!commentsCount && (
                            <span
                              data-tab-count=""
                              className="rounded-full bg-primary px-1.5 text-[length:var(--oa-text-xs)] text-primary-foreground"
                            >
                              {commentsCount}
                            </span>
                          )}
                          {v === "decisions" && !cmt.loading && (
                            <span
                              data-decisions-count=""
                              className="ml-1 font-normal text-muted-foreground"
                            >
                              {cmt.decisions.length}
                            </span>
                          )}
                          {v === "attachments" && attachmentsCount > 0 && (
                            <span
                              data-attachments-count=""
                              className="ml-1 font-normal text-muted-foreground"
                            >
                              {attachmentsCount}
                            </span>
                          )}
                        </TabsTrigger>
                      );
                      return t === "comments"
                        ? [
                            trigger(t),
                            ...(withDecisions ? [trigger("decisions")] : []),
                          ]
                        : [trigger(t)];
                    })}
                  </TabsList>
                </TabStrip>
              </div>
            </div>
            {/* Versions scrolls its list under a fixed search box; the others scroll whole. */}
            {authed && (
              <TabsContent value="versions" className="flex min-h-0 flex-col">
                <div
                  id={VERSIONS_PANEL_ID}
                  className="flex min-h-0 flex-1 flex-col"
                >
                  <Versions artifact={artifact} version={version} />
                </div>
              </TabsContent>
            )}
            {comments !== undefined &&
              (["comments", "decisions"] as const).map((v) => (
                <TabsContent key={v} value={v} className="min-h-0">
                  <ScrollArea className="h-full [&>[data-slot=scroll-area-viewport]>div]:!block">
                    {comments}
                  </ScrollArea>
                </TabsContent>
              ))}
            {(
              [
                ["properties", properties],
                [
                  "share",
                  <Share key="share" artifact={artifact} usedCaps={usedCaps} />,
                ],
                [
                  "details",
                  <Details
                    key="details"
                    artifact={artifact}
                    version={version}
                  />,
                ],
              ] as const
            )
              .filter(([, body]) => authed && body !== undefined)
              .map(([t, body]) => (
                <TabsContent key={t} value={t} className="min-h-0">
                  <ScrollArea className="h-full [&>[data-slot=scroll-area-viewport]>div]:!block">
                    <div className="px-4 pt-2 pb-4">{body}</div>
                  </ScrollArea>
                </TabsContent>
              ))}
            {attachmentsEnabled && authed && (
              <TabsContent value="attachments" className="min-h-0">
                <ScrollArea className="h-full [&>[data-slot=scroll-area-viewport]>div]:!block">
                  <AttachmentsTab artifact={artifact} />
                </ScrollArea>
              </TabsContent>
            )}
            {connectionsEnabled && authed && (
              <TabsContent
                value="connections"
                className="flex min-h-0 flex-col"
              >
                <ConnectionsPanel
                  artifact={artifact}
                  authed={authed}
                  outsider={outsider}
                  hosted={hosted}
                  canManageChannelRules={canManageChannelRules}
                  onClose={onClose}
                />
              </TabsContent>
            )}
          </Tabs>
        </>
      )}
    </aside>
  );
  return (
    <>
      {(sheet.active || connSheet) && <SheetBackdrop flat onClose={onClose} />}
      {panel}
    </>
  );
}

function FlatShelf({
  sheet,
  connSheet = false,
  artifact,
  version,
  authed = true,
  outsider = false,
  hosted = false,
  canManageChannelRules = false,
  comments,
  properties,
  commentsCount,
  attachmentsCount,
  tab,
  onTab,
  onClose,
  tabs,
  onLatest,
}: {
  sheet: boolean;
  connSheet?: boolean;
  artifact: ArtifactSummary;
  version: number;
  authed?: boolean;
  outsider?: boolean;
  hosted?: boolean;
  canManageChannelRules?: boolean;
  comments?: ReactNode;
  properties?: ReactNode;
  commentsCount?: number;
  attachmentsCount: number;
  tab: PanelTab;
  onTab: (t: PanelTab) => void;
  onClose: () => void;
  tabs: PanelTab[];
  onLatest?: () => void;
}) {
  if (tab === "connections" && tabs.includes("connections")) {
    return (
      <ConnectionsPanel
        artifact={artifact}
        authed={authed}
        outsider={outsider}
        hosted={hosted}
        canManageChannelRules={canManageChannelRules}
        sheet={connSheet}
        onClose={onClose}
      />
    );
  }
  const close = (
    <button
      type="button"
      className="vbtn icon"
      aria-label="Close panel"
      onMouseDown={sheet ? (e) => e.preventDefault() : undefined}
      onClick={onClose}
    >
      <X size={14} />
    </button>
  );
  if (tab === "versions" || tab === "properties")
    return (
      <>
        <div className="oa-shelf-head">
          <span className="oa-shelf-head-l">
            {tab === "versions" ? (
              <>
                <Clock size={15} />
                Version history
              </>
            ) : (
              "Properties"
            )}
          </span>
          {close}
        </div>
        {tab === "versions" ? (
          <div id={VERSIONS_PANEL_ID} className="flex min-h-0 flex-1 flex-col">
            <Versions
              artifact={artifact}
              version={version}
              onLatest={onLatest}
              flat
            />
          </div>
        ) : (
          <div className="shelf-body">{properties}</div>
        )}
      </>
    );
  const entries = [
    {
      key: "comments",
      label: "Comments",
      count: commentsCount,
      body: comments,
    },
    {
      key: "attachments",
      label: "Files",
      count: attachmentsCount,
      body: <AttachmentsTab artifact={artifact} flat />,
    },
    {
      key: "details",
      label: "Info",
      count: undefined,
      body: <Details artifact={artifact} version={version} flat />,
    },
  ] as const;
  const visible = entries.filter(({ key }) => tabs.includes(key));
  return (
    <Tabs
      value={tab}
      onValueChange={(t) => {
        if (isPanelTab(t)) onTab(t);
      }}
      className="min-h-0 min-w-0 flex-1 gap-0"
    >
      <div
        className="shelf-tabs-row"
        data-comments-header={sheet ? "" : undefined}
      >
        <TabsList variant="line" aria-label="Inspector" className="shelf-tabs">
          {visible.map(({ key, label, count }) => (
            <TabsTrigger
              key={key}
              value={key}
              className="stab focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            >
              {label}
              {count !== undefined && <span className="scnt">{count}</span>}
            </TabsTrigger>
          ))}
        </TabsList>
        {close}
      </div>
      {visible.map(({ key, body }) => (
        <TabsContent
          key={key}
          value={key}
          // Keep the draft, uploads and scroll offset when inspecting Files or Info.
          {...(sheet &&
            key === "comments" && { forceMount: true, hidden: tab !== key })}
          className={
            key === "comments"
              ? "shelf-comments min-h-0 flex-col data-[state=active]:flex"
              : "shelf-body"
          }
        >
          {body}
        </TabsContent>
      ))}
    </Tabs>
  );
}

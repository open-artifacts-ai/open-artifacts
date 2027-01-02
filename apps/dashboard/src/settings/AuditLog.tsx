// Settings > Audit log (#2458): owners and admins only (self-hosted always full
// with no plan mark). Server-side filters and UTC CSV export matching screen
// sentences word for word; monochrome rows (no severity colours, never blurred);
// in-place label/value row expansion; phone sheet layout at <= 600px.

import {
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY_LABELS,
  AUDIT_CSV_MAX_ROWS,
  type AuditCategory,
  AuditCategorySchema,
  type AuditEvent,
  type AuditVia,
  AuditViaSchema,
  formatAuditActor,
  formatAuditDoneBy,
  formatAuditHow,
  formatAuditSentence,
  formatAuditUtc,
  R,
  SETTINGS_REDESIGN_FLAG,
} from "@oa/shared";
import {
  Badge,
  Button,
  Input,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Skeleton,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  CalendarIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useCallback, useMemo, useState } from "react";
import { ApiClientError, requestInit } from "../api/client";
import { hasFeature } from "../api/contract";
import { apiFetch } from "../api/dashboardBuild";
import {
  type AuditQueryParams,
  qk,
  useSearch as useArtifactSearch,
  useArtifacts,
  useAuditLog,
  useMembers,
  useSpaces,
} from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { personName } from "../layout/person";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { businessContactHref } from "./businessContact";
import { MEASURE, muted, SettingsCard, SettingsPageHead } from "./ui";

export type AuditRangePreset = "today" | "7d" | "30d" | "400d" | "custom";

export type AuditSearch = {
  actor?: string;
  category?: AuditCategory;
  range?: AuditRangePreset;
  from?: string;
  to?: string;
  via?: AuditVia;
  target?: string;
};

const ALL = "__all";
const DEFAULT_RANGE: AuditRangePreset = "30d";

const RANGE_LABELS: Record<AuditRangePreset, string> = {
  today: "Today",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "400d": "Last 400 days",
  custom: "Custom",
};

const VIA_LABELS: Record<AuditVia, string> = {
  hand: "By hand",
  agent: "Through an agent",
  token: "Through a token",
};

const TEXT_SM = "text-[length:var(--oa-text-sm)]";

// ---------------------------------------------------------------- date helpers

const pad2 = (n: number) => String(n).padStart(2, "0");

const localDayKey = (d: Date) =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

const startOfLocalDay = (d: Date) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);

const weekdayMonthDayFmt = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
});
const weekdayMonthDayYearFmt = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const shortMonthDayFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});
const timeFmt = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
});

function formatDayHeader(d: Date, now: Date): string {
  const key = localDayKey(d);
  const todayKey = localDayKey(now);
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yestKey = localDayKey(yest);
  const label =
    d.getFullYear() === now.getFullYear()
      ? weekdayMonthDayFmt.format(d)
      : weekdayMonthDayYearFmt.format(d);
  if (key === todayKey) return `Today · ${label}`;
  if (key === yestKey) return `Yesterday · ${label}`;
  return label;
}

function localTimeZoneShort(now: Date): string {
  try {
    const parts = new Intl.DateTimeFormat(undefined, {
      timeZoneName: "short",
    }).formatToParts(now);
    const tz = parts.find((p) => p.type === "timeZoneName")?.value;
    if (tz) return tz;
  } catch {}
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Computes stable ISO bounds matching the server's now-minus-N-days window. */
function computeDateBounds(
  range: AuditRangePreset,
  customFrom: string | undefined,
  customTo: string | undefined,
  nowMs: number,
): { from?: string; to?: string } {
  if (range === "400d") return {};
  if (range === "custom") {
    const out: { from?: string; to?: string } = {};
    if (customFrom && /^\d{4}-\d{2}-\d{2}$/.test(customFrom)) {
      const [y = 0, m = 1, d = 1] = customFrom.split("-").map(Number);
      out.from = new Date(y, m - 1, d, 0, 0, 0, 0).toISOString();
    }
    if (customTo && /^\d{4}-\d{2}-\d{2}$/.test(customTo)) {
      const [y = 0, m = 1, d = 1] = customTo.split("-").map(Number);
      out.to = new Date(y, m - 1, d, 23, 59, 59, 999).toISOString();
    }
    return out;
  }
  if (range === "today")
    return { from: startOfLocalDay(new Date(nowMs)).toISOString() };
  const days = range === "7d" ? 7 : 30;
  return { from: new Date(nowMs - days * 86_400_000).toISOString() };
}

function rangeDisplayLabel(
  range: AuditRangePreset,
  from?: string,
  to?: string,
): string {
  if (range !== "custom") return RANGE_LABELS[range];
  if (from && to) return `${from} – ${to}`;
  if (from) return `From ${from}`;
  if (to) return `Until ${to}`;
  return RANGE_LABELS.custom;
}

// ---------------------------------------------------------------- examples

const SOLO_EXAMPLES: AuditEvent[] = [
  {
    id: "evt_8Kd3mXc7",
    at: "2026-11-13T13:40:12.000Z",
    actor: {
      kind: "user",
      id: "ex-maya",
      email: "maya@acme.com",
      cred: { kind: "oauth_grant", id: "ex-grant" },
    },
    action: "artifact.share",
    target: { type: "artifact", id: "ex-pricing" },
    spaceId: null,
    reason: null,
    detail: { role: "editor" },
    display: {
      actorName: "Maya Chen",
      credLabel: "OA Design",
      credClient: "Claude Code",
      targetName: "Pricing table",
      refs: { grantee: "sam@acme.com" },
    },
  },
  {
    id: "evt_4Np9qRs2",
    at: "2026-11-13T11:15:00.000Z",
    actor: {
      kind: "user",
      id: "ex-maya",
      email: "maya@acme.com",
      cred: { kind: "session", id: "google:1" },
    },
    action: "artifact.visibility",
    target: { type: "artifact", id: "ex-q4" },
    spaceId: null,
    reason: null,
    detail: { from: "private", to: "public" },
    display: {
      actorName: "Maya Chen",
      targetName: "Q4 launch plan",
    },
  },
  {
    id: "evt_7Vx2mWz5",
    at: "2026-11-12T17:04:30.000Z",
    actor: {
      kind: "user",
      id: "ex-sam",
      email: "sam@acme.com",
      cred: { kind: "session", id: "google:2" },
    },
    action: "machine.approve",
    target: { type: "bus_machine", id: "ex-m1" },
    spaceId: null,
    reason: null,
    detail: { label: "Sam-Workstation" },
    display: {
      actorName: "Sam Patel",
    },
  },
  {
    id: "evt_9Bc5kTy8",
    at: "2026-11-09T09:22:00.000Z",
    actor: {
      kind: "user",
      id: "ex-maya",
      email: "maya@acme.com",
      cred: { kind: "session", id: "google:1" },
    },
    action: "user.role",
    target: { type: "user", id: "ex-dana" },
    spaceId: null,
    reason: null,
    detail: { from: "member", to: "admin" },
    display: {
      actorName: "Maya Chen",
      targetName: "Dana Lee",
    },
  },
];

// ---------------------------------------------------------------- row detail

type DetailRow = { label: string; value: React.ReactNode };

function buildDetailRows(e: AuditEvent, interactive: boolean): DetailRow[] {
  const rows: DetailRow[] = [];
  const d = e.detail;
  const pageId =
    e.target.type === "artifact"
      ? e.target.id
      : typeof d?.artifactId === "string"
        ? d.artifactId
        : null;
  const pageTitle =
    e.target.type === "artifact"
      ? e.display?.targetName
      : e.display?.refs?.artifact;

  if (pageId && pageTitle) {
    rows.push({
      label: "Page",
      value:
        interactive && e.action !== "artifact.purge" ? (
          <AppLink
            href={`/a/${pageId}`}
            className="underline decoration-border underline-offset-2 hover:decoration-foreground"
          >
            {pageTitle}
          </AppLink>
        ) : (
          pageTitle
        ),
    });
  }

  if (e.target.type === "space" && e.display?.targetName) {
    rows.push({ label: "Shared folder", value: e.display.targetName });
  } else if (e.display?.spaceName && e.target.type !== "space") {
    rows.push({ label: "Shared folder", value: e.display.spaceName });
  }

  if (e.target.type === "user" || e.target.type === "invite") {
    const person = e.display?.targetErased
      ? "An erased person"
      : e.display?.targetName
        ? e.display?.targetRemoved
          ? `${e.display.targetName} (removed)`
          : e.display.targetName
        : null;
    if (person) rows.push({ label: "Person", value: person });
  }

  if (e.target.type === "group" || e.target.type === "mapping") {
    const rawGroup =
      e.display?.targetName ??
      (typeof d?.groupName === "string" ? d.groupName : null);
    if (rawGroup && !rawGroup.includes("@")) {
      rows.push({
        label: "Group",
        value: rawGroup,
      });
    }
  }

  if (e.action === "artifact.share" || e.action === "artifact.unshare") {
    const grantee =
      e.display?.refs?.grantee ??
      (typeof d?.email === "string" ? d.email : null);
    if (grantee) {
      const role =
        e.action === "artifact.share" && typeof d?.role === "string"
          ? ` (${d.role})`
          : "";
      rows.push({ label: "Shared with", value: `${grantee}${role}` });
    }
  }

  if (
    e.target.type === "bus_machine" &&
    (typeof d?.label === "string" || e.display?.targetName)
  ) {
    rows.push({
      label: "Machine",
      value:
        typeof d?.label === "string" ? d.label : (e.display?.targetName ?? ""),
    });
  }

  if (
    e.target.type === "token" &&
    (typeof d?.label === "string" || e.display?.targetName)
  ) {
    rows.push({
      label: "Token",
      value:
        typeof d?.label === "string" ? d.label : (e.display?.targetName ?? ""),
    });
  }

  rows.push({ label: "Done by", value: formatAuditDoneBy(e) });

  if (e.action === "ask.approve") {
    const actor = formatAuditActor(e);
    const first = actor.split(/\s+/)[0] ?? actor;
    const optionLabel = e.display?.refs?.optionLabel;
    const askKind = d?.askerIsAgent === true ? "the agent's ask" : "the ask";
    const passkey = d?.passkey === true ? ", with their passkey" : "";
    const threadId =
      typeof d?.threadId === "string" && d.threadId ? d.threadId : null;
    const askHref = pageId
      ? threadId
        ? `/a/${pageId}#thread-${encodeURIComponent(threadId)}`
        : `/a/${pageId}`
      : null;
    rows.push({
      label: "Approved",
      value: (
        <>
          {optionLabel
            ? `${first} picked "${optionLabel}" on ${askKind}${passkey}`
            : `${first} answered ${askKind}${passkey}`}
          {interactive && askHref ? (
            <>
              {" · "}
              <AppLink
                href={askHref}
                className="underline decoration-border underline-offset-2 hover:decoration-foreground"
              >
                see the ask
              </AppLink>
            </>
          ) : null}
        </>
      ),
    });
  }

  rows.push({ label: "Exact time", value: formatAuditUtc(e.at) });
  rows.push({
    label: "Event",
    value: (
      <span className="font-mono text-[length:var(--oa-text-xs)]">{e.id}</span>
    ),
  });
  return rows;
}

// ---------------------------------------------------------------- event row

function AuditRow({
  event,
  interactive = true,
}: {
  event: AuditEvent;
  interactive?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const time = timeFmt.format(new Date(event.at));
  const actor = formatAuditActor(event);
  const how = formatAuditHow(event);
  const sentence = formatAuditSentence(event);
  const details = useMemo(
    () => (open ? buildDetailRows(event, interactive) : []),
    [open, event, interactive],
  );

  return (
    <div className="border-b border-border last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full cursor-pointer px-[var(--oa-space-3)] py-[var(--oa-space-3)] text-left transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
      >
        {/* Single responsive row: desktop shows time | actor+how | sentence | chevron;
            phone (<= 600px) stacks sentence first, then time · actor · how on line 2. */}
        <div className="grid grid-cols-[1fr_20px] items-start gap-x-[var(--oa-space-2)] gap-y-1 min-[601px]:grid-cols-[76px_minmax(170px,220px)_1fr_20px] min-[601px]:gap-[var(--oa-space-3)]">
          <div className="col-start-1 row-start-1 min-w-0 text-[length:var(--oa-text-sm)] text-foreground [overflow-wrap:anywhere] min-[601px]:col-start-3 min-[601px]:row-start-1">
            {sentence}
          </div>
          <div className="col-start-1 row-start-2 flex flex-wrap items-center gap-x-[6px] min-w-0 min-[601px]:contents">
            <time
              dateTime={event.at}
              className="font-mono text-[length:var(--oa-text-xs)] text-muted-foreground tabular-nums min-[601px]:col-start-1 min-[601px]:row-start-1 min-[601px]:pt-[1px]"
            >
              {time}
            </time>
            <span
              aria-hidden="true"
              className="text-[length:var(--oa-text-xs)] text-muted-foreground min-[601px]:hidden"
            >
              ·
            </span>
            <div className="contents min-[601px]:col-start-2 min-[601px]:row-start-1 min-[601px]:block min-[601px]:min-w-0">
              <div className="truncate text-[length:var(--oa-text-xs)] font-medium text-foreground min-[601px]:text-[length:var(--oa-text-sm)]">
                {actor}
              </div>
              {how ? (
                <>
                  <span
                    aria-hidden="true"
                    className="text-[length:var(--oa-text-xs)] text-muted-foreground min-[601px]:hidden"
                  >
                    ·
                  </span>
                  <div className="truncate text-[length:var(--oa-text-xs)] text-muted-foreground">
                    {how}
                  </div>
                </>
              ) : null}
            </div>
          </div>
          <span
            aria-hidden="true"
            className="col-start-2 row-start-1 flex justify-end pt-[2px] text-muted-foreground min-[601px]:col-start-4"
          >
            {open ? (
              <ChevronDownIcon className="size-4" />
            ) : (
              <ChevronRightIcon className="size-4" />
            )}
          </span>
        </div>
      </button>

      {open ? (
        <dl className="m-0 grid grid-cols-[120px_1fr] gap-x-[var(--oa-space-3)] gap-y-[var(--oa-space-2)] border-t border-border/60 bg-muted/30 px-[var(--oa-space-4)] py-[var(--oa-space-3)] text-[length:var(--oa-text-xs)] max-[600px]:grid-cols-[96px_1fr] max-[600px]:px-[var(--oa-space-3)]">
          {details.map((row) => (
            <Fragment key={row.label}>
              <dt className="font-medium text-muted-foreground">{row.label}</dt>
              <dd className="m-0 min-w-0 text-foreground [overflow-wrap:anywhere]">
                {row.value}
              </dd>
            </Fragment>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- target picker

type TargetOption = {
  value: string;
  kind: "artifact" | "space" | "user";
  label: string;
};

function TargetPicker({
  value,
  options,
  search,
  onSearchChange,
  onChange,
  className,
}: {
  value: string | undefined;
  options: TargetOption[];
  search: string;
  onSearchChange: (q: string) => void;
  onChange: (target: string | undefined) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const selected = options.find((o) => o.value === value);
  const needle = search.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      needle
        ? options.filter((o) => o.label.toLowerCase().includes(needle))
        : options,
    [options, needle],
  );
  const pages = filtered.filter((o) => o.kind === "artifact");
  const spaces = filtered.filter((o) => o.kind === "space");
  const people = filtered.filter((o) => o.kind === "user");

  const renderGroup = (heading: string, list: TargetOption[]) => {
    if (list.length === 0) return null;
    return (
      <div key={heading} className="py-1">
        <div className="px-2 py-1 text-[length:var(--oa-text-xs)] font-medium text-muted-foreground">
          {heading}
        </div>
        {list.map((opt) => (
          <button
            key={opt.value}
            type="button"
            role="option"
            aria-selected={opt.value === value}
            onClick={() => {
              onChange(opt.value);
              onSearchChange("");
              setOpen(false);
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-sm px-2 py-1.5 text-left text-[length:var(--oa-text-sm)] hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-selected:bg-muted aria-selected:font-medium"
          >
            <span className="truncate" title={opt.label}>
              {opt.label}
            </span>
          </button>
        ))}
      </div>
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Find a page or person"
          className={`justify-start gap-1.5 font-normal ${TEXT_SM} ${selected ? "text-foreground" : "text-muted-foreground"} ${className ?? ""}`}
        >
          <SearchIcon className="size-3.5 flex-none" aria-hidden="true" />
          <span className="truncate" title={selected?.label}>
            {selected ? selected.label : "Find a page or person"}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[280px] p-2">
        <div className="grid gap-2">
          <Input
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowDown") return;
              const first = e.currentTarget
                .closest("[data-slot='popover-content']")
                ?.querySelector<HTMLButtonElement>('[role="option"]');
              if (first) {
                e.preventDefault();
                first.focus();
              }
            }}
            placeholder="Filter pages, shared folders, people…"
            aria-label="Filter pages, shared folders, or people"
            className={`h-8 ${TEXT_SM}`}
          />
          <div
            role="listbox"
            aria-label="Pages, shared folders, and people"
            className="max-h-[240px] overflow-y-auto"
            onKeyDown={(e) => {
              if (
                e.key !== "ArrowDown" &&
                e.key !== "ArrowUp" &&
                e.key !== "Home" &&
                e.key !== "End"
              )
                return;
              const items = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>(
                  '[role="option"]',
                ),
              );
              if (items.length === 0) return;
              const idx = items.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              e.preventDefault();
              let next = 0;
              if (e.key === "ArrowDown")
                next = idx < 0 ? 0 : (idx + 1) % items.length;
              else if (e.key === "ArrowUp")
                next =
                  idx < 0
                    ? items.length - 1
                    : (idx - 1 + items.length) % items.length;
              else if (e.key === "End") next = items.length - 1;
              items[next]?.focus();
            }}
          >
            {value ? (
              <button
                type="button"
                onClick={() => {
                  onChange(undefined);
                  onSearchChange("");
                  setOpen(false);
                }}
                className="mb-1 flex w-full cursor-pointer items-center rounded-sm px-2 py-1.5 text-left text-[length:var(--oa-text-xs)] text-muted-foreground hover:bg-muted"
              >
                Clear selection
              </button>
            ) : null}
            {renderGroup("Pages", pages)}
            {renderGroup("Shared folders", spaces)}
            {renderGroup("People", people)}
            {pages.length === 0 &&
            spaces.length === 0 &&
            people.length === 0 ? (
              <p className={`px-2 py-3 text-center ${muted}`}>
                Pick a page, shared folder, or person from the list.
              </p>
            ) : null}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------- date picker

function DateRangePicker({
  range,
  from,
  to,
  onSelect,
}: {
  range: AuditRangePreset;
  from?: string;
  to?: string;
  onSelect: (next: {
    range: AuditRangePreset;
    from?: string;
    to?: string;
  }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [showCustom, setShowCustom] = useState(range === "custom");
  const [draftFrom, setDraftFrom] = useState(from ?? "");
  const [draftTo, setDraftTo] = useState(to ?? "");

  const presets: AuditRangePreset[] = ["today", "7d", "30d", "400d"];

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setShowCustom(range === "custom");
          setDraftFrom(from ?? "");
          setDraftTo(to ?? "");
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Date range"
          className={`gap-1.5 font-normal ${TEXT_SM}`}
        >
          <CalendarIcon
            className="size-3.5 flex-none text-muted-foreground"
            aria-hidden="true"
          />
          <span className="truncate">{rangeDisplayLabel(range, from, to)}</span>
          <ChevronDownIcon
            className="size-3.5 flex-none text-muted-foreground"
            aria-hidden="true"
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[240px] p-2">
        <div className="grid gap-1">
          {presets.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => {
                onSelect({ range: p, from: undefined, to: undefined });
                setShowCustom(false);
                setOpen(false);
              }}
              className={`flex w-full cursor-pointer items-center justify-between rounded-sm px-2 py-1.5 text-left ${TEXT_SM} hover:bg-muted ${range === p ? "bg-muted font-medium" : ""}`}
            >
              {RANGE_LABELS[p]}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setShowCustom((v) => !v)}
            className={`flex w-full cursor-pointer items-center justify-between rounded-sm px-2 py-1.5 text-left ${TEXT_SM} hover:bg-muted ${range === "custom" ? "bg-muted font-medium" : ""}`}
          >
            {RANGE_LABELS.custom}
          </button>
          {showCustom ? (
            <form
              className="mt-1 grid gap-2 border-t border-border pt-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (draftFrom && draftTo && draftFrom > draftTo) {
                  toast({
                    title: "Start date must be before end date",
                    tone: "danger",
                  });
                  return;
                }
                onSelect({
                  range: "custom",
                  from: draftFrom || undefined,
                  to: draftTo || undefined,
                });
                setOpen(false);
              }}
            >
              <div className="grid gap-1">
                <Label
                  htmlFor="audit-from"
                  className="text-[length:var(--oa-text-xs)]"
                >
                  From
                </Label>
                <Input
                  id="audit-from"
                  type="date"
                  value={draftFrom}
                  onChange={(e) => setDraftFrom(e.target.value)}
                  className="h-8 text-[length:var(--oa-text-xs)]"
                />
              </div>
              <div className="grid gap-1">
                <Label
                  htmlFor="audit-to"
                  className="text-[length:var(--oa-text-xs)]"
                >
                  To
                </Label>
                <Input
                  id="audit-to"
                  type="date"
                  value={draftTo}
                  onChange={(e) => setDraftTo(e.target.value)}
                  className="h-8 text-[length:var(--oa-text-xs)]"
                />
              </div>
              <Button type="submit" size="sm" className={TEXT_SM}>
                Apply
              </Button>
            </form>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------- access gate

export function AuditLogNoAccess({ guest = false }: { guest?: boolean }) {
  useDocumentTitle("Audit log");
  const card = (
    <SettingsCard id="audit-no-access" title="Audit log">
      <p className={`m-0 ${TEXT_SM}`}>
        Only owners and admins can open the audit log.
      </p>
    </SettingsCard>
  );
  return guest ? (
    <div className={`${MEASURE} py-[var(--oa-space-6)]`}>{card}</div>
  ) : (
    card
  );
}

// ---------------------------------------------------------------- Solo upsell

function AuditLogUpsell({
  tier,
  contactHref,
}: {
  tier?: string;
  contactHref: string;
}) {
  const onTeam = tier === "team" || tier === "trial";
  return (
    <div className="grid gap-[var(--oa-space-4)]">
      <SettingsCard
        id="audit-upsell"
        title="See who did what, by hand or through an agent"
        action={
          onTeam ? (
            <Button asChild size="sm" className={TEXT_SM}>
              <a href={contactHref}>Contact us about Business</a>
            </Button>
          ) : (
            <Button asChild size="sm" className={TEXT_SM}>
              <AppLink href="/settings/plan">See plans</AppLink>
            </Button>
          )
        }
      >
        <p className={`m-0 ${muted}`}>
          Sharing, role changes, logins and what agents do for people are
          recorded and kept for 400 days.
        </p>
      </SettingsCard>

      <div className="overflow-hidden rounded-[var(--oa-radius-md)] border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border bg-muted/40 px-[var(--oa-space-3)] py-[var(--oa-space-2)]">
          <Badge variant="outline" className="font-normal">
            Example, not your data
          </Badge>
          <span className={muted}>Kept for 400 days.</span>
        </div>
        {SOLO_EXAMPLES.map((ev) => (
          <AuditRow key={ev.id} event={ev} interactive={false} />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- main page

export function AuditLog() {
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  useDocumentTitle(redesign ? "Security & Audit" : "Audit log");
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;

  const search: AuditSearch = useMemo(() => {
    const actor =
      typeof rawSearch.actor === "string" && rawSearch.actor
        ? rawSearch.actor
        : undefined;
    const cat = AuditCategorySchema.safeParse(rawSearch.category);
    const via = AuditViaSchema.safeParse(rawSearch.via);
    const rangeRaw = rawSearch.range;
    const range: AuditRangePreset =
      rangeRaw === "today" ||
      rangeRaw === "7d" ||
      rangeRaw === "30d" ||
      rangeRaw === "400d" ||
      rangeRaw === "custom"
        ? rangeRaw
        : DEFAULT_RANGE;
    const from =
      typeof rawSearch.from === "string" && rawSearch.from
        ? rawSearch.from
        : undefined;
    const to =
      typeof rawSearch.to === "string" && rawSearch.to
        ? rawSearch.to
        : undefined;
    const target =
      typeof rawSearch.target === "string" && rawSearch.target
        ? rawSearch.target
        : undefined;
    return {
      actor,
      category: cat.success ? cat.data : undefined,
      range,
      from,
      to,
      via: via.success ? via.data : undefined,
      target,
    };
  }, [rawSearch]);

  const setSearch = useCallback(
    (patch: Partial<AuditSearch>) => {
      const next: AuditSearch = { ...search, ...patch };
      const clean: Record<string, string> = {};
      if (next.actor) clean.actor = next.actor;
      if (next.category) clean.category = next.category;
      if (next.range && next.range !== DEFAULT_RANGE) clean.range = next.range;
      if (next.range === "custom" && next.from) clean.from = next.from;
      if (next.range === "custom" && next.to) clean.to = next.to;
      if (next.via) clean.via = next.via;
      if (next.target) clean.target = next.target;
      void navigate({
        to: "/settings/audit",
        search: clean,
        replace: true,
      } as never);
    },
    [navigate, search],
  );

  const clearFilters = () => {
    void navigate({
      to: "/settings/audit",
      search: {},
      replace: true,
    } as never);
  };

  const now = new Date();
  // Stable minute-rounded mount timestamp so "Last 7/30 days" match the
  // server's now-minus-N-days window without changing query keys on re-render.
  const [nowAnchor] = useState(() => Math.floor(Date.now() / 60_000) * 60_000);
  const activeRange = search.range ?? DEFAULT_RANGE;

  const queryParams: AuditQueryParams = useMemo(() => {
    const bounds = computeDateBounds(
      activeRange,
      search.from,
      search.to,
      nowAnchor,
    );
    return {
      ...(search.actor ? { actor: search.actor } : {}),
      ...(search.category ? { category: search.category } : {}),
      ...(search.via ? { via: search.via } : {}),
      ...(bounds.from ? { from: bounds.from } : {}),
      ...(bounds.to ? { to: bounds.to } : {}),
      ...(search.target ? { target: search.target } : {}),
    };
  }, [
    search.actor,
    search.category,
    search.via,
    search.from,
    search.to,
    search.target,
    activeRange,
    nowAnchor,
  ]);

  const auditQuery = useAuditLog(queryParams, true);

  // Picker data sources (owner/admin only, already mounted on authed admin page).
  const membersQuery = useMembers("active,suspended,removed", true);
  const spacesEnabled = hasFeature(me, "spaces");
  const spacesQuery = useSpaces({ kind: "shared", limit: 200 }, spacesEnabled);
  const artifactsQuery = useArtifacts({ scope: "all", limit: 100 });
  const [targetSearch, setTargetSearch] = useState("");
  const searchQuery = useArtifactSearch({
    q: targetSearch.trim().length >= 2 ? targetSearch.trim() : "",
    limit: 20,
  });

  const [sheetOpen, setSheetOpen] = useState(false);
  const [exporting, setExporting] = useState(false);

  const pages = auditQuery.data?.pages ?? [];
  const items = useMemo(() => pages.flatMap((p) => p.items), [pages]);
  const firstPage = pages[0];
  const total = firstPage?.total;
  const totalCapped = firstPage?.totalCapped === true;
  const windowDays = firstPage?.windowDays ?? null;

  // Actor options: all org members (removed labelled "(removed)") + Directory sync + System.
  const actorOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of membersQuery.data ?? []) {
      const base = personName(m);
      map.set(m.id, m.status === "removed" ? `${base} (removed)` : base);
    }
    for (const ev of items) {
      if (ev.actor.kind === "user" && ev.actor.id && !map.has(ev.actor.id)) {
        map.set(ev.actor.id, formatAuditActor(ev));
      }
    }
    return [...map.entries()]
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [membersQuery.data, items]);

  // Target options: pages + spaces + people (strictly a pickable list, never free text).
  const targetOptions = useMemo<TargetOption[]>(() => {
    const out = new Map<string, TargetOption>();
    for (const a of artifactsQuery.data?.items ?? []) {
      out.set(`artifact:${a.id}`, {
        value: `artifact:${a.id}`,
        kind: "artifact",
        label: a.title,
      });
    }
    for (const hit of searchQuery.data?.items ?? []) {
      out.set(`artifact:${hit.id}`, {
        value: `artifact:${hit.id}`,
        kind: "artifact",
        label: hit.title,
      });
    }
    for (const sp of spacesQuery.data?.pages.flatMap((p) => p.items) ?? []) {
      out.set(`space:${sp.id}`, {
        value: `space:${sp.id}`,
        kind: "space",
        label: sp.name,
      });
    }
    for (const m of actorOptions) {
      out.set(`user:${m.id}`, {
        value: `user:${m.id}`,
        kind: "user",
        label: m.label,
      });
    }
    for (const ev of items) {
      if (ev.target.type === "artifact" && ev.display?.targetName) {
        const k = `artifact:${ev.target.id}`;
        if (!out.has(k))
          out.set(k, {
            value: k,
            kind: "artifact",
            label: ev.display.targetName,
          });
      } else if (ev.target.type === "space" && ev.display?.targetName) {
        const k = `space:${ev.target.id}`;
        if (!out.has(k))
          out.set(k, {
            value: k,
            kind: "space",
            label: ev.display.targetName,
          });
      } else if (
        (ev.target.type === "user" || ev.target.type === "invite") &&
        ev.display?.targetName
      ) {
        const k = `user:${ev.target.id}`;
        if (!out.has(k))
          out.set(k, {
            value: k,
            kind: "user",
            label: ev.display.targetRemoved
              ? `${ev.display.targetName} (removed)`
              : ev.display.targetName,
          });
      }
    }
    return [...out.values()];
  }, [
    artifactsQuery.data,
    searchQuery.data,
    spacesQuery.data,
    actorOptions,
    items,
  ]);

  // Active filter chips
  const chips = useMemo(() => {
    const list: { key: string; label: string; remove: () => void }[] = [];
    if (search.actor) {
      const lbl =
        search.actor === "sync"
          ? "Directory sync"
          : search.actor === "system"
            ? "System"
            : (actorOptions.find((a) => a.id === search.actor)?.label ??
              "Selected person");
      list.push({
        key: "actor",
        label: lbl,
        remove: () => setSearch({ actor: undefined }),
      });
    }
    if (search.category) {
      list.push({
        key: "category",
        label: AUDIT_CATEGORY_LABELS[search.category],
        remove: () => setSearch({ category: undefined }),
      });
    }
    if (activeRange !== DEFAULT_RANGE) {
      list.push({
        key: "range",
        label: rangeDisplayLabel(activeRange, search.from, search.to),
        remove: () =>
          setSearch({ range: DEFAULT_RANGE, from: undefined, to: undefined }),
      });
    }
    if (search.via) {
      list.push({
        key: "via",
        label: VIA_LABELS[search.via],
        remove: () => setSearch({ via: undefined }),
      });
    }
    if (search.target) {
      const lbl =
        targetOptions.find((t) => t.value === search.target)?.label ??
        "Selected item";
      list.push({
        key: "target",
        label: lbl,
        remove: () => setSearch({ target: undefined }),
      });
    }
    return list;
  }, [search, activeRange, actorOptions, targetOptions, setSearch]);

  const hasFilters = chips.length > 0;
  const mobileFilterCount =
    (search.actor ? 1 : 0) +
    (search.category ? 1 : 0) +
    (search.via ? 1 : 0) +
    (search.target ? 1 : 0);

  const cutoffDateLabel = useMemo(() => {
    if (!windowDays) return null;
    const d = startOfLocalDay(new Date(Date.now() - windowDays * 86_400_000));
    return shortMonthDayFmt.format(d);
  }, [windowDays]);

  // Plan refusal (403 plan_required -> Solo upsell, or Team with window = 0).
  const planError =
    auditQuery.error instanceof ApiClientError &&
    auditQuery.error.status === 403 &&
    auditQuery.error.code === "plan_required"
      ? auditQuery.error
      : null;

  if (planError) {
    const tier = (planError.details as { tier?: string } | undefined)?.tier;
    return <AuditLogUpsell tier={tier} contactHref={businessContactHref(me)} />;
  }

  // Group events under local day headers, preserving server newest-first order.
  const groups: { key: string; header: string; events: AuditEvent[] }[] = [];
  for (const ev of items) {
    const d = new Date(ev.at);
    const key = localDayKey(d);
    const prev = groups[groups.length - 1];
    if (prev && prev.key === key) {
      prev.events.push(ev);
    } else {
      groups.push({ key, header: formatDayHeader(d, now), events: [ev] });
    }
  }

  const rowCountLabel = totalCapped
    ? `${AUDIT_CSV_MAX_ROWS.toLocaleString("en-US")}+ rows`
    : total !== undefined
      ? `${total.toLocaleString("en-US")} ${total === 1 ? "row" : "rows"}`
      : null;

  const exportLabel = totalCapped
    ? "Over 10,000 rows"
    : hasFilters && total !== undefined
      ? `Export ${total.toLocaleString("en-US")} ${total === 1 ? "row" : "rows"}`
      : "Export CSV";

  const exportDisabled =
    exporting ||
    totalCapped ||
    auditQuery.isPending ||
    auditQuery.isError ||
    total === 0;

  async function handleExportCsv() {
    if (exportDisabled) return;
    setExporting(true);
    try {
      const p = new URLSearchParams({ format: "csv" });
      for (const [k, v] of Object.entries(queryParams)) {
        if (v !== undefined) p.set(k, v);
      }
      const res = await apiFetch(
        `${R.auditExport}?${p.toString()}`,
        requestInit({ method: "GET" }),
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        throw new Error(
          body?.error?.message ?? `Export failed (HTTP ${res.status})`,
        );
      }
      const csv = await res.text();
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `audit-log-${localDayKey(new Date())}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      void qc.invalidateQueries({ queryKey: qk.auditAll });
    } catch (e) {
      toast({
        title:
          e instanceof Error ? e.message : "Couldn't export the audit log.",
        tone: "danger",
      });
    } finally {
      setExporting(false);
    }
  }

  const actorSelect = (className?: string) => (
    <Select
      value={search.actor ?? ALL}
      onValueChange={(v) => setSearch({ actor: v === ALL ? undefined : v })}
    >
      <SelectTrigger
        aria-label="Anyone"
        size="sm"
        className={`min-w-[120px] ${TEXT_SM} ${className ?? ""}`}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper">
        <SelectItem value={ALL} className={TEXT_SM}>
          Anyone
        </SelectItem>
        {actorOptions.map((a) => (
          <SelectItem key={a.id} value={a.id} className={TEXT_SM}>
            {a.label}
          </SelectItem>
        ))}
        <SelectSeparator />
        <SelectItem value="sync" className={TEXT_SM}>
          Directory sync
        </SelectItem>
        <SelectItem value="system" className={TEXT_SM}>
          System
        </SelectItem>
      </SelectContent>
    </Select>
  );

  const categorySelect = (className?: string) => (
    <Select
      value={search.category ?? ALL}
      onValueChange={(v) =>
        setSearch({
          category: v === ALL ? undefined : (v as AuditCategory),
        })
      }
    >
      <SelectTrigger
        aria-label="All activity"
        size="sm"
        className={`min-w-[140px] ${TEXT_SM} ${className ?? ""}`}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper">
        <SelectItem value={ALL} className={TEXT_SM}>
          All activity
        </SelectItem>
        {AUDIT_CATEGORIES.map((c) => (
          <SelectItem key={c} value={c} className={TEXT_SM}>
            {AUDIT_CATEGORY_LABELS[c]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  const viaSelect = (className?: string) => (
    <Select
      value={search.via ?? ALL}
      onValueChange={(v) =>
        setSearch({ via: v === ALL ? undefined : (v as AuditVia) })
      }
    >
      <SelectTrigger
        aria-label="By hand or agent"
        size="sm"
        className={`min-w-[145px] ${TEXT_SM} ${className ?? ""}`}
      >
        <SelectValue>
          {search.via ? VIA_LABELS[search.via] : "By hand or agent"}
        </SelectValue>
      </SelectTrigger>
      <SelectContent position="popper">
        <SelectItem value={ALL} className={TEXT_SM}>
          Either
        </SelectItem>
        <SelectItem value="hand" className={TEXT_SM}>
          By hand
        </SelectItem>
        <SelectItem value="agent" className={TEXT_SM}>
          Through an agent
        </SelectItem>
        <SelectItem value="token" className={TEXT_SM}>
          Through a token
        </SelectItem>
      </SelectContent>
    </Select>
  );

  const tzShort = localTimeZoneShort(now);

  return (
    <div className="grid min-w-0 gap-[var(--oa-space-4)]">
      <SettingsPageHead
        title="Security & Audit"
        subtitle="Review workspace security events, role changes, sharing updates, and access grants."
      />
      {/* Team 30-day window banner (only when server sends X-OA-Audit-Window-Days) */}
      {windowDays !== null ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-[var(--oa-space-3)] rounded-[var(--oa-radius-md)] border border-border bg-card px-[var(--oa-space-4)] py-[var(--oa-space-3)]"
        >
          <p className={`m-0 ${TEXT_SM} text-foreground`}>
            You're seeing the last {windowDays} days. Your activity is recorded
            and kept for 400 days; the rest opens with Business.
          </p>
          <Button asChild variant="outline" size="sm" className={TEXT_SM}>
            <a href={businessContactHref(me)}>Contact us about Business</a>
          </Button>
        </div>
      ) : null}

      {/* Filter bar (desktop shows all inline; phone keeps date + Filters sheet + Export CSV) */}
      <div className="grid gap-[var(--oa-space-2)]">
        <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
          {actorSelect("max-[600px]:hidden")}
          {categorySelect("max-[600px]:hidden")}
          <DateRangePicker
            range={activeRange}
            from={search.from}
            to={search.to}
            onSelect={(next) => setSearch(next)}
          />
          {viaSelect("max-[600px]:hidden")}
          <TargetPicker
            value={search.target}
            options={targetOptions}
            search={targetSearch}
            onSearchChange={setTargetSearch}
            onChange={(t) => setSearch({ target: t })}
            className="max-w-[200px] max-[600px]:hidden"
          />
          <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
            <SheetTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`gap-1.5 min-[601px]:hidden ${TEXT_SM}`}
              >
                <SlidersHorizontalIcon
                  className="size-3.5"
                  aria-hidden="true"
                />
                Filters{mobileFilterCount > 0 ? ` (${mobileFilterCount})` : ""}
              </Button>
            </SheetTrigger>
            <SheetContent
              side="bottom"
              className="grid gap-[var(--oa-space-3)]"
            >
              <SheetHeader>
                <SheetTitle>Filter audit log</SheetTitle>
              </SheetHeader>
              <div className="grid gap-[var(--oa-space-3)] px-[var(--oa-space-4)]">
                <div className="grid gap-1">
                  <Label className="text-[length:var(--oa-text-xs)]">
                    Person
                  </Label>
                  {actorSelect("w-full")}
                </div>
                <div className="grid gap-1">
                  <Label className="text-[length:var(--oa-text-xs)]">
                    Activity
                  </Label>
                  {categorySelect("w-full")}
                </div>
                <div className="grid gap-1">
                  <Label className="text-[length:var(--oa-text-xs)]">
                    By hand or agent
                  </Label>
                  {viaSelect("w-full")}
                </div>
                <div className="grid gap-1">
                  <Label className="text-[length:var(--oa-text-xs)]">
                    Page, shared folder, or person
                  </Label>
                  <TargetPicker
                    value={search.target}
                    options={targetOptions}
                    search={targetSearch}
                    onSearchChange={setTargetSearch}
                    onChange={(t) => setSearch({ target: t })}
                    className="w-full"
                  />
                </div>
              </div>
              <SheetFooter className="flex-row justify-between px-[var(--oa-space-4)]">
                {hasFilters ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      clearFilters();
                      setSheetOpen(false);
                    }}
                  >
                    Clear filters
                  </Button>
                ) : (
                  <span />
                )}
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setSheetOpen(false)}
                >
                  Done
                </Button>
              </SheetFooter>
            </SheetContent>
          </Sheet>
          <div className="ml-auto flex items-center gap-[var(--oa-space-2)]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={exportDisabled}
              onClick={() => void handleExportCsv()}
              className={`gap-1.5 ${TEXT_SM}`}
            >
              <DownloadIcon className="size-3.5" aria-hidden="true" />
              {exporting ? "Exporting…" : exportLabel}
            </Button>
          </div>
        </div>

        {/* Over 10,000 rows guidance */}
        {totalCapped ? (
          <p role="status" className={`m-0 ${muted}`}>
            More than 10,000 rows match. Pick a shorter date range to export
            CSV.
          </p>
        ) : null}

        {/* Active filter chips + count + Clear filters */}
        {hasFilters ? (
          <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
            {chips.map((c) => (
              <button
                key={c.key}
                type="button"
                aria-label={`Remove filter ${c.label}`}
                onClick={c.remove}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-border bg-secondary px-2.5 text-[length:var(--oa-text-xs)] text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span>{c.label}</span>
                <XIcon
                  className="size-3 text-muted-foreground"
                  aria-hidden="true"
                />
              </button>
            ))}
            <div className="ml-auto flex items-center gap-[var(--oa-space-2)] text-[length:var(--oa-text-xs)] text-muted-foreground">
              {rowCountLabel ? <span>{rowCountLabel}</span> : null}
              {rowCountLabel ? <span aria-hidden="true">·</span> : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={clearFilters}
                className="h-7 px-2 text-[length:var(--oa-text-xs)]"
              >
                Clear filters
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Main content area */}
      {auditQuery.isPending ? (
        <div
          aria-busy="true"
          className="grid gap-[var(--oa-space-2)] rounded-[var(--oa-radius-md)] border border-border bg-card p-[var(--oa-space-4)]"
        >
          <Skeleton className="h-5 w-36" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      ) : auditQuery.isError ? (
        <div
          role="alert"
          className="grid justify-items-start gap-[var(--oa-space-2)] rounded-[var(--oa-radius-md)] border border-border bg-card p-[var(--oa-space-5)]"
        >
          <p className={`m-0 ${TEXT_SM} font-medium text-foreground`}>
            The audit log didn't load.
          </p>
          <p className={`m-0 ${muted}`}>Nothing is lost.</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void auditQuery.refetch()}
            className={TEXT_SM}
          >
            Try again
          </Button>
        </div>
      ) : items.length === 0 ? (
        hasFilters || firstPage?.hasAny === true ? (
          <div className="grid justify-items-start gap-[var(--oa-space-2)] rounded-[var(--oa-radius-md)] border border-border bg-card p-[var(--oa-space-5)]">
            <p className={`m-0 ${TEXT_SM} font-medium text-foreground`}>
              Nothing matches these filters.
            </p>
            <p className={`m-0 ${muted}`}>
              Try a longer date range, or clear the filters.
            </p>
            {hasFilters ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={clearFilters}
                className={TEXT_SM}
              >
                Clear filters
              </Button>
            ) : activeRange !== "400d" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setSearch({ range: "400d", from: undefined, to: undefined })
                }
                className={TEXT_SM}
              >
                Show last 400 days
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="grid gap-[var(--oa-space-2)] rounded-[var(--oa-radius-md)] border border-border bg-card p-[var(--oa-space-5)]">
            <p className={`m-0 ${TEXT_SM} font-medium text-foreground`}>
              Nothing here yet.
            </p>
            <p className={`m-0 ${TEXT_SM} text-muted-foreground`}>
              Sharing, role changes, logins and what agents do for people show
              up here as they happen.
            </p>
            <p className={`m-0 ${muted}`}>Kept for 400 days.</p>
          </div>
        )
      ) : (
        <div className="grid gap-[var(--oa-space-4)]">
          {groups.map((g) => (
            <section
              key={g.key}
              aria-labelledby={`audit-day-${g.key}`}
              className="grid gap-[var(--oa-space-2)]"
            >
              <h2
                id={`audit-day-${g.key}`}
                className="m-0 text-[length:var(--oa-text-xs)] font-semibold text-muted-foreground"
              >
                {g.header}
              </h2>
              <div className="overflow-hidden rounded-[var(--oa-radius-md)] border border-border bg-card">
                {g.events.map((ev) => (
                  <AuditRow key={ev.id} event={ev} />
                ))}
              </div>
            </section>
          ))}

          {/* Footer: Show older + Team end-of-window cutoff + retention line */}
          <div className="grid gap-[var(--oa-space-3)] pt-[var(--oa-space-1)]">
            {auditQuery.hasNextPage ? (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={auditQuery.isFetchingNextPage}
                  onClick={() => void auditQuery.fetchNextPage()}
                  className={TEXT_SM}
                >
                  {auditQuery.isFetchingNextPage ? "Loading…" : "Show older"}
                </Button>
              </div>
            ) : windowDays !== null && cutoffDateLabel ? (
              <div className="rounded-[var(--oa-radius-md)] border border-border bg-muted/30 px-[var(--oa-space-4)] py-[var(--oa-space-3)]">
                <p className={`m-0 ${TEXT_SM} font-medium text-foreground`}>
                  {cutoffDateLabel} · the end of what Team can read
                </p>
                <p className={`m-0 mt-1 ${muted}`}>
                  Older activity is kept, up to 400 days. It opens with
                  Business.
                </p>
              </div>
            ) : null}
            <p className={`m-0 ${muted}`}>
              Times are in your time zone ({tzShort}). Kept for 400 days.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

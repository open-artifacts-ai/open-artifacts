// A connected agent (Design ecAopo8RUyk2Xomu, contract #559): rows like
// Members. The name and version are the agent's own claims (tagged), where it
// runs and where it was approved are ours; nothing says "verified".

import {
  type BusAgent,
  isMemoryResource,
  type OAuthClient,
  resourceEndpointPath,
} from "@oa/shared";
import { avatarHue } from "@oa/ui";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
} from "@oa/ui/shadcn";
import { Lock } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  useLabelOAuthClient,
  useToggleOAuthClientGithubReads,
} from "../api/queries";
import { useFrozen } from "../auth/permissions";
import { AppMark, appName, MachineIcon } from "../bus/AgentApp";
import { parseNamespace } from "../bus/namespaces";
import "../folders/memoryUi.css";
import { useMuteToggle } from "../foryou/muteToggle";
import { initials } from "../layout/UserAvatar";
import { AppLink } from "../library/AppLink";
import { relativeTime } from "../library/time";
import { Switch } from "./spaces/Switch";
import { errorText, muted } from "./ui";

export const LABEL_MAX = 60;

/** Server fallback name for gateway grants recorded before clientName propagation (#6048). */
const GATEWAY_SERVER_FALLBACK = "MCP gateway";

/** True when a grant came through the hosted MCP gateway (cloud#869). */
export function isGatewayGrant(c: OAuthClient): boolean {
  return c.source === "gateway";
}

/** True when a gateway grant has no recorded client name (or server fallback). */
export function isFallbackGatewayName(c: OAuthClient): boolean {
  if (!isGatewayGrant(c)) return false;
  const trimmed = c.clientName.trim();
  return !trimmed || trimmed === GATEWAY_SERVER_FALLBACK;
}

/** User-facing app name for a gateway grant (falls back to "Connected app", never "MCP gateway"). */
export function gatewayDisplayName(c: OAuthClient): string {
  return isFallbackGatewayName(c) ? "Connected app" : c.clientName.trim();
}

/** Maps an OAuth grant's clientName to its canonical bus product, when known (#3143). */
export function grantProduct(clientName: string): string | undefined {
  const n = clientName.trim().toLowerCase();
  if (/claude/.test(n)) return "Claude Code";
  if (/codex/.test(n)) return "Codex";
  if (/opencode/.test(n)) return "OpenCode";
  if (/cyberstrike/.test(n)) return "CyberStrike";
  if (/oh-my-pi|\bomp\b/.test(n)) return "oh-my-pi";
  if (/^pi(\b|[-_])|\bpi-code\b/.test(n)) return "pi";
  if (/hermes/.test(n)) return "Hermes";
  if (/openclaw/.test(n)) return "OpenClaw";
  if (/antigravity|\bagy\b/.test(n)) return "Antigravity";
  if (/freehand/.test(n)) return "FreeHand";
  if (/t3\s*code|\bt3code\b/.test(n)) return "T3 Code";
  if (/^orca(?:$|[\s_-])|\borca[-_]?ide\b/.test(n)) return "Orca";
  return undefined;
}

const shortMachine = (label: string) => label.split(".")[0]?.trim() || label;

const shortFolder = (ns: string) => {
  const p = parseNamespace(ns);
  return p.kind === "repo" ? p.repo : p.ns;
};

const ROW =
  "flex min-w-0 items-start gap-[var(--oa-space-3)] border-0 border-t border-border py-[var(--oa-space-3)] first:border-t-0 first:pt-[2px] last:pb-[2px] max-[600px]:flex-wrap";

const BROWSER: Record<string, string> = {
  chrome: "Chrome",
  safari: "Safari",
  firefox: "Firefox",
  edge: "Edge",
  other: "another browser",
};
const OS: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  ios: "iOS",
  android: "Android",
  chromeos: "ChromeOS",
  other: "another system",
};
const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

/**
 * App mark for known products (#3143, reusing #3105's @oa/ui/agent-marks), or
 * rounded-square initials of the agent's name (never the label) on the
 * connection's own hue for unknown apps.
 */
function Face({ c }: { c: OAuthClient }) {
  if (isFallbackGatewayName(c)) {
    return (
      <span
        aria-hidden="true"
        data-face
        data-face-fallback=""
        className="grid size-8 flex-none place-items-center rounded-md border border-dashed border-[var(--oa-border)] bg-[var(--oa-sunken)] text-muted-foreground"
      >
        <svg
          viewBox="0 0 24 24"
          className="size-[18px]"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
        </svg>
      </span>
    );
  }
  const product = grantProduct(c.clientName);
  if (product) {
    return (
      <span
        aria-hidden="true"
        data-face
        className="grid size-8 flex-none place-items-center rounded-md border border-border bg-[var(--oa-surface-2,var(--color-muted))] text-foreground"
      >
        <AppMark product={product} name={product} className="size-5 align-0" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-face
      className="grid size-8 flex-none place-items-center rounded-md text-[12px] font-semibold text-white"
      style={{ backgroundColor: `hsl(${avatarHue(c.grantId)} 45% 30%)` }}
    >
      {initials(c.clientName, "")}
    </span>
  );
}

/** #3143 Pick 1: live agents running under this connected app (up to 3, with "Show all N"). */
function RunningAgents({ agents }: { agents: readonly BusAgent[] }) {
  const [expanded, setExpanded] = useState(false);
  if (agents.length === 0) {
    return <span className={muted}>No agents here now</span>;
  }
  const shown = expanded ? agents : agents.slice(0, 3);
  return (
    <div className="mt-1 grid gap-1">
      {shown.map((a) => {
        const machine = shortMachine(a.machineLabel);
        const folder = shortFolder(a.namespace);
        const unnamed = a.unnamed === true && !a.role;
        const label = unnamed
          ? `${appName(a)} on ${machine}${folder ? ` (${folder})` : ""}`
          : (a.role ?? a.name);
        return (
          <div
            key={a.id}
            className="flex min-w-0 items-start gap-2 text-[length:var(--oa-text-xs)]"
          >
            <span
              aria-hidden="true"
              className="mt-[5px] size-2 shrink-0 rounded-full bg-[var(--oa-success-fg,#157a3a)]"
            />
            <span className="min-w-0 flex-1">
              <span className="inline-flex flex-wrap items-center gap-x-1 text-foreground">
                <span className="truncate">{label}</span>
                {!unnamed && (
                  <span
                    className={`inline-flex items-center gap-1 whitespace-nowrap ${muted}`}
                  >
                    <span aria-hidden="true">{"\u00b7"}</span>
                    <MachineIcon machine={machine} />
                    <span>{machine}</span>
                  </span>
                )}
              </span>
              {unnamed && (
                <span className={`block ${muted}`}>
                  not named yet {"\u00b7"}{" "}
                  <AppLink
                    href="/agents"
                    className="text-[var(--oa-accent-fg)] hover:underline"
                  >
                    Name
                  </AppLink>
                </span>
              )}
            </span>
          </div>
        );
      })}
      {agents.length > 3 && !expanded && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className={`w-fit cursor-pointer border-0 bg-transparent p-0 text-left ${muted} underline-offset-3 hover:underline`}
        >
          Show all {agents.length}
        </button>
      )}
    </div>
  );
}

/** Design's T2 tag: only the self-reported name and version carry it. */
const Reported = () => (
  <span className="rounded-sm bg-[var(--oa-warning-soft)] px-[5px] font-mono text-[10.5px] whitespace-nowrap text-[var(--oa-warning)]">
    reported by the agent
  </span>
);

/** The agent's self-reported name and version, muted. */
const AgentName = ({ reported }: { reported: string }) => (
  <span className={`min-w-0 truncate ${muted}`} title={reported}>
    {reported}
  </span>
);

/** A line that ends in the tag: the row's title, and the edit state's agent. */
const ReportedLine = ({ children }: { children: ReactNode }) => (
  <div className="flex min-w-0 flex-wrap items-baseline gap-x-[var(--oa-space-2)] gap-y-[2px]">
    {children}
    <Reported />
  </div>
);

export function AgentRow({
  c,
  canLabel,
  canToggleGithubReads = false,
  onRevoke,
  liveAgents,
}: {
  c: OAuthClient;
  /** Capped viewers can't rename (the server answers 404). */
  canLabel: boolean;
  /** #2619: self-hosted uncapped members can opt individual grants into GitHub repo reads (off by default). */
  canToggleGithubReads?: boolean;
  onRevoke: () => void;
  /** #3143: live bus agents currently running under this connected app (undefined when bus isn't loaded or app isn't a bus product). */
  liveAgents?: readonly BusAgent[];
}) {
  const frozen = useFrozen();
  const gateway = isGatewayGrant(c);
  const isMemory = isMemoryResource(c.resource);
  const endpoint = resourceEndpointPath(c.resource);
  const mute = useMuteToggle(
    {
      kind: "agent",
      id: `g:${c.grantId}`,
      post: { kind: "agent", grantId: c.grantId },
    },
    c.label ?? c.clientName,
  );
  const label = useLabelOAuthClient();
  const githubReads = useToggleOAuthClientGithubReads();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const reported = [c.clientName, c.clientVersion].filter(Boolean).join(" ");
  const versions = c.versionsPublished ?? 0;
  const old = !c.approvedFrom && !c.redirectKind;
  // Editing replaces the row, so the control that opened it is gone: when
  // editing ends, focus goes to the row's ••• trigger, not to the page.
  const trigger = useRef<HTMLButtonElement>(null);
  const [refocus, setRefocus] = useState(false);
  const stop = () => {
    setEditing(false);
    setRefocus(true);
  };
  useEffect(() => {
    if (editing || !refocus) return;
    trigger.current?.focus();
    setRefocus(false);
  }, [editing, refocus]);

  // Unified flat list row for gateway_grants (cloud#869, DoR xaF3JVQFv317pEFT v6):
  // no subsection, no extra badge, plain "Connected · First seen ..." copy, direct Revoke.
  if (gateway) {
    const displayName = gatewayDisplayName(c);
    const fallbackName = isFallbackGatewayName(c);
    const firstSeen = day.format(new Date(c.createdAt));
    return (
      <li className={ROW} data-conn-scope="main" data-conn-source="gateway">
        <Face c={c} />
        <div className="grid min-w-0 flex-1 gap-[3px] text-[length:var(--oa-text-sm)]">
          <div className="flex min-w-0 flex-wrap items-center gap-x-[var(--oa-space-2)] gap-y-[3px]">
            <b
              className="min-w-0 truncate font-semibold text-foreground"
              title={displayName}
            >
              {displayName}
            </b>
          </div>
          <span className={muted}>
            {fallbackName
              ? `Connected · First seen ${firstSeen}, before app names were recorded`
              : `Connected · First seen ${firstSeen}`}
          </span>
          <span className={muted}>
            {c.lastUsedAt
              ? `Last used ${relativeTime(c.lastUsedAt)}`
              : "Never used"}
          </span>
        </div>
        <div className="flex flex-none items-center gap-[var(--oa-space-1)] max-[600px]:ml-[44px] max-[600px]:basis-[calc(100%-44px)] max-[600px]:justify-start">
          <button
            type="button"
            aria-label={`Revoke ${displayName}`}
            className="cursor-pointer rounded-[6px] border border-transparent bg-transparent px-[10px] py-[4px] text-[12.5px] font-medium whitespace-nowrap text-[var(--oa-text-2)] transition-colors hover:border-[color-mix(in_srgb,var(--oa-danger)_25%,transparent)] hover:bg-[var(--oa-danger-soft)] hover:text-[var(--oa-danger)] focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] focus-visible:outline-offset-2 max-[600px]:border-[var(--oa-divider)] max-[600px]:bg-[var(--oa-surface-2)] max-[600px]:px-[12px] max-[600px]:py-[5px]"
            onClick={onRevoke}
          >
            Revoke
          </button>
        </div>
      </li>
    );
  }
  const edit = () => {
    setDraft(c.label ?? "");
    setError(null);
    setEditing(true);
  };
  const save = () => {
    const v = draft.trim();
    if ([...v].length > LABEL_MAX)
      return setError("Use 60 characters or fewer.");
    label.mutate(
      { grantId: c.grantId, label: v || null },
      {
        onSuccess: stop,
        onError: () => setError("Couldn't save the label. Try again."),
      },
    );
  };

  // The field, its hint and the agent's line, so two installs of one agent stay
  // apart while you type (Design's call for #1097, over ecAopo8RUyk2Xomu section
  // 3). The row's other details and its menu come back when editing ends.
  if (editing)
    return (
      <li className={ROW}>
        <Face c={c} />
        <div className="grid min-w-0 flex-1 gap-[var(--oa-space-1)] text-[length:var(--oa-text-sm)]">
          <label
            htmlFor={`${c.grantId}-label`}
            className="text-[length:var(--oa-text-sm)] font-medium"
          >
            Your label
          </label>
          <div
            data-testid="label-edit"
            className="flex flex-wrap items-center gap-[var(--oa-space-2)]"
          >
            <Input
              id={`${c.grantId}-label`}
              autoFocus
              value={draft}
              aria-invalid={error ? true : undefined}
              aria-describedby={`${c.grantId}-label-help`}
              onChange={(e) => {
                setError(null);
                setDraft(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  save();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  stop();
                }
              }}
              className="h-8 min-w-[160px] flex-1 text-[length:var(--oa-text-sm)] max-[600px]:basis-full"
            />
            {/* Enter and Esc stay as shortcuts. */}
            <Button
              size="sm"
              disabled={label.isPending}
              aria-busy={label.isPending || undefined}
              onClick={save}
            >
              Save
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={label.isPending}
              onClick={stop}
            >
              Cancel
            </Button>
          </div>
          <small id={`${c.grantId}-label-help`} className={muted}>
            Only you see it. Up to 60 characters.
          </small>
          {error && (
            <p role="alert" className={`m-0 ${errorText}`}>
              {error}
            </p>
          )}
          <ReportedLine>
            <AgentName reported={reported} />
          </ReportedLine>
        </div>
      </li>
    );

  return (
    <li className={ROW} data-conn-scope={isMemory ? "memory" : "main"}>
      <Face c={c} />
      <div className="grid min-w-0 flex-1 gap-[2px] text-[length:var(--oa-text-sm)]">
        <ReportedLine>
          {c.label ? (
            <>
              <b
                className="min-w-0 truncate font-semibold max-[600px]:line-clamp-2 max-[600px]:whitespace-normal"
                title={c.label}
              >
                {c.label}
              </b>
              <AgentName reported={reported} />
            </>
          ) : (
            <b className="min-w-0 truncate font-semibold" title={reported}>
              {reported}
            </b>
          )}
          {isMemory ? (
            <span
              className="oa-mem-badge oa-mem-badge-memory"
              data-connection-badge="memory"
            >
              <Lock aria-hidden="true" />
              Memory
            </span>
          ) : (
            <span
              className="oa-mem-badge oa-mem-badge-main"
              data-connection-badge="main"
            >
              Main
            </span>
          )}
          {mute.muted && (
            // #2921: the state is a tag; the menu item is the action.
            <span
              data-muted-tag=""
              className="shrink-0 rounded-full border border-border px-1.5 text-[length:var(--oa-text-xs)] text-muted-foreground"
            >
              Muted
            </span>
          )}
        </ReportedLine>
        {old ? (
          <span className={`${muted} italic`}>
            <span className="font-mono not-italic">{endpoint}</span> · Connected{" "}
            {day.format(new Date(c.createdAt))}, before these details were
            recorded.
          </span>
        ) : (
          <span className={muted}>
            <span className="font-mono">{endpoint}</span>
            {" · "}
            {[
              c.redirectKind === "computer" && "Runs on a computer",
              c.redirectKind === "hosted" && c.redirectHost && (
                <>
                  Hosted service at{" "}
                  <b className="font-medium">{c.redirectHost}</b>
                </>
              ),
              c.approvedFrom &&
                `Approved from ${BROWSER[c.approvedFrom.browser]} on ${OS[c.approvedFrom.os]}, ${relativeTime(c.createdAt)}`,
            ]
              .filter(Boolean)
              .map((part, i, all) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed order
                <span key={i}>
                  {part}
                  {i < all.length - 1 ? " · " : ""}
                </span>
              ))}
          </span>
        )}
        <span className={muted}>
          {c.lastUsedAt
            ? `Last used ${relativeTime(c.lastUsedAt)}`
            : "Never used"}
          {isMemory
            ? " · Personal memory only (no workspace publish)"
            : versions > 0 &&
              ` · ${versions} ${versions === 1 ? "version" : "versions"} published`}
        </span>
        {!isMemory && liveAgents !== undefined && (
          <RunningAgents agents={liveAgents} />
        )}
        {!isMemory && canToggleGithubReads && (
          <div className="mt-1 grid gap-[2px]">
            <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
              <Switch
                id={`${c.grantId}-gh-reads`}
                label={`GitHub repo reads for ${c.label ?? c.clientName}`}
                describedBy={`${c.grantId}-gh-reads-help`}
                checked={Boolean(c.githubReads)}
                disabled={frozen || githubReads.isPending}
                onChange={(next) =>
                  githubReads.mutate({ grantId: c.grantId, githubReads: next })
                }
              />
              <label
                htmlFor={`${c.grantId}-gh-reads`}
                className="cursor-pointer text-[length:var(--oa-text-xs)] font-medium text-foreground select-none"
              >
                GitHub repo reads
              </label>
            </div>
            <span id={`${c.grantId}-gh-reads-help`} className={muted}>
              Lets this app read pull requests, checks, files and diffs in the
              connected GitHub repositories you can read.
            </span>
          </div>
        )}
      </div>
      <div className="flex flex-none items-center gap-[var(--oa-space-1)] max-[600px]:ml-[44px] max-[600px]:basis-[calc(100%-44px)]">
        {canLabel && !c.label && (
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0 text-[length:var(--oa-text-sm)] underline underline-offset-3"
            disabled={frozen}
            onClick={edit}
          >
            Add label
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              ref={trigger}
              variant="ghost"
              size="sm"
              aria-label={`More for ${c.label ?? c.clientName}`}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                width="16"
                height="16"
                fill="currentColor"
              >
                <circle cx="3" cy="8" r="1.5" />
                <circle cx="8" cy="8" r="1.5" />
                <circle cx="13" cy="8" r="1.5" />
              </svg>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="text-[length:var(--oa-text-sm)]"
          >
            {canLabel && c.label && (
              <DropdownMenuItem disabled={frozen} onSelect={edit}>
                Rename label
              </DropdownMenuItem>
            )}
            {!isMemory && versions > 0 && (
              <DropdownMenuItem asChild>
                {/* This connection only (#589), not every agent with its name. */}
                <AppLink
                  href={`/?agentVia=${encodeURIComponent(`g:${c.grantId}`)}`}
                >
                  View published versions
                </AppLink>
              </DropdownMenuItem>
            )}
            {mute.available && mute.loaded && (
              // #2921: this connection's asks stop pushing; they still show in For you.
              <DropdownMenuItem onSelect={mute.toggle}>
                {mute.muted ? "Unmute" : "Mute"}
              </DropdownMenuItem>
            )}
            {((canLabel && c.label) ||
              (!isMemory && versions > 0) ||
              (mute.available && mute.loaded)) && <DropdownMenuSeparator />}
            <DropdownMenuItem
              variant="destructive"
              // Never locked: a capped caller may revoke (CAPPED_ALLOWED).
              onSelect={onRevoke}
            >
              Revoke…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
}

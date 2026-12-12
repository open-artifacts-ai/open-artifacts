// #3998 Slice 3a: Settings › Connections › "Live telemetry streams". One row
// per stream the member holds a write-only key for, with the hub's health
// (producer live or idle, active viewers, refused frames). Behind the Quonfig
// flag `artifacts.streams`: off, it renders nothing and asks the server nothing.
import {
  STREAM_MAX_FRAME_BYTES,
  STREAM_MAX_FRAMES_PER_SEC,
  STREAM_RING_BUFFER_SIZE,
  STREAMS_FLAG,
  type StreamListItem,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useStreams } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { relativeTime } from "../library/time";
import { Code, errorText, muted, SettingsCard, WriteLock } from "./ui";

/** The empty state's command, from Leo's design of record. */
export const STREAM_CLI_EXAMPLE =
  "oa-bus keys create --scope stream --name ci-build-logs";

const PILL =
  "inline-flex items-center gap-[5px] rounded-full border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] px-2 py-[2px] text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-text-2)] whitespace-nowrap";
const LIVE_PILL =
  "inline-flex items-center gap-[5px] rounded-full border border-transparent bg-[var(--oa-success-soft)] px-2 py-[2px] text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-success)] whitespace-nowrap";
const METRIC =
  "inline-flex items-center gap-[5px] rounded-md border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] px-[9px] py-1 text-[length:var(--oa-text-xs)] whitespace-nowrap text-[var(--oa-text-2)]";
const METRIC_ERR =
  "inline-flex items-center gap-[5px] rounded-md border border-[color-mix(in_srgb,var(--oa-danger)_28%,transparent)] bg-[var(--oa-danger-soft)] px-[9px] py-1 text-[length:var(--oa-text-xs)] whitespace-nowrap text-[var(--oa-danger)]";

const ago = (ms: number) => relativeTime(new Date(ms).toISOString()) || "";

function StreamRow({
  s,
  onNewKey,
}: {
  s: StreamListItem;
  onNewKey: (name: string) => void;
}) {
  const h = s.health;
  const live = h?.producerConnected === true;
  const refused = h?.refusedFrames ?? 0;
  return (
    <li
      aria-label={`Stream ${s.name}`}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-[var(--oa-divider)] py-3 first:border-t-0 first:pt-[2px] last:pb-[2px]"
    >
      <div className="grid min-w-0 flex-[1_1_220px] gap-[3px]">
        <div className="flex flex-wrap items-center gap-[7px] font-semibold">
          <svg
            width="15"
            height="15"
            viewBox="0 0 16 16"
            aria-hidden="true"
            className={`flex-none ${
              refused > 0
                ? "text-[var(--oa-danger)]"
                : live
                  ? "text-[var(--oa-success)]"
                  : "text-[var(--oa-text-muted)]"
            }`}
          >
            <path
              d="M1.6 8.4h2.8l1.6-4.4 2.4 8 1.8-4.6 1.2 1h3"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <code className="font-mono text-[length:var(--oa-text-sm)]">
            {s.name}
          </code>
          {h && (
            <span className={live ? LIVE_PILL : PILL}>
              <span className="size-[7px] flex-none rounded-full bg-current" />
              {live ? "Producer live" : "Idle"}
            </span>
          )}
        </div>
        <div className={`flex flex-wrap items-center gap-2 ${muted}`}>
          {h ? (
            <>
              <span>
                {h.lastFrameAt
                  ? `Last frame ${ago(h.lastFrameAt)}`
                  : "No frames yet"}
              </span>
              <span aria-hidden="true">·</span>
              {refused > 0 ? (
                <span>
                  Rate limit hit (&gt;{STREAM_MAX_FRAMES_PER_SEC} fps or &gt;
                  {STREAM_MAX_FRAME_BYTES / 1024} KiB frame)
                </span>
              ) : (
                <span>
                  Ring buffer retains last {STREAM_RING_BUFFER_SIZE} frames
                </span>
              )}
              <span aria-hidden="true">·</span>
            </>
          ) : (
            <>
              <span>Health unavailable</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <span>
            {s.keys} write-only {s.keys === 1 ? "key" : "keys"}
          </span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className={METRIC}>
          <strong className="font-mono text-[var(--oa-text)]">
            {h?.activeViewers ?? 0}
          </strong>{" "}
          active viewers
        </span>
        <span
          className={refused > 0 ? METRIC_ERR : METRIC}
          data-refused={refused > 0}
        >
          <strong
            className={`font-mono ${refused > 0 ? "text-[var(--oa-danger)]" : "text-[var(--oa-text)]"}`}
          >
            {refused}
          </strong>{" "}
          refused
        </span>
        <WriteLock>
          <Button
            variant="outline"
            size="sm"
            className="text-[length:var(--oa-text-sm)]"
            aria-label={`New key for ${s.name}`}
            onClick={() => onNewKey(s.name)}
          >
            New key
          </Button>
        </WriteLock>
      </div>
    </li>
  );
}

export function StreamsCard({
  onCreate,
}: {
  /** Opens the create dialog on "Stream write-only" ("" for no name yet). */
  onCreate: (streamName: string) => void;
}) {
  const on = useFlag(STREAMS_FLAG);
  const q = useStreams(on);
  if (!on) return null;
  return (
    <SettingsCard
      id="oa-streams-h"
      title="Live telemetry streams"
      action={
        <WriteLock>
          <Button
            size="sm"
            className="text-[length:var(--oa-text-sm)]"
            onClick={() => onCreate("")}
          >
            Create stream key
          </Button>
        </WriteLock>
      }
    >
      <p className={`m-0 ${muted}`}>
        Push real-time output from scripts, CI builds, deploys, or training jobs
        into live Open Artifacts dashboards without granting full account
        access. Each stream uses a write-only key scoped to one named channel
        (capped at &le;{STREAM_MAX_FRAMES_PER_SEC} fps and &le;
        {STREAM_MAX_FRAME_BYTES / 1024} KiB/frame, with the last{" "}
        {STREAM_RING_BUFFER_SIZE} frames buffered for late-joining viewers), and
        rows below report live producer status, active viewers, and rate-limited
        frames from <code>stream_health</code>.
      </p>
      {q.isError ? (
        <p role="alert" className={errorText}>
          Couldn't load streams.
        </p>
      ) : q.data?.length === 0 ? (
        <div className="grid gap-[var(--oa-space-2)] rounded-lg border border-dashed border-[var(--oa-border)] bg-[var(--oa-surface-2)] px-[14px] py-5">
          <div>
            <strong className="text-[length:var(--oa-text-md)]">
              No live telemetry streams yet
            </strong>
            <p className="m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]">
              Create a write-only stream key here, or run the CLI command below
              to approve a key in your browser.
            </p>
          </div>
          <Code code={STREAM_CLI_EXAMPLE} label="Copy CLI" wrap />
        </div>
      ) : q.data ? (
        <ul className="m-0 flex list-none flex-col p-0">
          {q.data.map((s) => (
            <StreamRow key={s.name} s={s} onNewKey={onCreate} />
          ))}
        </ul>
      ) : null}
    </SettingsCard>
  );
}

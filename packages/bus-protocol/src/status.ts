import { z } from "zod";
import { LIMITS } from "./limits.ts";
import { MachineLabelSchema } from "./refs.ts";

/** ISO 8601 with offset, as every wire timestamp. */
export const IsoTimeSchema = z.string().datetime({ offset: true });

export const STATUS_STATES = [
  "working",
  "idle",
  "blocked",
  "waiting_on_owner",
] as const;
export const StatusStateSchema = z.enum(STATUS_STATES);

/** #4179: harness-driven turn activity, set by hooks, never by an agent. */
export const TURN_STATES = ["working", "idle"] as const;
export const TurnStateSchema = z.enum(TURN_STATES);
export type TurnState = z.infer<typeof TurnStateSchema>;

/**
 * #3363: fixed, closed set of short labels for daemon-set permission waits.
 * Never free text: a label outside this set is refused on the wire.
 */
export const PERMISSION_WAIT_LABELS = [
  "run a command",
  "edit a file",
  "use a tool",
  "other",
] as const;
export const PermissionWaitLabelSchema = z.enum(PERMISSION_WAIT_LABELS);
export type PermissionWaitLabel = z.infer<typeof PermissionWaitLabelSchema>;

/** Daemon-set waiting state input (e.g. `agent_waiting` frame); never agent-writable. */
export const AgentWaitingInputSchema = z.strictObject({
  kind: z.literal("permission"),
  label: PermissionWaitLabelSchema.optional(),
});
export type AgentWaitingInput = z.infer<typeof AgentWaitingInputSchema>;

/** Daemon-set waiting state on roster rows and status views (#3363). */
export const AgentWaitingSchema = z.strictObject({
  kind: z.literal("permission"),
  label: PermissionWaitLabelSchema.optional(),
  since: IsoTimeSchema,
});
export type AgentWaiting = z.infer<typeof AgentWaitingSchema>;

/**
 * agy S2b: the status label the daemon sets (with state `idle`) on an agy
 * session it listed from the process table before its first message. The
 * roster has no "starting" state, so this rides on the status every reader
 * already shows; the dashboard shows it as "Starting". The joined
 * conversation takes the address over and starts with no status.
 */
export const AGY_STARTING_LABEL = "starting";
export type StatusState = z.infer<typeof StatusStateSchema>;

/** `MachineLabelSchema` rules, at most `LIMITS.maxLabelChars` (64) code points. */
export const StatusLabelSchema = MachineLabelSchema.refine(
  (s) => [...s].length <= LIMITS.maxLabelChars,
  "status label too long",
);
/** Self-reported by the agent (`set_status`); shown tagged "agent says". */
export const AgentStatusSchema = z.strictObject({
  state: StatusStateSchema,
  label: StatusLabelSchema.optional(),
});
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

/** The coalescing window for status updates. */
export const STATUS_WINDOW_MS = 5000;

/**
 * #4138: how long a `working` status stays live without a refresh. `set_status`
 * is manual, so an agent that said `working` and then finished its turn would
 * otherwise show `working` (and "busy for N hr") forever. Past this, readers
 * treat it as `idle` with no label.
 */
export const WORKING_STATUS_TTL_MS = 15 * 60_000;

/**
 * #4138: when a `working` status expires (ms): its last refresh (`seenAt`, else
 * when it was applied, `statusAt`) plus WORKING_STATUS_TTL_MS. Null when the
 * state is not `working` or no time is known.
 */
export function workingExpiresAt(
  state: unknown,
  statusAt: unknown,
  seenAt?: unknown,
): number | null {
  if (state !== "working") return null;
  const n = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const fresh = n(seenAt) ?? n(statusAt);
  return fresh === null ? null : fresh + WORKING_STATUS_TTL_MS;
}

/** #4138: true when `state` is `working` and it expired by `now`. */
export function workingExpired(
  state: unknown,
  statusAt: unknown,
  seenAt: unknown,
  now: number,
): boolean {
  const due = workingExpiresAt(state, statusAt, seenAt);
  return due !== null && now >= due;
}

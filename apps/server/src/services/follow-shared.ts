import type { BusAddress } from "@oa/shared";

/** At most one `changed` or per-target GitHub notice per address in this window. */
export const CHANGED_WINDOW_MS = 60_000;
/**
 * Maximum follower rows processed per single fan-out run, bounded by the Worker
 * subrequest cap inside `waitUntil`.
 */
export const FANOUT_MAX = 150;
/** Wall time one fan-out spends before stopping (ms). */
export const FANOUT_BUDGET_MS = 20_000;

/** An address as a case-folded set key (bus names compare without case). */
export const knownKey = (a: BusAddress) =>
  `${a.namespace}\0${a.name.toLowerCase()}`;

/** An address as an exact set key. */
export const addressKey = (to: BusAddress) => `${to.namespace}\0${to.name}`;

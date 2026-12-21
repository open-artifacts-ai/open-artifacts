import {
  type AgentReceipt,
  type ArtifactSummary,
  ArtifactSummarySchema,
  type AssistantCreditDenial,
  R,
} from "@oa/shared";
import {
  type QueryClient,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AiStatusFrame } from "../api/ai";
import { ASK_SLOTS_KEY, invalidateAskSlots } from "../api/askSlots";
import { ApiClientError, api } from "../api/client";
import { commentsKey, commentsUnavailable } from "../api/comments";
import { qk } from "../api/queries";
import { connectArtifactEvents, type GoneReason, onWake } from "./liveEvents";
import { createViewerPresence } from "./presence/roster";
import { usePresentationRoom } from "./usePresentation";

/** Design's "Spec for B": act this long after the last event of a burst. */
export const DEBOUNCE_MS = 1_000;
/** View and the safe swap cross-fade the new frame in over this long. */
export const CROSSFADE_MS = 150;
/** Screen reader announcements: at most one per this long. */
export const ANNOUNCE_GAP_MS = 10_000;
/** Max duration a `beginInlineSave` guard holds live updates before auto-releasing (#4202). */
export const INLINE_SAVE_SAFETY_TIMEOUT_MS = 20_000;

/** A new current version: a publish, or a restore of `restoredFrom`. */
export type LiveUpdate = { version: number; restoredFrom?: number };
export type Swapped = LiveUpdate & { prev: number };
/** Deleted (final), or no longer readable by this viewer. */
export type Gone = "deleted" | "unavailable";
/** What the shell knows about the frame it shows, since that frame's load. */
export type FrameState = {
  nativeDesign?: boolean;
  hello: boolean;
  /** Unsaved user form/input mutations (or in-frame renavigation) since this frame loaded. */
  dirty: boolean;
  /** Text selected or a field focused in the frame, right now. */
  engaged: boolean;
};

/**
 * Safe-swap rule: swap only when the viewer follows Current, the frame's
 * runtime said hello, the frame has no unsaved form/input mutations (`!dirty`),
 * nothing is selected or focused for typing in it right now (`!engaged`), and
 * no menu, dialog, or active composer/edit is open (`!chromeOpen`; the side
 * panel doesn't count). Generic clicks, Ask picks, links, and completed
 * comments never block auto-swap. Anything unknown is unsafe, which shows the
 * chip instead. A swap keeps the scroll position.
 */
export const isSafeSwap = (s: {
  following: boolean;
  hello: boolean;
  dirty: boolean;
  engaged: boolean;
  chromeOpen: boolean;
}) => s.following && s.hello && !s.dirty && !s.engaged && !s.chromeOpen;

/**
 * The swapped note for `version` expired. A newer swap may have replaced it
 * before the old note's timer fired (the timer runs before React unmounts
 * it), so only that version's note is cleared.
 */
export const expireSwapped = (s: Swapped | null, version: number) =>
  s?.version === version ? null : s;

/** Design's announcements (one polite status region in the top document). */
export const say = {
  held: (v: number, full: boolean, action = "View") =>
    `Version ${v} is available. ${action} is ${full ? "at the bottom right" : "in the title bar"}.`,
  swapped: (v: number) => `Updated to version ${v}.`,
  restored: (from: number, v: number) => `Restored v${from} as v${v}.`,
  heldRestore: (from: number, v: number, full: boolean, action = "View") =>
    `Restored v${from} as v${v}. ${action} is ${full ? "at the bottom right" : "in the title bar"}.`,
  /** Deleted, to its owner. */
  deleted: "You deleted this artifact.",
  unavailable: "This artifact is no longer available to you.",
};

const updateCopy = (
  u: LiveUpdate,
  held: boolean,
  full: boolean,
  action?: string,
) =>
  u.restoredFrom !== undefined
    ? held
      ? say.heldRestore(u.restoredFrom, u.version, full, action)
      : say.restored(u.restoredFrom, u.version)
    : held
      ? say.held(u.version, full, action)
      : say.swapped(u.version);

/**
 * The polite announcer: once per debounced batch, at most once per
 * ANNOUNCE_GAP_MS; a hidden tab holds the latest message until it is visible.
 */
function useAnnouncer() {
  const [text, setText] = useState("");
  const last = useRef(0);
  const queued = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const msg = queued.current;
    if (msg === null || document.visibilityState === "hidden") return;
    const wait = last.current + ANNOUNCE_GAP_MS - Date.now();
    if (last.current && wait > 0) {
      timer.current = setTimeout(flush, wait);
      return;
    }
    queued.current = null;
    last.current = Date.now();
    setText(msg);
  }, []);
  useEffect(() => {
    document.addEventListener("visibilitychange", flush);
    return () => {
      document.removeEventListener("visibilitychange", flush);
      clearTimeout(timer.current);
    };
  }, [flush]);
  const announce = useCallback(
    (msg: string) => {
      queued.current = msg;
      flush();
    },
    [flush],
  );
  return { text, announce };
}

/**
 * Events that refetch the comments list: a `comments` frame, and every
 * `hello`. A comment made after the list was fetched but before the socket
 * joined sends its frame to no one; the hello catches it up (cloud #291).
 */
export const refetchesComments = (e: { type: string }): boolean =>
  e.type === "comments" || e.type === "hello";

/**
 * Refetch every query under `queryKey` so it shows the server as of now. A
 * plain invalidate that lands while a query's first fetch is in flight (no
 * data yet) joins that fetch, whose answer may predate the change: a reply
 * made while the comments list was still loading never showed (#3095). So
 * such a fetch is let land first, then the query is fetched again. One that
 * landed with an answer `skip` names is not asked twice (a hello after a
 * read that found comments unavailable); a query that had already answered
 * is refetched as before.
 */
export const refetchNow = async (
  qc: QueryClient,
  queryKey: QueryKey,
  skip?: (error: unknown) => boolean,
) => {
  const first = qc
    .getQueryCache()
    .findAll({ queryKey, fetchStatus: "fetching" })
    .filter((q) => q.state.data === undefined);
  await Promise.all(first.map((q) => q.promise?.catch(() => undefined)));
  const done = new Set(
    first.filter((q) => q.state.status === "error" && skip?.(q.state.error)),
  );
  await qc.invalidateQueries({ queryKey, predicate: (q) => !done.has(q) });
};

/**
 * Live version updates for one viewer: one R.events socket, coalesced into
 * one decision per burst (swap when provably safe, otherwise the chip),
 * plus the deleted or no-access state.
 */
export function useLiveVersions(o: {
  id: string;
  data: ArtifactSummary | undefined;
  /** An explicit /a/<id>/v/<n>: pinned, never swaps. */
  explicit: number | undefined;
  /** /full (the Design's pill copy for announcements). */
  chromeless: boolean;
  embed: boolean;
  presenceFor?: string;
  /** Reuse the authorized viewer socket. An interrupted run catches up on hello. */
  onAgentRun?: (run: AgentReceipt) => void;
  onAgentSync?: () => void;
  /** #5213: live status update from the hosted built-in agent (`ai_status` frame). */
  onCreditDenial?: (event: AssistantCreditDenial | null) => void;
  onAiStatus?: (status: AiStatusFrame) => void;
  /**
   * A doc open in the live editor: the room already shows every edit, so a
   * newer saved version (its own autosave, #2750) is never held or swapped.
   */
  doc?: boolean;
  /**
   * True (or a ref whose `.current` is true) while an inline or source edit
   * save/flush is in flight (#4202): incoming version events are held until
   * `recordInlineVersion(v)` records the self-version or the save settles.
   */
  inlineSaveInFlight?: boolean | { readonly current: boolean };
  /** The frame's state for `version` (defaults to the currently shown frame). */
  frame: (version?: number) => FrameState;
  /** A menu or dialog is open (not the side panel). */
  chromeOpen: () => boolean;
  /** Accessible name of the held-update action button (defaults to "View"). */
  actionLabel?: string;
}) {
  const { id, embed, presenceFor } = o;
  const presence = useMemo(
    () => (id && !embed && presenceFor ? createViewerPresence() : undefined),
    [id, embed, presenceFor],
  );
  const qc = useQueryClient();
  const { text: announcement, announce } = useAnnouncer();
  // The version shown while following Current: the first one seen, then
  // whatever a swap or View lands on. Never a background refetch.
  const first = useRef<number | undefined>(undefined);
  if (first.current === undefined && o.data)
    first.current = o.data.currentVersion;
  const [shownState, setShown] = useState<number | undefined>(undefined);
  const shown = shownState ?? first.current;
  const [latestSeen, setLatest] = useState(0);
  const following = o.explicit === undefined;
  // Following, only versions acted on count (a refetch is enqueued below);
  // pinned, the artifact's own current version does.
  const latest = Math.max(
    latestSeen,
    (following ? shown : o.data?.currentVersion) ?? 0,
  );
  const [held, setHeld] = useState<LiveUpdate | null>(null);
  const [swapped, setSwapped] = useState<Swapped | null>(null);
  const [preload, setPreload] = useState<
    (Swapped & { mode: "swap" | "view" }) | null
  >(null);
  const [gone, setGone] = useState<Gone | null>(null);
  // The frame being cross-faded out, under the one that just arrived.
  const [leaving, setLeaving] = useState<number | null>(null);
  const fade = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(fade.current), []);

  // Picking Current again (from an explicit version) follows from the latest.
  const [prevExplicit, setPrevExplicit] = useState(o.explicit);
  if (prevExplicit !== o.explicit) {
    setPrevExplicit(o.explicit);
    setHeld(null);
    setSwapped(null);
    setPreload(null);
    if (o.explicit === undefined && latest) setShown(latest);
  }

  const now = useRef({ following, shown, latest, preload, held, gone, o });
  now.current = { following, shown, latest, preload, held, gone, o };

  // Versions saved by our own active inline-edit session: never trigger a
  // spurious "vN available" chip or iframe remount (#4143, #4202).
  const ownInlineVersions = useRef(new Set<number>());
  const maxOwnInlineVersion = useRef(0);
  // Active synchronous inline/source saves registered via `beginInlineSave()`.
  const inlineSaveCount = useRef(0);
  const activeInlineSaves = useRef(new Set<() => void>());
  // Highest version event received while an inline/source save was in flight:
  // dropped if `recordInlineVersion(v)` covers it, otherwise replayed on settle.
  const heldDuringSave = useRef<{
    update: LiveUpdate;
    refetch: boolean;
    debounced: boolean;
  } | null>(null);
  const isInlineSaveInFlight = useCallback(() => {
    const flag = now.current.o.inlineSaveInFlight;
    const propActive =
      typeof flag === "boolean" ? flag : Boolean(flag?.current);
    return propActive || inlineSaveCount.current > 0;
  }, []);
  const holdDuringSave = useCallback(
    (u: LiveUpdate, refetch: boolean, debounced: boolean) => {
      const prev = heldDuringSave.current;
      if (!prev || u.version > prev.update.version) {
        heldDuringSave.current = {
          update: u,
          refetch: Boolean(prev?.refetch || refetch),
          debounced,
        };
      } else if (u.version === prev.update.version) {
        heldDuringSave.current = {
          update:
            u.restoredFrom !== undefined &&
            prev.update.restoredFrom === undefined
              ? u
              : prev.update,
          refetch: prev.refetch || refetch,
          debounced: prev.debounced || debounced,
        };
      }
    },
    [],
  );

  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
    };
  }, []);

  const isStaleVersion = useCallback(
    (v: number) =>
      ownInlineVersions.current.has(v) ||
      v <= maxOwnInlineVersion.current ||
      v <= (now.current.shown ?? 0),
    [],
  );

  const clearPreload = useCallback((maxVersion?: number) => {
    const cur = now.current.preload;
    if (maxVersion === undefined || (cur && cur.version <= maxVersion)) {
      now.current.preload = null;
    }
    if (maxVersion === undefined) {
      setPreload(null);
    } else {
      setPreload((p) => (p && p.version <= maxVersion ? null : p));
    }
  }, []);
  const clearHeld = useCallback((maxVersion?: number) => {
    const cur = now.current.held;
    if (maxVersion === undefined || (cur && cur.version <= maxVersion)) {
      now.current.held = null;
    }
    if (maxVersion === undefined) {
      setHeld(null);
    } else {
      setHeld((h) => (h && h.version <= maxVersion ? null : h));
    }
  }, []);

  const deferredPromoteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const deferredPromoteUpdate = useRef<{
    update: LiveUpdate;
    waitForHello?: number;
  } | null>(null);
  const cancelDeferredPromotion = useCallback((maxVersion?: number) => {
    if (
      maxVersion !== undefined &&
      deferredPromoteUpdate.current &&
      deferredPromoteUpdate.current.update.version > maxVersion
    ) {
      return;
    }
    clearTimeout(deferredPromoteTimer.current);
    deferredPromoteTimer.current = undefined;
    deferredPromoteUpdate.current = null;
  }, []);

  const decide = useCallback(
    (u: LiveUpdate) => {
      if (unmounted.current || isStaleVersion(u.version)) return;
      if (isInlineSaveInFlight()) {
        holdDuringSave(u, false, true);
        return;
      }
      const n = now.current;
      if (n.gone || !n.following || n.shown === undefined) return;
      if (u.version <= n.shown) return;
      if (n.held && u.version < n.held.version) return;
      cancelDeferredPromotion(u.version);
      const frame = n.o.frame(n.shown);
      if (n.o.doc) {
        // Already current: no chip, and no layer to preload (#2751).
        now.current.shown = u.version;
        setShown(u.version);
        return;
      }
      // The native canvas updates in place, preserving its editor state.
      if (frame.nativeDesign) {
        const prev = n.shown;
        now.current.shown = u.version;
        setShown(u.version);
        clearHeld(u.version);
        setSwapped({ ...u, prev });
        announce(updateCopy(u, false, n.o.chromeless));
        return;
      }
      const safe = isSafeSwap({
        following: n.following,
        ...frame,
        chromeOpen: n.o.chromeOpen(),
      });
      if (safe) {
        clearHeld(u.version);
        const nextPreload = { ...u, prev: n.shown, mode: "swap" as const };
        now.current.preload = nextPreload;
        setPreload(nextPreload);
        return;
      }
      now.current.held = u;
      setHeld(u);
      announce(updateCopy(u, true, n.o.chromeless, n.o.actionLabel));
    },
    [
      announce,
      cancelDeferredPromotion,
      clearHeld,
      isStaleVersion,
      isInlineSaveInFlight,
      holdDuringSave,
    ],
  );

  // Coalescing: restart the debounce on each event; act once, on the highest.
  const pending = useRef<LiveUpdate | null>(null);
  const deferred = useRef<LiveUpdate | null>(null);
  const parkDeferred = useCallback((u: LiveUpdate) => {
    if (
      !deferred.current ||
      u.version > deferred.current.version ||
      (u.version === deferred.current.version &&
        u.restoredFrom !== undefined &&
        deferred.current.restoredFrom === undefined)
    ) {
      deferred.current = u;
    }
  }, []);
  const consumeDeferredNewer = useCallback(
    (base: LiveUpdate): LiveUpdate => {
      const d = deferred.current;
      deferred.current = null;
      if (!d || isStaleVersion(d.version)) return base;
      if (d.version > base.version) return d;
      if (
        d.version === base.version &&
        d.restoredFrom !== undefined &&
        base.restoredFrom === undefined
      ) {
        return d;
      }
      return base;
    },
    [isStaleVersion],
  );
  const scheduleDeferredPromotion = useCallback(
    (d: LiveUpdate, waitForHello?: number) => {
      if (unmounted.current || isStaleVersion(d.version)) return;
      const queued = deferredPromoteUpdate.current;
      if (queued && queued.update.version > d.version) return;
      if (
        queued &&
        queued.update.version === d.version &&
        queued.update.restoredFrom !== undefined &&
        d.restoredFrom === undefined
      ) {
        return;
      }
      clearTimeout(deferredPromoteTimer.current);
      deferredPromoteUpdate.current = { update: d, waitForHello };
      deferredPromoteTimer.current = setTimeout(
        () => {
          deferredPromoteTimer.current = undefined;
          const next = deferredPromoteUpdate.current;
          deferredPromoteUpdate.current = null;
          if (!next || unmounted.current || isStaleVersion(next.update.version))
            return;
          if (now.current.preload) {
            parkDeferred(next.update);
            return;
          }
          decide(next.update);
        },
        waitForHello !== undefined ? DEBOUNCE_MS : 0,
      );
    },
    [decide, isStaleVersion, parkDeferred],
  );
  const coalesceWaitingHello = useCallback((u: LiveUpdate): boolean => {
    const waiting = deferredPromoteUpdate.current;
    if (waiting?.waitForHello === undefined) return false;
    if (
      u.version > waiting.update.version ||
      (u.version === waiting.update.version &&
        u.restoredFrom !== undefined &&
        waiting.update.restoredFrom === undefined)
    ) {
      deferredPromoteUpdate.current = {
        update: u,
        waitForHello: waiting.waitForHello,
      };
    }
    return true;
  }, []);
  const debounce = useRef<ReturnType<typeof setTimeout>>(undefined);
  const fire = useCallback(() => {
    const u = pending.current;
    pending.current = null;
    if (!u || isStaleVersion(u.version)) return;
    if (isInlineSaveInFlight()) {
      holdDuringSave(u, false, true);
      return;
    }
    setLatest((l) => Math.max(l, u.version));
    if (now.current.preload) {
      parkDeferred(u);
      return;
    }
    if (coalesceWaitingHello(u)) return;
    decide(u);
  }, [
    coalesceWaitingHello,
    decide,
    isStaleVersion,
    isInlineSaveInFlight,
    holdDuringSave,
    parkDeferred,
  ]);
  // The highest version enqueued so far (the first shown one to start).
  const known = useRef(0);
  const schedulePending = useCallback(
    (u: LiveUpdate, refetch: boolean) => {
      known.current = Math.max(known.current, u.version);
      if (!pending.current || u.version > pending.current.version) {
        pending.current = u;
      } else if (
        u.version === pending.current.version &&
        u.restoredFrom !== undefined &&
        pending.current.restoredFrom === undefined
      ) {
        pending.current = u;
      }
      // The title bar's picker and Versions follow the new current version.
      qc.setQueryData<ArtifactSummary>(qk.artifact(id), (a) =>
        a && u.version > a.currentVersion
          ? { ...a, currentVersion: u.version }
          : a,
      );
      if (refetch) void qc.invalidateQueries({ queryKey: qk.artifact(id) });
      clearTimeout(debounce.current);
      debounce.current = setTimeout(fire, DEBOUNCE_MS);
    },
    [qc, id, fire],
  );
  const enqueue = useCallback(
    (u: LiveUpdate, refetch = true) => {
      if (
        ownInlineVersions.current.has(u.version) ||
        u.version <= maxOwnInlineVersion.current
      ) {
        known.current = Math.max(known.current, u.version);
        setLatest((l) => Math.max(l, u.version));
        return;
      }
      if (u.version <= Math.max(known.current, now.current.shown ?? 0)) return;
      if (isInlineSaveInFlight()) {
        holdDuringSave(u, refetch, false);
        return;
      }
      schedulePending(u, refetch);
    },
    [schedulePending, isInlineSaveInFlight, holdDuringSave],
  );
  // Cancel pending save safety timers and release guards on unmount or artifact switch.
  useEffect(() => {
    void id;
    return () => {
      cancelDeferredPromotion();
      for (const cancel of Array.from(activeInlineSaves.current)) {
        cancel();
      }
      activeInlineSaves.current.clear();
      inlineSaveCount.current = 0;
      heldDuringSave.current = null;
    };
  }, [id, cancelDeferredPromotion]);
  const flushHeldDuringSave = useCallback(() => {
    if (unmounted.current || isInlineSaveInFlight()) return;
    const h = heldDuringSave.current;
    if (!h) return;
    heldDuringSave.current = null;
    const u = h.update;
    if (ownInlineVersions.current.has(u.version)) {
      known.current = Math.max(known.current, u.version);
      setLatest((l) => Math.max(l, u.version));
      return;
    }
    const settled = Math.max(
      now.current.shown ?? 0,
      maxOwnInlineVersion.current,
    );
    if (u.version <= settled) return;
    if (h.debounced) {
      known.current = Math.max(known.current, u.version);
      qc.setQueryData<ArtifactSummary>(qk.artifact(id), (a) =>
        a && u.version > a.currentVersion
          ? { ...a, currentVersion: u.version }
          : a,
      );
      if (h.refetch) void qc.invalidateQueries({ queryKey: qk.artifact(id) });
      setLatest((l) => Math.max(l, u.version));
      if (now.current.preload) {
        parkDeferred(u);
        return;
      }
      if (coalesceWaitingHello(u)) return;
      decide(u);
      return;
    }
    schedulePending(u, h.refetch);
  }, [
    coalesceWaitingHello,
    decide,
    id,
    isInlineSaveInFlight,
    parkDeferred,
    qc,
    schedulePending,
  ]);
  const beginInlineSave = useCallback(
    (onRelease?: () => void) => {
      inlineSaveCount.current += 1;
      let ended = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        timer = undefined;
        activeInlineSaves.current.delete(cancel);
        inlineSaveCount.current = Math.max(0, inlineSaveCount.current - 1);
      };
      const end = () => {
        if (ended) return;
        cancel();
        onRelease?.();
        if (inlineSaveCount.current === 0) {
          flushHeldDuringSave();
        }
      };
      activeInlineSaves.current.add(cancel);
      timer = setTimeout(end, INLINE_SAVE_SAFETY_TIMEOUT_MS);
      return end;
    },
    [flushHeldDuringSave],
  );
  const inlineSaveProp =
    typeof o.inlineSaveInFlight === "boolean" ? o.inlineSaveInFlight : false;
  useEffect(() => {
    if (!inlineSaveProp) flushHeldDuringSave();
  }, [inlineSaveProp, flushHeldDuringSave]);
  const recordInlineVersion = useCallback(
    (version: number) => {
      ownInlineVersions.current.add(version);
      maxOwnInlineVersion.current = Math.max(
        maxOwnInlineVersion.current,
        version,
      );
      known.current = Math.max(known.current, version);
      if (pending.current && pending.current.version <= version) {
        pending.current = null;
        clearTimeout(debounce.current);
        debounce.current = undefined;
      }
      const hadCancelledPreload =
        now.current.preload !== null && now.current.preload.version <= version;
      const hadClearedHeld =
        now.current.held !== null && now.current.held.version <= version;
      const preloadStillActive =
        now.current.preload !== null && now.current.preload.version > version;
      cancelDeferredPromotion(version);
      if (deferred.current) {
        if (
          deferred.current.version <= version ||
          isStaleVersion(deferred.current.version)
        ) {
          deferred.current = null;
        } else if (
          (hadCancelledPreload || hadClearedHeld) &&
          !preloadStillActive
        ) {
          const d = deferred.current;
          deferred.current = null;
          scheduleDeferredPromotion(d);
        }
      }
      if (
        heldDuringSave.current &&
        heldDuringSave.current.update.version <= version
      ) {
        heldDuringSave.current = null;
      }
      setLatest((l) => Math.max(l, version));
      clearHeld(version);
      clearPreload(version);
      setSwapped((s) => (s && s.version <= version ? null : s));
      qc.setQueryData<ArtifactSummary>(qk.artifact(id), (a) =>
        a && version > a.currentVersion ? { ...a, currentVersion: version } : a,
      );
      void qc.invalidateQueries({ queryKey: qk.versions(id) });
      if (!isInlineSaveInFlight()) {
        flushHeldDuringSave();
      }
    },
    [
      qc,
      id,
      cancelDeferredPromotion,
      clearHeld,
      clearPreload,
      isStaleVersion,
      scheduleDeferredPromotion,
      isInlineSaveInFlight,
      flushHeldDuringSave,
    ],
  );

  const sock = useRef<ReturnType<typeof connectArtifactEvents> | null>(null);
  const goGone = useCallback(
    (g: Gone) => {
      if (now.current.gone) return;
      now.current.o.onCreditDenial?.(null);
      sock.current?.close();
      clearTimeout(debounce.current);
      debounce.current = undefined;
      cancelDeferredPromotion();
      pending.current = null;
      deferred.current = null;
      heldDuringSave.current = null;
      // Nothing for this artifact is fetched again: the copy on screen stays.
      qc.setQueryDefaults(qk.artifact(id), { enabled: false });
      void qc.cancelQueries({ queryKey: qk.artifact(id) });
      setGone(g);
      clearHeld();
      setSwapped(null);
      clearPreload();
      announce(
        g === "deleted" && now.current.o.data?.access === "owner"
          ? say.deleted
          : say.unavailable,
      );
    },
    [announce, cancelDeferredPromotion, clearHeld, clearPreload, qc, id],
  );

  // A gone frame, a data socket's 4403 or a focus refetch: ask the API.
  // Readable: carry on (and catch up); 404 or 403: gone.
  const check = useCallback(async () => {
    // A change made from this page (its own delete navigates away): let it
    // settle first, so a deleted artifact is never fetched again.
    if (qc.isMutating() > 0) {
      await new Promise<void>((done) => {
        const off = qc.getMutationCache().subscribe(() => {
          if (qc.isMutating() > 0) return;
          off();
          setTimeout(done, 0);
        });
      });
    }
    if (now.current.gone || unmounted.current) return;
    try {
      const a = await api.get(R.artifact(id), ArtifactSummarySchema);
      qc.setQueryData(qk.artifact(id), a);
      enqueue({ version: a.currentVersion }, false);
      sock.current?.resume();
    } catch (e) {
      if (e instanceof ApiClientError && (e.status === 404 || e.status === 403))
        goGone("unavailable");
      // Signed out: the shell's own 401 handling takes it from here.
      else if (e instanceof ApiClientError && e.status === 401)
        void qc.invalidateQueries({ queryKey: qk.artifact(id) });
      else sock.current?.resume();
    }
  }, [id, qc, enqueue, goGone]);

  // A refetch (on focus, or after an access check) found a newer version.
  const current = o.data?.currentVersion;
  useEffect(() => {
    if (current !== undefined) enqueue({ version: current }, false);
  }, [current, enqueue]);

  // The socket couldn't connect: refetch on window focus instead.
  const presentation = usePresentationRoom(id);
  const { receive, disconnect, hello: roomHello } = presentation;
  const down = useRef(false);
  // Bumped by Restore after a delete: a fresh socket.
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    void generation;
    let sawHello = false;
    const s = connectArtifactEvents({
      id,
      embed,
      presence,
      onEvent: (e) => {
        if (e.type === "live_presentation") receive(e.presentation);
        if (e.type === "hello") {
          roomHello(true);
          now.current.o.onCreditDenial?.(null);
        }
        if (e.type === "agent_run") {
          now.current.o.onAgentRun?.(e.run);
          return;
        }
        if (e.type === "assistant_credit_denial") {
          now.current.o.onCreditDenial?.(e);
          return;
        }
        if (e.type === "ai_status") {
          now.current.o.onAiStatus?.(e);
          return;
        }
        if (refetchesComments(e)) {
          // A comment changed, or the socket (re)connected and may have
          // missed some (cloud #291): refetch the list.
          // A hello only re-checks: a first read that found comments
          // unavailable is not asked again. A comments frame is a change
          // (comments may have just been turned on), so it always reads.
          void refetchNow(
            qc,
            commentsKey(id),
            e.type === "hello" ? commentsUnavailable : undefined,
          );
          // #2426 B / #3504: a live comments change or a reconnect catch-up
          // hello (after a prior hello or a failed connect) bypasses both
          // browser and isolate caches so missed updates never stay stale.
          const catchUp =
            e.type === "comments" ||
            (e.type === "hello" && (sawHello || down.current));
          if (catchUp) void invalidateAskSlots(qc);
          else void refetchNow(qc, ASK_SLOTS_KEY);
        }
        if (e.type === "hello") {
          if (sawHello || down.current) now.current.o.onAgentSync?.();
          sawHello = true;
          down.current = false;
          enqueue({ version: e.version });
        } else if (e.type === "version") {
          enqueue({ version: e.version, restoredFrom: e.restoredFrom });
        }
        // Any other frame (comments #682, presence #539) never touches version state.
      },
      // Deleted is final; "changed" may not concern this viewer: re-check
      // (readable: reconnect and carry on; 404: no longer available).
      onGone: (reason: GoneReason) => {
        now.current.o.onCreditDenial?.(null);
        if (reason === "deleted") goGone("deleted");
        else void check();
      },
      onDown: () => {
        now.current.o.onCreditDenial?.(null);
        roomHello(false);
        disconnect(true);
        down.current = true;
      },
    });
    sock.current = s;
    const onFocus = () => {
      if (down.current) void check();
      s.retry();
    };
    const onOnline = () => {
      if (!now.current.gone && !down.current) void check();
    };
    const offWake = onWake(onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      offWake();
      window.removeEventListener("online", onOnline);
      s.close();
      now.current.o.onCreditDenial?.(null);
      sock.current = null;
      clearTimeout(debounce.current);
    };
  }, [
    id,
    embed,
    enqueue,
    check,
    goGone,
    generation,
    qc,
    presence,
    receive,
    disconnect,
    roomHello,
  ]);

  /** The owner's Restore on the deleted notice (within the 30-day window). */
  const undelete = useCallback(async () => {
    await api.send("POST", R.restoreDeleted(id), undefined);
    qc.setQueryDefaults(qk.artifact(id), { enabled: true });
    setGone(null);
    setGeneration((g) => g + 1);
    void qc.invalidateQueries({ queryKey: qk.artifact(id) });
    void qc.invalidateQueries({ queryKey: ["artifacts"] });
  }, [id, qc]);

  /** The preloaded frame loaded: it becomes the shown one. */
  const ready = useCallback(
    (version: number) => {
      const p = now.current.preload;
      if (!p || p.version !== version) {
        const n = now.current;
        if (
          !p &&
          n.held &&
          n.shown === version &&
          n.o.frame(version).nativeDesign
        )
          decide(n.held);
        return;
      }
      if (isStaleVersion(version)) {
        clearPreload(version);
        const d = deferred.current;
        if (d) {
          deferred.current = null;
          if (d.version > version) {
            scheduleDeferredPromotion(d);
          }
        }
        return;
      }
      if (p.mode === "swap") {
        const n = now.current;
        if (n.gone || !n.following || n.shown === undefined) {
          clearPreload();
          deferred.current = null;
          return;
        }
        const base: LiveUpdate = {
          version: p.version,
          restoredFrom: p.restoredFrom,
        };
        if (isInlineSaveInFlight()) {
          clearPreload();
          holdDuringSave(consumeDeferredNewer(base), false, true);
          return;
        }
        const safe = isSafeSwap({
          following: n.following,
          ...n.o.frame(n.shown),
          chromeOpen: n.o.chromeOpen(),
        });
        if (!safe) {
          clearPreload();
          const u = consumeDeferredNewer(base);
          now.current.held = u;
          setHeld(u);
          announce(updateCopy(u, true, n.o.chromeless, n.o.actionLabel));
          return;
        }
      }
      now.current.shown = version;
      setShown(version);
      clearPreload();
      clearTimeout(fade.current);
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        setLeaving(p.prev);
        fade.current = setTimeout(() => setLeaving(null), CROSSFADE_MS);
      }
      if (p.mode === "swap") {
        setSwapped({ version, prev: p.prev, restoredFrom: p.restoredFrom });
        announce(updateCopy(p, false, now.current.o.chromeless));
      } else setSwapped(null);
      clearHeld(version);
      const d = deferred.current;
      deferred.current = null;
      // A newer version landed while this one loaded: decide again, on the
      // new frame (clean, waiting briefly for its runtime hello if needed).
      if (d && d.version > version) {
        const hasHello = now.current.o.frame(version).hello;
        scheduleDeferredPromotion(d, hasHello ? undefined : version);
      }
    },
    [
      announce,
      clearHeld,
      clearPreload,
      consumeDeferredNewer,
      decide,
      holdDuringSave,
      isInlineSaveInFlight,
      isStaleVersion,
      scheduleDeferredPromotion,
    ],
  );

  /** Frame `version` said hello: immediately promote a deferred update waiting on it. */
  const hello = useCallback(
    (version: number) => {
      const queued = deferredPromoteUpdate.current;
      if (!queued || queued.waitForHello !== version) return;
      clearTimeout(deferredPromoteTimer.current);
      deferredPromoteTimer.current = undefined;
      deferredPromoteUpdate.current = null;
      if (unmounted.current || isStaleVersion(queued.update.version)) return;
      if (now.current.preload) {
        parkDeferred(queued.update);
        return;
      }
      decide(queued.update);
    },
    [decide, isStaleVersion, parkDeferred],
  );

  /** The shown frame became dirty (unsaved form/input edit): a swap still loading becomes the chip. */
  const markDirty = useCallback(() => {
    const p = now.current.preload;
    if (!p) return;
    if (isStaleVersion(p.version)) {
      clearPreload(p.version);
      const d = deferred.current;
      if (d) {
        deferred.current = null;
        if (d.version > p.version) {
          scheduleDeferredPromotion(d);
        }
      }
      return;
    }
    if (p.mode !== "swap") return;
    clearPreload();
    const u = consumeDeferredNewer({
      version: p.version,
      restoredFrom: p.restoredFrom,
    });
    if (isInlineSaveInFlight()) {
      holdDuringSave(u, false, true);
      return;
    }
    now.current.held = u;
    setHeld(u);
    announce(
      updateCopy(u, true, now.current.o.chromeless, now.current.o.actionLabel),
    );
  }, [
    announce,
    clearPreload,
    consumeDeferredNewer,
    holdDuringSave,
    isInlineSaveInFlight,
    isStaleVersion,
    scheduleDeferredPromotion,
  ]);

  /** View on the chip: preload the held version, then swap to it. */
  const view = useCallback(() => {
    const n = now.current;
    if (!n.held || n.shown === undefined || n.preload) return;
    cancelDeferredPromotion(n.held.version);
    const nextPreload = { ...n.held, prev: n.shown, mode: "view" as const };
    now.current.preload = nextPreload;
    setPreload(nextPreload);
  }, [cancelDeferredPromotion]);

  /** Jump straight to `targetVersion` (or latest known) after an inline-edit conflict reload (#4143). */
  const jumpToLatest = useCallback(
    (targetVersion?: number) => {
      const n = now.current;
      const next = Math.max(
        targetVersion ?? 0,
        n.latest,
        n.o.data?.currentVersion ?? 0,
      );
      if (next > 0) {
        known.current = Math.max(known.current, next);
        if (pending.current && pending.current.version <= next) {
          pending.current = null;
          clearTimeout(debounce.current);
          debounce.current = undefined;
        }
        if (deferred.current && deferred.current.version <= next) {
          deferred.current = null;
        }
        cancelDeferredPromotion(next);
        if (
          heldDuringSave.current &&
          heldDuringSave.current.update.version <= next
        ) {
          heldDuringSave.current = null;
        }
        setLatest((l) => Math.max(l, next));
        clearHeld();
        clearPreload();
        setSwapped((s) => (s && s.version <= next ? null : s));
        now.current.shown = next;
        setShown(next);
      }
    },
    [cancelDeferredPromotion, clearHeld, clearPreload],
  );

  return {
    presentation,
    presence,
    shown,
    latest,
    held,
    swapped,
    preload,
    leaving,
    gone,
    announcement,
    view,
    ready,
    hello,
    markDirty,
    check,
    undelete,
    beginInlineSave,
    recordInlineVersion,
    jumpToLatest,
    /** A note expired: clears it only if it is still the one shown. */
    clearSwapped: useCallback(
      (version: number) => setSwapped((s) => expireSwapped(s, version)),
      [],
    ),
  };
}

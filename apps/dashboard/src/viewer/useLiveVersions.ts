import { type ArtifactSummary, ArtifactSummarySchema, R } from "@oa/shared";
import {
  type QueryClient,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ASK_SLOTS_KEY, invalidateAskSlots } from "../api/askSlots";
import { ApiClientError, api } from "../api/client";
import { commentsKey, commentsUnavailable } from "../api/comments";
import { qk } from "../api/queries";
import { connectArtifactEvents, type GoneReason, onWake } from "./liveEvents";

/** Design's "Spec for B": act this long after the last event of a burst. */
export const DEBOUNCE_MS = 1_000;
/** View and the safe swap cross-fade the new frame in over this long. */
export const CROSSFADE_MS = 150;
/** Screen reader announcements: at most one per this long. */
export const ANNOUNCE_GAP_MS = 10_000;

/** A new current version: a publish, or a restore of `restoredFrom`. */
export type LiveUpdate = { version: number; restoredFrom?: number };
export type Swapped = LiveUpdate & { prev: number };
/** Deleted (final), or no longer readable by this viewer. */
export type Gone = "deleted" | "unavailable";
/** What the shell knows about the frame it shows, since that frame's load. */
export type FrameState = {
  hello: boolean;
  touched: boolean;
  /** Text selected or a field focused in the frame, right now. */
  engaged: boolean;
};

/**
 * Design's safe-swap rule (option B, revised by C): swap only when the viewer
 * follows Current, the frame's runtime said hello, the viewer hasn't touched
 * the frame since it loaded (a click, key or input; scrolling doesn't count),
 * nothing is selected or focused for typing in it right now, and no menu or
 * dialog is open (the side panel doesn't count). Anything
 * unknown is unsafe, which shows the chip instead. A swap keeps the scroll
 * position.
 */
export const isSafeSwap = (s: {
  following: boolean;
  hello: boolean;
  touched: boolean;
  engaged: boolean;
  chromeOpen: boolean;
}) => s.following && s.hello && !s.touched && !s.engaged && !s.chromeOpen;

/**
 * The swapped note for `version` expired. A newer swap may have replaced it
 * before the old note's timer fired (the timer runs before React unmounts
 * it), so only that version's note is cleared.
 */
export const expireSwapped = (s: Swapped | null, version: number) =>
  s?.version === version ? null : s;

/** Design's announcements (one polite status region in the top document). */
export const say = {
  held: (v: number, full: boolean) =>
    `Version ${v} is available. View is ${full ? "at the bottom right" : "in the title bar"}.`,
  swapped: (v: number) => `Updated to version ${v}.`,
  restored: (from: number, v: number) => `Restored v${from} as v${v}.`,
  heldRestore: (from: number, v: number, full: boolean) =>
    `Restored v${from} as v${v}. View is ${full ? "at the bottom right" : "in the title bar"}.`,
  /** Deleted, to its owner. */
  deleted: "You deleted this artifact.",
  unavailable: "This artifact is no longer available to you.",
};

const updateCopy = (u: LiveUpdate, held: boolean, full: boolean) =>
  u.restoredFrom !== undefined
    ? held
      ? say.heldRestore(u.restoredFrom, u.version, full)
      : say.restored(u.restoredFrom, u.version)
    : held
      ? say.held(u.version, full)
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
  /** The shown frame's state, read when a decision is made. */
  frame: () => FrameState;
  /** A menu or dialog is open (not the side panel). */
  chromeOpen: () => boolean;
}) {
  const { id, embed } = o;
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
  // Active synchronous inline/source saves registered via `beginInlineSave()`.
  const inlineSaveCount = useRef(0);
  // Highest version event received while an inline/source save was in flight:
  // dropped if `recordInlineVersion(v)` covers it, otherwise enqueued on settle.
  const heldDuringSave = useRef<{
    update: LiveUpdate;
    refetch: boolean;
  } | null>(null);
  const isInlineSaveInFlight = useCallback(() => {
    const flag = now.current.o.inlineSaveInFlight;
    const propActive =
      typeof flag === "boolean" ? flag : Boolean(flag?.current);
    return propActive || inlineSaveCount.current > 0;
  }, []);
  const holdDuringSave = useCallback((u: LiveUpdate, refetch: boolean) => {
    const prev = heldDuringSave.current;
    if (!prev || u.version > prev.update.version) {
      heldDuringSave.current = {
        update: u,
        refetch: Boolean(prev?.refetch || refetch),
      };
    } else if (u.version === prev.update.version) {
      heldDuringSave.current = {
        update:
          u.restoredFrom !== undefined && prev.update.restoredFrom === undefined
            ? u
            : prev.update,
        refetch: prev.refetch || refetch,
      };
    }
  }, []);

  const decide = useCallback(
    (u: LiveUpdate) => {
      if (ownInlineVersions.current.has(u.version)) return;
      if (isInlineSaveInFlight()) {
        holdDuringSave(u, false);
        return;
      }
      const n = now.current;
      if (n.gone || !n.following || n.shown === undefined) return;
      if (u.version <= n.shown) return;
      if (n.o.doc) {
        // Already current: no chip, and no layer to preload (#2751).
        setShown(u.version);
        return;
      }
      const safe = isSafeSwap({
        following: n.following,
        ...n.o.frame(),
        chromeOpen: n.o.chromeOpen(),
      });
      if (safe) {
        setHeld(null);
        setPreload({ ...u, prev: n.shown, mode: "swap" });
        return;
      }
      setHeld(u);
      announce(updateCopy(u, true, n.o.chromeless));
    },
    [announce, isInlineSaveInFlight, holdDuringSave],
  );

  // Coalescing: restart the debounce on each event; act once, on the highest.
  const pending = useRef<LiveUpdate | null>(null);
  const deferred = useRef<LiveUpdate | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout>>(undefined);
  const fire = useCallback(() => {
    const u = pending.current;
    pending.current = null;
    if (!u) return;
    if (ownInlineVersions.current.has(u.version)) return;
    if (isInlineSaveInFlight()) {
      holdDuringSave(u, false);
      return;
    }
    setLatest((l) => Math.max(l, u.version));
    if (now.current.preload) {
      deferred.current = u;
      return;
    }
    decide(u);
  }, [decide, isInlineSaveInFlight, holdDuringSave]);
  // The highest version enqueued so far (the first shown one to start).
  const known = useRef(0);
  const enqueue = useCallback(
    (u: LiveUpdate, refetch = true) => {
      if (ownInlineVersions.current.has(u.version)) {
        known.current = Math.max(known.current, u.version);
        setLatest((l) => Math.max(l, u.version));
        return;
      }
      if (u.version <= Math.max(known.current, now.current.shown ?? 0)) return;
      if (isInlineSaveInFlight()) {
        holdDuringSave(u, refetch);
        return;
      }
      known.current = u.version;
      pending.current = u;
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
    [qc, id, fire, isInlineSaveInFlight, holdDuringSave],
  );
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
    };
  }, []);
  const flushHeldDuringSave = useCallback(() => {
    if (unmounted.current || isInlineSaveInFlight()) return;
    const h = heldDuringSave.current;
    if (!h) return;
    heldDuringSave.current = null;
    enqueue(h.update, h.refetch);
  }, [enqueue, isInlineSaveInFlight]);
  const beginInlineSave = useCallback(() => {
    inlineSaveCount.current += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      inlineSaveCount.current = Math.max(0, inlineSaveCount.current - 1);
      if (inlineSaveCount.current === 0) {
        flushHeldDuringSave();
      }
    };
  }, [flushHeldDuringSave]);
  const inlineSaveProp =
    typeof o.inlineSaveInFlight === "boolean" ? o.inlineSaveInFlight : false;
  useEffect(() => {
    if (!inlineSaveProp) flushHeldDuringSave();
  }, [inlineSaveProp, flushHeldDuringSave]);
  const recordInlineVersion = useCallback(
    (version: number) => {
      ownInlineVersions.current.add(version);
      known.current = Math.max(known.current, version);
      if (pending.current && pending.current.version <= version) {
        pending.current = null;
        clearTimeout(debounce.current);
        debounce.current = undefined;
      }
      const hadCancelledPreload =
        now.current.preload !== null && now.current.preload.version <= version;
      if (deferred.current && deferred.current.version <= version) {
        deferred.current = null;
      } else if (hadCancelledPreload && deferred.current) {
        const d = deferred.current;
        deferred.current = null;
        setTimeout(() => decide(d), 0);
      }
      if (
        heldDuringSave.current &&
        heldDuringSave.current.update.version <= version
      ) {
        heldDuringSave.current = null;
      }
      setLatest((l) => Math.max(l, version));
      setHeld((h) => (h && h.version <= version ? null : h));
      setPreload((p) => (p && p.version <= version ? null : p));
      setSwapped((s) => (s && s.version <= version ? null : s));
      qc.setQueryData<ArtifactSummary>(qk.artifact(id), (a) =>
        a && version > a.currentVersion ? { ...a, currentVersion: version } : a,
      );
      void qc.invalidateQueries({ queryKey: qk.versions(id) });
      if (!isInlineSaveInFlight()) {
        flushHeldDuringSave();
      }
    },
    [qc, id, decide, isInlineSaveInFlight, flushHeldDuringSave],
  );

  const sock = useRef<ReturnType<typeof connectArtifactEvents> | null>(null);
  const goGone = useCallback(
    (g: Gone) => {
      if (now.current.gone) return;
      sock.current?.close();
      clearTimeout(debounce.current);
      debounce.current = undefined;
      pending.current = null;
      deferred.current = null;
      heldDuringSave.current = null;
      // Nothing for this artifact is fetched again: the copy on screen stays.
      qc.setQueryDefaults(qk.artifact(id), { enabled: false });
      void qc.cancelQueries({ queryKey: qk.artifact(id) });
      setGone(g);
      setHeld(null);
      setSwapped(null);
      setPreload(null);
      announce(
        g === "deleted" && now.current.o.data?.access === "owner"
          ? say.deleted
          : say.unavailable,
      );
    },
    [announce, qc, id],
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
  const down = useRef(false);
  // Bumped by Restore after a delete: a fresh socket.
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    void generation;
    let sawHello = false;
    const s = connectArtifactEvents({
      id,
      embed,
      onEvent: (e) => {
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
      onGone: (reason: GoneReason) =>
        reason === "deleted" ? goGone("deleted") : void check(),
      onDown: () => {
        down.current = true;
      },
    });
    sock.current = s;
    const onFocus = () => {
      if (!down.current) return;
      void check();
      s.retry();
    };
    const offWake = onWake(onFocus);
    return () => {
      offWake();
      s.close();
      sock.current = null;
      clearTimeout(debounce.current);
    };
  }, [id, embed, enqueue, check, goGone, generation, qc]);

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
      if (!p || p.version !== version) return;
      if (ownInlineVersions.current.has(version)) {
        setPreload((cur) => (cur && cur.version <= version ? null : cur));
        return;
      }
      setShown(version);
      setPreload(null);
      clearTimeout(fade.current);
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        setLeaving(p.prev);
        fade.current = setTimeout(() => setLeaving(null), CROSSFADE_MS);
      }
      if (p.mode === "swap") {
        setSwapped({ version, prev: p.prev, restoredFrom: p.restoredFrom });
        announce(updateCopy(p, false, now.current.o.chromeless));
      } else setSwapped(null);
      setHeld((h) => (h && h.version > version ? h : null));
      const d = deferred.current;
      deferred.current = null;
      // A newer version landed while this one loaded: decide again, on the
      // new frame (untouched, but it must say hello first).
      if (d && d.version > version) setTimeout(() => decide(d), 0);
    },
    [announce, decide],
  );

  /** The shown frame was touched: a swap still loading becomes the chip. */
  const touched = useCallback(() => {
    const p = now.current.preload;
    if (p?.mode !== "swap") return;
    if (ownInlineVersions.current.has(p.version)) {
      setPreload(null);
      return;
    }
    setPreload(null);
    const u = { version: p.version, restoredFrom: p.restoredFrom };
    setHeld(u);
    announce(updateCopy(u, true, now.current.o.chromeless));
  }, [announce]);

  /** View on the chip: preload the held version, then swap to it. */
  const view = useCallback(() => {
    const n = now.current;
    if (!n.held || n.shown === undefined || n.preload) return;
    setPreload({ ...n.held, prev: n.shown, mode: "view" });
  }, []);

  /** Jump straight to `targetVersion` (or latest known) after an inline-edit conflict reload (#4143). */
  const jumpToLatest = useCallback((targetVersion?: number) => {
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
      if (
        heldDuringSave.current &&
        heldDuringSave.current.update.version <= next
      ) {
        heldDuringSave.current = null;
      }
      setLatest((l) => Math.max(l, next));
      setHeld(null);
      setPreload(null);
      setSwapped((s) => (s && s.version <= next ? null : s));
      setShown(next);
    }
  }, []);

  return {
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
    touched,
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

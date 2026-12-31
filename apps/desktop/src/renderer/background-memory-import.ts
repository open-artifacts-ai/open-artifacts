import type { ConnectorId, MemoryScanHarnessId } from "@oa/desktop-core";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  MemoryScanDetectResponse,
  MemoryScanRunResponse,
  MemoryScanSubmitResponse,
} from "../main/memory-bootstrap.ts";
import type { ChromeDesktopApi } from "../preload/chrome-bridge.ts";
import type { ConnectorItemState } from "./types.ts";

export type BackgroundMemoryScanApi = NonNullable<
  ChromeDesktopApi["memoryScan"]
>;

/** Strict allowlist mapping connected Desktop connectors to local memory-scan harnesses. */
const CONNECTOR_TO_MEMORY_HARNESS: Readonly<
  Partial<Record<ConnectorId, MemoryScanHarnessId>>
> = {
  "claude-code": "claude-code",
  codex: "codex",
  antigravity: "antigravity",
  opencode: "opencode",
  cursor: "cursor",
};

/** Returns only the memory-scan harnesses whose app is actively connected by the user. */
export function connectedMemoryHarnessesOf(
  connectors: readonly ConnectorItemState[],
): MemoryScanHarnessId[] {
  const out = new Set<MemoryScanHarnessId>();
  for (const c of connectors) {
    if (c.status !== "connected") continue;
    const harness = CONNECTOR_TO_MEMORY_HARNESS[c.id];
    if (harness) out.add(harness);
  }
  return [...out];
}

export type BackgroundMemoryImportResult =
  | { readonly status: "submitted"; readonly stagedCount: number }
  | { readonly status: "no_sources" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly error: string };

export type BackgroundMemoryImportState =
  | { readonly status: "idle" }
  | {
      readonly status: "running";
      readonly workspaceKey: string;
      readonly harnesses: readonly MemoryScanHarnessId[];
    }
  | {
      readonly status: "submitted";
      readonly workspaceKey: string;
      readonly stagedCount: number;
    }
  | {
      readonly status: "no_sources";
      readonly workspaceKey: string;
    }
  | {
      readonly status: "failed";
      readonly workspaceKey: string;
      readonly harnesses: readonly MemoryScanHarnessId[];
      readonly error: string;
    };

export const IDLE_BACKGROUND_MEMORY_IMPORT_STATE: BackgroundMemoryImportState =
  {
    status: "idle",
  };

/**
 * #6109 Screen 4 Desktop automatic background memory import:
 * runs `memory-scan:detect` -> `memory-scan:run` (with local secret redaction
 * from #5643) -> `memory-scan:submit` strictly scoped to consented, connected
 * harnesses, honoring AbortSignal cancellation cleanly.
 */
export async function runBackgroundMemoryImport(
  memoryScan: BackgroundMemoryScanApi,
  allowedHarnesses: readonly MemoryScanHarnessId[],
  opts?: { signal?: AbortSignal },
): Promise<BackgroundMemoryImportResult> {
  const signal = opts?.signal;
  if (allowedHarnesses.length === 0) {
    return { status: "no_sources" };
  }
  if (signal?.aborted) return { status: "cancelled" };

  const allowedSet = new Set<MemoryScanHarnessId>(allowedHarnesses);
  try {
    const detected = (await memoryScan.detect(90)) as
      | MemoryScanDetectResponse
      | undefined;
    // Cancellation is issued once at abort time by the session owner.
    // Stale continuations must exit immediately without calling global cancel
    // IPC again, so they can never cancel a newer workspace's active scan.
    if (signal?.aborted) return { status: "cancelled" };
    if (!detected?.ok) {
      return {
        status: "failed",
        error:
          (detected && "error" in detected && detected.error) ||
          "Couldn't check local conversations right now.",
      };
    }
    const harnesses: MemoryScanHarnessId[] = detected.sources
      .filter((s) => s.sessions > 0 && allowedSet.has(s.harness))
      .map((s) => s.harness);
    if (harnesses.length === 0) {
      return { status: "no_sources" };
    }
    const runRes = (await memoryScan.run({
      harnesses,
      sinceDays: 90,
      transcriptsOnly: true,
    })) as MemoryScanRunResponse | undefined;
    if (signal?.aborted) return { status: "cancelled" };
    if (!runRes?.ok) {
      if (runRes && "code" in runRes && runRes.code === "cancelled") {
        return { status: "cancelled" };
      }
      if (runRes && "code" in runRes && runRes.code === "no_signals") {
        return { status: "no_sources" };
      }
      return {
        status: "failed",
        error:
          (runRes && "error" in runRes && runRes.error) ||
          "Couldn't scan local conversations right now.",
      };
    }
    if (runRes.items.length === 0) {
      return { status: "no_sources" };
    }
    const keptSet = new Set<number>();
    for (const item of runRes.items) {
      for (const idx of item.signalIndices) {
        if (keptSet.size >= runRes.maxSignals) break;
        keptSet.add(idx);
      }
      if (keptSet.size >= runRes.maxSignals) break;
    }
    const keptSignalIndices = [...keptSet].sort((a, b) => a - b);
    if (keptSignalIndices.length === 0) {
      return { status: "no_sources" };
    }
    const submitRes = (await memoryScan.submit({
      scanId: runRes.scanId,
      keptSignalIndices,
      wizardBackgroundImport: true,
    })) as MemoryScanSubmitResponse | undefined;
    if (signal?.aborted) return { status: "cancelled" };
    if (submitRes?.ok) {
      return { status: "submitted", stagedCount: submitRes.stagedCount };
    }
    return {
      status: "failed",
      error:
        (submitRes && "error" in submitRes && submitRes.error) ||
        "Couldn't draft memory proposals right now.",
    };
  } catch {
    if (signal?.aborted) return { status: "cancelled" };
    return {
      status: "failed",
      error: "Couldn't import local memories right now. Try again.",
    };
  }
}

export interface BackgroundMemoryImportController {
  readonly state: BackgroundMemoryImportState;
  readonly start: (harnesses: readonly MemoryScanHarnessId[]) => boolean;
  readonly retry: () => boolean;
  readonly cancel: () => void;
  readonly dismiss: () => void;
}

/**
 * Session-scoped owner for #6109 Desktop background memory import.
 *
 * Lives in `DesktopApp` so the import survives navigation from Screen 4
 * (`"onboarding"`) to Screen 5 (`"workspace"`), deduplicates concurrent runs
 * per workspace, cancels and resets busy/error state immediately on workspace
 * switch or sign-out, and exposes retry/dismiss recovery if the scan fails.
 */
export function useBackgroundMemoryImport(opts: {
  readonly workspaceKey: string;
  readonly memoryScan?: BackgroundMemoryScanApi;
  readonly connectedHarnesses?: readonly MemoryScanHarnessId[];
  readonly active?: boolean;
}): BackgroundMemoryImportController {
  const { workspaceKey, memoryScan, connectedHarnesses, active = true } = opts;
  const [state, setState] = useState<BackgroundMemoryImportState>(
    IDLE_BACKGROUND_MEMORY_IMPORT_STATE,
  );
  const stateRef = useRef<BackgroundMemoryImportState>(state);
  stateRef.current = state;

  const sessionRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const scanRef = useRef<BackgroundMemoryScanApi | undefined>(memoryScan);
  scanRef.current = memoryScan;
  const workspaceKeyRef = useRef(workspaceKey);
  workspaceKeyRef.current = workspaceKey;
  const connectedHarnessesRef = useRef<
    readonly MemoryScanHarnessId[] | undefined
  >(connectedHarnesses);
  connectedHarnessesRef.current = connectedHarnesses;

  const cancelInternal = useCallback((resetState: boolean) => {
    sessionRef.current += 1;
    const hadAbort = abortRef.current !== null;
    abortRef.current?.abort();
    abortRef.current = null;
    if (hadAbort) {
      void scanRef.current?.cancel().catch(() => {});
    }
    if (resetState) {
      stateRef.current = IDLE_BACKGROUND_MEMORY_IMPORT_STATE;
      setState(IDLE_BACKGROUND_MEMORY_IMPORT_STATE);
    }
  }, []);

  // Cancel any in-flight scan and clear busy/error state whenever the active
  // workspace changes, the user signs out (`active === false`), or the owner unmounts.
  useEffect(() => {
    void workspaceKey;
    void active;
    cancelInternal(true);
    return () => {
      cancelInternal(false);
    };
  }, [workspaceKey, active, cancelInternal]);

  const start = useCallback(
    (harnesses: readonly MemoryScanHarnessId[]): boolean => {
      const api = scanRef.current;
      const key = workspaceKeyRef.current;
      if (!api || !active || !key || harnesses.length === 0) return false;

      const current = stateRef.current;
      if (current.status === "running" && current.workspaceKey === key) {
        return false;
      }

      const deduped = [...new Set(harnesses)];
      const session = ++sessionRef.current;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;

      const runningState: BackgroundMemoryImportState = {
        status: "running",
        workspaceKey: key,
        harnesses: deduped,
      };
      stateRef.current = runningState;
      setState(runningState);

      void runBackgroundMemoryImport(api, deduped, { signal: ac.signal }).then(
        (res) => {
          if (session !== sessionRef.current) return;
          abortRef.current = null;
          let next: BackgroundMemoryImportState;
          if (res.status === "submitted") {
            next = {
              status: "submitted",
              workspaceKey: key,
              stagedCount: res.stagedCount,
            };
          } else if (res.status === "no_sources") {
            next = { status: "no_sources", workspaceKey: key };
          } else if (res.status === "failed") {
            next = {
              status: "failed",
              workspaceKey: key,
              harnesses: deduped,
              error: res.error,
            };
          } else {
            next = IDLE_BACKGROUND_MEMORY_IMPORT_STATE;
          }
          stateRef.current = next;
          setState(next);
        },
      );

      return true;
    },
    [active],
  );

  const retry = useCallback((): boolean => {
    const current = stateRef.current;
    if (
      current.status !== "failed" ||
      current.workspaceKey !== workspaceKeyRef.current
    ) {
      return false;
    }
    // Recheck currently connected harnesses so apps disconnected after the
    // failed attempt are never scanned on Retry.
    const liveConnected = connectedHarnessesRef.current;
    const nextHarnesses = liveConnected
      ? [...new Set(liveConnected)]
      : current.harnesses;
    if (nextHarnesses.length === 0) {
      stateRef.current = IDLE_BACKGROUND_MEMORY_IMPORT_STATE;
      setState(IDLE_BACKGROUND_MEMORY_IMPORT_STATE);
      return false;
    }
    return start(nextHarnesses);
  }, [start]);

  const cancel = useCallback(() => {
    cancelInternal(true);
  }, [cancelInternal]);

  const dismiss = useCallback(() => {
    if (stateRef.current.status === "running") return;
    stateRef.current = IDLE_BACKGROUND_MEMORY_IMPORT_STATE;
    setState(IDLE_BACKGROUND_MEMORY_IMPORT_STATE);
  }, []);

  return { state, start, retry, cancel, dismiss };
}

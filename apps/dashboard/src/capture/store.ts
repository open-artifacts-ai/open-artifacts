import { useSyncExternalStore } from "react";

// #5722: tiny module store so + New (header, sidebar, folder) and Cmd+K can
// open the single mounted UrlCaptureModalHost without prop drilling.

type UrlCaptureState = {
  open: boolean;
  /** Initial folder ID if preselected, else undefined (auto `Captures`). */
  initialFolderId: string | undefined;
};

let state: UrlCaptureState = { open: false, initialFolderId: undefined };
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

export function openUrlCapture(initialFolderId?: string): void {
  state = { open: true, initialFolderId };
  emit();
}

export function closeUrlCapture(): void {
  if (!state.open) return;
  state = { open: false, initialFolderId: undefined };
  emit();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useUrlCaptureState(): UrlCaptureState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
}

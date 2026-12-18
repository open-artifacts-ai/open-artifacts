import { useSyncExternalStore } from "react";

/**
 * #4441: the left-rail Memory item is the "back to Global" drop target while a
 * project memory is dragged (DoR gpKtJnQuMzsioG8k). The rail and the Memory
 * view are far apart in the tree, so the view publishes the active drag here
 * and the rail subscribes. `drop` runs the same move the row menu uses.
 */
export type MemoryGlobalDrag = {
  /** Called by the rail when the memory is dropped on the Memory item. */
  drop: (artifactId: string) => void;
};

let current: MemoryGlobalDrag | null = null;
const listeners = new Set<() => void>();

export function setMemoryGlobalDrag(next: MemoryGlobalDrag | null): void {
  if (current === next) return;
  current = next;
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useMemoryGlobalDrag(): MemoryGlobalDrag | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
}

export const MEMORY_DRAG_TYPE = "application/x-memory-item";

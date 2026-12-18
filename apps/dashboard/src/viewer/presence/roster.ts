import type { PresenceEntry, PresenceFrame } from "@oa/shared";

export type ViewerRoster = Pick<PresenceFrame, "total" | "viewers">;

function rank(v: PresenceEntry) {
  if (v.kind === "agent") return v.agent?.state === "editing" ? 0 : 1;
  return v.kind === "person" ? 2 : 3;
}

/** One store per artifact socket, shared by the active version's header only.
 * An arrival should not re-render the document or any preloaded layers. */
export function createViewerPresence() {
  const listeners = new Set<() => void>();
  let snapshot: ViewerRoster | null = null;
  const set = (next: ViewerRoster | null) => {
    if (snapshot === next) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    clear: () => set(null),
    receive({ total, viewers }: PresenceFrame, you: string) {
      // The server counts us even when we fall outside its first 100.
      // Stable sort preserves newest-first arrival order within each group.
      const others = viewers
        .filter((v) => v.key !== you)
        .sort((a, b) => rank(a) - rank(b));
      set(
        total > 1 && others.length
          ? { viewers: others, total: total - 1 }
          : null,
      );
    },
  };
}

export type ViewerPresenceStore = ReturnType<typeof createViewerPresence>;

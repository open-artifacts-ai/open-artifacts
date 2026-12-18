import type { AskSlotRect, ReportedAskSlot } from "../bridge";

const identity = (slot: ReportedAskSlot) =>
  JSON.stringify([
    slot.key,
    slot.kind,
    slot.instance,
    slot.person,
    slot.agent,
    slot.page,
    slot.pins,
  ]);

/** React owns marker membership and filters. Mounted surfaces consume the latest
 * viewport coordinates directly, including reports received before mount. */
export function createAskSlotStore() {
  let snapshot: ReportedAskSlot[] = [];
  let ids: string[] = [];
  const rects = new Map<string, AskSlotRect>();
  const surfaces = new Map<string, Set<(rect: AskSlotRect) => void>>();
  const subscribers = new Set<() => void>();
  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    watch(marker: ReportedAskSlot, update: (rect: AskSlotRect) => void) {
      const id = identity(marker);
      const callbacks = surfaces.get(id) ?? new Set();
      surfaces.set(id, callbacks);
      callbacks.add(update);
      const rect = rects.get(id);
      if (rect) update(rect);
      return () => {
        callbacks.delete(update);
        if (!callbacks.size) surfaces.delete(id);
      };
    },
    report(slots: ReportedAskSlot[]) {
      const next: string[] = [];
      rects.clear();
      slots.forEach((slot) => {
        const { rect } = slot;
        const id = identity(slot);
        next.push(id);
        rects.set(id, rect);
        for (const update of surfaces.get(id) ?? []) update(rect);
      });
      if (ids.length === next.length && ids.every((id, i) => id === next[i]))
        return;
      ids = next;
      snapshot = slots;
      for (const notify of subscribers) notify();
    },
  };
}

export type AskSlotStore = ReturnType<typeof createAskSlotStore>;

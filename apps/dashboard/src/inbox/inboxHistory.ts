import { type RouterHistory, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

interface InboxVisit {
  href: string;
  index: number;
  top: number;
  windowY: number;
}

// A visit belongs to a particular history entry in this tab, never an
// artifact ID. A later Library open of the same artifact is independent.
const visits = new WeakMap<RouterHistory, Map<number, InboxVisit>>();
const artifact = (path: string) =>
  /^\/a\/([^/]+)(?:\/v\/\d+)?\/?$/.exec(path)?.[1];

export function trackInboxVisits(history: RouterHistory) {
  const entries = new Map<number, InboxVisit>();
  visits.set(history, entries);
  let previous = history.location;
  history.subscribe(({ location, action }) => {
    const from = previous;
    previous = location;
    // Back, Forward and Go revisit existing entries.
    if (action.type !== "PUSH" && action.type !== "REPLACE") return;
    const index = location.state.__TSR_index;
    const prior = from.state.__TSR_index;
    const visit = entries.get(prior);
    if (action.type === "PUSH") {
      for (const key of entries.keys()) if (key >= index) entries.delete(key);
    } else entries.delete(index);
    const id = artifact(location.pathname);
    if (!id) return;
    if (action.type === "PUSH" && from.pathname === "/inbox") {
      const origin = {
        index: prior,
        href: from.href,
        top: document.getElementById("oa-main")?.scrollTop ?? 0,
        windowY: window.scrollY,
      };
      entries.set(prior, origin);
      entries.set(index, origin);
    } else if (visit && id === artifact(from.pathname)) {
      // Version switches push, while opening a thread can replace the URL.
      entries.set(index, visit);
    }
  });
}

export function inboxVisit(history: RouterHistory) {
  return visits.get(history)?.get(history.location.state.__TSR_index);
}

export function useRestoreInboxScroll(ready: boolean) {
  const history = useRouter({ warn: false })?.history;
  const visit = history && inboxVisit(history);
  useEffect(() => {
    if (!ready || !history || !visit || history.location.href !== visit.href)
      return;
    // Wait for populated rows and the layout's route-change scroll reset.
    const frame = requestAnimationFrame(() => {
      const main = document.getElementById("oa-main");
      if (main) main.scrollTop = visit.top;
      if (window.scrollY !== visit.windowY) window.scrollTo(0, visit.windowY);
    });
    return () => cancelAnimationFrame(frame);
  }, [history, visit, ready]);
}

// #4951. Compare releases numerically (0.10 > 0.9), then the optional commit
// timestamp. Never infer freshness from the arrival order of API responses.
const BUILD = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:\+(\d{1,12}))?$/;
const DISMISSED = "oa:reload:dismissed";
export const AUTO_RELOAD_ATTEMPTED = "oa:reload:autoAttempted";
export const PRELOAD_FAILURE = "preload";

export function readAutoReloadAttempted(): string | null {
  try {
    return sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED);
  } catch {
    return null;
  }
}

export function recordAutoReloadAttempt(build: string): boolean {
  try {
    sessionStorage.setItem(AUTO_RELOAD_ATTEMPTED, build);
    return true;
  } catch {
    return false;
  }
}

function newer(next: string, previous: string): boolean {
  const a = BUILD.exec(next);
  const b = BUILD.exec(previous);
  if (!a || !b) return false;
  for (let i = 1; i <= 4; i++) {
    const diff = Number(a[i] ?? 0) - Number(b[i] ?? 0);
    if (diff) return diff > 0;
  }
  return false;
}

export function createBuildMonitor(loaded: string) {
  const listeners = new Set<() => void>();
  let newest = loaded;
  let notice: string | null = null;
  let dismissed: string | null = null;
  try {
    dismissed = sessionStorage.getItem(DISMISSED);
    if (dismissed && newer(dismissed, loaded)) newest = dismissed;
  } catch {
    // Storage may be disabled. The in-memory dismissal still spans SPA routes.
  }
  function show(next: string | null) {
    if (notice === next) return;
    notice = next;
    for (const listener of listeners) listener();
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => notice,
    report(build: string | null) {
      if (!build || build === newest || !newer(build, newest)) return;
      newest = build;
      show(build);
    },
    preloadFailed() {
      // A missing chunk alone doesn't prove there's a new release. Don't
      // downgrade a confirmed notice or revive a dismissed build.
      if (newest === loaded && dismissed !== `preload:${loaded}`)
        show(PRELOAD_FAILURE);
    },
    dismiss() {
      if (!notice) return;
      dismissed = notice === PRELOAD_FAILURE ? `preload:${loaded}` : notice;
      try {
        sessionStorage.setItem(DISMISSED, dismissed);
      } catch {
        // Keep the tab-local fallback above.
      }
      show(null);
    },
  };
}

// Playwright imports the API client in Node during test discovery, without
// Vite's environment. An unstamped client cannot establish a newer release.
export const dashboardBuild = createBuildMonitor(
  import.meta.env?.OA_BUILD ?? "",
);

function observe(url: string, build: string | null) {
  if (!build || typeof location === "undefined") return;
  const target = new URL(url, location.href);
  if (
    target.origin === location.origin &&
    target.pathname.startsWith("/api/v1/")
  )
    dashboardBuild.report(build);
}

// Include saves outside React Query and both progress-reporting upload paths.
const listeners = new Set<() => void>();
let writes = 0;
export const hasPendingWrites = () => writes > 0;
export function subscribeWrites(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function writing(delta: number) {
  writes += delta;
  if (writes === 0 || (delta === 1 && writes === 1))
    for (const listener of listeners) listener();
}

export async function apiFetch(path: string, init?: RequestInit) {
  const write = init?.method && !/^(GET|HEAD)$/i.test(init.method);
  if (write) writing(1);
  try {
    const res = await fetch(path, init);
    observe(res.url || path, res.headers.get("X-OA-Build"));
    return res;
  } finally {
    if (write) writing(-1);
  }
}

export function observeUpload(xhr: XMLHttpRequest) {
  xhr.onloadstart = () => writing(1);
  xhr.onloadend = () => {
    writing(-1);
    if (xhr.responseURL)
      observe(xhr.responseURL, xhr.getResponseHeader("X-OA-Build"));
  };
}

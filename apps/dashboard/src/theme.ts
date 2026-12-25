/** Browser-local appearance. The initial read runs in index.html before paint. */
export type ThemePreference = "system" | "light" | "dark";
const key = "oa:theme";

function normalize(value: string | null | undefined): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

export function themePreference(): ThemePreference {
  return normalize(document.documentElement.dataset.theme);
}

export function effectiveTheme(): "light" | "dark" {
  const preference = themePreference();
  if (preference !== "system") return preference;
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

/**
 * Desktop paints its own chrome and the native Settings panel. Tell it the
 * choice. Browsers have no bridge, and an older Desktop lacks the method, so
 * this does nothing there and never throws.
 */
function reportToDesktop(preference: ThemePreference) {
  try {
    const desktop = window.oaDesktop;
    if (desktop?.isDesktop)
      void desktop.reportThemePreference?.(preference).catch(() => {});
  } catch {
    // The page keeps its own theme either way.
  }
}

function apply(preference: ThemePreference) {
  const root = document.documentElement;
  if (preference === "system") delete root.dataset.theme;
  else root.dataset.theme = preference;
  // Mobile browser chrome follows the same override as the page.
  const colors = { light: "#EEF0F3", dark: "#131518" };
  for (const meta of document.querySelectorAll<HTMLMetaElement>(
    'meta[name="theme-color"]',
  )) {
    const scheme = meta.media.includes("dark") ? "dark" : "light";
    meta.content = colors[preference === "system" ? scheme : preference];
  }
}

/** A synchronous write can throw even when reading works. Commit both or neither. */
export function saveTheme(preference: ThemePreference): boolean {
  try {
    localStorage.setItem(key, preference);
  } catch {
    return false;
  }
  apply(preference);
  reportToDesktop(preference);
  return true;
}

export function installThemeSync() {
  const syncFromStorage = () => {
    try {
      const preference = normalize(localStorage.getItem(key));
      apply(preference);
      reportToDesktop(preference);
    } catch {
      // Storage is unavailable. Leave the last applied choice in place.
    }
  };
  const sync = () => {
    // When Desktop supplies its per-computer Appearance preference, inherit it
    // without overwriting browser storage or clobbering Desktop on fresh origins.
    try {
      const desktop = window.oaDesktop;
      if (desktop?.isDesktop && desktop.themePreference !== undefined) {
        apply(normalize(desktop.themePreference));
        return;
      }
    } catch {
      // Fall back to localStorage below.
    }
    syncFromStorage();
  };
  const onDesktopTheme = (event: Event) => {
    const detail = (event as CustomEvent<{ preference?: string }>).detail;
    apply(normalize(detail?.preference));
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== key && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorage) return;
    syncFromStorage();
  };
  window.addEventListener("storage", onStorage);
  // The bridge can arrive after this runs, and a reload injects it again.
  window.addEventListener("oa-desktop-ready", sync);
  // Desktop Settings can change Appearance live without overwriting browser storage.
  window.addEventListener("oa-desktop-theme", onDesktopTheme);
  // Catch a change made in another tab while the bundle was loading.
  sync();
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("oa-desktop-ready", sync);
    window.removeEventListener("oa-desktop-theme", onDesktopTheme);
  };
}

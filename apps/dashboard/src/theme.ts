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
  return true;
}

export function installThemeSync() {
  const sync = () => {
    try {
      apply(normalize(localStorage.getItem(key)));
    } catch {
      // Storage is unavailable. Leave the last applied choice in place.
    }
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== key && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorage) return;
    sync();
  };
  window.addEventListener("storage", onStorage);
  // Catch a change made in another tab while the bundle was loading.
  sync();
  return () => window.removeEventListener("storage", onStorage);
}

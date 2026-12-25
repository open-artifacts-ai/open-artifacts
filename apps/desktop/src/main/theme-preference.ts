import { readFileSync, writeFileSync } from "node:fs";
import type { ThemePreference } from "@oa/desktop-core";

export type ResolvedTheme = "light" | "dark";

/** The slice of Electron's `nativeTheme` that Desktop uses. */
export interface NativeThemeLike {
  themeSource: ThemePreference;
  readonly shouldUseDarkColors: boolean;
  on(event: "updated", listener: () => void): void;
}

/** Anything but an exact known value falls back to following the OS. */
export function parseThemePreference(value: unknown): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

/**
 * Per-device Appearance. The dashboard keeps the choice in its own
 * localStorage and reports it. Main persists the last report so the chrome
 * and the first paint of a new window already match, applies it to
 * `nativeTheme.themeSource` (which drives `prefers-color-scheme` for every
 * surface) and tells the chrome the resolved theme.
 */
export function createThemeController(opts: {
  nativeTheme?: NativeThemeLike;
  file: string;
  onChange(state: { preference: ThemePreference; theme: ResolvedTheme }): void;
}) {
  const native = opts.nativeTheme;
  let preference: ThemePreference = "system";
  try {
    preference = parseThemePreference(readFileSync(opts.file, "utf8").trim());
  } catch {
    // First run, or unreadable: follow the OS.
  }
  if (native) native.themeSource = preference;
  const resolved = (): ResolvedTheme =>
    preference === "system"
      ? native?.shouldUseDarkColors
        ? "dark"
        : "light"
      : preference;
  const notify = () => opts.onChange({ preference, theme: resolved() });
  native?.on("updated", notify);
  return {
    preference: () => preference,
    theme: resolved,
    /** Validates again: callers outside IPC must not widen the value set. */
    set(next: unknown) {
      const value = parseThemePreference(next);
      if (value !== preference) {
        preference = value;
        if (native) native.themeSource = value;
        try {
          writeFileSync(opts.file, value, { mode: 0o600 });
        } catch {
          // The choice still applies for this session.
        }
      }
      // Electron may or may not emit "updated" for a source change. The chrome
      // ignores a repeat of the same theme.
      notify();
    },
    /**
     * Persists first and throws if disk storage fails, keeping the previous
     * selection active so Desktop Settings can show its Retry recovery bar.
     */
    setStrict(next: unknown) {
      const value = parseThemePreference(next);
      writeFileSync(opts.file, value, { mode: 0o600 });
      if (value !== preference) {
        preference = value;
        if (native) native.themeSource = value;
      }
      notify();
    },
  };
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { installThemeSync, saveTheme } from "../src/theme";

const key = "oa:theme";
type Desktop = { isDesktop: true; reportThemePreference?: unknown };
const win = window as unknown as { oaDesktop?: unknown };

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(key);
  delete document.documentElement.dataset.theme;
  delete win.oaDesktop;
});

function desktop(report: (preference: string) => Promise<void>) {
  const bridge: Desktop = {
    isDesktop: true,
    reportThemePreference: vi.fn(report),
  };
  win.oaDesktop = bridge;
  return bridge.reportThemePreference as ReturnType<typeof vi.fn>;
}

describe("Appearance reaches Desktop (#5703)", () => {
  it("reports the saved choice on boot, system when none", () => {
    const report = desktop(async () => {});
    const stop = installThemeSync();
    expect(report).toHaveBeenLastCalledWith("system");
    stop();
    localStorage.setItem(key, "dark");
    const again = installThemeSync();
    expect(report).toHaveBeenLastCalledWith("dark");
    again();
  });

  it("reports on every saveTheme", () => {
    const report = desktop(async () => {});
    for (const preference of ["dark", "light", "system"] as const) {
      expect(saveTheme(preference)).toBe(true);
      expect(report).toHaveBeenLastCalledWith(preference);
    }
    expect(report).toHaveBeenCalledTimes(3);
  });

  it("does not report a choice that failed to save", () => {
    const report = desktop(async () => {});
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    expect(saveTheme("dark")).toBe(false);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports a change made in another tab", () => {
    const report = desktop(async () => {});
    const stop = installThemeSync();
    report.mockClear();
    localStorage.setItem(key, "light");
    window.dispatchEvent(
      new StorageEvent("storage", { key, storageArea: localStorage }),
    );
    expect(report).toHaveBeenCalledWith("light");
    // An unrelated key is not ours.
    report.mockClear();
    window.dispatchEvent(
      new StorageEvent("storage", { key: "other", storageArea: localStorage }),
    );
    expect(report).not.toHaveBeenCalled();
    stop();
  });

  it("reports again when the bridge arrives after boot", () => {
    localStorage.setItem(key, "dark");
    const stop = installThemeSync();
    const report = desktop(async () => {});
    expect(report).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("oa-desktop-ready"));
    expect(report).toHaveBeenCalledWith("dark");
    stop();
    report.mockClear();
    window.dispatchEvent(new Event("oa-desktop-ready"));
    expect(report).not.toHaveBeenCalled();
  });

  it("survives a bridge that rejects or throws", async () => {
    desktop(() => Promise.reject(new Error("Workspace request failed")));
    expect(saveTheme("dark")).toBe(true);
    win.oaDesktop = {
      isDesktop: true,
      reportThemePreference: () => {
        throw new Error("gone");
      },
    };
    expect(saveTheme("light")).toBe(true);
    await Promise.resolve();
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("does nothing without a Desktop bridge, or on an older one", () => {
    expect(saveTheme("dark")).toBe(true);
    const stop = installThemeSync();
    stop();
    win.oaDesktop = { isDesktop: true };
    expect(saveTheme("light")).toBe(true);
    win.oaDesktop = { isDesktop: false, reportThemePreference: vi.fn() };
    expect(saveTheme("dark")).toBe(true);
    expect(
      (win.oaDesktop as { reportThemePreference: ReturnType<typeof vi.fn> })
        .reportThemePreference,
    ).not.toHaveBeenCalled();
  });

  it("inherits Desktop Appearance without overwriting browser storage or clobbering Desktop on fresh origins (#4657)", () => {
    const report = vi.fn(async () => {});
    win.oaDesktop = {
      isDesktop: true,
      themePreference: "dark",
      reportThemePreference: report,
    };
    const stop = installThemeSync();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(key)).toBeNull();
    expect(report).not.toHaveBeenCalled();

    // Live push from Desktop Settings applies immediately without overwriting browser storage.
    window.dispatchEvent(
      new CustomEvent("oa-desktop-theme", { detail: { preference: "light" } }),
    );
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(key)).toBeNull();
    expect(report).not.toHaveBeenCalled();

    window.dispatchEvent(
      new CustomEvent("oa-desktop-theme", { detail: { preference: "system" } }),
    );
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(localStorage.getItem(key)).toBeNull();
    stop();
  });
});

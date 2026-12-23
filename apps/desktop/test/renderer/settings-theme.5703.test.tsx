import { act, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import { useSettingsPortal } from "../../src/renderer/components/SettingsView.tsx";
import { DesktopApp } from "../../src/renderer/DesktopApp.tsx";

// Every OS x Appearance pair. Main resolves "system" against the OS and pushes
// the answer, so the chrome only ever sees light or dark.
const combos = [
  { os: "light", appearance: "dark", resolved: "dark" },
  { os: "dark", appearance: "light", resolved: "light" },
  { os: "light", appearance: "system", resolved: "light" },
  { os: "dark", appearance: "system", resolved: "dark" },
] as const;

function stubOs(os: "light" | "dark") {
  window.matchMedia = ((query: string) => ({
    matches: os === "dark" && query.includes("dark"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

afterEach(() => {
  delete document.documentElement.dataset.theme;
  document.documentElement.style.colorScheme = "";
  document.head.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Desktop chrome follows the resolved theme (#5703)", () => {
  function bridge() {
    const listeners: Array<(payload: unknown) => void> = [];
    const api = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn: vi.fn(),
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({ signedIn: false }),
      },
      connectors: { detect: vi.fn(), connect: vi.fn(), updateAll: vi.fn() },
      folders: { pickAndAdd: vi.fn(), list: vi.fn(), remove: vi.fn() },
      app: { status: vi.fn(), checkUpdates: vi.fn(), restartToUpdate: vi.fn() },
      events: {
        onQuitGuard: () => () => {},
        onStateChanged: (listener: (payload: unknown) => void) => {
          listeners.push(listener);
          return () => {};
        },
      },
    } as unknown as ChromeDesktopApi;
    return {
      api,
      push: (p: unknown) => {
        for (const l of listeners) l(p);
      },
    };
  }

  it.each(combos)(
    "OS $os + Appearance $appearance paints $resolved",
    async ({ os, appearance, resolved }) => {
      stubOs(os);
      const { api, push } = bridge();
      const { container } = render(<DesktopApp bridge={api} />);
      // First paint follows the OS, which nativeTheme already set.
      expect(document.documentElement.dataset.theme).toBe(os);
      expect(container.querySelector("[data-theme]")).toHaveAttribute(
        "data-theme",
        os,
      );
      // Main reports what Appearance resolved to.
      act(() => push({ theme: resolved }));
      await waitFor(() =>
        expect(document.documentElement.dataset.theme).toBe(resolved),
      );
      expect(document.documentElement.style.colorScheme).toBe(resolved);
      expect(container.querySelector("[data-theme]")).toHaveAttribute(
        "data-theme",
        resolved,
      );
      // And again live: the OS flips while Appearance is "system".
      const flipped = resolved === "dark" ? "light" : "dark";
      act(() => push({ theme: flipped }));
      await waitFor(() =>
        expect(document.documentElement.dataset.theme).toBe(flipped),
      );
      void appearance;
    },
  );

  it("ignores a theme push that is not light or dark", async () => {
    stubOs("light");
    const { api, push } = bridge();
    render(<DesktopApp bridge={api} />);
    for (const theme of ["system", "Dark", "", 3, null, "url(x)"])
      act(() => push({ theme }));
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});

describe("native Settings panel document (#5703)", () => {
  let child: Document;
  let close: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    stubOs("light");
    // The portal only opens from the app://desktop chrome document.
    vi.stubGlobal("location", { protocol: "app:" });
    child = document.implementation.createHTMLDocument("");
    close = vi.fn();
    vi.spyOn(window, "open").mockImplementation(
      () => ({ document: child, close }) as unknown as Window,
    );
  });
  const settings = (() =>
    Promise.resolve(true)) as unknown as ChromeDesktopApi["app"]["settings"];

  it.each(combos)(
    "sets data-theme and color-scheme for $resolved (OS $os, Appearance $appearance)",
    async ({ resolved }) => {
      const flipped = resolved === "dark" ? "light" : "dark";
      const { result, rerender } = renderHook(
        ({ theme }) => useSettingsPortal(settings, true, theme),
        { initialProps: { theme: resolved as string } },
      );
      await waitFor(() => expect(result.current).toBe(child.body));
      const root = child.documentElement;
      expect(child.body.className).toBe("settings-slot");
      expect(root.dataset.theme).toBe(resolved);
      expect(root.style.colorScheme).toBe(resolved);
      // Live update, with no remount of the panel.
      rerender({ theme: flipped });
      expect(root.dataset.theme).toBe(flipped);
      expect(root.style.colorScheme).toBe(flipped);
      expect(window.open).toHaveBeenCalledTimes(1);
    },
  );

  it("never lets a stray theme string reach the document", async () => {
    const { result } = renderHook(() =>
      useSettingsPortal(settings, true, "<img onerror=x>"),
    );
    await waitFor(() => expect(result.current).toBe(child.body));
    expect(child.documentElement.dataset.theme).toBe("light");
    expect(child.documentElement.style.colorScheme).toBe("light");
  });

  it("copies stylesheet links and runtime style tags, in order", async () => {
    document.head.innerHTML =
      '<link rel="stylesheet" href="app://desktop/assets/a.css">' +
      "<style>.dev{color:red}</style>" +
      '<link rel="stylesheet" href="app://desktop/assets/b.css">';
    const { result } = renderHook(() =>
      useSettingsPortal(settings, true, "dark"),
    );
    await waitFor(() => expect(result.current).toBe(child.body));
    const copied = [...child.head.querySelectorAll("link, style")].map((el) =>
      el.tagName === "LINK"
        ? (el as HTMLLinkElement).href
        : (el.textContent ?? ""),
    );
    expect(copied).toEqual([
      "app://desktop/assets/a.css",
      ".dev{color:red}",
      "app://desktop/assets/b.css",
    ]);
  });
});

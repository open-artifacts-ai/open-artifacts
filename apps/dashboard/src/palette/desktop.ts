import type { WorkspaceBridge } from "@oa/desktop-core";
// #4513: the Desktop app (#4270) plugs its open tabs into the palette through
// an optional provider list on `window.oaDesktop`. Absent on the web.

export type PaletteProviderItem = {
  id: string;
  title: string;
  sub?: string;
  /** Run when the row is chosen; `newTab` is true for Cmd/Ctrl+Enter. */
  onSelect: (newTab: boolean) => void;
};

export type PaletteProvider = {
  id: string;
  /** Group heading, e.g. "Desktop tabs". */
  label: string;
  /** Items for the query ("" at rest). May be async. */
  items: (
    query: string,
  ) => PaletteProviderItem[] | Promise<PaletteProviderItem[]>;
};

declare global {
  interface Window {
    oaDesktop?: { paletteProviders?: PaletteProvider[] } & (
      | WorkspaceBridge
      | { isDesktop?: false }
    );
  }
}

/** The providers the host app offers, or none. Never throws. */
export const desktopProviders = (): PaletteProvider[] => {
  try {
    const list = window.oaDesktop?.paletteProviders;
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

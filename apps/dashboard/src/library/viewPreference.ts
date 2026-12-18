export const LIBRARY_VIEW_KEY = "oa.library.view";
export type LibraryView = "grid" | "list";

export function parseLibraryView(v: unknown): LibraryView | undefined {
  return v === "grid" || v === "list" ? v : undefined;
}

export function readStoredLibraryView(): LibraryView | undefined {
  try {
    return parseLibraryView(localStorage.getItem(LIBRARY_VIEW_KEY));
  } catch {
    return undefined;
  }
}

export function writeStoredLibraryView(v: LibraryView): void {
  try {
    localStorage.setItem(LIBRARY_VIEW_KEY, v);
  } catch {}
}

export function resolveLibraryView(searchView: unknown): LibraryView {
  return parseLibraryView(searchView) ?? readStoredLibraryView() ?? "grid";
}

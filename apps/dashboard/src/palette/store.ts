// #4513: the command palette's tiny shared state. Opening is a no-op until a
// host is mounted, and the host mounts only while `app.command_palette` is on,
// so a flag-off install can never open it, whoever asks (a hint, the iframe
// relay, a key).
import { useSyncExternalStore } from "react";
import type { CreateArtifactMenuSharedProps } from "../library/CreateArtifactMenu";

export type ViewerAction = {
  id: string;
  title: string;
  sub?: string;
  icon: "share" | "pdf" | "link" | "comment" | "history";
  /** Mac keys then others, shown as chips (hidden on phones). */
  shortcut?: { mac: string[]; other: string[] };
  run: () => void;
};

type State = { open: boolean; opener: HTMLElement | null };

let state: State = { open: false, opener: null };
let hosts = 0;
let viewerActions: readonly ViewerAction[] = [];
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The host calls this while mounted; returns its cleanup. */
export function mountPaletteHost(): () => void {
  hosts++;
  return () => {
    hosts--;
    if (hosts === 0 && state.open) {
      state = { open: false, opener: null };
      emit();
    }
  };
}

export const paletteHostMounted = () => hosts > 0;

const activeElement = (): HTMLElement | null => {
  const a = document.activeElement;
  return a instanceof HTMLElement && a !== document.body ? a : null;
};

export function openPalette(opener?: HTMLElement | null): boolean {
  if (hosts === 0) return false;
  if (state.open) return true;
  state = { open: true, opener: opener ?? activeElement() };
  emit();
  return true;
}

export function closePalette(): HTMLElement | null {
  if (!state.open) return null;
  const { opener } = state;
  state = { open: false, opener: null };
  emit();
  return opener;
}

export const usePaletteState = () =>
  useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );

/** The artifact viewer lends its own actions while it is on screen. */
export function setViewerActions(next: readonly ViewerAction[]) {
  viewerActions = next;
  emit();
}
export const useViewerActions = () =>
  useSyncExternalStore(
    subscribe,
    () => viewerActions,
    () => viewerActions,
  );

/** Esc, a scrim click, Cancel or the shortcut again: close and give focus back. */
export function dismissPalette() {
  const opener = closePalette();
  if (opener?.isConnected) opener.focus();
}

export function togglePalette(opener?: HTMLElement | null) {
  if (state.open) dismissPalette();
  else openPalette(opener);
}

/**
 * Where the Library shell would create things right now (its space, open folder
 * and what the caller may create), registered by the shell while it is on
 * screen. Null elsewhere (the artifact viewer), where the palette creates at the
 * caller's default space. The same props the + New menu takes.
 */
export type CreateHost = Pick<
  CreateArtifactMenuSharedProps,
  | "docs"
  | "canCreateArtifacts"
  | "canCreateFolder"
  | "spaceId"
  | "folderId"
  | "folderName"
  | "onUploadFiles"
  | "onNewFolder"
>;
let createHost: CreateHost | null = null;
export function setCreateHost(next: CreateHost | null) {
  createHost = next;
  emit();
}
export const useCreateHost = () =>
  useSyncExternalStore(
    subscribe,
    () => createHost,
    () => createHost,
  );

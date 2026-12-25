// #5723: shared state for the Save meeting transcript modal.
// Opening is a no-op until MeetingCaptureHost mounts, and the host mounts only
// while `capture.meetings` is on for an eligible member (fail closed).
import { useSyncExternalStore } from "react";

type State = { open: boolean; opener: HTMLElement | null };

let state: State = { open: false, opener: null };
let hosts = 0;
const listeners = new Set<() => void>();

const emit = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function mountMeetingCaptureHost(): () => void {
  hosts++;
  return () => {
    hosts--;
    if (hosts === 0 && state.open) {
      state = { open: false, opener: null };
      emit();
    }
  };
}

const activeElement = (): HTMLElement | null => {
  const a = document.activeElement;
  return a instanceof HTMLElement && a !== document.body ? a : null;
};

export function openMeetingCapture(opener?: HTMLElement | null): boolean {
  if (hosts === 0) return false;
  state = { open: true, opener: opener ?? activeElement() };
  emit();
  return true;
}

export function closeMeetingCapture(): HTMLElement | null {
  if (!state.open) return null;
  const { opener } = state;
  state = { open: false, opener: null };
  emit();
  return opener;
}

export function dismissMeetingCapture() {
  const opener = closeMeetingCapture();
  if (opener?.isConnected) opener.focus();
}

export const useMeetingCaptureState = () =>
  useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );

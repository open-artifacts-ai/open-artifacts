import { useState } from "react";
import { hasFeature } from "../api/contract";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { Notice } from "../layout/Notice";

export const TEAM_FOLDERS_BANNER_KEY = "oa.folders.teamFoldersBannerDismissed";

const isDismissed = (): boolean => {
  try {
    return localStorage.getItem(TEAM_FOLDERS_BANNER_KEY) === "1";
  } catch {
    return false;
  }
};

const markDismissed = () => {
  try {
    localStorage.setItem(TEAM_FOLDERS_BANNER_KEY, "1");
  } catch {}
};

/**
 * One-time dismissible transition banner shown at the top of Library when
 * `folders.enabled` is on and the install has Spaces (or shared spaces exist).
 * Strictly gated by `folders.enabled`: never renders when the flag is off.
 */
export function TeamFoldersBanner() {
  const foldersEnabled = useFlag("folders.enabled");
  const state = useMe();
  const [dismissed, setDismissed] = useState(isDismissed);

  if (!foldersEnabled || dismissed) return null;
  const me = state.status === "authed" ? state.me : null;
  if (!me || me.user.role === "guest") return null;
  const hasSpaces = hasFeature(me, "spaces") || (me.spaces?.length ?? 0) > 0;
  if (!hasSpaces) return null;

  const dismiss = () => {
    markDismissed();
    setDismissed(true);
  };

  return (
    <Notice
      tone="info"
      compact
      title="Spaces are now team folders"
      onDismiss={dismiss}
    >
      Your shared spaces now live under Team folders in the sidebar, where you
      can organize pages into folders.
    </Notice>
  );
}

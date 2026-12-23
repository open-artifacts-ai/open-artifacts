import type { ArtifactPatch, Capabilities } from "@oa/shared";
import { useCallback, useEffect, useMemo, useState } from "react";

/**
 * #5710 (DoR KM84VGVaxBGjbJgC v3): the switches an interactive page can ask
 * for, in the order Share lists them.
 */
export type PermissionKey = "db" | "storage" | "viewer" | "agent";

export const PERMISSION_ORDER: readonly PermissionKey[] = [
  "db",
  "storage",
  "viewer",
  "agent",
];

/** The plain-English name Share gives each switch. */
export const PERMISSION_NAME: Record<PermissionKey, string> = {
  db: "Shared page data",
  storage: "Personal saved state",
  viewer: "See who is viewing",
  agent: "Agent actions",
};

const SINGLE_TITLE: Record<PermissionKey, string> = {
  db: "Page requests shared data access",
  storage: "Page requests personal storage",
  viewer: "Page requests viewer names and emails",
  agent: "Page requests agent actions",
};

/**
 * The requests: what this document's frame called, limited to the switches
 * the person can change here, minus what the server already has on. Each key
 * counts once. Read the confirmed capabilities, never an unsaved edit.
 */
export function requestedPermissions(
  used: ReadonlySet<keyof Capabilities>,
  capabilities: Capabilities,
  opts: { agent: boolean },
): PermissionKey[] {
  return PERMISSION_ORDER.filter(
    (key) =>
      (key !== "agent" || opts.agent) &&
      used.has(key) &&
      capabilities[key] !== true,
  );
}

export const permissionsRequestedLabel = (count: number) =>
  `${count} permission${count === 1 ? "" : "s"} requested`;

export const permissionPromptTitle = (keys: readonly PermissionKey[]) =>
  keys.length === 1 && keys[0]
    ? SINGLE_TITLE[keys[0]]
    : permissionsRequestedLabel(keys.length);

/**
 * Dismissal is for this document and this set of requests. A key that was
 * not there when the person dismissed brings the prompt back. A key that
 * leaves the list (granted) is forgotten, so revoking it asks again, and zero
 * requests clears the dismissal.
 */
export function usePermissionPrompt(requested: readonly PermissionKey[]) {
  const [dismissed, setDismissed] = useState<ReadonlySet<PermissionKey>>(
    () => new Set(),
  );
  const signature = requested.join("|");
  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands for the list
  const current = useMemo(() => requested, [signature]);
  useEffect(() => {
    setDismissed((prev) => {
      const keep = current.filter((key) => prev.has(key));
      return keep.length === prev.size ? prev : new Set(keep);
    });
  }, [current]);
  const visible = current.some((key) => !dismissed.has(key));
  const dismiss = useCallback(() => setDismissed(new Set(current)), [current]);
  return { visible, dismiss };
}

/** What the last save of a switch did. Only a server answer sets `ok`. */
export type PermissionStatus = {
  key: PermissionKey;
  tone: "saving" | "ok" | "error";
  text: string;
};

/** What the viewer hands the Share menu while this feature is on. */
export type PermissionRequestsUi = {
  /** The requested keys still off on the server, in Share's order. */
  requested: readonly PermissionKey[];
  /** Counts up each time Review (or the count in Share) is chosen; 0 is none. */
  review: number;
  onReview: () => void;
  status: PermissionStatus | null;
  onStatus: (status: PermissionStatus | null) => void;
};

/**
 * One switch at a time. The switch is disabled while a save is out, the
 * confirmation comes from the server's answer, and a failure keeps the
 * request and the switch so the same click retries it.
 */
export function usePermissionSave(
  ui: PermissionRequestsUi | undefined,
  send: (patch: ArtifactPatch) => Promise<unknown>,
) {
  const saving = ui?.status?.tone === "saving";
  const toggle = (key: PermissionKey, on: boolean) => {
    if (!ui || saving) return;
    ui.onStatus({ key, tone: "saving", text: "Saving…" });
    send({ capabilities: { [key]: on } }).then(
      () =>
        ui.onStatus({
          key,
          tone: "ok",
          text: `${PERMISSION_NAME[key]} ${on ? "enabled" : "disabled"}.`,
        }),
      () =>
        ui.onStatus({
          key,
          tone: "error",
          text: `Couldn’t save. The permission is still ${on ? "off" : "on"}.`,
        }),
    );
  };
  return { saving, toggle };
}

/**
 * Focus a switch and bring its whole card, trust warning included, into the
 * Share menu. The menu is still settling when Review lands: the popover has
 * not measured its available height and the people list may still be
 * loading. So the card is brought in now and again each time the menu or
 * anything between it and the card changes size, until the person scrolls or
 * presses a key. Only a card that is cut off moves, to near the top.
 */
export function revealAndFocus(target: HTMLElement | null | undefined) {
  if (!target) return;
  target.focus({ preventScroll: true });
  const card = target.closest<HTMLElement>("[data-permission-card]") ?? target;
  const box = target.closest<HTMLElement>(".oa-nav-share");
  if (!box) return card.scrollIntoView?.({ block: "nearest" });
  const reveal = () => {
    if (!card.isConnected) return;
    const c = card.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (c.bottom > b.bottom || c.top < b.top + 12)
      box.scrollTop += c.top - b.top - 12;
  };
  reveal();
  if (typeof ResizeObserver === "undefined") return;
  const STOP = ["wheel", "touchstart", "pointerdown", "keydown"];
  const watch = new ResizeObserver(reveal);
  const stop = () => {
    watch.disconnect();
    for (const type of STOP) box.removeEventListener(type, stop);
  };
  watch.observe(box);
  for (
    let el: HTMLElement | null = card;
    el && el !== box;
    el = el.parentElement
  )
    watch.observe(el);
  for (const child of Array.from(box.children)) watch.observe(child);
  for (const type of STOP) box.addEventListener(type, stop, { once: true });
}

/** Focus the switch for `key` (or the section when none is requested). */
export function focusPermission(key: PermissionKey | undefined) {
  revealAndFocus(
    (key &&
      document.querySelector<HTMLElement>(
        `[data-permission-switch="${key}"]`,
      )) ||
      document.querySelector<HTMLElement>("[data-permission-section]"),
  );
}

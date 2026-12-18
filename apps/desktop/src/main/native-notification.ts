import type { FeedAlert } from "./desktop-feed.ts";
import type { ElectronModuleLike } from "./electron-main.ts";

export type NativeFailure =
  | "unsupported"
  | "actions-failed"
  | "show-failed"
  | "close-failed";

export function notifyNative(
  Native: ElectronModuleLike["Notification"],
  actions: boolean,
  { title, body, open, snooze }: FeedAlert,
  report: (category: NativeFailure) => void,
) {
  try {
    if (!Native?.isSupported()) {
      report("unsupported");
      return;
    }
  } catch {
    report("unsupported");
    return;
  }
  let active: InstanceType<typeof Native> | undefined;
  function dismiss() {
    const toast = active;
    active = undefined;
    try {
      toast?.close();
    } catch {
      report("close-failed");
    }
  }

  // A failed event may arrive during show(), after fallback, or after logout.
  const show = (withActions: boolean) => {
    let handled = false;
    const failed = () => {
      if (handled) return;
      handled = true;
      report(withActions ? "actions-failed" : "show-failed");
      dismiss();
      if (withActions) show(false);
    };
    try {
      const toast = new Native({
        title,
        body,
        ...(withActions
          ? {
              actions: [
                { type: "button", text: "Open tab" },
                { type: "button", text: "Snooze 1h" },
              ],
            }
          : {}),
      });
      active = toast;
      toast.on("failed", () => {
        if (active === toast) failed();
      });
      toast.on("click", () => {
        if (active === toast) open();
      });
      if (withActions)
        toast.on("action", (_, index) => {
          if (active !== toast) return;
          if (index === 0) open();
          else if (index === 1) snooze();
        });
      toast.show();
    } catch {
      failed();
    }
  };
  show(actions);
  return active ? dismiss : undefined;
}

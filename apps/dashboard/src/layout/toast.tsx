// Every dashboard toast, on Sonner (@oa/ui/shadcn). The Toaster's defaults
// are Design's (position, 5s, at most 3, close button, tone in the icon);
// here: 8s for errors and toasts with an action, and errors announced
// assertively (the title is an alert inside Sonner's polite region).
import { Toaster as Sonner, toast as sonner } from "@oa/ui/shadcn";
import type { ReactNode } from "react";

export type ToastOptions = {
  /** Text, or inline content such as a link. */
  title: ReactNode;
  description?: ReactNode;
  /** "neutral": no icon. */
  tone?: "info" | "success" | "danger" | "warning" | "neutral";
  /** A button in the toast, e.g. Undo. Clicking it also dismisses. */
  action?: { label: string; onClick(): void };
  /** A toast with the same id replaces the one showing. */
  id?: string;
  /** Milliseconds (default: Design's, see above). */
  duration?: number;
  /** The toast closed: dismissed, timed out or replaced by its action. */
  onClose?: () => void;
};

const LONG = 8000;

// Map logical dedupe ids to their active Sonner toast id. Clicking an action
// button tells Sonner to dismiss the current toast after a 200ms exit delay;
// rotating the underlying id on async re-emits prevents that exit timer from
// removing a freshly re-shown toast, while preventing default on synchronous
// re-emits keeps the single toast in place.
const activeToastIds = new Map<string, string>();
let nextToastSeq = 0;
let activeActionId: string | null = null;
let reemittedActionId = false;

export function toast({
  title,
  description,
  tone,
  action,
  id,
  duration,
  onClose,
}: ToastOptions) {
  let sonnerId = id;
  if (id) {
    if (id === activeActionId) reemittedActionId = true;
    const existing = activeToastIds.get(id);
    if (existing) {
      sonnerId = existing;
    } else {
      sonnerId = `${id}:${++nextToastSeq}`;
      activeToastIds.set(id, sonnerId);
    }
  }
  const handleClose = () => {
    if (id && sonnerId && activeToastIds.get(id) === sonnerId) {
      activeToastIds.delete(id);
    }
    onClose?.();
  };
  const danger = tone === "danger";
  const opts = {
    id: sonnerId,
    description,
    duration: duration ?? (danger || action ? LONG : undefined),
    action: action && {
      label: action.label,
      onClick: (event: { preventDefault(): void }) => {
        const prevActionId = activeActionId;
        const prevReemitted = reemittedActionId;
        activeActionId = id ?? null;
        reemittedActionId = false;
        try {
          action.onClick();
        } finally {
          const kept = Boolean(id && reemittedActionId);
          activeActionId = prevActionId;
          reemittedActionId = prevReemitted;
          if (kept) {
            event.preventDefault();
          } else if (id && sonnerId && activeToastIds.get(id) === sonnerId) {
            activeToastIds.delete(id);
          }
        }
      },
    },
    onDismiss: handleClose,
    onAutoClose: handleClose,
  };
  if (danger) return sonner.error(<span role="alert">{title}</span>, opts);
  if (tone === "success") return sonner.success(title, opts);
  if (tone === "warning") return sonner.warning(title, opts);
  if (tone === "neutral") return sonner(title, opts);
  return sonner.info(title, opts);
}

/** Close the toast with this id, if it is showing. */
export const dismissToast = (id: string) => {
  const target = activeToastIds.get(id) ?? id;
  activeToastIds.delete(id);
  void sonner.dismiss(target);
};

/** The app's one Toaster. The close button is named "Dismiss", with a 24px
    hit area and the 2px focus ring. */
export function Toaster() {
  return (
    <Sonner
      // Clear of the notch and home indicator (viewport-fit=cover, #2753).
      offset={{
        right: "max(24px, env(safe-area-inset-right))",
        bottom: "max(24px, env(safe-area-inset-bottom))",
        left: "max(24px, env(safe-area-inset-left))",
        top: "max(24px, env(safe-area-inset-top))",
      }}
      mobileOffset={{
        right: "max(16px, env(safe-area-inset-right))",
        bottom: "max(16px, env(safe-area-inset-bottom))",
        left: "max(16px, env(safe-area-inset-left))",
        top: "max(16px, env(safe-area-inset-top))",
      }}
      toastOptions={{
        closeButtonAriaLabel: "Dismiss",
        classNames: {
          // Popover surface, foreground ×, and a strong edge (3:1 or more in
          // both themes) so the button reads on any toast.
          closeButton:
            "size-6! bg-popover! text-foreground! border-[var(--oa-border-strong)]! focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring",
        },
      }}
    />
  );
}

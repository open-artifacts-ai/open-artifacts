import { Lock } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef } from "react";
import "./memoryUi.css";

/**
 * #3846 Locked Share popover/card for sealed Memory folders and memory pages
 * (Leo's Dec 5 pick, DoR K1HXhLzgqsb4pV48). Renders zero invite or visibility controls.
 */
export function MemoryLockedShare({
  onClose,
  returnFocusTo,
  flat = false,
  variant = "folder",
}: {
  onClose?: () => void;
  /** Element to return keyboard focus to when closed (defaults to previously focused element). */
  returnFocusTo?: RefObject<HTMLElement | null>;
  /** True when embedded inside a panel/modal that already provides its own elevation. */
  flat?: boolean;
  /** "folder" uses folder-first phrasing; "page" uses page-first phrasing. */
  variant?: "folder" | "page";
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isDialog = Boolean(onClose);

  const handleClose = useCallback(() => {
    onCloseRef.current?.();
    const target = returnFocusTo?.current ?? prevFocusRef.current;
    if (target?.isConnected) {
      target.focus();
    }
  }, [returnFocusTo]);

  useEffect(() => {
    if (!isDialog) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    (closeBtnRef.current ?? dialogRef.current)?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [isDialog, handleClose]);

  const body = (
    <>
      <div className="oa-mem-share-lock-head">
        <b>
          <Lock className="size-3.5 flex-none" aria-hidden="true" />
          Private to you, never shared
        </b>
        {isDialog && (
          <button
            ref={closeBtnRef}
            type="button"
            className="oa-mem-link"
            onClick={handleClose}
          >
            Close
          </button>
        )}
      </div>
      <p>
        {variant === "page"
          ? "Memory pages and folders are sealed to your account. They cannot be shared with teammates, moved to shared folders, or made public."
          : "Memory folders and pages are sealed to your account. No one else can be added, and they cannot be moved to shared folders or made public."}
      </p>
    </>
  );
  const cls = `oa-mem-share-lock-pop${flat ? " oa-mem-share-lock-flat" : ""}`;
  if (isDialog) {
    return (
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={cls}
        role="dialog"
        aria-label="Memory sharing locked"
        data-memory-share-locked=""
      >
        {body}
      </div>
    );
  }
  return (
    <section
      className={cls}
      aria-label="Memory sharing locked"
      data-memory-share-locked=""
    >
      {body}
    </section>
  );
}

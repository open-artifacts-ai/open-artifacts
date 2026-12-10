import { Lock } from "lucide-react";
import "./memoryUi.css";

/**
 * #3846 Locked Share popover/card for sealed Memory folders and memory pages
 * (Leo's Dec 5 pick, DoR K1HXhLzgqsb4pV48). Renders zero invite or visibility controls.
 */
export function MemoryLockedShare({
  onClose,
  flat = false,
  variant = "folder",
}: {
  onClose?: () => void;
  /** True when embedded inside a panel/modal that already provides its own elevation. */
  flat?: boolean;
  /** "folder" uses folder-first phrasing; "page" uses page-first phrasing. */
  variant?: "folder" | "page";
}) {
  const body = (
    <>
      <div className="oa-mem-share-lock-head">
        <b>
          <Lock className="size-3.5 flex-none" aria-hidden="true" />
          Private to you, never shared
        </b>
        {onClose && (
          <button type="button" className="oa-mem-link" onClick={onClose}>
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
  if (onClose) {
    return (
      <div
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

// A controlled shadcn dialog: title, description, body and footer, with
// focus returned to whatever opened it (there is no Radix Trigger).
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@oa/ui/shadcn";
import { type ReactNode, type RefObject, useRef } from "react";

// The invite dialog's card (design of record 5CqL3Uhj4zXPLvBs): no outer
// padding, a title row with its own ×, a scrolling body and a fixed footer.
const CARD =
  "flex max-w-[min(440px,calc(100%-2rem))] flex-col gap-0 overflow-hidden rounded-[12px] border-0 p-0 text-[length:var(--oa-text-sm)] leading-[1.48] shadow-[0_12px_40px_#0002,0_0_0_1px_#0001] sm:max-w-[440px]";

const SHEET =
  "max-[640px]:top-auto max-[640px]:bottom-0 max-[640px]:max-w-full max-[640px]:translate-y-0 max-[640px]:rounded-b-none";

/** Header, body and footer of a dialog. */
export function Modal({
  open = true,
  onClose,
  title,
  description,
  footer,
  children,
  sheetOnPhone = false,
  wide = false,
  stickyFooter = false,
  blockOutside = false,
  card = false,
  closeDisabled = false,
  initialFocus,
}: {
  open?: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  footer: ReactNode;
  children?: ReactNode;
  /** Below 640px: a full-width sheet from the bottom. */
  sheetOnPhone?: boolean;
  /** From 640px up: 720px wide instead of 440px (full width below). */
  wide?: boolean;
  /** The body scrolls and the footer stays in view at the bottom. */
  stickyFooter?: boolean;
  /** A click outside the card does not close it (Esc and the X still do). */
  blockOutside?: boolean;
  /** The CARD layout above, with a sticky footer. */
  card?: boolean;
  /** `card`: the × is off (a request is in flight). */
  closeDisabled?: boolean;
  /** What takes focus on open, instead of the first control. */
  initialFocus?: RefObject<HTMLElement | null>;
}) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        // Radix warns about a missing description unless this is explicit.
        {...(description ? {} : { "aria-describedby": undefined })}
        // The card is centered at a fixed spot, so a body taller than a phone
        // screen (the token-created dialog, #1383) would put its footer past
        // the viewport with nothing to scroll: cap it and let it scroll.
        className={`max-h-[calc(100dvh-2rem)] ${
          card
            ? CARD
            : `gap-[var(--oa-space-4)] ${
                stickyFooter
                  ? "flex flex-col overflow-hidden"
                  : "overflow-y-auto"
              } ${wide ? "sm:max-w-[720px]" : "sm:max-w-[440px]"} ${sheetOnPhone ? SHEET : ""}`
        }`}
        showCloseButton={!card}
        onInteractOutside={(e) => blockOutside && e.preventDefault()}
        // No Radix Trigger (the dialog is controlled), so put focus back on
        // whatever opened it, as a trigger would.
        onOpenAutoFocus={(e) => {
          opener.current = document.activeElement as HTMLElement | null;
          if (!initialFocus?.current) return;
          e.preventDefault();
          initialFocus.current.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener.current?.focus();
        }}
      >
        {card ? (
          <>
            <DialogHeader className="shrink-0 flex-row items-center justify-between gap-[8px] px-[20px] pt-[16px] pb-[10px] max-[600px]:px-[16px] max-[600px]:pt-[14px] max-[600px]:pb-[8px]">
              <DialogTitle className="text-[17px] leading-[24px] tracking-[-0.4px]">
                {title}
              </DialogTitle>
              <DialogClose
                aria-label="Close"
                disabled={closeDisabled}
                className="oa-touch-hit h-[28px] w-[28px] flex-none cursor-pointer rounded-[6px] font-[system-ui] text-[20px] leading-none text-[var(--oa-text-2)] outline-none hover:bg-[var(--oa-bg)] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-accent-fg)] disabled:cursor-default disabled:opacity-50 [--oa-touch-inset-x:-8px]"
              >
                ×
              </DialogClose>
            </DialogHeader>
            <div
              data-slot="modal-body"
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[20px] pt-[4px] pb-[14px] max-[600px]:px-[16px] max-[600px]:pb-[12px]"
            >
              {children}
            </div>
            <DialogFooter className="shrink-0 flex-row justify-end gap-[8px] px-[20px] pt-[10px] pb-[18px] max-[600px]:gap-[12px] max-[600px]:px-[16px] max-[600px]:pt-[9px]">
              {footer}
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader className={stickyFooter ? "shrink-0" : undefined}>
              <DialogTitle className="text-[length:var(--oa-text-lg)]">
                {title}
              </DialogTitle>
              {description && (
                <DialogDescription className="text-[length:var(--oa-text-sm)]">
                  {description}
                </DialogDescription>
              )}
            </DialogHeader>
            {stickyFooter ? (
              <div
                data-slot="modal-body"
                className="min-h-0 flex-1 overflow-y-auto"
              >
                {children}
              </div>
            ) : (
              children
            )}
            <DialogFooter className={stickyFooter ? "shrink-0" : undefined}>
              {footer}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

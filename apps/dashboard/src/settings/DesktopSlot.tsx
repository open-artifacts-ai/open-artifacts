import { useLayoutEffect, useRef } from "react";
import { useDesktopWorkspace } from "../layout/DesktopWorkspace";

// The dashboard owns the layout only. Desktop draws a separate trusted
// surface below the scope tabs and hides it for search, menus and drawers.
export function DesktopSlot() {
  const ref = useRef<HTMLDivElement>(null);
  const { bridge } = useDesktopWorkspace();
  useLayoutEffect(() => {
    const slot = ref.current;
    const main = slot?.closest("main");
    const report = bridge?.reportSettingsSlot;
    if (!slot || !main || !report) return;
    const scroll = main.scrollTop;
    const top = window.scrollY;
    main.scrollTop = 0;
    window.scrollTo(0, 0);
    let last = "";
    function measure() {
      if (!slot || !main || !report) return;
      const box = slot.getBoundingClientRect();
      const covered = document.querySelector(
        '[role="dialog"]:not([data-state="closed"]),[role="menu"],[role="listbox"],[role="alertdialog"]',
      );
      const x = Math.max(0, Math.round(box.left)),
        y = Math.max(0, Math.round(box.top));
      const rect = {
        x,
        y,
        width: Math.round(box.width),
        height: covered
          ? 0
          : Math.max(
              0,
              Math.floor(
                Math.min(
                  window.innerHeight,
                  main.getBoundingClientRect().bottom,
                ) - y,
              ),
            ),
      };
      const key = JSON.stringify(rect);
      if (last === key) return;
      last = key;
      void report(rect).catch(() => {});
    }
    const size = new ResizeObserver(measure);
    size.observe(main);
    size.observe(slot);
    const changes = new MutationObserver(measure);
    changes.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "aria-expanded"],
    });
    window.addEventListener("resize", measure);
    document.addEventListener("scroll", measure, true);
    measure();
    return () => {
      changes.disconnect();
      size.disconnect();
      window.removeEventListener("resize", measure);
      document.removeEventListener("scroll", measure, true);
      main.scrollTop = scroll;
      if (top) window.scrollTo(0, top);
      void report(null).catch(() => {});
    };
  }, [bridge]);
  return <div ref={ref} aria-hidden="true" className="min-h-[50svh]" />;
}

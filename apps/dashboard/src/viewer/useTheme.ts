import { useEffect, useState } from "react";
import { effectiveTheme } from "../theme";

export type Theme = "light" | "dark";

/** Effective theme: `[data-theme]` on <html> wins over the OS preference. */
export function useTheme(): Theme {
  const [theme, setTheme] = useState(effectiveTheme);
  useEffect(() => {
    const update = () => setTheme(effectiveTheme());
    const mq = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    mq?.addEventListener("change", update);
    update();
    return () => {
      mo.disconnect();
      mq?.removeEventListener("change", update);
    };
  }, []);
  return theme;
}

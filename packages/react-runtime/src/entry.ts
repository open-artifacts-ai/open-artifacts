// /_oa/react-v1/boot.js: the only file a page references. Everything else is
// loaded on demand as a chunk next to it.
//
// v1 OUTPUT IS FROZEN. Chunk names are stable (no hash) so a cached boot.js
// (5 min) never points at a chunk that a deploy removed; every file is served
// with the same short revalidating cache. Fixes to v1 must stay compatible
// with pages already published; a breaking change ships as /_oa/react-v2/.
import { boot } from "./boot-core";
import { TAILWIND_THEME } from "./theme";

const run = () =>
  boot({
    loaders: {
      core: () => import("./core"),
      ui: () => import("./ui/index"),
      icons: () => import("./icons"),
      charts: () => import("./charts"),
      transpile: () => import("./transpile"),
      tailwind: async () => {
        const s = document.createElement("style");
        s.setAttribute("type", "text/tailwindcss");
        s.textContent = TAILWIND_THEME;
        document.head.appendChild(s);
        // The compiler writes its output into a <style>: the first such
        // change is its first build.
        const built = new Promise<void>((resolve) => {
          const generated = (n: Node | null): boolean => {
            const el = n instanceof Element ? n : (n?.parentElement ?? null);
            return (
              el?.tagName === "STYLE" &&
              el.getAttribute("type") !== "text/tailwindcss" &&
              !el.hasAttribute("data-oa-runtime")
            );
          };
          const mo = new MutationObserver((ms) => {
            if (
              ms.some(
                (m) =>
                  generated(m.target) ||
                  [...m.addedNodes].some((n) => generated(n)),
              )
            ) {
              mo.disconnect();
              resolve();
            }
          });
          mo.observe(document.head, {
            childList: true,
            characterData: true,
            subtree: true,
          });
        });
        await import("@tailwindcss/browser");
        await built;
      },
    },
  });

if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", () => void run(), {
    once: true,
  });
else void run();

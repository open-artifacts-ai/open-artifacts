// /_oa/react-v1/boot.js: the only file a page references. Everything else is
// loaded on demand as a hashed chunk next to it.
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
        await import("@tailwindcss/browser");
      },
    },
  });

if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", () => void run(), {
    once: true,
  });
else void run();

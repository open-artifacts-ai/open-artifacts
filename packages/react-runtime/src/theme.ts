/**
 * Tailwind v4 theme for the in-browser compiler: maps the shadcn CSS
 * variables (runtime.css) to Tailwind colors and radii, and makes `dark:` follow
 * the `.dark` class that applyTheme toggles on <html>.
 */
const COLORS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "destructive-foreground",
  "border",
  "input",
  "ring",
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
];

export const TAILWIND_THEME = `@custom-variant dark (&:where(.dark, .dark *));
@theme inline {
${COLORS.map((c) => `  --color-${c}: var(--${c});`).join("\n")}
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);
}
@layer base {
  * { border-color: var(--border); outline-color: color-mix(in oklab, var(--ring) 50%, transparent); }
}`;

export type Theme = "light" | "dark";

/** Toggles <html class="dark"> and data-theme. */
export function applyTheme(t: Theme, doc: Document = document): void {
  const el = doc.documentElement;
  el.classList.toggle("dark", t === "dark");
  el.setAttribute("data-theme", t);
}

type Api = { theme?: unknown; onTheme?: (cb: (t: Theme) => void) => unknown };

/**
 * Applies `openArtifacts.theme` now and on every onTheme change; falls back to
 * the system preference when the page has no runtime object. Returns a stop fn.
 */
export function syncTheme(win: Window = window): () => void {
  const api = (win as unknown as { openArtifacts?: Api }).openArtifacts;
  const pick = (t: unknown): Theme | null =>
    t === "dark" || t === "light" ? t : null;
  const system = (): Theme =>
    win.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  applyTheme(pick(api?.theme) ?? system(), win.document);
  const off = api?.onTheme?.((t) => {
    const next = pick(t);
    if (next) applyTheme(next, win.document);
  });
  return () => {
    if (typeof off === "function") off();
  };
}

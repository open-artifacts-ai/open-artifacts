import { syncTheme } from "./theme";

type Mod = Record<string, unknown>;
export type Loaders = {
  core: () => Promise<{
    core: Record<string, Mod>;
    css: string;
    React: typeof import("react");
    ReactDOMClient: typeof import("react-dom/client");
  }>;
  ui: () => Promise<{ ui: Record<string, Mod> }>;
  icons: () => Promise<Mod>;
  charts: () => Promise<Mod>;
  transpile: () => Promise<{ transpile: (s: string) => string }>;
  /** Resolves once Tailwind's compiler is loaded and has done its first build. */
  tailwind: () => Promise<unknown>;
};

/** The longest data-oa-ready waits for Tailwind's first build. */
export const TAILWIND_WAIT_MS = 3000;

export type BootOptions = {
  loaders: Loaders;
  doc?: Document;
  win?: Window;
  /** Override TAILWIND_WAIT_MS (tests). */
  tailwindWaitMs?: number;
};

/**
 * sucrase's `import x from "m"` reads `require("m")` through
 * _interopRequireDefault: without `__esModule` the whole module becomes the
 * default. A module that carries a real `default` (clsx, React, ...) must say
 * so, or `import clsx from "clsx"` is a namespace object, not a function.
 */
export const withInterop = (m: Mod): Mod =>
  "default" in m && !("__esModule" in m) ? { ...m, __esModule: true } : m;

const UI_PREFIX = "@/components/ui/";

export class BootError extends Error {}

/** Every `require("x")` the transpiled source performs. */
export const specifiersOf = (code: string): string[] => [
  ...new Set(
    [...code.matchAll(/\brequire\(\s*(["'])([^"']+)\1\s*\)/g)].map(
      (m) => m[2] as string,
    ),
  ),
];

const KNOWN = [
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "lucide-react",
  "recharts",
  "clsx",
  "tailwind-merge",
  "@/lib/utils",
  "@/components/ui/<name>",
].join(", ");

/**
 * Runs the first `<script type="text/oa-jsx">`: transpiles it, resolves its
 * imports to the bundled modules, mounts the default export, and sets
 * `data-oa-ready` on <html> after the first commit and Tailwind's first build, bounded (or "error" on failure).
 * Resolves once ready; never rejects (failures render an overlay).
 */
export async function boot(opts: BootOptions): Promise<void> {
  const doc = opts.doc ?? document;
  const win = opts.win ?? (doc.defaultView as Window);
  const html = doc.documentElement;
  const stopTheme = syncTheme(win);
  void stopTheme;
  const host = (() => {
    const found = doc.getElementById("root") ?? doc.getElementById("oa-root");
    if (found) return found;
    const d = doc.createElement("div");
    d.id = "root";
    doc.body.appendChild(d);
    return d;
  })();

  const fail = (e: unknown) => {
    const err = e instanceof Error ? e : new Error(String(e));
    host.replaceChildren();
    const box = doc.createElement("pre");
    box.className = "oa-error";
    box.setAttribute("role", "alert");
    box.setAttribute("data-oa-error", "");
    box.textContent = err.message;
    host.appendChild(box);
    html.setAttribute("data-oa-ready", "error");
    console.error(err);
  };

  try {
    const script = doc.querySelector('script[type="text/oa-jsx"]');
    if (!script)
      throw new BootError('No <script type="text/oa-jsx"> found on this page.');
    const [coreMod, tx] = await Promise.all([
      opts.loaders.core(),
      opts.loaders.transpile(),
    ]);
    const style = doc.createElement("style");
    style.setAttribute("data-oa-runtime", "");
    style.textContent = coreMod.css;
    doc.head.appendChild(style);

    const code = (() => {
      try {
        return tx.transpile(script.textContent ?? "");
      } catch (e) {
        throw new BootError(
          `Could not parse the page's JSX/TypeScript: ${(e as Error).message}`,
        );
      }
    })();

    const registry = new Map<string, Mod>(Object.entries(coreMod.core));
    for (const spec of specifiersOf(code)) {
      if (registry.has(spec)) continue;
      if (spec === "lucide-react")
        registry.set(spec, await opts.loaders.icons());
      else if (spec === "recharts")
        registry.set(spec, await opts.loaders.charts());
      else if (spec.startsWith(UI_PREFIX)) {
        const { ui } = await opts.loaders.ui();
        const m = ui[spec.slice(UI_PREFIX.length)];
        if (!m)
          throw new BootError(
            `Unknown component "${spec}". Available: ${Object.keys(ui)
              .map((n) => UI_PREFIX + n)
              .join(", ")}.`,
          );
        registry.set(spec, m);
      } else
        throw new BootError(
          `Cannot import "${spec}": this runtime bundles only ${KNOWN}.`,
        );
    }

    // Tailwind's in-browser compiler picks up classes as they render. Ready
    // waits for its first build (bounded), so a screenshot has styles.
    const tailwind = opts.loaders.tailwind().catch((e) => console.warn(e));

    const module_: { exports: Record<string, unknown> } = { exports: {} };
    const req = (spec: string) => {
      const m = registry.get(spec);
      if (!m) throw new BootError(`Cannot import "${spec}".`);
      return withInterop(m);
    };
    new Function("require", "module", "exports", code)(
      req,
      module_,
      module_.exports,
    );
    const Comp = (module_.exports.default ?? module_.exports.App) as
      | ((p: object) => unknown)
      | undefined;
    if (typeof Comp !== "function" && typeof Comp !== "object")
      throw new BootError(
        "The page's JSX must `export default` a React component.",
      );

    const { React, ReactDOMClient } = coreMod;
    class ErrorBoundary extends React.Component<
      { children?: React.ReactNode; onError?: () => void },
      { error: Error | null }
    > {
      state: { error: Error | null } = { error: null };
      static getDerivedStateFromError(error: Error) {
        return { error };
      }
      componentDidCatch(error: Error) {
        console.error(error);
        html.setAttribute("data-oa-ready", "error");
        this.props.onError?.();
      }
      render() {
        const { error } = this.state;
        return error
          ? React.createElement(
              "pre",
              { className: "oa-error", role: "alert", "data-oa-error": "" },
              error.stack ?? error.message,
            )
          : this.props.children;
      }
    }
    await new Promise<void>((resolve) => {
      const Ready = () => {
        React.useEffect(() => resolve(), []);
        return null;
      };
      ReactDOMClient.createRoot(host).render(
        React.createElement(
          ErrorBoundary,
          { onError: resolve },
          React.createElement(Comp as never),
          React.createElement(Ready),
        ),
      );
    });
    if (html.getAttribute("data-oa-ready") !== "error") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        tailwind,
        new Promise<void>((r) => {
          timer = setTimeout(r, opts.tailwindWaitMs ?? TAILWIND_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (html.getAttribute("data-oa-ready") !== "error")
        html.setAttribute("data-oa-ready", "1");
    }
  } catch (e) {
    fail(e);
  }
}

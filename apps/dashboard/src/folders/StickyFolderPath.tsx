// #4812: the folder path in the sticky top bar. No arrow ever shows without
// its name: when the path does not fit, the parent goes with its arrow, and
// only then is the folder's own name cut.
import { ChevronRight } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

export type PathCrumb = {
  id: string | null;
  name: string;
  href: string;
};

/** "…, parent, folder" when deep; "…, folder" when `tight`. */
function cut(path: PathCrumb[], tight: boolean) {
  const last = path.length - 1;
  const shown = path.map((c, i) => ({ ...c, label: c.name, i }));
  if (tight && path.length > 1)
    return [{ ...shown[0], label: "…" }, shown[last]] as typeof shown;
  if (path.length < 4) return shown;
  return [
    { ...shown[0], label: "…" },
    ...shown.slice(last - 1),
  ] as typeof shown;
}

export function StickyFolderPath({
  path,
  link,
  layoutKey,
}: {
  path: PathCrumb[];
  /** Draws an ancestor; `name` is set when `label` is cut to "…". */
  link: (c: PathCrumb, label: string, name?: string) => ReactNode;
  /** Re-measures truncation when sibling content (such as filter chips) changes. */
  layoutKey?: string | number;
}) {
  const nav = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  // Decided for one width, sibling layout and path; a change tries the parent again.
  const fit = `${width}|${layoutKey ?? ""}|${path.map((c) => c.name).join("/")}`;
  const [tightFor, setTightFor] = useState<string | null>(null);
  const tight = tightFor === fit;

  useLayoutEffect(() => {
    const el = nav.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // Observe the containing bar slot so toggling `tight` never changes the
    // observed width and causes oscillation when inline chips share the row.
    const host = el.parentElement ?? el;
    const ro = new ResizeObserver(() => setWidth(host.clientWidth));
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    const current = nav.current?.querySelector<HTMLElement>("[aria-current]");
    const next = nav.current?.nextElementSibling as HTMLElement | null;
    const chipsClipped = Boolean(
      next?.classList.contains("oa-sticky-chips") &&
        next.scrollWidth > next.clientWidth,
    );
    if (
      !tight &&
      ((current && current.scrollWidth > current.clientWidth) || chipsClipped)
    )
      setTightFor(fit);
  }, [tight, fit]);

  const shown = cut(path, tight);
  return (
    <nav ref={nav} aria-label="Folder path" className="oa-sticky-path">
      {shown.map((c, n) => (
        <span key={c.id ?? "root"}>
          {n > 0 && (
            <ChevronRight className="size-3.5 flex-none" aria-hidden="true" />
          )}
          {n === shown.length - 1 ? (
            <span
              aria-current="page"
              className="font-medium text-foreground"
              title={c.name}
            >
              {c.name}
            </span>
          ) : (
            link(c, c.label, c.label === c.name ? undefined : c.name)
          )}
        </span>
      ))}
    </nav>
  );
}

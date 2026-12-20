import {
  type DesignOrdinaryLayer,
  type DesignSource,
  designElementStyles,
  type projectDesignComponents,
  resolveDesignAppearance,
} from "@oa/shared";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@oa/ui/shadcn";
import { ChevronDown, Play } from "lucide-react";
import {
  type ComponentProps,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Artboard, ArtboardRect } from "./designGeometry";

export const designIcon = {
  className: "size-[22px]!",
  strokeWidth: 1.75,
  "aria-hidden": true,
} as const;

export const DESIGN_ZOOM_MIN = 0.08;
export const DESIGN_ZOOM_MAX = 2;

export function useDesignViewport() {
  const query = "(max-width: 767px)";
  const [compact, setCompact] = useState(
    () => window.matchMedia(query).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setCompact(media.matches);
    media.addEventListener("change", update);
    update();
    return () => media.removeEventListener("change", update);
  }, []);
  return compact;
}

export function DesignToolHint({
  children,
  visible = false,
}: {
  children: string;
  visible?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute bottom-full left-1/2 z-40 mb-2 -translate-x-1/2 whitespace-nowrap rounded bg-[var(--oa-text)] px-2 py-1 text-xs text-[var(--oa-surface)] ${visible ? "" : "invisible group-hover/tool:visible group-focus-visible/tool:visible"}`}
    >
      {children}
    </span>
  );
}

export function DesignReviewButton({
  label,
  hint = label,
  children,
  onClick,
  ...props
}: ComponentProps<typeof Button> & { label: string; hint?: string }) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const held = useRef(false);
  const [visible, setVisible] = useState(false);
  const clearTimer = () => clearTimeout(timer.current);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <Button
      {...props}
      size="icon"
      variant="ghost"
      aria-label={label}
      className="group/tool relative size-11"
      onPointerDown={(event) => {
        clearTimer();
        held.current = false;
        setVisible(false);
        if (event.pointerType === "touch")
          timer.current = setTimeout(() => {
            held.current = true;
            setVisible(true);
          }, 450);
      }}
      onPointerUp={clearTimer}
      onPointerCancel={clearTimer}
      onPointerLeave={clearTimer}
      onContextMenu={(event) => event.preventDefault()}
      onBlur={() => setVisible(false)}
      onClick={(event) => {
        if (event.detail && held.current) {
          held.current = false;
          return;
        }
        setVisible(false);
        onClick?.(event);
      }}
    >
      {children}
      <DesignToolHint visible={visible}>{hint}</DesignToolHint>
    </Button>
  );
}

export function DesignZoom({
  scale,
  zoom,
  fit,
  variant,
}: {
  scale: number;
  zoom: (factor: number) => void;
  fit: () => void;
  variant?: "pill";
}) {
  const percent = Math.max(1, Math.round(scale * 100));
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  const shortcuts: Record<string, string> = {
    "Zoom in": `${modifier} +`,
    "Zoom out": `${modifier} −`,
    "Fit all Artboards": "Shift 1",
    "Zoom to 100%": `${modifier} 0`,
  };
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [invalid, setInvalid] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const apply = (action: () => void) => {
    action();
    restoreFocus.current = true;
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setInput(String(percent));
          setInvalid(false);
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        {variant === "pill" ? (
          <button
            ref={trigger}
            type="button"
            aria-label={`Canvas zoom ${percent}%`}
            data-design-zoom
            className="oa-fb-btn tabular-nums"
          >
            {percent}% <ChevronDown aria-hidden="true" />
          </button>
        ) : (
          <Button
            ref={trigger}
            variant="outline"
            aria-label={`Canvas zoom ${percent}%`}
            className="min-w-24 justify-between bg-card tabular-nums"
          >
            {percent}% <ChevronDown />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent
        onEscapeKeyDown={(event) => {
          if (event.isComposing) {
            event.preventDefault();
            return;
          }
          restoreFocus.current = true;
        }}
        onCloseAutoFocus={(event) => {
          if (!restoreFocus.current) return;
          restoreFocus.current = false;
          event.preventDefault();
          trigger.current?.focus();
        }}
        align="end"
        className="w-60 max-w-[calc(100vw-1rem)] p-2 data-[state=open]:animate-none! data-[state=closed]:animate-none!"
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const value = Number(input.trim().replace(/%$/, ""));
            if (
              !/^\d+(\.\d+)?\s*%?$/.test(input.trim()) ||
              value < DESIGN_ZOOM_MIN * 100 ||
              value > DESIGN_ZOOM_MAX * 100
            ) {
              setInvalid(true);
              return;
            }
            apply(() => zoom(value / 100 / scale));
          }}
        >
          <input
            aria-label="Zoom percentage"
            aria-invalid={invalid}
            inputMode="decimal"
            value={input}
            className="mb-2 w-full rounded border border-[var(--oa-border-strong)] bg-[var(--oa-surface)] px-2 py-1.5 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-focus)]"
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              setInput(event.target.value);
              setInvalid(false);
            }}
          />
          {invalid && (
            <p role="alert" className="px-2 text-xs text-destructive">
              Enter a percentage from 8 to 200.
            </p>
          )}
        </form>
        <div className="grid border-t border-border pt-1">
          {(
            [
              ["Zoom in", () => zoom(1.25)],
              ["Zoom out", () => zoom(1 / 1.25)],
              ["Fit all Artboards", fit],
              ...[50, 100, 200].map(
                (value) =>
                  [
                    `Zoom to ${value}%`,
                    () => zoom(value / 100 / scale),
                  ] as const,
              ),
            ] as const
          ).map(([name, action]) => (
            <Button
              type="button"
              key={name}
              variant="ghost"
              className="h-7 justify-between text-[length:var(--oa-text-sm)] [@media(max-width:600px)]:min-h-11 [@media(pointer:coarse)]:min-h-11"
              onClick={() => apply(action)}
            >
              {name}
              {shortcuts[name] && (
                <span
                  aria-hidden="true"
                  className="text-xs text-muted-foreground"
                >
                  {shortcuts[name]}
                </span>
              )}
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function DesignArtboardPreview({
  title,
  url,
  sandbox,
}: {
  title: string;
  url: string;
  sandbox: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          className="group/tool relative size-10"
          aria-label="Preview Artboard"
          title="Preview Artboard HTML"
        >
          <Play {...designIcon} />
          <DesignToolHint>Preview Artboard HTML</DesignToolHint>
        </Button>
      </DialogTrigger>
      <DialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          heading.current?.focus();
        }}
        className="inset-0 m-auto flex h-[85dvh] max-w-[calc(100vw-2rem)] translate-x-0 translate-y-0 flex-col gap-3 data-[state=open]:animate-none sm:max-w-5xl"
      >
        <DialogTitle ref={heading} tabIndex={-1}>
          {title}
        </DialogTitle>
        <DialogDescription className="sr-only">
          Rendered Artboard HTML.
        </DialogDescription>
        <iframe
          className="min-h-0 w-full flex-1 rounded-md border bg-background"
          title={`Preview of ${title}`}
          sandbox={sandbox}
          src={url}
        />
      </DialogContent>
    </Dialog>
  );
}

export function DesignInspect({
  board,
  rect,
  layer,
  count,
  native,
  projection,
  canvas,
}: {
  board: Artboard;
  rect: ArtboardRect;
  layer?: DesignOrdinaryLayer;
  projection?: ReturnType<typeof projectDesignComponents>;
  count: number;
  native: NonNullable<DesignSource["native"]>;
  canvas: RefObject<HTMLElement | null>;
}) {
  const [copied, setCopied] = useState("");
  const [measured, setMeasured] = useState<{
    id: string;
    width: number;
    height: number;
  }>();
  const layerId = layer?.id;
  const boardId = board.id;
  useLayoutEffect(() => {
    if (!layerId) return;
    const control = canvas.current?.querySelector<HTMLElement>(
      `#board-${CSS.escape(boardId)} [data-design-element="${CSS.escape(layerId)}"]`,
    );
    if (!control) {
      setMeasured(undefined);
      return;
    }
    const measure = () => {
      setMeasured(
        control.isConnected
          ? {
              id: layerId,
              width: control.offsetWidth,
              height: control.offsetHeight,
            }
          : undefined,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(control);
    return () => observer.disconnect();
  }, [boardId, canvas, layerId]);
  if (count > 1)
    return (
      <p className="p-4 text-sm text-muted-foreground">
        Inspect shows one item at a time. Select one of the {count} layers to
        view its dimensions and styles.
      </p>
    );
  const appearance = (id: string) =>
    projection?.layer(id)?.appearance ??
    resolveDesignAppearance(
      native.appearance?.[id]?.value,
      native.styles?.value,
    );
  const lineage = layer && projection?.layer(layer.id)?.lineage;
  const styles = layer
    ? designElementStyles(
        layer.kind,
        appearance(layer.id),
        layer.parentId
          ? (appearance(layer.parentId)?.direction ?? "column")
          : undefined,
        layer.placement,
      )
    : {
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        backgroundColor: board.background ?? "#ffffff",
      };
  const css = Object.entries(styles)
    .map(
      ([key, value]) =>
        `${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}: ${value};`,
    )
    .join("\n");
  return (
    <div className="divide-y divide-border text-sm">
      {lineage && (
        <dl className="space-y-1 p-4">
          <dt className="font-medium">Linked component</dt>
          <dd>
            {native.components?.value?.definitions[lineage.definitionId]?.name}
          </dd>
          <dt>Realized layer ID</dt>
          <dd className="break-all font-mono text-xs">{layer?.id}</dd>
          <dt>Main node ID</dt>
          <dd className="break-all font-mono text-xs">
            {lineage.definitionNodeId}
          </dd>
        </dl>
      )}
      <div className="p-4">
        <p className="text-xs uppercase text-muted-foreground">
          {layer?.kind ?? "Artboard"}
        </p>
        <h3 className="mt-1 font-semibold">
          {layer ? native.elements[layer.id]?.value : board.name}
        </h3>
      </div>
      {layer && (
        <section className="space-y-2 p-4">
          <h4 className="font-semibold">Position</h4>
          <p>{layer.placement ? "Free" : "Flow"}</p>
          {layer.placement && (
            <p>
              X {layer.placement.x}px · Y {layer.placement.y}px
            </p>
          )}
        </section>
      )}
      <section className="space-y-2 p-4">
        <h4 className="font-semibold">Dimensions</h4>
        {!layer && (
          <p>
            Position {rect.x} × {rect.y}
          </p>
        )}
        <p>
          Size{" "}
          {layerId && measured?.id === layerId
            ? `${measured.width}px × ${measured.height}px`
            : `${styles.width ?? "Auto"} × ${styles.height ?? "Auto"}`}
        </p>
      </section>
      <section className="space-y-2 p-4">
        <h4 className="font-semibold">Styles</h4>
        <dl className="grid grid-cols-2 gap-2 text-xs">
          {Object.entries(styles)
            .filter(([key]) => key !== "width" && key !== "height")
            .map(([key, value]) => (
              <div key={key} className="contents">
                <dt className="text-muted-foreground">
                  {key.replace(
                    /[A-Z]/g,
                    (letter) => ` ${letter.toLowerCase()}`,
                  )}
                </dt>
                <dd>{value}</dd>
              </div>
            ))}
        </dl>
      </section>
      <section className="space-y-2 p-4">
        <div className="flex items-center justify-between">
          <h4 className="font-semibold">Layer CSS</h4>
          <Button
            size="sm"
            variant="outline"
            disabled={!css}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(css);
                setCopied("CSS copied");
              } catch {
                setCopied("Select the CSS to copy it");
              }
            }}
          >
            Copy CSS
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Declarations for the selected item.
        </p>
        <pre className="overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 text-xs">
          {css || "Uses the default styles for this layer."}
        </pre>
        <p role="status" className="text-xs text-muted-foreground">
          {copied}
        </p>
      </section>
    </div>
  );
}

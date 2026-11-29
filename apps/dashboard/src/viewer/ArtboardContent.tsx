import { type DesignSource, designElementStyles, designMark } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import {
  type MouseEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Artboard } from "./designGeometry";

export function ArtboardContent({
  outline,
  artboard,
  height,
  elements,
  appearance,
  imageBase,
  version,
  selectedElement,
  onClippedSelection,
  onSelect,
  onOpenArtboard,
  onReplaceImage,
}: {
  outline?: number;
  artboard: Artboard;
  height: number;
  elements: NonNullable<DesignSource["native"]>["elements"];
  appearance?: NonNullable<DesignSource["native"]>["appearance"];
  imageBase?: string;
  version: number;
  selectedElement?: string;
  onClippedSelection?: (element: string | undefined) => void;
  onSelect: (id: string) => void;
  onOpenArtboard: (id: string) => void;
  onReplaceImage?: (id: string) => void;
}) {
  const [failedImages, setFailedImages] = useState<Record<string, string>>({});
  const frame = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: these props can add, remove or move the rendered controls.
  useLayoutEffect(() => {
    const root = frame.current;
    if (!root) return;
    const controls = root.querySelectorAll("button");
    const update = () => {
      const bounds = root.getBoundingClientRect();
      let clippedSelection: string | undefined;
      for (const control of controls) {
        const rect = control.getBoundingClientRect();
        const clipped =
          rect.bottom <= bounds.top ||
          rect.top >= bounds.bottom ||
          rect.right <= bounds.left ||
          rect.left >= bounds.right;
        if (clipped) {
          control.tabIndex = -1;
          if (control === document.activeElement)
            root.parentElement
              ?.querySelector<HTMLElement>("[data-artboard-select]")
              ?.focus({ preventScroll: true });
        } else {
          control.removeAttribute("tabindex");
        }
        if (clipped && control.dataset.designElement === selectedElement)
          clippedSelection = selectedElement;
      }
      onClippedSelection?.(clippedSelection);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    for (const control of controls) observer.observe(control);
    return () => observer.disconnect();
  }, [
    artboard,
    elements,
    appearance,
    failedImages,
    selectedElement,
    onClippedSelection,
  ]);
  const renderChildren = (parentId?: string): ReactNode =>
    artboard.elements
      .filter((item) => item.parentId === parentId)
      .map((item) => {
        const selected = selectedElement === item.id;
        const label = elements[item.id]?.value ?? item.kind;
        const look = appearance?.[item.id]?.value;
        const image = look?.image;
        const imageSrc = image?.startsWith("design/assets/")
          ? imageBase && new URL(image, imageBase).href
          : (image ??
            `data:image/svg+xml,${encodeURIComponent(designMark(look?.asset ?? "sun"))}`);
        const style = designElementStyles(item.kind, look);
        const failed = !!imageSrc && failedImages[item.id] === imageSrc;
        const select = (event: MouseEvent) => {
          event.stopPropagation();
          onSelect(item.id);
        };
        const controlClass =
          "max-w-full cursor-pointer break-words text-left outline-offset-4 outline-blue-600 hover:outline focus-visible:outline aria-pressed:outline aria-pressed:outline-2";
        if (item.kind === "container") {
          return (
            <div
              key={item.id}
              style={style}
              className={`relative min-h-7 max-w-full flex-wrap rounded-sm ${selected ? "outline outline-2 outline-blue-600" : ""}`}
            >
              <button
                type="button"
                data-design-element={item.id}
                aria-label={label}
                aria-pressed={selected}
                className="absolute inset-0 cursor-pointer rounded-[inherit] hover:outline hover:outline-blue-600 focus-visible:outline focus-visible:outline-blue-600"
                onClick={select}
              />
              {renderChildren(item.id)}
            </div>
          );
        }
        const control = (
          <button
            type="button"
            data-design-element={item.id}
            aria-label={failed ? `${label}: image unavailable` : label}
            aria-pressed={selected}
            style={style}
            className={`relative ${controlClass} ${item.kind === "input" ? "min-h-9 rounded-md border border-slate-300 bg-white px-3 text-slate-600" : item.kind === "button" ? "rounded-[var(--oa-board-corner)] bg-zinc-900 px-4 py-2 text-white" : "rounded-sm border-0 bg-transparent p-0"}`}
            onClick={select}
          >
            {item.kind === "image" ? (
              failed ? (
                <span
                  role="status"
                  className="block rounded border border-red-300 bg-red-50 p-1 text-xs text-red-900"
                >
                  Image unavailable on {artboard.name}, layer {label}, version{" "}
                  {version}.
                </span>
              ) : (
                <img
                  className="block size-full object-contain"
                  src={imageSrc}
                  alt=""
                  draggable={false}
                  onError={() => {
                    if (imageSrc)
                      setFailedImages((previous) => ({
                        ...previous,
                        [item.id]: imageSrc,
                      }));
                  }}
                />
              )
            ) : item.kind !== "rectangle" && item.kind !== "ellipse" ? (
              label
            ) : null}
          </button>
        );
        const target = item.targetBoardId;
        return (
          <div key={item.id} className="max-w-full min-w-0">
            {item.kind === "heading" ? (
              <h3 className="text-2xl font-semibold leading-tight @min-[480px]:text-4xl">
                {control}
              </h3>
            ) : (
              control
            )}
            {failed && onReplaceImage && (
              <Button
                size="sm"
                variant="outline"
                className="relative"
                onClick={() => onReplaceImage(item.id)}
              >
                Replace image
              </Button>
            )}
            {selected && target && (
              <Button
                size="sm"
                variant="outline"
                className="ml-2"
                onClick={() => onOpenArtboard(target)}
              >
                Open linked artboard
              </Button>
            )}
          </div>
        );
      });
  return (
    <div
      ref={frame}
      data-artboard-content
      className={`@container overflow-clip rounded-md border bg-white px-5 text-zinc-900 ${artboard.mode ? "py-5" : "py-7"} ${outline ? "border-primary outline outline-primary" : "border-border"}`}
      style={{ height, outlineWidth: outline }}
    >
      <div
        className={`grid min-h-full justify-items-start gap-[var(--oa-board-gap)] ${artboard.mode ? "content-start" : "content-center-safe"}`}
      >
        {renderChildren()}
      </div>
    </div>
  );
}

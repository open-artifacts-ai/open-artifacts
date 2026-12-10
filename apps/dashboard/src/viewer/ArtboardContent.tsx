import {
  type DesignSource,
  designElementStyles,
  designMark,
  type projectDesignComponents,
  R,
  resolveDesignAppearance,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import {
  type MouseEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { type Artboard, focusLayerRow } from "./designGeometry";

export function ArtboardContent({
  outline,
  artboard,
  height,
  elements,
  projection,
  appearance,
  styles,
  artifactId,
  imageVersion,
  imageBase,
  imagePreviews,
  version,
  selectedElement,
  selectedIds,
  onClippedSelection,
  onSelect,
  onOpenArtboard,
  onReplaceImage,
  onLayerPointerDown,
  onEditLabel,
  labelPreview,
  onLayerKeyDown,
}: {
  outline?: number;
  artboard: Artboard;
  height: number;
  elements: NonNullable<DesignSource["native"]>["elements"];
  projection?: ReturnType<typeof projectDesignComponents>;
  appearance?: NonNullable<DesignSource["native"]>["appearance"];
  styles?: NonNullable<DesignSource["native"]>["styles"];
  artifactId?: string;
  imageVersion?: number;
  imageBase?: string;
  imagePreviews?: Readonly<Record<string, string>>;
  version: number;
  selectedElement?: string;
  onClippedSelection?: (element: string | undefined) => void;
  selectedIds?: readonly string[];
  onSelect: (id: string, extend: boolean, keyboard: boolean) => void;
  onOpenArtboard?: (id: string) => void;
  onReplaceImage?: (id: string) => void;
  labelPreview?: { id: string; text: string };
  onEditLabel?: (id: string) => void;
  onLayerPointerDown?: (
    event: React.PointerEvent<HTMLButtonElement>,
    id: string,
  ) => void;
  onLayerKeyDown?: (
    event: React.KeyboardEvent<HTMLButtonElement>,
    id: string,
  ) => void;
}) {
  const hybrid = artboard.elements.some(({ placement }) => placement);
  const surface = artboard.background !== undefined;
  const [failedImages, setFailedImages] = useState<Record<string, string>>({});
  const frame = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: these props can add, remove or move the rendered controls.
  useLayoutEffect(() => {
    const root = frame.current;
    if (!root) return;
    const controls = root.querySelectorAll<HTMLButtonElement>(
      "[data-design-select]",
    );
    const update = () => {
      const rect = root.getBoundingClientRect();
      if (!root.offsetWidth) return;
      const scale = rect.width / root.offsetWidth;
      const left = rect.left + root.clientLeft * scale;
      const top = rect.top + root.clientTop * scale;
      const bounds = {
        left,
        top,
        right: left + root.clientWidth * scale,
        bottom: top + root.clientHeight * scale,
      };
      let clippedSelection: string | undefined;
      for (const control of controls) {
        const shell = control.closest("[data-design-element]") ?? control;
        const rect = shell.getBoundingClientRect();
        const clipped =
          rect.bottom <= bounds.top ||
          rect.top >= bounds.bottom ||
          rect.right <= bounds.left ||
          rect.left >= bounds.right;
        if (clipped) {
          control.tabIndex = -1;
          if (control === document.activeElement) {
            const moved =
              shell.hasAttribute("data-design-free") &&
              focusLayerRow(
                root.closest("[data-design-workspace]") ?? document,
                control.dataset.designSelect ?? "",
              );
            if (!moved)
              root.parentElement
                ?.querySelector<HTMLElement>("[data-artboard-select]")
                ?.focus({ preventScroll: true });
          }
        } else {
          control.removeAttribute("tabindex");
        }
        if (clipped && control.dataset.designSelect === selectedElement)
          clippedSelection = selectedElement;
      }
      onClippedSelection?.(clippedSelection);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    for (const shell of root.querySelectorAll("[data-design-element]"))
      observer.observe(shell);
    root.addEventListener("load", update, true);
    document.fonts.addEventListener("loadingdone", update);
    return () => {
      observer.disconnect();
      root.removeEventListener("load", update, true);
      document.fonts.removeEventListener("loadingdone", update);
    };
  }, [
    artboard,
    elements,
    appearance,
    styles,
    failedImages,
    selectedElement,
    onClippedSelection,
  ]);
  const renderChildren = (
    parentId?: string,
    parentDirection?: "row" | "column",
  ): ReactNode =>
    artboard.elements
      .filter((item) => item.parentId === parentId)
      .map((item) => {
        if (item.kind === "instance") return null;
        const selected =
          selectedIds?.includes(item.id) ?? selectedElement === item.id;
        const linked = projection?.layer(item.id);
        const label =
          labelPreview?.id === item.id
            ? labelPreview.text
            : (linked?.label ?? elements[item.id]?.value ?? item.kind);
        const look =
          linked?.lineage && appearance?.[item.id]?.value == null
            ? linked.appearance
            : resolveDesignAppearance(
                appearance?.[item.id]?.value,
                styles?.value,
              );
        const image = look?.image;
        const imageSrc = image?.startsWith("design/assets/")
          ? (imagePreviews?.[image] ??
            (artifactId
              ? R.versionFile(artifactId, imageVersion ?? version, image)
              : imageBase && new URL(image, imageBase).href))
          : (image ??
            `data:image/svg+xml,${encodeURIComponent(designMark(look?.asset ?? "sun"))}`);
        const style = designElementStyles(
          item.kind,
          look,
          parentDirection,
          item.placement,
        );
        const failed = !!imageSrc && failedImages[item.id] === imageSrc;
        const select = (event: MouseEvent) => {
          event.stopPropagation();
          onSelect(item.id, event.shiftKey, event.detail === 0);
        };
        const controlClass = `max-w-full cursor-pointer break-words text-left outline-offset-4 outline-blue-600 hover:outline focus-visible:outline ${hybrid ? "" : "aria-pressed:outline aria-pressed:outline-2"}`;
        const imageContent =
          item.kind === "image" &&
          (failed ? (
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
          ));
        if (surface || item.placement) {
          const Layer =
            item.kind === "heading" ? "h3" : item.kind === "text" ? "p" : "div";
          return (
            <Layer
              key={item.id}
              data-design-element={item.id}
              data-design-free={item.placement ? "" : undefined}
              data-container={item.kind === "container" ? "" : undefined}
              data-design-kind={item.kind}
              data-surface-layer={surface ? item.kind : undefined}
              className={
                !surface
                  ? `relative min-w-0 max-w-full break-words ${item.kind === "container" ? "min-h-7 flex-wrap rounded-sm" : item.kind === "heading" ? "text-2xl font-semibold leading-tight @min-[480px]:text-4xl" : item.kind === "button" ? "rounded-[var(--oa-board-corner)] bg-zinc-900 px-4 py-2 text-white" : ""}`
                  : undefined
              }
              style={style}
            >
              <button
                type="button"
                data-design-select={item.id}
                data-design-primary={
                  selectedElement === item.id ? "" : undefined
                }
                aria-label={failed ? `${label}: image unavailable` : label}
                aria-pressed={selected}
                className={`absolute inset-0 cursor-pointer rounded-[inherit] ${controlClass}`}
                onClick={select}
                onDoubleClick={() => onEditLabel?.(item.id)}
                onPointerDown={(event) => onLayerPointerDown?.(event, item.id)}
                onKeyDown={(event) => {
                  if (
                    event.key === "F2" &&
                    onEditLabel &&
                    !event.nativeEvent.isComposing &&
                    event.keyCode !== 229
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    onEditLabel(item.id);
                  } else onLayerKeyDown?.(event, item.id);
                }}
              />
              {item.kind === "container" ? (
                renderChildren(item.id, look?.direction ?? "column")
              ) : item.kind === "image" ? (
                imageContent
              ) : item.kind === "input" ? (
                <input
                  aria-hidden="true"
                  tabIndex={-1}
                  placeholder={label}
                  className="pointer-events-none block w-full border-0 bg-transparent p-0 text-inherit"
                />
              ) : item.kind === "rectangle" ||
                item.kind === "ellipse" ? null : (
                <span aria-hidden="true">{label}</span>
              )}
              {failed && !linked?.lineage && onReplaceImage && (
                <Button
                  size="sm"
                  variant="outline"
                  className="absolute top-0 right-0 z-10"
                  onClick={() => onReplaceImage(item.id)}
                >
                  Replace image
                </Button>
              )}
              {selected && item.targetBoardId && onOpenArtboard && (
                <Button
                  size="sm"
                  variant="outline"
                  className="absolute top-0 left-full z-10"
                  onClick={() =>
                    item.targetBoardId && onOpenArtboard(item.targetBoardId)
                  }
                >
                  Open linked artboard
                </Button>
              )}
            </Layer>
          );
        }
        if (item.kind === "container") {
          return (
            <div
              key={item.id}
              style={style}
              data-design-element={item.id}
              data-container=""
              className={`relative min-h-7 max-w-full flex-wrap rounded-sm ${selected ? "outline outline-2 outline-blue-600" : ""}`}
            >
              <button
                type="button"
                data-design-select={item.id}
                data-design-primary={
                  selectedElement === item.id ? "" : undefined
                }
                aria-label={label}
                aria-pressed={selected}
                className="absolute inset-0 cursor-pointer rounded-[inherit] hover:outline hover:outline-blue-600 focus-visible:outline focus-visible:outline-blue-600"
                onClick={select}
                onDoubleClick={() => onEditLabel?.(item.id)}
                onPointerDown={(event) => onLayerPointerDown?.(event, item.id)}
                onKeyDown={(event) => {
                  if (
                    event.key === "F2" &&
                    onEditLabel &&
                    !event.nativeEvent.isComposing &&
                    event.keyCode !== 229
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    onEditLabel(item.id);
                  } else onLayerKeyDown?.(event, item.id);
                }}
              />
              {renderChildren(item.id, look?.direction ?? "column")}
            </div>
          );
        }
        const responsive =
          look?.widthMode !== undefined || look?.heightMode !== undefined;
        const {
          width,
          height,
          flexGrow,
          flexShrink,
          flexBasis,
          minWidth,
          minHeight,
          ...decoration
        } = style;
        const control = (
          <button
            type="button"
            data-design-select={item.id}
            data-design-primary={selectedElement === item.id ? "" : undefined}
            aria-label={failed ? `${label}: image unavailable` : label}
            aria-pressed={selected}
            style={
              responsive
                ? {
                    ...decoration,
                    ...(width !== undefined && { width: "100%" }),
                    ...(height !== undefined && { height: "100%" }),
                  }
                : style
            }
            className={`relative ${controlClass} ${item.kind === "input" ? "min-h-9 rounded-md border border-slate-300 bg-white px-3 text-slate-600" : item.kind === "button" ? "rounded-[var(--oa-board-corner)] bg-zinc-900 px-4 py-2 text-white" : "rounded-sm border-0 bg-transparent p-0"}`}
            onClick={select}
            onDoubleClick={() => onEditLabel?.(item.id)}
            onPointerDown={(event) => onLayerPointerDown?.(event, item.id)}
            onKeyDown={(event) => {
              if (
                event.key === "F2" &&
                onEditLabel &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault();
                event.stopPropagation();
                onEditLabel(item.id);
              } else onLayerKeyDown?.(event, item.id);
            }}
          >
            {item.kind === "image"
              ? imageContent
              : item.kind !== "rectangle" && item.kind !== "ellipse"
                ? label
                : null}
          </button>
        );
        const target = item.targetBoardId;
        return (
          <div
            key={item.id}
            data-design-element={item.id}
            className="max-w-full min-w-0"
            style={
              responsive
                ? {
                    width,
                    height,
                    flexGrow,
                    flexShrink,
                    flexBasis,
                    minWidth,
                    minHeight,
                  }
                : undefined
            }
          >
            {item.kind === "heading" ? (
              <h3 className="text-2xl font-semibold leading-tight @min-[480px]:text-4xl">
                {control}
              </h3>
            ) : (
              control
            )}
            {failed && !linked?.lineage && onReplaceImage && (
              <Button
                size="sm"
                variant="outline"
                className="relative"
                onClick={() => onReplaceImage(item.id)}
              >
                Replace image
              </Button>
            )}
            {selected && target && onOpenArtboard && (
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
  if (surface)
    return (
      <div
        ref={frame}
        data-artboard-content
        data-design-surface={
          artboard.background === "transparent" ? "transparent" : ""
        }
        data-design-hybrid={hybrid ? "" : undefined}
        className="overflow-clip"
        style={{
          backgroundColor: artboard.background,
          height,
          outline: outline ? `${outline}px solid var(--oa-accent)` : undefined,
        }}
      >
        {renderChildren()}
      </div>
    );
  return (
    <div
      ref={frame}
      data-artboard-content
      data-design-hybrid={hybrid ? "" : undefined}
      className={`@container overflow-clip rounded-md border border-border bg-white px-5 text-zinc-900 ${artboard.mode ? "py-5" : "py-7"}`}
      style={{
        height,
        outline: outline ? `${outline}px solid var(--oa-accent)` : undefined,
      }}
    >
      <div
        className={`grid min-h-full justify-items-start gap-[var(--oa-board-gap)] ${artboard.mode ? "content-start" : "content-center-safe"}`}
      >
        {renderChildren()}
      </div>
    </div>
  );
}

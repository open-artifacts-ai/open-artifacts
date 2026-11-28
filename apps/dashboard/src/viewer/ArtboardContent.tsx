import type { DesignSource } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import type { Artboard } from "./designGeometry";

export function ArtboardContent({
  outline,
  artboard,
  height,
  elements,
  selectedElement,
  onSelect,
  onOpenArtboard,
}: {
  outline?: number;
  artboard: Artboard;
  height: number;
  elements: NonNullable<DesignSource["native"]>["elements"];
  selectedElement?: string;
  onSelect: (id: string) => void;
  onOpenArtboard: (id: string) => void;
}) {
  return (
    <div
      data-artboard-content
      className={`@container overflow-auto rounded-md border bg-white px-5 py-7 text-zinc-900 ${outline ? "border-primary outline outline-primary" : "border-border"}`}
      style={{ height, outlineWidth: outline }}
    >
      <div className="grid min-h-full content-center-safe justify-items-start gap-[var(--oa-board-gap)]">
        {artboard.elements.map((item) => {
          const selected = selectedElement === item.id;
          const target = item.targetBoardId;
          const control = (
            <button
              type="button"
              data-design-element={item.id}
              aria-pressed={selected}
              className={`max-w-full cursor-pointer break-words text-left outline-offset-4 outline-blue-600 hover:outline focus-visible:outline aria-pressed:outline aria-pressed:outline-2 ${item.kind === "button" ? "rounded-[var(--oa-board-corner)] bg-zinc-900 px-4 py-2 text-white" : "rounded-sm border-0 bg-transparent p-0"}`}
              onClick={() => onSelect(item.id)}
            >
              {elements[item.id]?.value}
            </button>
          );
          return (
            <div key={item.id} className="max-w-full min-w-0">
              {item.kind === "heading" ? (
                <h3 className="text-2xl font-semibold leading-tight @min-[480px]:text-4xl">
                  {control}
                </h3>
              ) : (
                control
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
        })}
      </div>
    </div>
  );
}

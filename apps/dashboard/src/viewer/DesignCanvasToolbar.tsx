import { Button, Popover, PopoverContent, PopoverTrigger } from "@oa/ui/shadcn";
import {
  ChevronDown,
  Hand,
  Maximize,
  Minus,
  MousePointer2,
  Plus,
} from "lucide-react";
import { useState } from "react";
import type { Artboard } from "./designGeometry";

export function DesignCanvasToolbar({
  artboards,
  selectedArtboard,
  onFocusArtboard,
  addArtboard,
  addDisabled,
  hand,
  setHand,
  scale,
  zoom,
  onFit,
  saving,
}: {
  artboards: Artboard[];
  selectedArtboard?: string;
  onFocusArtboard: (id: string) => void;
  addArtboard?: (device: Artboard["device"]) => Promise<void>;
  addDisabled: boolean;
  hand: boolean;
  setHand: (value: boolean) => void;
  scale: number;
  zoom: (factor: number) => void;
  onFit: () => void;
  saving: boolean;
}) {
  const [listOpen, setListOpen] = useState(false);
  return (
    <fieldset
      className="mt-1 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0"
      aria-label="Canvas controls"
    >
      {addArtboard && (
        <select
          className="h-9 max-w-full rounded-md border border-input bg-background px-2 text-sm"
          aria-label="Add Artboard"
          value=""
          disabled={addDisabled}
          onChange={(event) => {
            const device = event.currentTarget.value;
            if (device === "desktop" || device === "mobile")
              void addArtboard(device);
          }}
        >
          <option value="" disabled>
            Add Artboard
          </option>
          <option value="desktop">Desktop Artboard</option>
          <option value="mobile">Mobile Artboard</option>
        </select>
      )}
      {artboards.length > 0 && (
        <Popover open={listOpen} onOpenChange={setListOpen}>
          <PopoverTrigger asChild>
            <Button variant="outline">
              Artboards
              <ChevronDown />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-64 max-w-[calc(100vw-2rem)] p-1"
          >
            <ul
              aria-label="Artboards"
              className="m-0 max-h-64 list-none overflow-auto p-0"
            >
              {artboards.map(({ id, name, device }) => (
                <li key={id}>
                  <Button
                    size="sm"
                    variant={id === selectedArtboard ? "secondary" : "ghost"}
                    className="w-full justify-between"
                    aria-pressed={id === selectedArtboard}
                    onClick={() => {
                      setHand(false);
                      onFocusArtboard(id);
                      setListOpen(false);
                    }}
                  >
                    <span className="truncate">{name}</span>
                    <span className="capitalize text-muted-foreground">
                      {device}
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
      <Button
        size="icon"
        variant={hand ? "ghost" : "secondary"}
        aria-label="Select"
        title="Select"
        aria-pressed={!hand}
        onClick={() => setHand(false)}
      >
        <MousePointer2 />
      </Button>
      <Button
        size="icon"
        variant={hand ? "secondary" : "ghost"}
        aria-label="Pan Canvas"
        aria-pressed={hand}
        title="Pan Canvas"
        onClick={() => setHand(true)}
      >
        <Hand />
      </Button>
      <Button
        size="icon"
        variant="ghost"
        aria-label="Zoom out"
        onClick={() => zoom(1 / 1.25)}
      >
        <Minus />
      </Button>
      <output className="min-w-10 text-center text-xs tabular-nums">
        {Math.max(1, Math.round(scale * 100))}%
      </output>
      <Button
        size="icon"
        variant="ghost"
        aria-label="Zoom in"
        onClick={() => zoom(1.25)}
      >
        <Plus />
      </Button>
      <Button
        size="icon"
        variant="ghost"
        aria-label="Fit all Artboards"
        onClick={onFit}
      >
        <Maximize />
      </Button>
      {saving && (
        <span role="status" className="text-xs text-muted-foreground">
          Saving Canvas…
        </span>
      )}
    </fieldset>
  );
}

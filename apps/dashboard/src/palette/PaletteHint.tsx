// #4513: the palette's entry point inside the existing SearchBox: a 20px
// ⌘K / Ctrl K chip, or below 640px a 24px command icon. SearchBox renders it
// only with `app.command_palette` on and an empty field.
import { Command } from "lucide-react";
import { isMacPlatform } from "./shortcut";
import { openPalette } from "./store";
import "./commandPalette.css";

export function PaletteHint({ phone }: { phone: boolean }) {
  if (phone)
    return (
      <button
        type="button"
        className="oa-cp-mobile-trigger"
        title="Quick open and commands"
        aria-label="Quick open and commands"
        data-palette-trigger="mobile"
        onClick={(e) => openPalette(e.currentTarget)}
      >
        <Command className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    );
  return (
    <button
      type="button"
      className="oa-cp-hint"
      title="Open Command Palette"
      aria-label="Open command palette"
      data-palette-trigger="hint"
      onClick={(e) => openPalette(e.currentTarget)}
    >
      {isMacPlatform() ? "⌘K" : "Ctrl K"}
    </button>
  );
}

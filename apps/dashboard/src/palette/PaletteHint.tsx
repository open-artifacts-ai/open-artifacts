// #4513: the palette's entry point inside the existing SearchBox: a 20px
// ⌘K / Ctrl K chip, or below 640px a 24px command icon. SearchBox renders it
// only with `app.command_palette` on and an empty field.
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
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5.5 5.5a1.75 1.75 0 1 1 1.75 1.75H5.5zm5 0a1.75 1.75 0 1 0-1.75 1.75h1.75zm-5 5a1.75 1.75 0 1 0 1.75-1.75H5.5zm5 0a1.75 1.75 0 1 1-1.75-1.75h1.75zM7.25 7.25h1.5v1.5h-1.5z" />
        </svg>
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

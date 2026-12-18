import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import { ChevronDown, Eye, Pencil } from "lucide-react";
import type { DocMode } from "./suggestions";

const MODE_LABELS: Record<DocMode, string> = {
  editing: "Editing",
  suggesting: "Suggesting",
  viewing: "Viewing",
};

export interface DocModeSwitcherProps {
  mode: DocMode;
  canEdit: boolean;
  canComment: boolean;
  onChange: (mode: DocMode) => void;
  disabled?: boolean;
  /** Artifact surface label/copy variant ("doc" default, "slides" for #4232). */
  surface?: "doc" | "slides" | "design";
  /** Render the Suggesting item (default true). Design has no suggestion model. */
  suggesting?: boolean;
}

/**
 * Top-right Docs mode switcher pill ported directly from the locked Design of
 * Record (4uTb9BSENVv51rWw v2, #4142):
 * - Editors/Owners: Editing / Suggesting / Viewing
 * - Commenters (`canComment && !canEdit`): Suggesting / Viewing (Editing disabled)
 * - Read-only Viewers (`!canEdit && !canComment`): Viewing only (no dropdown)
 */
export function DocModeSwitcher({
  mode,
  canEdit,
  canComment,
  onChange,
  disabled = false,
  surface = "doc",
  suggesting = true,
}: DocModeSwitcherProps) {
  const isSlides = surface === "slides";
  const isDesign = surface === "design";
  const noun = isSlides ? "Slide" : isDesign ? "Design" : "Document";
  const readOnly = !canEdit && !canComment;
  const effectiveMode: DocMode = readOnly
    ? "viewing"
    : !canEdit && mode === "editing"
      ? suggesting
        ? "suggesting"
        : "viewing"
      : !suggesting && mode === "suggesting"
        ? "viewing"
        : mode;

  const pillClass =
    effectiveMode === "suggesting"
      ? "oa-mode-pill is-suggesting"
      : effectiveMode === "viewing"
        ? "oa-mode-pill is-viewing"
        : "oa-mode-pill";

  if (readOnly) {
    return (
      <span
        className={pillClass}
        data-doc-mode="viewing"
        data-doc-mode-readonly=""
        title={`${noun} mode: Viewing`}
      >
        <Eye className="size-3 shrink-0" aria-hidden="true" />
        <span className="sr-only">{noun} mode: </span>
        <span>Viewing</span>
      </span>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={pillClass}
          disabled={disabled}
          data-doc-mode={effectiveMode}
          aria-label={`${noun} mode: ${MODE_LABELS[effectiveMode]}`}
        >
          {effectiveMode === "viewing" ? (
            <Eye className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <Pencil className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span>{MODE_LABELS[effectiveMode]}</span>
          <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="oa-mode-menu"
        aria-label={`${noun} mode`}
      >
        <DropdownMenuItem
          disabled={!canEdit}
          className={`oa-mode-opt ${effectiveMode === "editing" ? "on" : ""}`}
          data-mode-pick="editing"
          onSelect={() => {
            if (canEdit) onChange("editing");
          }}
        >
          <span className="oa-mode-opt-top">
            <span>Editing</span>
            <span className="oa-mode-kbd">
              {canEdit ? "Direct" : "Editors only"}
            </span>
          </span>
          <span className="oa-mode-opt-sub">
            {canEdit
              ? isSlides
                ? "Edit slides, order, and speaker notes directly"
                : isDesign
                  ? "Edit artboards and layers directly"
                  : "Edit document text directly"
              : suggesting
                ? "Commenters can suggest or view only"
                : "Only editors can edit"}
          </span>
        </DropdownMenuItem>
        {suggesting && (
          <DropdownMenuItem
            className={`oa-mode-opt ${effectiveMode === "suggesting" ? "on" : ""}`}
            data-mode-pick="suggesting"
            onSelect={() => onChange("suggesting")}
          >
            <span className="oa-mode-opt-top">
              <span>Suggesting</span>
              <span className="oa-mode-tag-ok">Tracked</span>
            </span>
            <span className="oa-mode-opt-sub">
              {isSlides
                ? "Edits become Accept / Reject proposals"
                : "Edits become Accept / Reject suggestions"}
            </span>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className={`oa-mode-opt ${effectiveMode === "viewing" ? "on" : ""}`}
          data-mode-pick="viewing"
          onSelect={() => onChange("viewing")}
        >
          <span className="oa-mode-opt-top">
            <span>Viewing</span>
          </span>
          <span className="oa-mode-opt-sub">
            {isSlides
              ? "Present cleanly with zero editing chrome"
              : "Read cleanly with no editing chrome"}
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

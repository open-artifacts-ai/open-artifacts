export type DesignPickedMode = "editing" | "viewing";

export interface DesignModeInput {
  explicitVersion: boolean;
  /** Everything that lets this viewer edit, except the picked mode. */
  canEditBase: boolean;
  compact: boolean;
  picked: DesignPickedMode;
}

/** Whether this viewer could edit the current Design, ignoring the picked mode. */
export function designCanEdit(input: {
  shown: boolean;
  authed: boolean;
  canEdit: boolean;
  gone: boolean;
  chromeless: boolean;
  readOnly: boolean;
  compact: boolean;
}): boolean {
  return (
    input.shown &&
    input.authed &&
    input.canEdit &&
    !input.gone &&
    !input.chromeless &&
    !input.readOnly &&
    !input.compact
  );
}

export function designModeFor(
  input: DesignModeInput,
): "pinned" | "current" | "read-only" {
  if (input.explicitVersion) return "pinned";
  return input.canEditBase && !input.compact && input.picked !== "viewing"
    ? "current"
    : "read-only";
}

/** The Editing / Viewing pill shows only with the HTML artboards gate on. */
export function designModePill(htmlOn: boolean, shown: boolean): boolean {
  return htmlOn && shown;
}

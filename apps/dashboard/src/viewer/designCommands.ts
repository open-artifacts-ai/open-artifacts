import type { KeyboardEvent } from "react";

export type DesignCommand<Args extends unknown[] = []> = {
  run: (...args: Args) => unknown;
  disabledReason?: string;
};

export async function runDesignCommand<Args extends unknown[]>(
  command: DesignCommand<Args>,
  ...args: Args
) {
  if (!command.disabledReason) await command.run(...args);
}

export function designKeyboardCommand(event: KeyboardEvent<HTMLElement>) {
  const target = event.target;
  if (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229 ||
    !(target instanceof Element) ||
    !event.currentTarget.contains(target) ||
    target.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox]",
    )
  )
    return;
  if (event.key === "Escape") return "cancel";
  if (event.repeat || event.altKey) return;
  if (
    event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    event.code === "Digit1"
  )
    return "zoomFit";
  if ((event.ctrlKey || event.metaKey) && event.key === "+") return "zoomIn";
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
    if (event.key === "=") return "zoomIn";
    if (event.key === "-") return "zoomOut";
    if (event.key === "0") return "zoomActual";
  }
  if (!event.ctrlKey && !event.metaKey && !event.shiftKey) {
    if (event.key.toLowerCase() === "v") return "selectTool";
    if (event.key.toLowerCase() === "h") return "panTool";
  }
  if (event.key === "Delete" && !event.ctrlKey && !event.metaKey)
    return "remove";
  if (
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    event.key.toLowerCase() === "z"
  )
    return "undo";
}

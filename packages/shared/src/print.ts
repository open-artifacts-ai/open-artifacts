/** Route the browser print shortcut while a viewer or its artifact owns focus. */
export function onPrintShortcut(print: () => void): () => void {
  const onKey = (event: KeyboardEvent) => {
    if (
      !(event.metaKey || event.ctrlKey) ||
      event.shiftKey ||
      event.altKey ||
      event.key.toLowerCase() !== "p"
    )
      return;
    event.preventDefault();
    if (!event.repeat) print();
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}

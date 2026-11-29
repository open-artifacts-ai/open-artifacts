/** Runs in the preview browser after the saved artboard has loaded. */
export function designBoardMeasurement(viewport: {
  width: number;
  height: number;
}) {
  return `(() => {
    const board = document.querySelector("article[data-device]");
    if (!board) return null;
    Object.assign(board.style, {
      boxSizing: "border-box", width: "${viewport.width}px",
      maxWidth: "none", height: "${viewport.height}px", minHeight: "0",
      overflow: "hidden",
    });
    const bounds = board.getBoundingClientRect();
    const overflow = [...board.querySelectorAll("[data-design-element]")]
      .filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.left < bounds.left - 1 || rect.top < bounds.top - 1 ||
          rect.right > bounds.right + 1 || rect.bottom > bounds.bottom + 1 ||
          element.scrollWidth > element.clientWidth + 1 ||
          element.scrollHeight > element.clientHeight + 1;
      }).map(element => element.getAttribute("data-design-element"));
    return { x: bounds.x, y: bounds.y, width: bounds.width,
      height: bounds.height, overflow, scrollWidth: board.scrollWidth,
      scrollHeight: board.scrollHeight };
  })()`;
}

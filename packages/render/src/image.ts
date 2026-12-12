import { unpreviewableHtml } from "./code";

/** Longest wait for the decode and the first painted frame after `load`. */
export const IMAGE_PAINT_MS = 1_000;

/**
 * Resolves once `img` has decoded and a frame with it has been produced (two
 * animation frames), or after IMAGE_PAINT_MS. `load` alone is not enough: an
 * `async`-decoded image, an SVG above all, can still be unpainted, and a
 * screenshot taken right then shows the empty page background (#4263).
 */
async function painted(img: HTMLImageElement): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((r) => {
    timer = setTimeout(r, IMAGE_PAINT_MS);
  });
  const work = (async () => {
    try {
      await img.decode?.();
    } catch {
      // A decode that rejects after `load` still leaves the image shown.
    }
    if (typeof requestAnimationFrame !== "function") return;
    await new Promise<void>((r) =>
      requestAnimationFrame(() => requestAnimationFrame(() => r())),
    );
  })();
  await Promise.race([work, limit]);
  clearTimeout(timer);
}

/**
 * The image view: one <img> of the entry, centered and fit to the frame. Only
 * ever <img>: an SVG is never inlined or framed, so its scripts never run (the
 * bytes also come with a sandbox CSP). Resolves once the image has loaded,
 * decoded and painted, or failed; a failure shows the not-shown note with Download.
 */
export function renderImage(
  url: string,
  name: string,
  root: HTMLElement,
): Promise<void> {
  const box = document.createElement("div");
  box.className = "oa-image";
  const img = document.createElement("img");
  img.alt = name;
  img.decoding = "async";
  box.append(img);
  root.replaceChildren(box);
  return new Promise((resolve) => {
    img.addEventListener("load", () => void painted(img).then(resolve), {
      once: true,
    });
    img.addEventListener(
      "error",
      () => {
        root.innerHTML = unpreviewableHtml("binary", url, name);
        resolve();
      },
      { once: true },
    );
    img.src = url;
  });
}

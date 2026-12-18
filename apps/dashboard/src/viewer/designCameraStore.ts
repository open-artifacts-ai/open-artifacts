import type { Camera } from "./designGeometry";

/** Same query as `useDesignViewport`: the phone layout of the Design viewer. */
export const DESIGN_PHONE_QUERY = "(max-width: 767px)";

const key = (artifactId: string) => `oa:design-camera:${artifactId}`;
const widthKey = (artifactId: string) => `oa:design-camera-width:${artifactId}`;

const usable = (view: Camera | undefined): view is Camera =>
  !!view &&
  Number.isFinite(view.x) &&
  Number.isFinite(view.y) &&
  Number.isFinite(view.scale) &&
  view.scale > 0;

/**
 * Cameras saved for one design. A camera is a pan and zoom in the pixels of
 * the screen it was made on. On a phone (#4545), a camera saved at another
 * width (a desktop visit, an older save with no recorded width) would open the
 * board clipped at 100%, so it is dropped and the load fits the board. Wider
 * screens keep every saved camera, as before.
 */
export function restoreCameras(
  raw: string | null,
  savedWidth: string | null,
  viewportWidth: number,
  phone: boolean,
): Record<string, Camera> {
  if (phone && Number(savedWidth) !== viewportWidth) return {};
  try {
    return Object.fromEntries(
      Object.entries(JSON.parse(raw ?? "{}") as Record<string, Camera>).filter(
        ([, view]) => usable(view),
      ),
    );
  } catch {
    return {};
  }
}

export function loadCameras(artifactId: string) {
  try {
    return restoreCameras(
      localStorage.getItem(key(artifactId)),
      localStorage.getItem(widthKey(artifactId)),
      window.innerWidth,
      window.matchMedia(DESIGN_PHONE_QUERY).matches,
    );
  } catch {
    return {};
  }
}

export function saveCameras(
  artifactId: string,
  cameras: Record<string, Camera | undefined>,
) {
  try {
    localStorage.setItem(key(artifactId), JSON.stringify(cameras));
    localStorage.setItem(widthKey(artifactId), String(window.innerWidth));
  } catch {
    /* Camera remains available for this session. */
  }
}

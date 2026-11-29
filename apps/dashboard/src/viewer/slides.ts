import {
  R,
  SLIDES_LIMITS,
  SLIDES_MANIFEST_PATH,
  SlidesManifestSchema,
} from "@oa/shared";
import { requestInit } from "../api/client";

export type SlideState = {
  index: number;
  count: number;
  step: number;
  steps: number;
};
export type SlideCommand = "state" | "next" | "previous" | "first" | "last";

/** Called only after the shell bridge checks the current frame's source and origin. */
export function parseSlideState(
  data: unknown,
  nonce: string,
): SlideState | null {
  if (!data || typeof data !== "object") return null;
  const m = data as Record<string, unknown>;
  if (
    m.oa !== 1 ||
    m.type !== "slides.state" ||
    m.protocol !== 1 ||
    m.nonce !== nonce ||
    Object.keys(m).length !== 8
  )
    return null;
  const { index, count, step, steps } = m;
  if (
    typeof index !== "number" ||
    typeof count !== "number" ||
    typeof step !== "number" ||
    typeof steps !== "number" ||
    ![index, count, step, steps].every(Number.isSafeInteger) ||
    count < 1 ||
    count > SLIDES_LIMITS.slides ||
    index < 0 ||
    index >= count ||
    steps < 0 ||
    step < 0 ||
    step > steps
  )
    return null;
  return { index, count, step, steps };
}

/** Fetch over the viewer's version-specific read policy, never from the iframe. */
export async function fetchSlides(
  id: string,
  version: number,
  signal: AbortSignal,
) {
  const response = await fetch(
    R.versionFile(id, version, SLIDES_MANIFEST_PATH),
    requestInit({ signal, redirect: "error" }),
  );
  if (!response.ok || !response.body) throw new Error("Slide text unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > SLIDES_LIMITS.manifestBytes)
        throw new Error("Slide text exceeds its limit");
      text += decoder.decode(value, { stream: true });
    }
    return SlidesManifestSchema.parse(JSON.parse(text + decoder.decode()));
  } finally {
    void reader.cancel().catch(() => {});
  }
}

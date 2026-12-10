import {
  type PresenterNotes,
  PresenterNotesSchema,
  R,
  SLIDES_LIMITS,
  SLIDES_MANIFEST_PATH,
  SlidesManifestSchema,
} from "@oa/shared";
import { requestInit } from "../api/client";
import { frameLoad } from "./frame";

export type SlideState = {
  index: number;
  count: number;
  step: number;
  steps: number;
};
export type SlideCommand =
  | "state"
  | "next"
  | "previous"
  | "first"
  | "last"
  | "goto";
export type SlideFrameCommand = SlideCommand | "disable";
export type SlideTarget = { index: number; step?: number };
export type SlideBlank = "black" | "white" | null;

export type SlidesPresenterSignal =
  | { type: "ready"; version?: number }
  | {
      type: "state";
      state: SlideState;
      blank: SlideBlank;
      version?: number;
    }
  | { type: "version"; version: number }
  | {
      type: "command";
      command: Exclude<SlideCommand, "state">;
      target?: SlideTarget;
    }
  | { type: "blank"; color: SlideBlank }
  | { type: "notes"; notes: PresenterNotes };

const validState = (state: unknown): state is SlideState => {
  if (!state || typeof state !== "object") return false;
  if (Object.keys(state).length !== 4) return false;
  const { index, count, step, steps } = state as Record<string, unknown>;
  return (
    [index, count, step, steps].every(Number.isSafeInteger) &&
    typeof index === "number" &&
    typeof count === "number" &&
    typeof step === "number" &&
    typeof steps === "number" &&
    count >= 1 &&
    count <= SLIDES_LIMITS.slides &&
    index >= 0 &&
    index < count &&
    steps >= 0 &&
    step >= 0 &&
    step <= steps
  );
};

const validTarget = (target: unknown): target is SlideTarget => {
  if (!target || typeof target !== "object") return false;
  if (Object.keys(target).some((key) => key !== "index" && key !== "step"))
    return false;
  const { index, step } = target as Record<string, unknown>;
  return (
    Number.isSafeInteger(index) &&
    typeof index === "number" &&
    index >= 0 &&
    index < SLIDES_LIMITS.slides &&
    (step === undefined ||
      (Number.isSafeInteger(step) && typeof step === "number" && step >= 0))
  );
};

/** A command is tied to the iframe's current intentional, nonce-stamped load. */
export function postSlideFrameCommand(
  frame: HTMLIFrameElement,
  command: SlideFrameCommand,
  target?: SlideTarget,
): boolean {
  const load = frameLoad(frame);
  if (
    !load ||
    !frame.contentWindow ||
    (command === "goto" && !validTarget(target))
  )
    return false;
  frame.contentWindow.postMessage(
    command === "goto"
      ? {
          oa: 1,
          type: "slides.goto",
          protocol: 1,
          nonce: load.nonce,
          index: target?.index,
          step: target?.step ?? 0,
        }
      : { oa: 1, type: `slides.${command}`, protocol: 1, nonce: load.nonce },
    "*",
  );
  return true;
}

const validSignal = (signal: unknown): signal is SlidesPresenterSignal => {
  if (!signal || typeof signal !== "object") return false;
  const s = signal as Record<string, unknown>;
  switch (s.type) {
    case "ready": {
      const hasVersion = "version" in s;
      return (
        Object.keys(s).length === (hasVersion ? 2 : 1) &&
        (!hasVersion ||
          (typeof s.version === "number" &&
            Number.isSafeInteger(s.version) &&
            s.version >= 1))
      );
    }
    case "state": {
      const hasVersion = "version" in s;
      return (
        Object.keys(s).length === (hasVersion ? 4 : 3) &&
        validState(s.state) &&
        (s.blank === null || s.blank === "black" || s.blank === "white") &&
        (!hasVersion ||
          (typeof s.version === "number" &&
            Number.isSafeInteger(s.version) &&
            s.version >= 1))
      );
    }
    case "version":
      return (
        Object.keys(s).length === 2 &&
        typeof s.version === "number" &&
        Number.isSafeInteger(s.version) &&
        s.version >= 1
      );
    case "command":
      return (
        Object.keys(s).length === (s.command === "goto" ? 3 : 2) &&
        ["next", "previous", "first", "last", "goto"].includes(
          String(s.command),
        ) &&
        (s.command !== "goto" || validTarget(s.target))
      );
    case "blank":
      return (
        Object.keys(s).length === 2 &&
        (s.color === null || s.color === "black" || s.color === "white")
      );
    case "notes":
      return (
        Object.keys(s).length === 2 &&
        PresenterNotesSchema.safeParse(s.notes).success
      );
    default:
      return false;
  }
};

/** Same-origin windows share only this unpredictable, artifact/version-bound session. */
export function connectSlidesPresenterChannel(
  id: string,
  version: number,
  token: string,
  role: "audience" | "presenter",
  onMessage: (signal: SlidesPresenterSignal) => void,
) {
  if (
    !/^[A-Za-z0-9_-]+$/.test(id) ||
    !/^[A-Za-z0-9_-]{22,128}$/.test(token) ||
    !Number.isSafeInteger(version) ||
    version < 1
  )
    throw new Error("Invalid presenter session");
  const channel = new BroadcastChannel(`oa-slides:${id}:${version}:${token}`);
  channel.onmessage = (event: MessageEvent) => {
    const packet = event.data as Record<string, unknown> | null;
    if (
      !packet ||
      packet.id !== id ||
      packet.version !== version ||
      packet.from === role ||
      packet.from !== (role === "audience" ? "presenter" : "audience") ||
      !validSignal(packet.signal)
    )
      return;
    onMessage(packet.signal);
  };
  return {
    send(signal: SlidesPresenterSignal) {
      if (validSignal(signal))
        channel.postMessage({ id, version, from: role, signal });
    },
    close() {
      channel.close();
    },
  };
}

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
  const state = {
    index: m.index,
    count: m.count,
    step: m.step,
    steps: m.steps,
  };
  return validState(state) ? state : null;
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

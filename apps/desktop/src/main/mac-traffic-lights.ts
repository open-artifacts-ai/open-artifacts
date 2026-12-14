/**
 * Geometry of the native macOS window buttons (close, minimize, zoom) for the
 * frameless chrome window.
 *
 * The chrome renderer draws a 40px title bar with 14px side padding, and the
 * design places the buttons at its left edge, centered vertically. Electron
 * draws the real buttons, so the renderer only reserves their footprint.
 *
 * macOS 26 draws 14pt buttons 9pt apart; earlier releases draw 12pt buttons
 * 8pt apart.
 */
export interface MacTrafficLights {
  /** Top-left of the button group, for `trafficLightPosition`. */
  readonly position: { readonly x: number; readonly y: number };
  /** Width of the three buttons and the gaps between them. */
  readonly footprintWidth: number;
}

const TITLEBAR_HEIGHT = 40;
const TITLEBAR_PADDING_X = 14;

export function macTrafficLights(
  systemVersion: string | undefined,
): MacTrafficLights {
  const major = Number.parseInt((systemVersion ?? "").split(".")[0] ?? "", 10);
  const large = !Number.isFinite(major) || major >= 26;
  const size = large ? 14 : 12;
  const gap = large ? 9 : 8;
  return {
    position: { x: TITLEBAR_PADDING_X, y: (TITLEBAR_HEIGHT - size) / 2 },
    footprintWidth: size * 3 + gap * 2,
  };
}

/** CSS handed to the chrome renderer so its spacer matches the real buttons. */
export function macTrafficLightsCss(lights: MacTrafficLights): string {
  return `:root{--oa-native-lights-width:${lights.footprintWidth}px}`;
}

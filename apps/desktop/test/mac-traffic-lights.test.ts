import { describe, expect, it } from "vitest";
import {
  macTrafficLights,
  macTrafficLightsCss,
} from "../src/main/mac-traffic-lights.ts";

describe("native macOS window button geometry", () => {
  it("centers 14pt buttons in the 40px title bar on macOS 26 and later", () => {
    for (const version of ["26.0.0", "26.1", "27.0.0"]) {
      expect(macTrafficLights(version)).toEqual({
        position: { x: 14, y: 13 },
        footprintWidth: 60,
      });
    }
  });

  it("centers 12pt buttons in the 40px title bar before macOS 26", () => {
    for (const version of ["12.7.6", "14.5", "15.6.1"]) {
      expect(macTrafficLights(version)).toEqual({
        position: { x: 14, y: 14 },
        footprintWidth: 52,
      });
    }
  });

  it("assumes the current button size when the version is unknown", () => {
    for (const version of [undefined, "", "not-a-version"]) {
      expect(macTrafficLights(version)).toEqual({
        position: { x: 14, y: 13 },
        footprintWidth: 60,
      });
    }
  });

  it("hands the renderer the footprint as a CSS variable", () => {
    expect(macTrafficLightsCss(macTrafficLights("26.1.0"))).toBe(
      ":root{--oa-native-lights-width:60px}",
    );
    expect(macTrafficLightsCss(macTrafficLights("15.6.1"))).toBe(
      ":root{--oa-native-lights-width:52px}",
    );
  });
});

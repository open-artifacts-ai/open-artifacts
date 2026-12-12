import { describe, expect, it } from "vitest";
import { restoreCameras } from "../src/viewer/designCameraStore";

const saved = JSON.stringify({
  page: { x: 40, y: 60, scale: 1 },
  broken: { x: Number.NaN, y: 0, scale: 0 },
});

describe("restoreCameras (#4545)", () => {
  it("drops a camera saved at another width on a phone, so the load fits", () => {
    expect(restoreCameras(saved, "1280", 390, true)).toEqual({});
  });

  it("drops a camera with no recorded width on a phone", () => {
    expect(restoreCameras(saved, null, 390, true)).toEqual({});
  });

  it("keeps a camera saved at the same phone width", () => {
    expect(restoreCameras(saved, "390", 390, true)).toEqual({
      page: { x: 40, y: 60, scale: 1 },
    });
  });

  it("keeps every saved camera on a wider screen, whatever width it was saved at", () => {
    expect(restoreCameras(saved, "390", 1280, false)).toEqual({
      page: { x: 40, y: 60, scale: 1 },
    });
    expect(restoreCameras(saved, null, 1280, false)).toEqual({
      page: { x: 40, y: 60, scale: 1 },
    });
  });

  it("ignores unreadable storage", () => {
    expect(restoreCameras("{", "390", 390, true)).toEqual({});
  });
});

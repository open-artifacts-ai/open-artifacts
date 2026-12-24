import { describe, expect, it } from "vitest";
import { buildTrayMenuModel } from "../src/main/tray-menu.ts";

describe("native macOS Menu Bar & Windows 11 System Tray menu model (Edge-States DoR v2 #4)", () => {
  it("builds exact macOS shortcuts, decision banner, synced folders, and pause toggle", () => {
    const macMenu = buildTrayMenuModel({
      platform: "darwin",
      syncStatus: "synced",
      pendingDecisions: 2,
      paused: false,
      folders: [
        {
          folderId: "fld_q4",
          displayName: "Q4 Board",
          fileCount: 14,
          paused: false,
        },
      ],
    });

    const ids = macMenu.map((item) => item.id);
    expect(ids).toContain("needs-decision");
    expect(ids).toContain("open-workspace");
    expect(ids).toContain("quick-open");
    expect(ids).toContain("quick-capture");
    expect(ids).toContain("new-doc");
    expect(ids).toContain("toggle-pause");
    expect(ids).toContain("settings");
    expect(ids).toContain("quit");

    expect(macMenu.find((i) => i.id === "needs-decision")?.label).toBe(
      "2 items need your answer",
    );
    expect(macMenu.find((i) => i.id === "quick-open")?.accelerator).toBe(
      "Cmd+K",
    );
    expect(macMenu.find((i) => i.id === "quick-capture")?.label).toBe(
      "Quick Capture",
    );
    expect(macMenu.find((i) => i.id === "quick-capture")?.accelerator).toBe(
      "Cmd+Shift+O",
    );
    expect(macMenu.find((i) => i.id === "quit")?.accelerator).toBe("Cmd+Q");
    expect(macMenu.find((i) => i.id === "toggle-pause")?.label).toBe(
      "Pause sync",
    );
  });

  it("builds Windows 11 shortcuts, omits decision row when 0, and switches pause label to Resume sync", () => {
    const winMenu = buildTrayMenuModel({
      platform: "win32",
      syncStatus: "paused",
      pendingDecisions: 0,
      paused: true,
      folders: [
        { folderId: "f1", displayName: "Q4", fileCount: 3, paused: true },
      ],
    });

    expect(winMenu.find((i) => i.id === "needs-decision")).toBeUndefined();
    expect(winMenu.find((i) => i.id === "quick-open")?.accelerator).toBe(
      "Ctrl+K",
    );
    expect(winMenu.find((i) => i.id === "quick-capture")?.accelerator).toBe(
      "Ctrl+Shift+O",
    );
    expect(winMenu.find((i) => i.id === "quit")?.accelerator).toBe("Alt+F4");
    expect(winMenu.find((i) => i.id === "toggle-pause")?.label).toBe(
      "Resume sync",
    );

    // Invalid folderId rejected to prevent menu ID injection.
    expect(() =>
      buildTrayMenuModel({
        platform: "darwin",
        syncStatus: "synced",
        pendingDecisions: 0,
        paused: false,
        folders: [
          {
            folderId: "bad/id:quit",
            displayName: "Bad",
            fileCount: 1,
            paused: false,
          },
        ],
      }),
    ).toThrow();
  });
});

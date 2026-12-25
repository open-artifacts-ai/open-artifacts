import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcMainAdapter } from "../src/main/ipc-router.ts";
import {
  createThemeController,
  type NativeThemeLike,
  parseThemePreference,
} from "../src/main/theme-preference.ts";
import { registerWorkspaceIpc } from "../src/main/workspace-ipc.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});
function file() {
  const dir = mkdtempSync(join(tmpdir(), "oa-theme-"));
  dirs.push(dir);
  return join(dir, "theme-preference");
}
function nativeTheme(dark: boolean) {
  const listeners: Array<() => void> = [];
  const native = {
    themeSource: "system",
    // Like Electron: an override wins, "system" follows the OS.
    os: dark,
    get shouldUseDarkColors() {
      return native.themeSource === "system"
        ? native.os
        : native.themeSource === "dark";
    },
    on: (_event: "updated", listener: () => void) => listeners.push(listener),
    setOs(next: boolean) {
      native.os = next;
      for (const listener of listeners) listener();
    },
  };
  return native as typeof native & NativeThemeLike;
}

describe("Desktop theme preference (#5703)", () => {
  it("accepts only the three known preferences", () => {
    expect(parseThemePreference("light")).toBe("light");
    expect(parseThemePreference("dark")).toBe("dark");
    expect(parseThemePreference("system")).toBe("system");
    for (const bad of ["Dark", "auto", "", null, undefined, 1, {}, "dark "])
      expect(parseThemePreference(bad)).toBe("system");
  });

  it.each([
    // [OS dark, preference, resolved]
    [false, "dark", "dark"],
    [true, "light", "light"],
    [false, "system", "light"],
    [true, "system", "dark"],
  ] as const)(
    "OS dark=%s with Appearance %s resolves to %s",
    (os, preference, resolved) => {
      const native = nativeTheme(os);
      const onChange = vi.fn();
      const controller = createThemeController({
        nativeTheme: native,
        file: file(),
        onChange,
      });
      controller.set(preference);
      expect(native.themeSource).toBe(preference);
      expect(controller.theme()).toBe(resolved);
      expect(onChange).toHaveBeenLastCalledWith({
        preference,
        theme: resolved,
      });
    },
  );

  it("persists the choice and applies it before any window exists", () => {
    const path = file();
    createThemeController({
      nativeTheme: nativeTheme(false),
      file: path,
      onChange: vi.fn(),
    }).set("dark");
    expect(readFileSync(path, "utf8")).toBe("dark");
    const native = nativeTheme(false);
    const next = createThemeController({
      nativeTheme: native,
      file: path,
      onChange: vi.fn(),
    });
    expect(native.themeSource).toBe("dark");
    expect(next.preference()).toBe("dark");
    expect(next.theme()).toBe("dark");
  });

  it("ignores a corrupt saved value and never widens nativeTheme", () => {
    const path = file();
    writeFileSync(path, "<script>");
    const native = nativeTheme(true);
    const controller = createThemeController({
      nativeTheme: native,
      file: path,
      onChange: vi.fn(),
    });
    expect(native.themeSource).toBe("system");
    controller.set("neon");
    expect(native.themeSource).toBe("system");
    expect(readFileSync(path, "utf8")).toBe("<script>");
  });

  it("follows live OS changes only while the preference is system", () => {
    const native = nativeTheme(false);
    const onChange = vi.fn();
    const controller = createThemeController({
      nativeTheme: native,
      file: file(),
      onChange,
    });
    native.setOs(true);
    expect(onChange).toHaveBeenLastCalledWith({
      preference: "system",
      theme: "dark",
    });
    controller.set("light");
    native.setOs(false);
    native.setOs(true);
    expect(onChange).toHaveBeenLastCalledWith({
      preference: "light",
      theme: "light",
    });
  });

  it("still works when the electron build has no nativeTheme", () => {
    const onChange = vi.fn();
    const controller = createThemeController({ file: file(), onChange });
    controller.set("dark");
    expect(controller.theme()).toBe("dark");
    expect(onChange).toHaveBeenCalledWith({
      preference: "dark",
      theme: "dark",
    });
  });

  it("setStrict throws on write failure and keeps the previous choice active (#4657)", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-theme-dir-"));
    dirs.push(dir);
    const native = nativeTheme(false);
    const onChange = vi.fn();
    // Passing a directory path forces writeFileSync to fail with EISDIR.
    const controller = createThemeController({
      nativeTheme: native,
      file: dir,
      onChange,
    });
    expect(() => controller.setStrict("dark")).toThrow();
    expect(controller.preference()).toBe("system");
    expect(native.themeSource).toBe("system");
    expect(onChange).not.toHaveBeenCalled();

    const goodFile = file();
    const okController = createThemeController({
      nativeTheme: native,
      file: goodFile,
      onChange,
    });
    okController.setStrict("dark");
    expect(okController.preference()).toBe("dark");
    expect(native.themeSource).toBe("dark");
    expect(readFileSync(goodFile, "utf8")).toBe("dark");
    expect(onChange).toHaveBeenLastCalledWith({
      preference: "dark",
      theme: "dark",
    });
  });
});

describe("workspace theme IPC (#5703)", () => {
  const origin = "https://acme.example";
  function setup() {
    let invoke!: Parameters<IpcMainAdapter["handle"]>[1];
    const frame = { url: `${origin}/`, origin, send: vi.fn() };
    const contents = { mainFrame: frame, isDestroyed: () => false };
    const event = { sender: contents, senderFrame: frame };
    const setTheme = vi.fn();
    registerWorkspaceIpc({
      ipcMain: {
        handle: (_channel: string, fn: typeof invoke) => {
          invoke = fn;
        },
      },
      dialog: { showOpenDialog: vi.fn() },
      origin: () => origin,
      generation: () => 1,
      contents: () => [contents],
      state: vi.fn(),
      showPanel: vi.fn(),
      addFolder: vi.fn(),
      openTab: vi.fn(),
      setTheme,
    } as unknown as Parameters<typeof registerWorkspaceIpc>[0]);
    return { invoke, event, setTheme };
  }

  it.each(["system", "light", "dark"])("forwards %s", async (preference) => {
    const { invoke, event, setTheme } = setup();
    await invoke(event, { action: "theme", preference });
    expect(setTheme).toHaveBeenCalledWith(event.sender, preference);
  });

  it("rejects anything else and any extra field", async () => {
    const { invoke, event, setTheme } = setup();
    for (const payload of [
      { action: "theme", preference: "Dark" },
      { action: "theme", preference: "#000" },
      { action: "theme", preference: 1 },
      { action: "theme" },
      { action: "theme", preference: "dark", extra: true },
    ])
      await expect(invoke(event, payload)).rejects.toThrow("Invalid");
    expect(setTheme).not.toHaveBeenCalled();
  });

  it("refuses a sender that is not the workspace document", async () => {
    const { invoke, event, setTheme } = setup();
    await expect(
      invoke(
        { ...event, senderFrame: { ...event.senderFrame } },
        { action: "theme", preference: "dark" },
      ),
    ).rejects.toThrow("Unauthorized");
    expect(setTheme).not.toHaveBeenCalled();
  });
});

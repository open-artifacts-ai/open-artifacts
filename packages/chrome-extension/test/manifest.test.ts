import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const manifestPath = join(import.meta.dirname, "..", "public", "manifest.json");

describe("manifest.json (MV3 minimal permissions)", () => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
    string,
    unknown
  >;

  it("uses Manifest V3", () => {
    expect(manifest.manifest_version).toBe(3);
  });

  it("declares ONLY activeTab, contextMenus, storage, identity, and scripting permissions", () => {
    expect(manifest.permissions).toEqual([
      "activeTab",
      "contextMenus",
      "storage",
      "identity",
      "scripting",
    ]);
  });

  it("declares optional_host_permissions for per-instance opt-in and NO host_permissions or <all_urls>", () => {
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual([
      "https://*/*",
      "http://localhost/*",
      "http://127.0.0.1/*",
    ]);
    expect(manifest.content_scripts).toBeUndefined();
    const raw = JSON.stringify(manifest);
    expect(raw).not.toContain("<all_urls>");
    expect(raw).not.toContain("*://*/*");
    expect(raw).not.toContain("http://*/*");
  });

  it("configures popup, options page, and module service worker", () => {
    expect(manifest.background).toEqual({
      service_worker: "background.js",
      type: "module",
    });
    expect((manifest.action as Record<string, unknown>).default_popup).toBe(
      "popup.html",
    );
    expect((manifest.options_ui as Record<string, unknown>).page).toBe(
      "options.html",
    );
    expect(manifest.minimum_chrome_version).toBe("120");
  });

  it("declares a non-conflicting MV3 _execute_action keyboard shortcut (Alt+Shift+O)", () => {
    const commands = manifest.commands as Record<
      string,
      { suggested_key?: Record<string, string>; description?: string }
    >;
    expect(commands?._execute_action).toBeDefined();
    expect(commands._execute_action.suggested_key?.default).toBe("Alt+Shift+O");
    expect(commands._execute_action.suggested_key?.mac).toBe("Alt+Shift+O");
    // Must not collide with Chrome's reserved Bookmark Manager shortcut
    expect(JSON.stringify(commands)).not.toContain("Ctrl+Shift+O");
    expect(JSON.stringify(commands)).not.toContain("Command+Shift+O");
    expect(commands._execute_action.description).toBeTruthy();
  });

  it("declares all required PNG brand icon sizes and keeps HTML copy free of em dashes", () => {
    const icons = manifest.icons as Record<string, string>;
    expect(icons).toEqual({
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png",
    });
    for (const htmlFile of [
      "popup.html",
      "options.html",
      "folder-picker.html",
    ]) {
      const content = readFileSync(
        join(import.meta.dirname, "..", "public", htmlFile),
        "utf8",
      );
      expect(content).not.toContain("\u2014");
    }
  });
});

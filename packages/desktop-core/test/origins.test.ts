import { describe, expect, it } from "vitest";
import {
  APP_SCHEME,
  DEEP_LINK_SCHEME,
  decideNavigation,
  decideWindowOpen,
  normalizeInstanceOrigin,
  PARTITION_LOCAL_PAGES,
  PARTITION_SERVERS,
  webPreferencesForZone,
} from "../src/origins.ts";

describe("origins & partition security policy", () => {
  it("exports distinct persistent partitions and app schemes", () => {
    expect(PARTITION_SERVERS).toBe("persist:oa-servers");
    expect(PARTITION_LOCAL_PAGES).toBe("persist:oa-local-pages");
    expect(PARTITION_SERVERS).not.toBe(PARTITION_LOCAL_PAGES);
    expect(APP_SCHEME).toBe("app:");
    expect(DEEP_LINK_SCHEME).toBe("open-artifacts:");
  });

  describe("normalizeInstanceOrigin", () => {
    it("normalizes HTTPS instance URLs to their origin", () => {
      expect(
        normalizeInstanceOrigin("https://artifacts.leourbina.com/a/abc?x=1#h"),
      ).toBe("https://artifacts.leourbina.com");
      expect(normalizeInstanceOrigin("HTTPS://OA.EXAMPLE.COM:8443/path")).toBe(
        "https://oa.example.com:8443",
      );
    });

    it("rejects HTTP in production and allows only loopback HTTP when allowDevHttp is true", () => {
      expect(() => normalizeInstanceOrigin("http://localhost:8787")).toThrow();
      expect(() =>
        normalizeInstanceOrigin("http://127.0.0.1:8787", {
          allowDevHttp: false,
        }),
      ).toThrow();
      expect(
        normalizeInstanceOrigin("http://localhost:8787/dashboard", {
          allowDevHttp: true,
        }),
      ).toBe("http://localhost:8787");
      expect(
        normalizeInstanceOrigin("http://127.0.0.1:8787", {
          allowDevHttp: true,
        }),
      ).toBe("http://127.0.0.1:8787");
      expect(
        normalizeInstanceOrigin("http://[::1]:8787", { allowDevHttp: true }),
      ).toBe("http://[::1]:8787");
      expect(() =>
        normalizeInstanceOrigin("http://artifacts.leourbina.com", {
          allowDevHttp: true,
        }),
      ).toThrow();
    });

    it("rejects credentials, dangerous schemes, and malformed inputs", () => {
      for (const bad of [
        "",
        "not-a-url",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "blob:https://artifacts.leourbina.com/123",
        "https://user:pass@artifacts.leourbina.com",
        "https://user@artifacts.leourbina.com",
      ]) {
        expect(() => normalizeInstanceOrigin(bad)).toThrow();
      }
    });
  });

  describe("decideNavigation", () => {
    const allowed = ["https://artifacts.leourbina.com"];

    it("blocks dangerous schemes, invalid URLs, and credentials across all zones", () => {
      const dangerous = [
        "FILE:///etc/passwd",
        "file:///C:/Windows/win.ini",
        "JaVaScRiPt:alert(1)",
        "data:text/html,<h1>hi</h1>",
        "blob:https://artifacts.leourbina.com/uuid",
        "vbscript:msgbox(1)",
        "chrome://settings",
        "devtools://devtools/bundled/inspector.html",
        "https://user:pass@artifacts.leourbina.com/a/123",
        "not a valid url",
      ];
      for (const zone of ["chrome", "server", "local-page"] as const) {
        for (const targetUrl of dangerous) {
          expect(
            decideNavigation({
              sourceZone: zone,
              targetUrl,
              allowedInstanceOrigins: allowed,
              userGesture: true,
            }).action,
          ).toBe("block");
        }
      }
    });

    it("allows app: routes in chrome and opens external HTTPS in OS browser", () => {
      expect(
        decideNavigation({
          sourceZone: "chrome",
          targetUrl: "app://desktop/index.html",
          allowedInstanceOrigins: allowed,
        }).action,
      ).toBe("allow");

      expect(
        decideNavigation({
          sourceZone: "chrome",
          targetUrl: "https://example.com/docs",
          allowedInstanceOrigins: allowed,
        }),
      ).toMatchObject({
        action: "open-external",
        url: "https://example.com/docs",
      });
    });

    it("allows same-origin instance navigation in server zone, blocks silent off-instance redirects, and rejects lookalike hosts", () => {
      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://artifacts.leourbina.com/a/JhfiJFgc8fvNAGmq",
          allowedInstanceOrigins: allowed,
        }).action,
      ).toBe("allow");

      // Off-instance navigation in server zone requires explicit user gesture.
      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://artifacts.leourbina.com.evil.com/a/123",
          allowedInstanceOrigins: allowed,
        }).action,
      ).toBe("block");

      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://artifacts.leourbina.com.evil.com/a/123",
          allowedInstanceOrigins: allowed,
          userGesture: true,
        }).action,
      ).toBe("open-external");

      // Server 302 redirect off an allowed origin must be blocked even with userGesture.
      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://evil.example.com/phish",
          allowedInstanceOrigins: allowed,
          userGesture: true,
          isRedirect: true,
        }).action,
      ).toBe("block");

      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "app://desktop/index.html",
          allowedInstanceOrigins: allowed,
        }).action,
      ).toBe("block");
    });

    it("prevents local-page from navigating to any instance origin, null-origin bypasses, non-loopback preview origins, or redirecting without user gesture", () => {
      const localOrigin = "http://127.0.0.1:49152";
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "http://127.0.0.1:49152/preview/doc.html",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: localOrigin,
        }).action,
      ).toBe("allow");

      // Non-http(s) localPreviewOrigin has origin "null" and must never allow non-http(s) targets.
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "open-artifacts://auth/callback?code=stolen",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: "app://desktop",
          userGesture: true,
        }).action,
      ).toBe("block");

      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "ms-settings:network",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: "app://desktop",
          userGesture: true,
        }).action,
      ).toBe("block");

      // Non-loopback HTTP localPreviewOrigin must be rejected.
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "http://remote.example.com/evil.html",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: "http://remote.example.com",
        }).action,
      ).toBe("block");

      // Never allow local-page to cross into an instance origin even if misconfigured.
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "https://artifacts.leourbina.com/settings",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: "https://artifacts.leourbina.com",
          userGesture: true,
        }).action,
      ).toBe("block");

      // Block silent script-initiated redirects to external HTTPS.
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "https://example.com/phish",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: localOrigin,
          userGesture: false,
        }).action,
      ).toBe("block");

      // Allow external HTTPS only on explicit user gesture.
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "https://example.com/docs",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: localOrigin,
          userGesture: true,
        }).action,
      ).toBe("open-external");
    });
  });

  describe("decideWindowOpen", () => {
    it("never spawns an Electron popup window and fails closed unless userGesture is explicitly true", () => {
      expect(
        decideWindowOpen({
          targetUrl: "https://example.com/report",
          userGesture: true,
        }).action,
      ).toBe("open-external");

      expect(
        decideWindowOpen({
          targetUrl: "https://example.com/popup",
        }).action,
      ).toBe("block");

      expect(
        decideWindowOpen({
          targetUrl: "https://example.com/popup",
          userGesture: false,
        }).action,
      ).toBe("block");

      expect(
        decideWindowOpen({
          targetUrl: "file:///etc/passwd",
          userGesture: true,
        }).action,
      ).toBe("block");
    });
  });

  describe("webPreferencesForZone", () => {
    it("requires a valid absolute CJS/JS preload path for chrome and enforces hardened flags", () => {
      expect(() => webPreferencesForZone("chrome")).toThrow();
      expect(() =>
        webPreferencesForZone("chrome", { preloadPath: "relative/preload.js" }),
      ).toThrow();
      expect(() =>
        webPreferencesForZone("chrome", { preloadPath: "/app/preload.ts" }),
      ).toThrow();
      expect(() =>
        webPreferencesForZone("chrome", { preloadPath: "/app/preload.mjs" }),
      ).toThrow();

      const macPrefs = webPreferencesForZone("chrome", {
        preloadPath: "/Applications/OpenArtifacts/preload.cjs",
      });
      expect(macPrefs).toEqual({
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        partition: undefined,
        preload: "/Applications/OpenArtifacts/preload.cjs",
      });

      const winPrefs = webPreferencesForZone("chrome", {
        preloadPath: "C:\\Program Files\\OpenArtifacts\\preload.cjs",
      });
      expect(winPrefs.preload).toBe(
        "C:\\Program Files\\OpenArtifacts\\preload.cjs",
      );

      const winForwardSlash = webPreferencesForZone("chrome", {
        preloadPath: "C:/Program Files/OpenArtifacts/preload.js",
      });
      expect(winForwardSlash.preload).toBe(
        "C:/Program Files/OpenArtifacts/preload.js",
      );
    });

    it("fails closed if preloadPath is passed for server or local-page and isolates partitions", () => {
      expect(() =>
        webPreferencesForZone("server", { preloadPath: "/app/preload.cjs" }),
      ).toThrow();
      expect(() =>
        webPreferencesForZone("local-page", {
          preloadPath: "/app/preload.cjs",
        }),
      ).toThrow();

      const serverPrefs = webPreferencesForZone("server");
      expect(serverPrefs.partition).toBe(PARTITION_SERVERS);
      expect(serverPrefs.preload).toBeUndefined();
      expect(serverPrefs.contextIsolation).toBe(true);
      expect(serverPrefs.nodeIntegration).toBe(false);
      expect(serverPrefs.sandbox).toBe(true);

      const localPrefs = webPreferencesForZone("local-page");
      expect(localPrefs.partition).toBe(PARTITION_LOCAL_PAGES);
      expect(localPrefs.preload).toBeUndefined();
      expect(localPrefs.contextIsolation).toBe(true);
      expect(localPrefs.nodeIntegration).toBe(false);
      expect(localPrefs.sandbox).toBe(true);
    });
  });
});

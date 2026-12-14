import { describe, expect, it } from "vitest";
import {
  APP_SCHEME,
  CHROME_ORIGIN_HOST,
  contentOriginsFromCsp,
  DEEP_LINK_SCHEME,
  decideNavigation,
  decideWindowOpen,
  normalizeInstanceOrigin,
  PARTITION_LOCAL_PAGES,
  PARTITION_SERVERS,
  webPreferencesForZone,
} from "../src/origins.ts";

describe("origins & partition security policy", () => {
  it("exports distinct persistent partitions, pinned chrome host, and app schemes", () => {
    expect(PARTITION_SERVERS).toBe("persist:oa-servers");
    expect(PARTITION_LOCAL_PAGES).toBe("persist:oa-local-pages");
    expect(PARTITION_SERVERS).not.toBe(PARTITION_LOCAL_PAGES);
    expect(APP_SCHEME).toBe("app:");
    expect(CHROME_ORIGIN_HOST).toBe("desktop");
    expect(DEEP_LINK_SCHEME).toBe("open-artifacts:");
  });

  describe("normalizeInstanceOrigin", () => {
    it("normalizes HTTPS instance URLs to their origin", () => {
      expect(
        normalizeInstanceOrigin("https://artifacts.example.com/a/abc?x=1#h"),
      ).toBe("https://artifacts.example.com");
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
        normalizeInstanceOrigin("http://artifacts.example.com", {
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
        "blob:https://artifacts.example.com/123",
        "https://user:pass@artifacts.example.com",
        "https://user@artifacts.example.com",
      ]) {
        expect(() => normalizeInstanceOrigin(bad)).toThrow();
      }
    });
  });

  describe("contentOriginsFromCsp", () => {
    it("extracts the exact frame origin on custom and hosted shells, excluding the widget", () => {
      expect(
        contentOriginsFromCsp(
          "default-src 'self'; FRAME-SRC   'self' HTTPS://Media.test:443",
        ),
      ).toEqual(["https://media.test"]);
      expect(
        contentOriginsFromCsp(
          "frame-src 'self' https://media.test:8443 https://widget.test; connect-src 'self' wss://work.test https://media.test:8443",
        ),
      ).toEqual(["https://media.test:8443"]);
      expect(
        contentOriginsFromCsp(
          "connect-src 'self' wss://work.test; frame-src 'self' https://widget.test",
        ),
      ).toEqual([]);
    });

    it.each([
      "default-src https://other.test; frame-ancestors https://other.test",
      "frame-src 'self' 'none' * https: data: blob: https://*.test https://media.test:*",
      "frame-src https://user:pass@media.test https://@media.test https://media.test/path",
      "frame-src https://media.test?x https://media.test#x https://media.test:65536",
      "frame-src https:///media.test https://media%2etest https://[bad",
      "frame-src https://bad..test https://-bad.test https://bad-.test",
      "frame-src https://one.test; frame-src https://two.test",
      "frame-src https://one.test, frame-src https://two.test",
      "frame-src https://one.test https://two.test",
    ])("fails closed for %s", (policy) => {
      expect(contentOriginsFromCsp(policy)).toEqual([]);
    });

    it("permits only explicit loopback development HTTP", () => {
      const policy =
        "frame-src http://remote.test http://127.1:8010 http://127.0.0.1:8000";
      expect(contentOriginsFromCsp(policy)).toEqual([]);
      expect(contentOriginsFromCsp(policy, { allowDevHttp: true })).toEqual([
        "http://127.0.0.1:8000",
      ]);
    });
  });

  describe("decideNavigation", () => {
    const allowed = ["https://artifacts.example.com"];

    it("permits an exact .localhost content subdomain only in dev server frames", () => {
      const host = "http://content.localhost:8847";
      const policy = `connect-src 'self' ws://localhost:8847 ${host}; frame-src 'self' ${host}`;
      const dev = { allowDevHttp: true };
      const allowedContentOrigins = contentOriginsFromCsp(policy, dev);
      expect(allowedContentOrigins).toEqual([host]);
      expect(contentOriginsFromCsp(policy)).toEqual([]);
      expect(
        contentOriginsFromCsp(
          "frame-src http://content.localhost.example:8847",
          dev,
        ),
      ).toEqual([]);
      expect(() => normalizeInstanceOrigin(host, dev)).toThrow();
      const frame = {
        ...dev,
        sourceZone: "server" as const,
        targetUrl: `${host}/view`,
        isMainFrame: false,
        allowedInstanceOrigins: ["http://localhost:8847"],
        allowedContentOrigins,
      };
      expect(decideNavigation(frame).action).toBe("allow");
      expect(decideNavigation({ ...frame, isRedirect: true }).action).toBe(
        "allow",
      );
      for (const change of [
        { allowDevHttp: false },
        { isMainFrame: true },
        { allowedContentOrigins: [] },
        { targetUrl: "http://other.localhost:8847" },
        { targetUrl: "http://content.localhost:8848" },
      ]) {
        expect(decideNavigation({ ...frame, ...change }).action).toBe("block");
      }
      expect(
        decideWindowOpen({ ...dev, targetUrl: host, disposition: "new-window" })
          .action,
      ).toBe("block");
    });

    it("confines the content exception to explicit server subframes, including redirects", () => {
      const frame = {
        sourceZone: "server" as const,
        allowedInstanceOrigins: allowed,
        allowedContentOrigins: ["HTTPS://Media.test:443"],
        targetUrl: "https://media.test/artifact#oa=nonce",
        isMainFrame: false,
      };
      for (const isRedirect of [false, true]) {
        expect(decideNavigation({ ...frame, isRedirect })).toEqual({
          action: "allow",
          reason: "server_allowed_content_subframe",
          url: frame.targetUrl,
        });
        expect(
          decideNavigation({
            ...frame,
            isRedirect,
            targetUrl: "https://media.test.other.test/",
          }).action,
        ).toBe("block");
        expect(
          decideNavigation({ ...frame, isRedirect, isMainFrame: true }).action,
        ).toBe(isRedirect ? "block" : "open-external");
        for (const sourceZone of ["chrome", "local-page"] as const) {
          expect(
            decideNavigation({ ...frame, sourceZone, isRedirect }).action,
          ).toBe("block");
        }
      }
      expect(
        decideNavigation({ ...frame, isRedirect: true, targetUrl: allowed[0] })
          .action,
      ).toBe("allow");
      expect(
        decideNavigation({
          ...frame,
          isMainFrame: undefined,
        } as unknown as typeof frame).action,
      ).toBe("block");
      expect(
        decideNavigation({
          ...frame,
          allowedContentOrigins: [
            "https://*.test",
            "https://user@media.test",
            "https://media.test/path",
            "not a URL",
          ],
        }),
      ).toEqual({
        action: "block",
        reason: "server_subframe_external_blocked",
      });
      expect(
        decideWindowOpen({
          targetUrl: frame.targetUrl,
          disposition: "new-window",
        }).action,
      ).toBe("open-external");
    });

    it("blocks dangerous schemes, invalid URLs, and credentials across all zones", () => {
      const dangerous = [
        "FILE:///etc/passwd",
        "file:///C:/Windows/win.ini",
        "JaVaScRiPt:alert(1)",
        "data:text/html,<h1>hi</h1>",
        "blob:https://artifacts.example.com/uuid",
        "vbscript:msgbox(1)",
        "chrome://settings",
        "devtools://devtools/bundled/inspector.html",
        "https://user:pass@artifacts.example.com/a/123",
        "not a valid url",
      ];
      for (const zone of ["chrome", "server", "local-page"] as const) {
        for (const targetUrl of dangerous) {
          expect(
            decideNavigation({
              sourceZone: zone,
              targetUrl,
              allowedInstanceOrigins: allowed,
              isMainFrame: true,
            }).action,
          ).toBe("block");
        }
      }
    });

    it("allows pinned app://desktop routes in chrome and opens external HTTPS in OS browser", () => {
      expect(
        decideNavigation({
          sourceZone: "chrome",
          targetUrl: "app://desktop/index.html",
          allowedInstanceOrigins: allowed,
          isMainFrame: true,
        }).action,
      ).toBe("allow");

      expect(
        decideNavigation({
          sourceZone: "chrome",
          targetUrl: "app://evil/index.html",
          allowedInstanceOrigins: allowed,
          isMainFrame: true,
        }).action,
      ).toBe("block");

      expect(
        decideNavigation({
          sourceZone: "chrome",
          targetUrl: "https://example.com/docs",
          allowedInstanceOrigins: allowed,
          isMainFrame: true,
        }),
      ).toMatchObject({
        action: "open-external",
        url: "https://example.com/docs",
      });

      // Missing/untyped isMainFrame fails closed on external chrome links.
      expect(
        decideNavigation({
          sourceZone: "chrome",
          targetUrl: "https://example.com/docs",
          allowedInstanceOrigins: allowed,
        } as unknown as Parameters<typeof decideNavigation>[0]).action,
      ).toBe("block");
    });

    it("allows same-origin instance navigation in server zone, blocks off-instance redirects and subframes, and opens main-frame external links", () => {
      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://artifacts.example.com/a/JhfiJFgc8fvNAGmq",
          allowedInstanceOrigins: allowed,
          isMainFrame: true,
        }).action,
      ).toBe("allow");

      // Main-frame non-redirect link to external host opens in OS default browser.
      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://artifacts.example.com.evil.com/a/123",
          allowedInstanceOrigins: allowed,
          isMainFrame: true,
        }).action,
      ).toBe("open-external");

      // Subframe or omitted isMainFrame navigation to off-instance host fails closed.
      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://artifacts.example.com.evil.com/a/123",
          allowedInstanceOrigins: allowed,
          isMainFrame: false,
        }).action,
      ).toBe("block");
      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://artifacts.example.com.evil.com/a/123",
          allowedInstanceOrigins: allowed,
        } as unknown as Parameters<typeof decideNavigation>[0]).action,
      ).toBe("block");

      // Server 302 redirect off an allowed origin is always blocked.
      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "https://evil.example.com/phish",
          allowedInstanceOrigins: allowed,
          isMainFrame: true,
          isRedirect: true,
        }).action,
      ).toBe("block");

      expect(
        decideNavigation({
          sourceZone: "server",
          targetUrl: "app://desktop/index.html",
          allowedInstanceOrigins: allowed,
          isMainFrame: true,
        }).action,
      ).toBe("block");
    });

    it("restricts local-page navigation strictly to loopback localPreviewOrigin (blocks null-origin, instance origins, and external navs)", () => {
      const localOrigin = "http://127.0.0.1:49152";
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "http://127.0.0.1:49152/preview/doc.html",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: localOrigin,
          isMainFrame: true,
        }).action,
      ).toBe("allow");

      // Non-http(s) localPreviewOrigin has origin "null" and must never allow non-http(s) targets.
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "open-artifacts://auth/callback?code=stolen",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: "app://desktop",
          isMainFrame: true,
        }).action,
      ).toBe("block");

      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "ms-settings:network",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: "app://desktop",
          isMainFrame: true,
        }).action,
      ).toBe("block");

      // Non-loopback HTTP localPreviewOrigin must be rejected.
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "http://remote.example.com/evil.html",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: "http://remote.example.com",
          isMainFrame: true,
        }).action,
      ).toBe("block");

      // Never allow local-page to cross into an instance origin even if misconfigured.
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "https://artifacts.example.com/settings",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: "https://artifacts.example.com",
          isMainFrame: true,
        }).action,
      ).toBe("block");

      // Untrusted local pages cannot navigate top-level away to external HTTPS (must use setWindowOpenHandler).
      expect(
        decideNavigation({
          sourceZone: "local-page",
          targetUrl: "https://example.com/docs",
          allowedInstanceOrigins: allowed,
          localPreviewOrigin: localOrigin,
          isMainFrame: true,
        }).action,
      ).toBe("block");
    });
  });

  describe("decideWindowOpen", () => {
    it("enforces real Electron HandlerDetails disposition allowlist and never spawns Electron popups", () => {
      for (const allowedDisp of [
        "foreground-tab",
        "background-tab",
        "new-window",
      ] as const) {
        expect(
          decideWindowOpen({
            targetUrl: "https://example.com/report",
            disposition: allowedDisp,
          }).action,
        ).toBe("open-external");
      }

      for (const blockedDisp of [
        "default",
        "save-to-disk",
        "other",
        undefined,
      ] as const) {
        expect(
          decideWindowOpen({
            targetUrl: "https://example.com/popup",
            disposition: blockedDisp,
          }).action,
        ).toBe("block");
      }

      expect(
        decideWindowOpen({
          targetUrl: "file:///etc/passwd",
          disposition: "foreground-tab",
        }).action,
      ).toBe("block");
    });
  });

  describe("webPreferencesForZone", () => {
    it("requires a valid local absolute CJS/JS preload path for chrome and rejects UNC/network shares", () => {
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
      // Reject UNC / network-share preload paths (including mixed-slash UNC) on both Windows and POSIX.
      for (const uncPath of [
        "\\\\attacker\\share\\preload.cjs",
        "//attacker/share/preload.js",
        "/\\attacker\\share\\preload.js",
        "\\/attacker/share/preload.cjs",
      ]) {
        expect(() =>
          webPreferencesForZone("chrome", { preloadPath: uncPath }),
        ).toThrow();
      }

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

it("only accepts the dedicated sandboxed workspace bundle in the server zone", () => {
  const workspacePreloadPath = "/app/preload/workspace.cjs";
  expect(
    webPreferencesForZone("server", { workspacePreloadPath }),
  ).toMatchObject({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    preload: workspacePreloadPath,
  });
  for (const zone of ["local-page", "chrome"] as const)
    expect(() =>
      webPreferencesForZone(zone, { workspacePreloadPath }),
    ).toThrow();
  for (const path of [
    "../workspace.cjs",
    "/app/preload/entry.cjs",
    "//server/workspace.cjs",
  ])
    expect(() =>
      webPreferencesForZone("server", { workspacePreloadPath: path }),
    ).toThrow();
});

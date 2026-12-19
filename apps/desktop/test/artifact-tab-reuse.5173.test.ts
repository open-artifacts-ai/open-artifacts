import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HardenedWebPreferences } from "@oa/desktop-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildInPageArtifactJumpScript,
  compareArtifactUrls,
  matchArtifactTabs,
  parseCanonicalArtifactUrl,
} from "../src/main/artifact-tab-match.ts";
import type { FeedAlert } from "../src/main/desktop-feed.ts";
import {
  createDesktopRuntime,
  type DesktopRuntime,
  type HostWebContentsViewAdapter,
} from "../src/main/desktop-runtime.ts";
import type { IpcInvokeEvent } from "../src/main/ipc-router.ts";
import {
  createTabManager,
  type DesktopTabSummary,
} from "../src/main/tab-manager.ts";

const VALID_EVENT: IpcInvokeEvent = {
  senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
};

function makeTab(
  overrides: Partial<DesktopTabSummary> & { id: string; url: string },
): DesktopTabSummary {
  return {
    title: "Artifact",
    zone: "server",
    pinned: false,
    dirty: false,
    ...overrides,
  };
}

describe("canonical artifact URL matching (#5173)", () => {
  it("parses canonical /a/<id> and /a/<id>/v/<n> URLs with trailing slash, default port, and query normalization", () => {
    expect(
      parseCanonicalArtifactUrl("https://hq.open-artifacts.app/a/memo_1"),
    ).toEqual({
      origin: "https://hq.open-artifacts.app",
      artifactId: "memo_1",
      version: null,
      thread: null,
      comment: null,
    });

    expect(
      parseCanonicalArtifactUrl(
        "https://HQ.OPEN-ARTIFACTS.APP:443/a/memo_1/v/3///?panel=open&comment=c9&thread=t2&tab=comments",
      ),
    ).toEqual({
      origin: "https://hq.open-artifacts.app",
      artifactId: "memo_1",
      version: 3,
      thread: "t2",
      comment: "c9",
    });

    expect(
      parseCanonicalArtifactUrl(
        "https://hq.open-artifacts.app/a/memo_1#thread-t7",
      ),
    ).toEqual({
      origin: "https://hq.open-artifacts.app",
      artifactId: "memo_1",
      version: null,
      thread: "t7",
      comment: null,
    });
  });

  it("rejects non-artifact paths, specialized subroutes, credentials, invalid versions, and non-HTTP(S) schemes", () => {
    for (const invalid of [
      "https://hq.open-artifacts.app/",
      "https://hq.open-artifacts.app/inbox?thread=t1",
      "https://hq.open-artifacts.app/f/folder1",
      "https://hq.open-artifacts.app/a/memo/full",
      "https://hq.open-artifacts.app/a/memo/v/2/presenter#session=abc",
      "https://hq.open-artifacts.app/a/memo/diff/1/2",
      "https://hq.open-artifacts.app/a/memo/v/0",
      "https://hq.open-artifacts.app/a/memo/v/abc",
      "https://user:pass@hq.open-artifacts.app/a/memo",
      "file:///a/memo",
      "javascript:alert(1)",
      "not-a-url",
    ]) {
      expect(parseCanonicalArtifactUrl(invalid), invalid).toBeNull();
    }
  });

  it("compares exact vs same-artifact matches and enforces strict origin equality", () => {
    expect(
      compareArtifactUrls(
        "https://hq.open-artifacts.app/a/memo/?panel=open&comment=c1&thread=t1",
        "https://hq.open-artifacts.app/a/memo?thread=t1&comment=c1",
      ),
    ).toEqual({ kind: "exact" });

    expect(
      compareArtifactUrls(
        "https://hq.open-artifacts.app/a/memo/v/2/?thread=t1",
        "https://hq.open-artifacts.app/a/memo/v/2?thread=t1",
      ),
    ).toEqual({ kind: "exact" });

    expect(
      compareArtifactUrls(
        "https://hq.open-artifacts.app/a/memo?thread=t1",
        "https://hq.open-artifacts.app/a/memo?thread=t2",
      ),
    ).toEqual({ kind: "same-artifact", sameVersion: true });

    expect(
      compareArtifactUrls(
        "https://hq.open-artifacts.app/a/memo",
        "https://hq.open-artifacts.app/a/memo?thread=t2",
      ),
    ).toEqual({ kind: "same-artifact", sameVersion: true });

    expect(
      compareArtifactUrls(
        "https://hq.open-artifacts.app/a/memo/v/1?thread=t1",
        "https://hq.open-artifacts.app/a/memo?thread=t1",
      ),
    ).toEqual({ kind: "same-artifact", sameVersion: false });

    // Strict origin equality across host, scheme, and port.
    expect(
      compareArtifactUrls(
        "https://a.open-artifacts.app/a/memo?thread=t1",
        "https://b.open-artifacts.app/a/memo?thread=t1",
      ),
    ).toEqual({ kind: "none" });
    expect(
      compareArtifactUrls(
        "http://localhost:3000/a/memo?thread=t1",
        "https://localhost:3000/a/memo?thread=t1",
      ),
    ).toEqual({ kind: "none" });
    expect(
      compareArtifactUrls(
        "http://localhost:3000/a/memo?thread=t1",
        "http://localhost:3001/a/memo?thread=t1",
      ),
    ).toEqual({ kind: "none" });
  });

  it("ranks exact matches above same-artifact tabs and prioritizes clean, same-version, active tabs", () => {
    const origin = "https://hq.open-artifacts.app";
    const tabs: DesktopTabSummary[] = [
      makeTab({ id: "tab_home", pinned: true, url: `${origin}/a/memo` }),
      makeTab({
        id: "tab_local",
        zone: "local-page",
        url: `${origin}/a/memo?thread=t1`,
      }),
      makeTab({
        id: "tab_dirty",
        url: `${origin}/a/memo?thread=t9`,
        dirty: true,
      }),
      makeTab({
        id: "tab_exact_1",
        url: `${origin}/a/memo/?panel=open&thread=t1`,
      }),
      makeTab({
        id: "tab_exact_active",
        url: `${origin}/a/memo?thread=t1`,
      }),
    ];

    const plan = matchArtifactTabs(
      tabs,
      `${origin}/a/memo?thread=t1`,
      "tab_exact_active",
    );
    expect(plan.exact?.id).toBe("tab_exact_active");

    // Failed exact match is downgraded to sameArtifact so it reloads cleanly.
    const failedPlan = matchArtifactTabs(
      [
        makeTab({
          id: "tab_failed",
          url: `${origin}/a/memo?thread=t1`,
          loadFailed: true,
        }),
      ],
      `${origin}/a/memo?thread=t1`,
    );
    expect(failedPlan.exact).toBeNull();
    expect(failedPlan.sameArtifact.map((c) => c.tab.id)).toEqual([
      "tab_failed",
    ]);

    // Clean same-version tab beats dirty and different-version tabs.
    const ranked = matchArtifactTabs(
      [
        makeTab({
          id: "tab_dirty_same",
          url: `${origin}/a/memo?thread=t1`,
          dirty: true,
        }),
        makeTab({ id: "tab_clean_old_ver", url: `${origin}/a/memo/v/1` }),
        makeTab({ id: "tab_clean_same", url: `${origin}/a/memo?thread=t2` }),
      ],
      `${origin}/a/memo?thread=t3`,
    );
    expect(ranked.exact).toBeNull();
    expect(ranked.sameArtifact.map((c) => c.tab.id)).toEqual([
      "tab_clean_same",
      "tab_clean_old_ver",
      "tab_dirty_same",
    ]);
  });

  it("builds a guarded in-page jump script only for same-origin same-artifact same-version URLs", () => {
    const origin = "https://hq.open-artifacts.app";
    expect(
      buildInPageArtifactJumpScript(
        `${origin}/a/memo?thread=t1`,
        "https://other.open-artifacts.app/a/memo?thread=t2",
      ),
    ).toBeNull();
    expect(
      buildInPageArtifactJumpScript(
        `${origin}/a/memo?thread=t1`,
        `${origin}/a/other?thread=t2`,
      ),
    ).toBeNull();
    expect(
      buildInPageArtifactJumpScript(
        `${origin}/a/memo/v/1?thread=t1`,
        `${origin}/a/memo?thread=t2`,
      ),
    ).toBeNull();

    const script = buildInPageArtifactJumpScript(
      `${origin}/a/memo?thread=t1`,
      `${origin}/a/memo?thread=t2&comment=c9`,
    );
    expect(script).toBeTruthy();
    const run = new Function("window", `return ${script};`) as (
      win: unknown,
    ) => boolean;

    // Pushes next URL when origin, pathname, and TanStack Router history state match.
    const pushed: unknown[][] = [];
    const ok = run({
      location: { origin, pathname: "/a/memo/" },
      history: {
        state: { __TSR_key: "k1", __TSR_index: 2 },
        pushState: (...args: unknown[]) => pushed.push(args),
      },
    });
    expect(ok).toBe(true);
    expect(pushed).toEqual([
      [{ __TSR_key: "k1", __TSR_index: 3 }, "", "/a/memo?thread=t2&comment=c9"],
    ]);

    // Fails closed if page navigated away or lacks TanStack Router state.
    expect(
      run({
        location: {
          origin: "https://other.open-artifacts.app",
          pathname: "/a/memo",
        },
        history: {
          state: { __TSR_key: "k1", __TSR_index: 2 },
          pushState: vi.fn(),
        },
      }),
    ).toBe(false);
    expect(
      run({
        location: { origin, pathname: "/a/memo" },
        history: {
          state: null,
          pushState: vi.fn(),
        },
      }),
    ).toBe(false);
  });
});

describe("TabManager.navigateTab (#5173)", () => {
  it("navigates an existing server tab in place, supports inPage updates without loadURL, and rejects disallowed origins or local tabs", () => {
    const loads = new Map<number, string[]>();
    let viewIndex = 0;
    const mgr = createTabManager({
      homeUrl: "https://artifacts.example.com/",
      allowedInstanceOrigins: ["https://artifacts.example.com"],
      localPreviewOrigin: "http://127.0.0.1:43111",
      openExternal: vi.fn(),
      createView: () => {
        const idx = viewIndex++;
        const urls: string[] = [];
        loads.set(idx, urls);
        return {
          loadURL: (url) => {
            urls.push(url);
          },
          onWillNavigate: () => {},
          onWillRedirect: () => {},
          onWillFrameNavigate: () => {},
          setWindowOpenHandler: () => ({ action: "deny" }),
          destroy: () => {},
        };
      },
    });

    const tab = mgr.openTab(
      "https://artifacts.example.com/a/memo?thread=t1",
      "Memo",
    );
    const local = mgr.openLocalPreview(
      "http://127.0.0.1:43111/preview.html",
      "Preview",
    );
    expect(mgr.getTabBarSnapshot().activeTabId).toBe(local.id);

    // Full navigateTab activates the tab, updates URL, and calls loadURL.
    const navigated = mgr.navigateTab(
      tab.id,
      "https://artifacts.example.com/a/memo?thread=t2",
    );
    expect(navigated?.url).toBe(
      "https://artifacts.example.com/a/memo?thread=t2",
    );
    expect(mgr.getTabBarSnapshot().activeTabId).toBe(tab.id);
    expect(loads.get(1)).toEqual([
      "https://artifacts.example.com/a/memo?thread=t1",
      "https://artifacts.example.com/a/memo?thread=t2",
    ]);

    // inPage updates URL and activates without calling loadURL.
    mgr.activateTab("tab_home");
    const jumped = mgr.navigateTab(
      tab.id,
      "https://artifacts.example.com/a/memo?thread=t3",
      { inPage: true },
    );
    expect(jumped?.url).toBe("https://artifacts.example.com/a/memo?thread=t3");
    expect(mgr.getTabBarSnapshot().activeTabId).toBe(tab.id);
    expect(loads.get(1)).toEqual([
      "https://artifacts.example.com/a/memo?thread=t1",
      "https://artifacts.example.com/a/memo?thread=t2",
    ]);

    // Rejects unknown tabs, local-page tabs, and disallowed origins.
    expect(
      mgr.navigateTab("tab_missing", "https://artifacts.example.com/a/memo"),
    ).toBeNull();
    expect(
      mgr.navigateTab(local.id, "https://artifacts.example.com/a/memo"),
    ).toBeNull();
    expect(() =>
      mgr.navigateTab(tab.id, "https://evil.example.com/a/memo"),
    ).toThrow(/Disallowed tab URL origin/);
  });
});

interface MockViewRecord {
  readonly prefs: HardenedWebPreferences;
  readonly loadedUrls: string[];
  readonly inPageUrls: string[];
  navigation?: (url: string, csp: string | null) => void;
  blocksCloseImpl?: (waitForSave: boolean) => Promise<boolean>;
  navigateInPageImpl?: (url: string) => Promise<boolean>;
}

describe.each([
  {
    mode: "self-hosted",
    hosted: false,
    origin: "https://artifacts.example.com",
    otherOrigin: "https://other.example.com",
  },
  {
    mode: "hosted (HOSTED=1)",
    hosted: true,
    origin: "https://hq.open-artifacts.app",
    otherOrigin: "https://other.open-artifacts.app",
  },
])(
  "DesktopRuntime notification & tray tab reuse in $mode mode (#5173)",
  ({ hosted, origin, otherOrigin }) => {
    const tempDirs: string[] = [];
    const runtimes: DesktopRuntime[] = [];

    afterEach(() => {
      while (runtimes.length > 0) {
        runtimes.pop()?.stop();
      }
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    });

    async function setupHarness(opts?: {
      viewHooks?: (record: MockViewRecord) => {
        blocksClose?: boolean;
        navigateInPage?: boolean;
      };
      feedResponses?: Array<{
        cursor: string;
        asks: number;
        items: Array<{
          id: string;
          kind: "ask" | "reply" | "mention";
          artifactId: string;
          title: string;
          href: string;
        }>;
      }>;
    }) {
      const dataDir = mkdtempSync(join(tmpdir(), "oa-rt-5173-"));
      tempDirs.push(dataDir);
      const ipcHandlers = new Map<
        string,
        (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
      >();
      const sentEvents: Array<{ channel: string; payload: unknown }> = [];
      const focusWindow = vi.fn();
      const views: MockViewRecord[] = [];
      const alerts: FeedAlert[] = [];
      const encryptedStore = new Map<string, Buffer>();
      const feedQueue = [...(opts?.feedResponses ?? [])];
      let feedJsonRead = false;
      let feedResolve: (() => void) | undefined;
      let feedSettled = new Promise<void>((resolve) => {
        feedResolve = resolve;
      });
      const resetFeedSignal = () => {
        feedJsonRead = false;
        feedSettled = new Promise<void>((resolve) => {
          feedResolve = resolve;
        });
      };

      const runtime = createDesktopRuntime({
        homeUrl: `${origin}/`,
        allowedInstanceOrigins: [origin, otherOrigin],
        syncDbPath: join(dataDir, "sync.sqlite"),
        platform: "darwin",
        localSyncEnabled: false,
        flagPollIntervalMs: 0,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
        windowHost: {
          minimize: vi.fn(),
          maximize: vi.fn(),
          close: vi.fn(),
          focus: focusWindow,
          getContentBounds: () => ({ width: 1280, height: 840 }),
          sendToChrome: (channel, payload) => {
            sentEvents.push({ channel, payload });
          },
        },
        createView: (prefs): HostWebContentsViewAdapter => {
          const record: MockViewRecord = {
            prefs,
            loadedUrls: [],
            inPageUrls: [],
          };
          views.push(record);
          const hooks = opts?.viewHooks?.(record);
          return {
            loadURL: (url) => {
              record.loadedUrls.push(url);
            },
            ...(hooks?.blocksClose
              ? {
                  blocksClose: (waitForSave: boolean) =>
                    record.blocksCloseImpl
                      ? record.blocksCloseImpl(waitForSave)
                      : Promise.resolve(false),
                }
              : {}),
            ...(hooks?.navigateInPage
              ? {
                  navigateInPage: async (url: string) => {
                    record.inPageUrls.push(url);
                    return record.navigateInPageImpl
                      ? record.navigateInPageImpl(url)
                      : true;
                  },
                }
              : {}),
            onNavigation: (handler) => {
              record.navigation = handler;
            },
            onWillNavigate: () => {},
            onWillRedirect: () => {},
            onWillFrameNavigate: () => {},
            setWindowOpenHandler: () => ({ action: "deny" }),
            setBounds: () => {},
            setVisible: () => {},
            destroy: () => {},
          };
        },
        dialog: {
          showOpenDialog: vi.fn(async () => ({
            canceled: true,
            filePaths: [],
          })),
        },
        safeStorage: {
          isEncryptionAvailable: async () => true,
          encryptString: async (plain) => Buffer.from(plain, "utf8"),
          decryptString: async (buf) => buf.toString("utf8"),
        },
        tokenStore: {
          get: (k) => encryptedStore.get(k) ?? null,
          set: (k, v) => encryptedStore.set(k, v),
          delete: (k) => {
            encryptedStore.delete(k);
          },
        },
        shell: {
          openExternal: vi.fn(),
          showItemInFolder: vi.fn(),
        },
        appHost: {
          quitNow: vi.fn(),
          restartToUpdate: vi.fn(async () => ({ ok: true })),
        },
        trayHost: {
          updateMenu: () => {
            if (!feedJsonRead) return;
            feedJsonRead = false;
            const done = feedResolve;
            // `host.changed()` runs synchronously right before `finally { busy = false }`.
            queueMicrotask(() => done?.());
          },
        },
        signInRunner: async (instanceOrigin) => ({
          sessionToken: "pat_5173",
          instanceOrigin,
        }),
        detectConnectorsFn: async () => [],
        connectConnectorFn: async (id) => ({
          ok: true,
          id,
          status: "connected",
          configPath: null,
          changed: true,
        }),
        notify: (alert) => {
          alerts.push(alert);
          return () => {};
        },
        fetchFn: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes("/api/v1/me")) {
            return Response.json({
              flags: {},
              instance: { hosted },
            });
          }
          if (url.includes("/api/v1/desktop/feed")) {
            const next = feedQueue.shift() ?? {
              cursor: "empty",
              asks: 0,
              items: [],
            };
            const resp = Response.json({
              cursor: next.cursor,
              counts: { asks: next.asks },
              items: next.items.map((item) => ({
                id: item.id,
                kind: item.kind,
                actor: { kind: "agent", name: "Design", me: false },
                artifact: { id: item.artifactId, title: item.title },
                text: "Please check",
                href: item.href,
                createdAt: "2026-12-19T00:00:00Z",
              })),
            });
            const readJson = resp.json.bind(resp);
            resp.json = async () => {
              const data = await readJson();
              feedJsonRead = true;
              return data;
            };
            return resp;
          }
          return Response.json({});
        }) as typeof fetch,
      });

      runtimes.push(runtime);
      runtime.start();
      const signIn = ipcHandlers.get("auth:start-sign-in");
      await signIn?.(VALID_EVENT, { instanceOrigin: origin });
      await feedSettled;

      const pollNext = async () => {
        resetFeedSignal();
        runtime.pollFeed();
        await feedSettled;
      };

      return {
        runtime,
        views,
        alerts,
        focusWindow,
        sentEvents,
        pollNext,
      };
    }

    it("activates an exact-match Home tab or secondary tab without reloading or creating duplicates", async () => {
      const h = await setupHarness({
        feedResponses: [
          { cursor: "c0", asks: 0, items: [] },
          {
            cursor: "c1",
            asks: 0,
            items: [
              {
                id: "n_home",
                kind: "mention",
                artifactId: "home_doc",
                title: "Home Doc",
                href: "/a/home_doc/?thread=t1&comment=c2",
              },
              {
                id: "n_tab",
                kind: "reply",
                artifactId: "sec_doc",
                title: "Secondary Doc",
                href: "/a/sec_doc?thread=t9&comment=c8",
              },
            ],
          },
        ],
      });
      try {
        // Home tab navigated in-page to /a/home_doc?comment=c2&thread=t1 (different param order + extra param).
        h.views[0]?.navigation?.(`${origin}/`, "");
        h.views[0]?.navigation?.(
          `${origin}/a/home_doc?panel=open&comment=c2&thread=t1`,
          null,
        );
        // Secondary tab viewing /a/sec_doc/ with trailing slash and reordered params.
        const secTab = h.runtime.tabManager.openTab(
          `${origin}/a/sec_doc/?comment=c8&panel=open&thread=t9`,
          "Secondary Doc",
        );
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          secTab.id,
        );

        await h.pollNext();
        expect(h.alerts).toHaveLength(2);

        const homeLoadsBefore = h.views[0]?.loadedUrls.length ?? 0;
        const secLoadsBefore = h.views[1]?.loadedUrls.length ?? 0;
        h.focusWindow.mockClear();
        h.sentEvents.length = 0;

        // Clicking notification matching Home tab switches to Home tab without reloading.
        h.alerts[0]?.open();
        expect(h.runtime.tabManager.listTabs()).toHaveLength(2);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          "tab_home",
        );
        expect(h.views[0]?.loadedUrls.length).toBe(homeLoadsBefore);
        expect(h.focusWindow).toHaveBeenCalledOnce();
        expect(
          h.sentEvents.some(
            (e) =>
              e.channel === "app:state-changed" &&
              (e.payload as { screen?: string }).screen === "workspace",
          ),
        ).toBe(true);

        // Clicking notification matching secondary tab switches back to it without reloading.
        h.focusWindow.mockClear();
        h.alerts[1]?.open();
        expect(h.runtime.tabManager.listTabs()).toHaveLength(2);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          secTab.id,
        );
        expect(h.views[1]?.loadedUrls.length).toBe(secLoadsBefore);
        expect(h.focusWindow).toHaveBeenCalledOnce();
      } finally {
        h.runtime.stop();
      }
    });

    it("navigates an existing clean tab when the same artifact is open on a different or missing thread", async () => {
      const h = await setupHarness({
        feedResponses: [
          { cursor: "c0", asks: 0, items: [] },
          {
            cursor: "c1",
            asks: 0,
            items: [
              {
                id: "n_home_thread",
                kind: "mention",
                artifactId: "doc_home",
                title: "Doc Home",
                href: "/a/doc_home?thread=t_new",
              },
              {
                id: "n_sec_thread",
                kind: "reply",
                artifactId: "doc_sec",
                title: "Doc Sec",
                href: "/a/doc_sec?thread=t_2",
              },
            ],
          },
        ],
      });
      try {
        // Home tab is viewing /a/doc_home (no thread query).
        h.views[0]?.navigation?.(`${origin}/`, "");
        h.views[0]?.navigation?.(`${origin}/a/doc_home`, null);
        // Secondary tab is viewing /a/doc_sec?thread=t_1.
        const secTab = h.runtime.tabManager.openTab(
          `${origin}/a/doc_sec?thread=t_1`,
          "Doc Sec",
        );

        await h.pollNext();
        expect(h.alerts).toHaveLength(2);

        // Click notification for Home tab's artifact with a new thread.
        h.alerts[0]?.open();
        expect(h.runtime.tabManager.listTabs()).toHaveLength(2);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          "tab_home",
        );
        expect(h.runtime.tabManager.getTabBarSnapshot().homeTab.url).toBe(
          `${origin}/a/doc_home?thread=t_new`,
        );
        expect(h.views[0]?.loadedUrls.at(-1)).toBe(
          `${origin}/a/doc_home?thread=t_new`,
        );

        // Click notification for secondary tab's artifact with a different thread.
        h.alerts[1]?.open();
        expect(h.runtime.tabManager.listTabs()).toHaveLength(2);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          secTab.id,
        );
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === secTab.id)?.url,
        ).toBe(`${origin}/a/doc_sec?thread=t_2`);
        expect(h.views[1]?.loadedUrls).toEqual([
          `${origin}/a/doc_sec?thread=t_1`,
          `${origin}/a/doc_sec?thread=t_2`,
        ]);
      } finally {
        h.runtime.stop();
      }
    });

    it("never reloads a dirty tab (markTabDirty or blocksClose), falling back to a new tab when in-page jump is unavailable", async () => {
      const h = await setupHarness({
        viewHooks: () => ({ blocksClose: true }),
        feedResponses: [
          { cursor: "c0", asks: 0, items: [] },
          {
            cursor: "c1",
            asks: 0,
            items: [
              {
                id: "n_marked",
                kind: "mention",
                artifactId: "doc_marked",
                title: "Marked Dirty",
                href: "/a/doc_marked?thread=t2",
              },
              {
                id: "n_live",
                kind: "reply",
                artifactId: "doc_live",
                title: "Live Dirty",
                href: "/a/doc_live?thread=t2",
              },
              {
                id: "n_throw",
                kind: "reply",
                artifactId: "doc_throw",
                title: "Probe Error",
                href: "/a/doc_throw?thread=t2",
              },
            ],
          },
        ],
      });
      try {
        const markedTab = h.runtime.tabManager.openTab(
          `${origin}/a/doc_marked?thread=t1`,
          "Marked Dirty",
        );
        h.runtime.tabManager.markTabDirty(markedTab.id, true);

        const liveTab = h.runtime.tabManager.openTab(
          `${origin}/a/doc_live?thread=t1`,
          "Live Dirty",
        );
        const liveView = h.views[2];
        if (liveView) liveView.blocksCloseImpl = async () => true;

        const throwTab = h.runtime.tabManager.openTab(
          `${origin}/a/doc_throw?thread=t1`,
          "Probe Error",
        );
        const throwView = h.views[3];
        if (throwView)
          throwView.blocksCloseImpl = async () => {
            throw new Error("renderer busy");
          };

        await h.pollNext();
        expect(h.alerts).toHaveLength(3);

        // 1. Explicitly marked dirty tab is never reloaded -> opens a new tab.
        h.alerts[0]?.open();
        expect(h.views[1]?.loadedUrls).toEqual([
          `${origin}/a/doc_marked?thread=t1`,
        ]);
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === markedTab.id)
            ?.url,
        ).toBe(`${origin}/a/doc_marked?thread=t1`);
        expect(
          h.runtime.tabManager
            .listTabs()
            .find(
              (t) =>
                t.id === h.runtime.tabManager.getTabBarSnapshot().activeTabId,
            )?.url,
        ).toBe(`${origin}/a/doc_marked?thread=t2`);

        // 2. Live beforeunload dirty tab (blocksClose => true) is never reloaded -> opens a new tab.
        h.alerts[1]?.open();
        await vi.waitFor(() => {
          expect(
            h.runtime.tabManager
              .listTabs()
              .find(
                (t) =>
                  t.id === h.runtime.tabManager.getTabBarSnapshot().activeTabId,
              )?.url,
          ).toBe(`${origin}/a/doc_live?thread=t2`);
        });
        expect(h.views[2]?.loadedUrls).toEqual([
          `${origin}/a/doc_live?thread=t1`,
        ]);
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === liveTab.id)?.url,
        ).toBe(`${origin}/a/doc_live?thread=t1`);

        // 3. Failed blocksClose probe fails closed (treated as dirty) -> opens a new tab.
        h.alerts[2]?.open();
        await vi.waitFor(() => {
          expect(
            h.runtime.tabManager
              .listTabs()
              .find(
                (t) =>
                  t.id === h.runtime.tabManager.getTabBarSnapshot().activeTabId,
              )?.url,
          ).toBe(`${origin}/a/doc_throw?thread=t2`);
        });
        expect(h.views[3]?.loadedUrls).toEqual([
          `${origin}/a/doc_throw?thread=t1`,
        ]);
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === throwTab.id)
            ?.url,
        ).toBe(`${origin}/a/doc_throw?thread=t1`);
      } finally {
        h.runtime.stop();
      }
    });

    it("uses in-page thread jump without full document reload on dirty and clean tabs, falling back safely if in-page jump refuses or versions differ", async () => {
      const h = await setupHarness({
        viewHooks: () => ({ blocksClose: true, navigateInPage: true }),
        feedResponses: [
          { cursor: "c0", asks: 0, items: [] },
          {
            cursor: "c1",
            asks: 0,
            items: [
              {
                id: "n_dirty_inpage",
                kind: "mention",
                artifactId: "doc_inpage",
                title: "Dirty In-Page",
                href: "/a/doc_inpage?thread=t2",
              },
              {
                id: "n_dirty_ver",
                kind: "reply",
                artifactId: "doc_ver",
                title: "Dirty Version",
                href: "/a/doc_ver?thread=t2",
              },
              {
                id: "n_prefer_clean",
                kind: "mention",
                artifactId: "doc_pair",
                title: "Pair Doc",
                href: "/a/doc_pair?thread=t3",
              },
            ],
          },
        ],
      });
      try {
        // Dirty tab with working in-page jump: preserves unsaved edits & zero duplicate tab.
        const dirtyInPage = h.runtime.tabManager.openTab(
          `${origin}/a/doc_inpage?thread=t1`,
          "Dirty In-Page",
        );
        h.runtime.tabManager.markTabDirty(dirtyInPage.id, true);

        // Dirty tab on explicit /v/1 when target is latest /a/doc_ver: must open a new tab.
        const dirtyVer = h.runtime.tabManager.openTab(
          `${origin}/a/doc_ver/v/1?thread=t1`,
          "Dirty Version",
        );
        h.runtime.tabManager.markTabDirty(dirtyVer.id, true);

        // Pair of tabs for doc_pair: first is live-dirty, second is clean.
        const pairDirty = h.runtime.tabManager.openTab(
          `${origin}/a/doc_pair?thread=t1`,
          "Pair Doc",
        );
        const pairDirtyView = h.views[3];
        if (pairDirtyView) pairDirtyView.blocksCloseImpl = async () => true;
        const pairClean = h.runtime.tabManager.openTab(
          `${origin}/a/doc_pair?thread=t2`,
          "Pair Doc",
        );
        const pairCleanView = h.views[4];
        if (pairCleanView) pairCleanView.navigateInPageImpl = async () => false;

        await h.pollNext();
        expect(h.alerts).toHaveLength(3);

        // 1. Dirty tab jumps in-page without calling loadURL or opening a duplicate tab.
        const countBefore = h.runtime.tabManager.listTabs().length;
        h.alerts[0]?.open();
        await vi.waitFor(() => {
          expect(
            h.runtime.tabManager.listTabs().find((t) => t.id === dirtyInPage.id)
              ?.url,
          ).toBe(`${origin}/a/doc_inpage?thread=t2`);
        });
        expect(h.runtime.tabManager.listTabs()).toHaveLength(countBefore);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          dirtyInPage.id,
        );
        expect(h.views[1]?.loadedUrls).toEqual([
          `${origin}/a/doc_inpage?thread=t1`,
        ]);
        expect(h.views[1]?.inPageUrls).toEqual([
          `${origin}/a/doc_inpage?thread=t2`,
        ]);

        // 2. Dirty tab on different version (/v/1 vs latest) is untouched; opens a new tab.
        h.alerts[1]?.open();
        await vi.waitFor(() => {
          expect(h.runtime.tabManager.listTabs()).toHaveLength(countBefore + 1);
        });
        expect(h.views[2]?.loadedUrls).toEqual([
          `${origin}/a/doc_ver/v/1?thread=t1`,
        ]);
        expect(h.views[2]?.inPageUrls).toEqual([]);
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === dirtyVer.id)
            ?.url,
        ).toBe(`${origin}/a/doc_ver/v/1?thread=t1`);

        // 3. Skips live-dirty tab and reuses the clean tab (falling back to loadURL when navigateInPage returns false).
        const countBeforePair = h.runtime.tabManager.listTabs().length;
        h.alerts[2]?.open();
        await vi.waitFor(() => {
          expect(
            h.runtime.tabManager.listTabs().find((t) => t.id === pairClean.id)
              ?.url,
          ).toBe(`${origin}/a/doc_pair?thread=t3`);
        });
        expect(h.runtime.tabManager.listTabs()).toHaveLength(countBeforePair);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          pairClean.id,
        );
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === pairDirty.id)
            ?.url,
        ).toBe(`${origin}/a/doc_pair?thread=t1`);
        expect(h.views[3]?.loadedUrls).toEqual([
          `${origin}/a/doc_pair?thread=t1`,
        ]);
        expect(h.views[4]?.loadedUrls).toEqual([
          `${origin}/a/doc_pair?thread=t2`,
          `${origin}/a/doc_pair?thread=t3`,
        ]);
      } finally {
        h.runtime.stop();
      }
    });

    it("never matches across different instance origins and opens a new tab when no tab matches", async () => {
      const h = await setupHarness({
        feedResponses: [
          { cursor: "c0", asks: 0, items: [] },
          {
            cursor: "c1",
            asks: 0,
            items: [
              {
                id: "n_cross",
                kind: "mention",
                artifactId: "shared_id",
                title: "Shared ID",
                href: "/a/shared_id?thread=t1",
              },
              {
                id: "n_new",
                kind: "reply",
                artifactId: "brand_new",
                title: "Brand New",
                href: "/a/brand_new?thread=t5",
              },
            ],
          },
        ],
      });
      try {
        // Open a tab on a DIFFERENT allowed origin with the exact same /a/<id>?thread=t1 path.
        const otherTab = h.runtime.tabManager.openTab(
          `${otherOrigin}/a/shared_id?thread=t1`,
          "Other Origin",
        );
        await h.pollNext();
        expect(h.alerts).toHaveLength(2);

        // Must NOT reuse the cross-origin tab; opens a new tab on current origin.
        h.alerts[0]?.open();
        expect(h.runtime.tabManager.listTabs()).toHaveLength(3);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).not.toBe(
          otherTab.id,
        );
        expect(
          h.runtime.tabManager
            .listTabs()
            .find(
              (t) =>
                t.id === h.runtime.tabManager.getTabBarSnapshot().activeTabId,
            )?.url,
        ).toBe(`${origin}/a/shared_id?thread=t1`);

        // No existing tab for brand_new -> opens a new tab.
        h.alerts[1]?.open();
        expect(h.runtime.tabManager.listTabs()).toHaveLength(4);
        expect(
          h.runtime.tabManager
            .listTabs()
            .find(
              (t) =>
                t.id === h.runtime.tabManager.getTabBarSnapshot().activeTabId,
            )?.url,
        ).toBe(`${origin}/a/brand_new?thread=t5`);
      } finally {
        h.runtime.stop();
      }
    });

    it("reuses already-open tabs when clicking tray decision items", async () => {
      const h = await setupHarness({
        feedResponses: [
          {
            cursor: "c0",
            asks: 2,
            items: [
              {
                id: "ask_exact",
                kind: "ask",
                artifactId: "plan_a",
                title: "Plan A",
                href: "/a/plan_a?thread=t_ask1",
              },
              {
                id: "ask_diff",
                kind: "ask",
                artifactId: "plan_b",
                title: "Plan B",
                href: "/a/plan_b?thread=t_ask2",
              },
            ],
          },
        ],
      });
      try {
        const tabA = h.runtime.tabManager.openTab(
          `${origin}/a/plan_a?thread=t_ask1`,
          "Plan A",
        );
        const tabB = h.runtime.tabManager.openTab(
          `${origin}/a/plan_b?thread=t_old`,
          "Plan B",
        );
        h.runtime.tabManager.activateTab("tab_home");

        // Tray click for exact match activates tabA without reload.
        await h.runtime.handleTrayAction("decision:ask_exact");
        expect(h.runtime.tabManager.listTabs()).toHaveLength(3);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          tabA.id,
        );
        expect(h.views[1]?.loadedUrls).toEqual([
          `${origin}/a/plan_a?thread=t_ask1`,
        ]);

        // Tray click for same artifact with different thread navigates tabB in place.
        await h.runtime.handleTrayAction("decision:ask_diff");
        expect(h.runtime.tabManager.listTabs()).toHaveLength(3);
        expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
          tabB.id,
        );
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === tabB.id)?.url,
        ).toBe(`${origin}/a/plan_b?thread=t_ask2`);
      } finally {
        h.runtime.stop();
      }
    });

    it("guards against TOCTOU navigation during async probes and preserves Shell-stripped URLs after in-page jump", async () => {
      const h = await setupHarness({
        viewHooks: () => ({ blocksClose: true, navigateInPage: true }),
        feedResponses: [
          { cursor: "c0", asks: 0, items: [] },
          {
            cursor: "c1",
            asks: 0,
            items: [
              {
                id: "n_away_probe",
                kind: "mention",
                artifactId: "doc_away_probe",
                title: "Away Probe",
                href: "/a/doc_away_probe?thread=t2",
              },
              {
                id: "n_exact_probe",
                kind: "mention",
                artifactId: "doc_exact_probe",
                title: "Exact Probe",
                href: "/a/doc_exact_probe?thread=t2",
              },
              {
                id: "n_away_inpage",
                kind: "mention",
                artifactId: "doc_away_inpage",
                title: "Away InPage",
                href: "/a/doc_away_inpage?thread=t2",
              },
              {
                id: "n_shell_strip",
                kind: "reply",
                artifactId: "doc_strip",
                title: "Shell Strip",
                href: "/a/doc_strip?thread=t2",
              },
            ],
          },
        ],
      });
      try {
        // 1. Tab navigates to a different artifact while blocksClose(false) is awaiting.
        const awayProbeTab = h.runtime.tabManager.openTab(
          `${origin}/a/doc_away_probe?thread=t1`,
          "Away Probe",
        );
        const awayProbeView = h.views[1];
        awayProbeView?.navigation?.(`${origin}/a/doc_away_probe?thread=t1`, "");
        if (awayProbeView) {
          awayProbeView.blocksCloseImpl = async () => {
            awayProbeView.navigation?.(`${origin}/a/other_doc`, null);
            return false;
          };
        }

        // 2. Tab becomes an exact match while blocksClose(false) is awaiting.
        const exactProbeTab = h.runtime.tabManager.openTab(
          `${origin}/a/doc_exact_probe?thread=t1`,
          "Exact Probe",
        );
        const exactProbeView = h.views[2];
        exactProbeView?.navigation?.(
          `${origin}/a/doc_exact_probe?thread=t1`,
          "",
        );
        if (exactProbeView) {
          exactProbeView.blocksCloseImpl = async () => {
            exactProbeView.navigation?.(
              `${origin}/a/doc_exact_probe?thread=t2`,
              null,
            );
            return false;
          };
        }

        // 3. Tab navigates to another page while navigateInPage is awaiting and returns false.
        const awayInPageTab = h.runtime.tabManager.openTab(
          `${origin}/a/doc_away_inpage?thread=t1`,
          "Away InPage",
        );
        const awayInPageView = h.views[3];
        awayInPageView?.navigation?.(
          `${origin}/a/doc_away_inpage?thread=t1`,
          "",
        );
        if (awayInPageView) {
          awayInPageView.navigateInPageImpl = async () => {
            awayInPageView.navigation?.(`${origin}/inbox`, null);
            return false;
          };
        }

        // 4. Shell strips ?thread= on did-navigate-in-page before navigateInPage resolves true.
        const stripTab = h.runtime.tabManager.openTab(
          `${origin}/a/doc_strip?panel=open&tab=comments`,
          "Shell Strip",
        );
        const stripView = h.views[4];
        stripView?.navigation?.(
          `${origin}/a/doc_strip?panel=open&tab=comments`,
          "",
        );
        if (stripView) {
          stripView.navigateInPageImpl = async (nextUrl) => {
            stripView.navigation?.(nextUrl, null);
            stripView.navigation?.(
              `${origin}/a/doc_strip?panel=open&tab=comments`,
              null,
            );
            return true;
          };
        }

        h.runtime.tabManager.activateTab("tab_home");
        await h.pollNext();
        expect(h.alerts).toHaveLength(4);

        // 1. Must NOT overwrite awayProbeTab; opens a new tab instead.
        const count1 = h.runtime.tabManager.listTabs().length;
        h.alerts[0]?.open();
        await vi.waitFor(() => {
          expect(h.runtime.tabManager.listTabs()).toHaveLength(count1 + 1);
        });
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === awayProbeTab.id)
            ?.url,
        ).toBe(`${origin}/a/other_doc`);
        expect(awayProbeView?.loadedUrls).toEqual([
          `${origin}/a/doc_away_probe?thread=t1`,
        ]);
        expect(awayProbeView?.inPageUrls).toEqual([]);

        // 2. Activates exactProbeTab without calling loadURL or navigateInPage.
        const count2 = h.runtime.tabManager.listTabs().length;
        h.alerts[1]?.open();
        await vi.waitFor(() => {
          expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
            exactProbeTab.id,
          );
        });
        expect(h.runtime.tabManager.listTabs()).toHaveLength(count2);
        expect(exactProbeView?.loadedUrls).toEqual([
          `${origin}/a/doc_exact_probe?thread=t1`,
        ]);
        expect(exactProbeView?.inPageUrls).toEqual([]);

        // 3. Must NOT overwrite awayInPageTab via loadURL; opens a new tab instead.
        const count3 = h.runtime.tabManager.listTabs().length;
        h.alerts[2]?.open();
        await vi.waitFor(() => {
          expect(h.runtime.tabManager.listTabs()).toHaveLength(count3 + 1);
        });
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === awayInPageTab.id)
            ?.url,
        ).toBe(`${origin}/inbox`);
        expect(awayInPageView?.loadedUrls).toEqual([
          `${origin}/a/doc_away_inpage?thread=t1`,
        ]);

        // 4. Activates stripTab and preserves Shell-stripped URL instead of stamping stale ?thread=t2.
        const count4 = h.runtime.tabManager.listTabs().length;
        h.alerts[3]?.open();
        await vi.waitFor(() => {
          expect(h.runtime.tabManager.getTabBarSnapshot().activeTabId).toBe(
            stripTab.id,
          );
        });
        expect(h.runtime.tabManager.listTabs()).toHaveLength(count4);
        expect(
          h.runtime.tabManager.listTabs().find((t) => t.id === stripTab.id)
            ?.url,
        ).toBe(`${origin}/a/doc_strip?panel=open&tab=comments`);
        expect(stripView?.loadedUrls).toEqual([
          `${origin}/a/doc_strip?panel=open&tab=comments`,
        ]);
      } finally {
        h.runtime.stop();
      }
    });
  },
);

import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  artifactUrl,
  type FeedAlert,
  startDesktopFeed,
} from "../src/main/desktop-feed.ts";
import { installTools } from "../src/main/desktop-settings.ts";
import { sessionRevocations } from "../src/main/session-revocation.ts";
import { trayBounds } from "../src/main/tray-window.ts";

const origin = "https://team.example";
function item(id: string, kind = "ask") {
  return {
    id,
    kind,
    actor: { kind: "agent", name: "Design", me: false },
    artifact: { id, title: "Q4 Board Memo" },
    text: "Ready?",
    href: `/a/${id}?thread=abc`,
    createdAt: "2026-12-14T00:00:00Z",
  };
}
function response(
  cursor: string,
  asks: number,
  ...items: ReturnType<typeof item>[]
) {
  return Response.json({ cursor, counts: { asks }, items });
}
describe("Desktop feed", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it("logs only failure categories and retries from the last good cursor", async () => {
    vi.useFakeTimers();
    const report = vi.fn();
    const notify = vi.fn();
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response("one", 0))
      .mockRejectedValueOnce(Error("private"))
      .mockResolvedValueOnce(new Response("private", { status: 401 }))
      .mockResolvedValueOnce(new Response("private", { status: 403 }))
      .mockResolvedValueOnce(new Response("private"))
      .mockResolvedValueOnce(Response.json({ private: true }))
      .mockResolvedValueOnce(response("two", 1, item("a")))
      .mockResolvedValueOnce(new Response("private", { status: 404 }));
    const feed = startDesktopFeed(origin, "private", request, {
      report,
      notify,
      open: vi.fn(),
      changed: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 7; i++) await feed.poll();
    expect(request.mock.calls[6]?.[0]).toBe(
      `${origin}/api/v1/desktop/feed?since=one`,
    );
    expect(notify).toHaveBeenCalledOnce();
    expect(report.mock.calls).toEqual(
      [
        "network",
        "http-401",
        "http-403",
        "invalid-json",
        "invalid-feed",
        "http-404",
      ].map((code) => [code]),
    );
    feed.stop();
  });
  it("keeps muted asks in the tray and applies preview and reply preferences to new alerts", async () => {
    vi.useFakeTimers();
    const notify = vi.fn();
    const batch = (
      cursor: string,
      interrupt: string,
      ...items: ReturnType<typeof item>[]
    ) =>
      Response.json({
        cursor,
        counts: { asks: 1 },
        notifications: { interrupt, lockScreenDetail: false },
        items,
      });
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response("one", 0))
      .mockResolvedValueOnce(batch("two", "none", item("a")))
      .mockResolvedValueOnce(
        batch(
          "three",
          "mentions",
          item("b", "reply"),
          item("c", "mention"),
          item("a"),
        ),
      )
      .mockResolvedValueOnce(batch("four", "everything", item("d", "reply")));
    const feed = startDesktopFeed(origin, "private", request, {
      notify,
      open: vi.fn(),
      changed: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(0);
    await feed.poll();
    expect(feed.count).toBe(1);
    expect(notify).not.toHaveBeenCalled();
    await feed.poll();
    await feed.poll();
    expect(notify.mock.calls.map(([a]) => [a.title, a.body])).toEqual([
      ["Open Artifacts", "New mention"],
      ["Open Artifacts", "New reply"],
    ]);
    feed.stop();
  });
  it("uses cursors, reconciles answered asks and suppresses replay, snoozed and stale clicks", async () => {
    vi.useFakeTimers();
    const alerts: FeedAlert[] = [];
    const open = vi.fn();
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response("one", 1, item("old")))
      .mockResolvedValueOnce(
        response("two", 2, item("new"), item("reply", "reply")),
      )
      .mockResolvedValueOnce(response("three", 1, item("reply", "reply")))
      .mockResolvedValueOnce(
        response("four", 1, item("new"), item("reply", "reply")),
      )
      .mockResolvedValueOnce(response("five", 1, item("later", "mention")))
      .mockResolvedValueOnce(response("six", 1, item("final", "mention")));
    const feed = startDesktopFeed(origin, "session", request, {
      changed: vi.fn(),
      open,
      notify: (alert) => {
        alerts.push(alert);
        return undefined;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.count).toBe(1);
    expect(alerts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30000);
    expect(request.mock.calls[1]).toEqual([
      `${origin}/api/v1/desktop/feed?since=one`,
      expect.objectContaining({
        headers: { Authorization: "Bearer session" },
        redirect: "error",
      }),
    ]);
    expect(alerts.map((a) => [a.title, a.body])).toEqual([
      ["Design needs your decision", "Q4 Board Memo: Ready?"],
      ["Design replied on Q4 Board Memo", "Ready?"],
    ]);
    await feed.poll();
    expect(feed.decisions().map((d) => d.id)).toEqual(["new"]);
    expect(alerts).toHaveLength(2);
    alerts[1]?.snooze();
    await feed.poll();
    expect(alerts).toHaveLength(2);
    vi.setSystemTime(Date.now() + 3600000);
    await feed.poll();
    expect(alerts[2]?.title).toBe("Design mentioned you on Q4 Board Memo");
    feed.select("new");
    expect(open).toHaveBeenCalledWith(
      `${origin}/a/new?thread=abc`,
      "Q4 Board Memo",
    );
    feed.stop();
    alerts[0]?.open();
    expect(open).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30000);
    expect(request).toHaveBeenCalledTimes(6);
  });
  it("clears the tray on flag-off and refuses cross-origin or mismatched links", async () => {
    vi.useFakeTimers();
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response("first", 1, item("a")))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const notify = vi.fn();
    const feed = startDesktopFeed(origin, "session", request, {
      changed: vi.fn(),
      open: vi.fn(),
      notify,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.count).toBe(1);
    await feed.poll();
    expect(feed.decisions()).toEqual([]);
    expect(feed.count).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    feed.stop();
    for (const href of [
      "//example.org/a/a",
      "https://user@team.example/a/a",
      "/a/b",
      "/auth/logout",
      "file:///a/a",
    ])
      expect(artifactUrl(origin, "a", href)).toBeUndefined();
  });
});
it("anchors below the macOS icon or above the Windows tray on the correct display", () => {
  const area = { x: -1280, y: 30, width: 1280, height: 840 };
  expect(
    trayBounds({ x: -24, y: 0, width: 24, height: 30 }, area, 320, true),
  ).toEqual({ x: -298, y: 38, width: 298, height: 320 });
  expect(
    trayBounds({ x: -1280, y: 870, width: 16, height: 25 }, area, 320, false),
  ).toEqual({ x: -1280, y: 542, width: 298, height: 320 });
});
it("installs launchers without overwriting existing tools", () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-cli-"));
  try {
    const bin = join(dir, "bin"),
      exec = join(dir, "Desktop"),
      bus = join(dir, "bus.mjs");
    writeFileSync(exec, "desktop");
    writeFileSync(bus, "helper");
    if (process.platform !== "win32") {
      installTools(bin, exec, bus, false);
      expect(readlinkSync(join(bin, "oa"))).toBe(exec);
      expect(readFileSync(join(bin, "oa-bus"), "utf8")).toContain(
        "ELECTRON_RUN_AS_NODE=1",
      );
    }
    installTools(bin, exec, bus, true);
    writeFileSync(join(bin, "oa.cmd"), "original");
    expect(() => installTools(bin, exec, bus, true)).toThrow();
    expect(readFileSync(join(bin, "oa.cmd"), "utf8")).toBe("original");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("retries a failed revocation on launch from a separate sealed record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-revoke-"));
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => Buffer.from(s).reverse(),
    decryptStringAsync: async (b: Buffer) => ({
      result: b.reverse().toString(),
      shouldReEncrypt: false,
    }),
  };
  try {
    const launch = () => sessionRevocations(dir, storage, request, false);
    await launch().revoke(origin, "C".repeat(16), "private-token");
    const [file] = readdirSync(dir);
    expect(file).toBeTruthy();
    expect(readFileSync(join(dir, file ?? ""), "utf8")).not.toContain(
      "private-token",
    );
    await launch().retry();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]).toEqual([
      `${origin}/api/v1/tokens/${"C".repeat(16)}`,
      expect.objectContaining({
        method: "DELETE",
        redirect: "error",
        headers: { Authorization: "Bearer private-token" },
      }),
    ]);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

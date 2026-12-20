import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { desktopUpdater, signedUpdater } from "../src/main/desktop-updater.ts";

function fixture(mac = false) {
  const file = {
    url: "Open-Artifacts-1.2.3-mac-arm64.zip",
    sha512: Buffer.alloc(64).toString("base64"),
  };
  const native = Object.assign(new EventEmitter(), {
    checkForUpdates: vi.fn(),
  });
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    allowDowngrade: true,
    setFeedURL: vi.fn(),
    quitAndInstall: vi.fn(),
    checkForUpdates: vi.fn(async () => ({
      isUpdateAvailable: true,
      updateInfo: { version: "1.2.3", files: [file] },
    })),
    downloadUpdate: vi.fn(async () => {
      updater.emit("download-progress", { percent: 44 });
      updater.emit("update-downloaded");
      return [];
    }),
  });
  const changed = vi.fn();
  const controller = desktopUpdater(
    updater as unknown as Parameters<typeof desktopUpdater>[0],
    changed,
    mac ? native : undefined,
  );
  return { controller, updater, native, changed, file };
}
afterEach(() => {
  vi.useRealTimers();
});
it("downloads once and installs only on explicit restart", async () => {
  const { controller, updater, changed } = fixture();
  expect(controller.state().status).toBe("idle");
  expect(updater.autoInstallOnAppQuit).toBe(false);
  expect(updater.setFeedURL).toHaveBeenCalledWith(
    expect.objectContaining({
      url: "https://github.com/open-artifacts-ai/open-artifacts/releases/download/desktop-stable/",
    }),
  );
  expect(controller.install()).toBe(false);
  await Promise.all([controller.check(), controller.check()]);
  expect(changed.mock.calls.map(([s]) => s.status)).toEqual([
    "checking",
    "downloading",
    "downloading",
    "ready",
  ]);
  expect(changed.mock.calls[2][0].percent).toBe(44);
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
  expect(updater.quitAndInstall).not.toHaveBeenCalled();
  controller.install();
  expect(updater.quitAndInstall).toHaveBeenCalledOnce();
});
it("waits for native Squirrel verification", async () => {
  const { controller, native } = fixture(true);
  await controller.check();
  expect(native.checkForUpdates).toHaveBeenCalledOnce();
  expect(controller.install()).toBe(false);
  native.emit("update-downloaded");
  expect(controller.state().status).toBe("ready");
});
it("rejects foreign payloads and recovers at the next scheduled check", async () => {
  vi.useFakeTimers();
  const { controller, updater, file } = fixture();
  file.url = "http://example.org/update.zip";
  const stop = controller.start();
  await vi.advanceTimersByTimeAsync(15000);
  expect(controller.state().status).toBe("error");
  expect(updater.downloadUpdate).not.toHaveBeenCalled();
  updater.checkForUpdates.mockImplementationOnce(async () => {
    updater.emit("update-not-available");
    return {
      isUpdateAvailable: false,
      updateInfo: { version: "1.2.3", files: [] },
    };
  });
  await vi.advanceTimersByTimeAsync(4 * 3600000);
  expect(controller.state().status).toBe("up-to-date");
  updater.emit("error", new Error("offline"));
  expect(controller.state().status).toBe("error");
  stop();
  expect(vi.getTimerCount()).toBe(0);
});
it("leaves dev and unsigned packages on manual checks", async () => {
  for (const packaged of [true, false]) {
    const native = await signedUpdater(packaged, "darwin", "missing-resources");
    expect(native).toBeUndefined();
    const controller = desktopUpdater(native, vi.fn());
    expect(controller.state().automatic).toBe(false);
    expect(controller.install()).toBe(false);
  }
});

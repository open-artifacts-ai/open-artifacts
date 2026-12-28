import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import {
  desktopUpdater,
  notarizedAssessment,
  signedUpdater,
} from "../src/main/desktop-updater.ts";

function fixture(mac = false) {
  const file = {
    url: "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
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
      url: "https://downloads.open-artifacts.com/desktop/",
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
it.each(["update-not-available", "error"])(
  "defers Squirrel staging to guarded install and exits on %s",
  async (event) => {
    const { controller, native, updater, changed } = fixture(true);
    await controller.check();
    expect(native.checkForUpdates).not.toHaveBeenCalled();
    expect(controller.state().status).toBe("ready");
    const exit = vi.fn();
    expect(controller.install(exit)).toBe(true);
    expect(updater.quitAndInstall).toHaveBeenCalledOnce();
    native.emit(event, new Error("rejected"));
    updater.emit("error", new Error("forwarded"));
    expect(exit).toHaveBeenCalledOnce();
    expect(controller.state().status).toBe("error");
    expect(
      changed.mock.calls.filter(([s]) => s.status === "error"),
    ).toHaveLength(1);
  },
);
it("releases the manual check while downloading and recovers after a native refusal", async () => {
  const { controller, updater, native } = fixture(true);
  let finish!: () => void;
  updater.downloadUpdate.mockImplementationOnce(
    () =>
      new Promise<never[]>((resolve) => {
        finish = () => resolve([]);
      }),
  );
  await controller.check();
  expect(controller.state().status).toBe("downloading");
  await controller.check();
  expect(updater.downloadUpdate).toHaveBeenCalledOnce();
  finish();
  native.emit("update-not-available");
  expect(controller.state().status).toBe("error");
  await controller.check();
  expect(controller.state().status).toBe("ready");
});
it("settles silent checks, rejects malformed files and reports event plus rejection once", async () => {
  const { controller, updater, changed } = fixture();
  updater.checkForUpdates.mockResolvedValueOnce({
    isUpdateAvailable: false,
    updateInfo: { version: "1.2.3", files: [] },
  });
  await controller.check();
  expect(controller.state().status).toBe("up-to-date");
  updater.checkForUpdates.mockResolvedValueOnce({
    isUpdateAvailable: true,
    updateInfo: { version: "1.2.3", files: null as never },
  });
  await controller.check();
  expect(controller.state().status).toBe("error");
  expect(updater.downloadUpdate).not.toHaveBeenCalled();
  for (const method of [updater.checkForUpdates, updater.downloadUpdate]) {
    changed.mockClear();
    method.mockImplementationOnce(async () => {
      const error = new Error("offline");
      updater.emit("error", error);
      throw error;
    });
    await controller.check();
    expect(
      changed.mock.calls.filter(([s]) => s.status === "error"),
    ).toHaveLength(1);
  }
});
it("rejects disabled Gatekeeper assessments on either output stream", () => {
  const source = "source=Notarized Developer ID";
  expect(notarizedAssessment({ stdout: source, stderr: "" })).toBe(true);
  expect(
    notarizedAssessment({ stdout: "assessments disabled", stderr: source }),
  ).toBe(false);
  expect(
    notarizedAssessment({ stdout: source, stderr: "Assessments disabled" }),
  ).toBe(false);
  expect(notarizedAssessment({ stdout: "", stderr: "accepted" })).toBe(false);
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
it("accepts .N immutable v*-desktop release URLs and rejects relative, mutable, or mismatched URLs", async () => {
  const { controller, updater, file } = fixture();
  file.url =
    "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop.2/Open-Artifacts-1.2.3-mac-arm64.zip";
  await controller.check();
  expect(controller.state().status).toBe("ready");

  for (const goodUrl of [
    "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop.2/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.2/Open-Artifacts-1.2.3-mac-x64.zip",
    "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-win-x64-setup.exe",
  ]) {
    const next = fixture();
    next.file.url = goodUrl;
    await next.controller.check();
    expect(next.controller.state().status, goodUrl).toBe("ready");
    expect(next.updater.downloadUpdate, goodUrl).toHaveBeenCalledOnce();
  }

  for (const badUrl of [
    "Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://github.com/open-artifacts-ai/open-artifacts/releases/download/desktop-stable/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.4-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://github.com/other/repo/releases/download/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
    "http://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com.evil.example/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com/other/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com/desktop/v1.2.4-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com/desktop/desktop-stable/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip?sig=1",
    "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip#frag",
    "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/../v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/%2e%2e/Open-Artifacts-1.2.3-mac-arm64.zip",
    "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
  ]) {
    const next = fixture();
    next.file.url = badUrl;
    await next.controller.check();
    expect(next.controller.state().status, badUrl).toBe("error");
    expect(next.updater.downloadUpdate, badUrl).not.toHaveBeenCalled();
  }
  expect(updater.downloadUpdate).toHaveBeenCalledOnce();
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

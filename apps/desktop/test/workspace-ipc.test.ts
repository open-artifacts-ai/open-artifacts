import { describe, expect, it, vi } from "vitest";
import type { IpcMainAdapter } from "../src/main/ipc-router.ts";
import {
  registerWorkspaceIpc,
  workspaceFolder,
} from "../src/main/workspace-ipc.ts";

const origin = "https://acme.example";
function setup() {
  let invoke!: Parameters<IpcMainAdapter["handle"]>[1];
  const frame = { url: `${origin}/`, origin, send: vi.fn() };
  const contents = { mainFrame: frame, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: frame };
  const handlers = {
    origin: vi.fn<() => string | null>(() => origin),
    generation: () => 1,
    contents: () => [contents],
    state: vi.fn(() => ({
      liveAgentCount: 2,
      connectedAppCount: 1,
      folders: [],
    })),
    notification: vi.fn(() => "requested"),
    openTab: vi.fn(),
    openPresenter: vi.fn(async () => {}),
    settingsSlot: vi.fn(),
    showPanel: vi.fn(),
    addFolder: vi.fn(async () => ({ localPath: "/private" })),
    dialog: {
      showOpenDialog: vi.fn(async () => ({
        canceled: false,
        filePaths: ["/private"],
      })),
    },
  };
  registerWorkspaceIpc({
    ...handlers,
    ipcMain: {
      handle: (channel, fn) => {
        expect(channel).toBe("workspace:request");
        invoke = fn;
      },
    },
  });
  return { invoke, event, ...handlers };
}

describe("workspace IPC", () => {
  it("only lets the workspace main frame request a fixed local test", async () => {
    const { invoke, event, notification } = setup();
    const payload = { action: "notification-test" };
    await expect(
      invoke({ ...event, senderFrame: { ...event.senderFrame } }, payload),
    ).rejects.toThrow("Unauthorized");
    await expect(
      invoke(event, { ...payload, body: "injected" }),
    ).rejects.toThrow("Invalid");
    expect(notification).not.toHaveBeenCalled();
    await expect(invoke(event, payload)).resolves.toBe("requested");
    expect(notification).toHaveBeenCalledWith(event.sender, true);
  });
  it("accepts only bounded slot dimensions from the workspace top frame, never local actions", async () => {
    const { invoke, event, settingsSlot, showPanel } = setup();
    const rect = { x: 16, y: 160, width: 358, height: 644 };
    const request = { action: "settings-slot", rect };
    await expect(
      invoke({ ...event, senderFrame: { ...event.senderFrame } }, request),
    ).rejects.toThrow("Unauthorized");
    for (const bad of [
      { ...rect, x: -1 },
      { ...rect, y: NaN },
      { ...rect, width: 65536 },
      { ...rect, action: "install" },
    ])
      await expect(invoke(event, { ...request, rect: bad })).rejects.toThrow(
        "Invalid",
      );
    expect(settingsSlot).not.toHaveBeenCalled();
    await invoke(event, request);
    expect(settingsSlot).toHaveBeenCalledWith(event.sender, rect);
    await invoke(event, { ...request, rect: null });
    expect(settingsSlot).toHaveBeenLastCalledWith(event.sender, null);
    expect(showPanel).not.toHaveBeenCalled();
  });

  it("only accepts Presenter requests from the registered top frame", async () => {
    const { invoke, event, openPresenter } = setup();
    const request = {
      action: "presenter",
      url: `${origin}/a/page/v/1/presenter#session=0123456789abcdefghijkL`,
    };
    await expect(
      invoke({ ...event, senderFrame: { ...event.senderFrame } }, request),
    ).rejects.toThrow("Unauthorized");
    await expect(invoke(event, { ...request, action: "swap" })).rejects.toThrow(
      "Invalid",
    );
    await expect(invoke(event, { ...request, action: "end" })).rejects.toThrow(
      "Invalid",
    );
    expect(openPresenter).not.toHaveBeenCalled();
    await invoke(event, request);
    expect(openPresenter).toHaveBeenCalledExactlyOnceWith(
      event.sender,
      request.url,
    );
  });
  it("projects verified bindings and safe explanations without chrome paths", () => {
    const summary = {
      id: "fld",
      name: "Board",
      status: "synced" as const,
      syncedCount: 1,
    };
    const chrome = {
      ...summary,
      localPath: "/private/Board",
      errorMessage: "/private/hidden.md",
    };
    const snapshot = {
      folderId: "fld",
      status: "synced" as const,
      syncedCount: 1,
      pendingCount: 0,
      serverUnreachable: false,
      queuedEditCount: 0,
      nextRetryAt: null,
      skippedFiles: [],
      lastSyncedAt: 1,
      watcherMode: null,
      syncedArtifactIds: ["art_1", "/private/hidden.md", "C:\\home", ""],
    };
    expect(workspaceFolder(chrome, snapshot)).toEqual({
      ...summary,
      syncedArtifactIds: ["art_1"],
      syncExplanation: "Changes sync automatically.",
    });
    for (const [status, syncExplanation] of [
      ["paused", "Resume sync to upload edits."],
      ["error", "Check the folder in Desktop to resolve the sync error."],
      ["offline", "Sync will retry when the workspace is reachable."],
    ] as const) {
      expect(
        workspaceFolder(
          { ...chrome, status: status === "offline" ? "error" : status },
          {
            ...snapshot,
            status,
            serverUnreachable: status === "offline",
            queuedEditCount: status === "offline" ? 1 : 0,
            nextRetryAt: status === "offline" ? 15000 : null,
            errorMessage: "/private/device",
          },
        ),
      ).toEqual({
        ...summary,
        status,
        syncedArtifactIds: ["art_1"],
        syncExplanation,
      });
    }
    expect(workspaceFolder(chrome)).toEqual(summary);
    expect(
      workspaceFolder(chrome, { ...snapshot, folderId: "another" }),
    ).toEqual(summary);
    expect(
      workspaceFolder(
        { ...chrome, status: "syncing" },
        { ...snapshot, status: "syncing" },
      ),
    ).not.toHaveProperty("syncedArtifactIds");
    expect(
      workspaceFolder(
        { ...chrome, status: "paused" },
        { ...snapshot, status: "paused", prompt: { kind: "attach" } },
      ),
    ).not.toHaveProperty("syncedArtifactIds");
    for (const status of ["paused", "error", "offline", "syncing"] as const) {
      expect(
        workspaceFolder(chrome, { ...snapshot, status }),
      ).not.toHaveProperty("syncedArtifactIds");
      expect(
        workspaceFolder({ ...chrome, status }, snapshot),
      ).not.toHaveProperty("syncedArtifactIds");
    }
  });
  it.each(["state", "authorize", "agents", "folders", "pick", "tab"])(
    "revalidates every %s sender and top frame",
    async (action) => {
      const h = setup();
      const { sender, senderFrame } = h.event;
      for (const event of [
        { sender: { ...sender }, senderFrame },
        { sender, senderFrame: null },
        { sender, senderFrame: { ...senderFrame } },
      ]) {
        await expect(h.invoke(event, { action })).rejects.toThrow(
          "Unauthorized",
        );
      }
      senderFrame.url = "https://content.example/";
      await expect(h.invoke(h.event, { action })).rejects.toThrow(
        "Unauthorized",
      );
      senderFrame.url = `${origin}/`;
      senderFrame.origin = "null";
      await expect(h.invoke(h.event, { action })).rejects.toThrow(
        "Unauthorized",
      );
      senderFrame.origin = origin;
      h.origin.mockReturnValue(null);
      await expect(h.invoke(h.event, { action })).rejects.toThrow(
        "Unauthorized",
      );
      expect(h.state).not.toHaveBeenCalled();
      expect(h.dialog.showOpenDialog).not.toHaveBeenCalled();
      expect(h.showPanel).not.toHaveBeenCalled();
      expect(h.openTab).not.toHaveBeenCalled();
    },
  );

  it("allows same-instance tabs and rejects privileged verbs, paths and other origins", async () => {
    const h = setup();
    for (const payload of [
      { action: "auth:status" },
      { action: "pick", path: "/tmp" },
      { action: "folders", folderId: "unknown" },
      ...[
        "file:///tmp/x",
        "javascript:alert(1)",
        "https://user@acme.example",
        "//elsewhere.example",
        "blob:https://acme.example/id",
      ].map((url) => ({ action: "tab", url })),
    ]) {
      await expect(h.invoke(h.event, payload)).rejects.toThrow();
    }
    expect(h.openTab).not.toHaveBeenCalled();
    await h.invoke(h.event, { action: "tab", url: "/a/doc", title: "Doc" });
    expect(h.openTab).toHaveBeenCalledWith(`${origin}/a/doc`, "Doc");
  });

  it("rechecks the session after the picker and strips results and filesystem errors", async () => {
    const h = setup();
    await expect(
      h.invoke(h.event, { action: "pick" }),
    ).resolves.toBeUndefined();
    h.addFolder.mockRejectedValueOnce(new Error("/private"));
    await expect(h.invoke(h.event, { action: "pick" })).rejects.toThrow(
      /^Unable to add folder$/,
    );
    const pending = h.invoke(h.event, { action: "pick" });
    h.origin.mockReturnValue(null);
    await expect(pending).rejects.toThrow("Unable to add folder");
    expect(h.addFolder).toHaveBeenCalledTimes(2);
  });
});

import { DESKTOP_IPC_CHANNELS, IpcValidationError } from "@oa/desktop-core";
import { describe, expect, it } from "vitest";
import {
  type IpcInvokeEvent,
  registerDesktopIpc,
} from "../src/main/ipc-router.ts";

describe("main-process Desktop IPC router", () => {
  it("registers every DESKTOP_IPC_CHANNELS handler, enforces pinned app://desktop sender, uses OS folder dialog, and never leaks raw tokens", async () => {
    const handlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const encryptedStore = new Map<string, Buffer>();
    const folders: Array<{ folderId: string; rootPath: string }> = [];
    let openedTabUrl = "";

    registerDesktopIpc({
      ipcMain: {
        handle(channel, handler) {
          handlers.set(channel, handler);
        },
      },
      allowedInstanceOrigins: ["https://artifacts.leourbina.com"],
      dialog: {
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: ["/Users/leo/Documents/Q4 Board"],
        }),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      },
      tokenStore: {
        get: (k) => encryptedStore.get(k) ?? null,
        set: (k, v) => encryptedStore.set(k, v),
        delete: (k) => encryptedStore.delete(k),
      },
      tabs: {
        list: () => [],
        open: (url) => {
          openedTabUrl = url;
          return { id: "tab_1", url, title: "Doc", pinned: false };
        },
        close: () => true,
        activate: () => true,
      },
      auth: {
        startSignIn: async (origin) => ({
          authorizeUrl: `${origin}/auth/desktop/authorize`,
        }),
        getInstanceOrigin: () => "https://artifacts.leourbina.com",
      },
      connectors: {
        detect: async () => [],
        connect: async (id) => ({ ok: true, id, status: "connected" }),
        updateAll: async () => ({ updated: 0 }),
        openDocs: async () => ({ ok: true }),
      },
      folders: {
        addPickedFolder: async (pickedPath) => {
          const folder = { folderId: "fld_picked1", rootPath: pickedPath };
          folders.push(folder);
          return folder;
        },
        list: () => folders,
        remove: () => true,
        reveal: async () => ({ ok: true }),
        pause: async () => ({ ok: true }),
        resume: async () => ({ ok: true }),
        retry: async () => ({ ok: true }),
      },
      app: {
        status: () => ({ version: "1.0.0", online: true }),
        checkUpdates: async () => ({ updateAvailable: false }),
        restartToUpdate: async () => ({ ok: true }),
        submitQuitDecision: async () => ({ ok: true }),
        setViewVisible: async () => ({ ok: true }),
      },
      window: {
        minimize: () => ({ ok: true }),
        maximize: () => ({ ok: true }),
        close: () => ({ ok: true }),
      },
    });

    for (const ch of DESKTOP_IPC_CHANNELS) {
      expect(handlers.has(ch)).toBe(true);
    }

    const validEvent: IpcInvokeEvent = {
      senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
    };

    // Missing or untrusted senderFrame fails closed with IpcValidationError.
    await expect(
      handlers.get("app:status")?.({ senderFrame: null }, {}),
    ).rejects.toThrow(IpcValidationError);
    await expect(
      handlers.get("app:status")?.(
        {
          senderFrame: {
            url: "https://artifacts.leourbina.com/",
            isMainFrame: true,
          },
        },
        {},
      ),
    ).rejects.toThrow(IpcValidationError);

    // tabs:open validates allowedInstanceOrigins.
    await handlers.get("tabs:open")?.(validEvent, {
      url: "https://artifacts.leourbina.com/a/abc",
    });
    expect(openedTabUrl).toBe("https://artifacts.leourbina.com/a/abc");
    await expect(
      handlers.get("tabs:open")?.(validEvent, {
        url: "https://evil.example.com/a/abc",
      }),
    ).rejects.toThrow(IpcValidationError);

    // folders:pick-and-add rejects renderer path input and uses main-process dialog.
    await expect(
      handlers.get("folders:pick-and-add")?.(validEvent, {
        path: "/etc/passwd",
      }),
    ).rejects.toThrow(IpcValidationError);
    const picked = await handlers.get("folders:pick-and-add")?.(validEvent, {});
    expect(picked).toMatchObject({
      canceled: false,
      folder: { folderId: "fld_picked1" },
    });

    // auth:status never returns raw decrypted token over IPC.
    encryptedStore.set("session_token", Buffer.from("enc:super_secret_tok"));
    const status = (await handlers.get("auth:status")?.(
      validEvent,
      {},
    )) as Record<string, unknown>;
    expect(status).toEqual({
      signedIn: true,
      instanceOrigin: "https://artifacts.leourbina.com",
    });
    expect(JSON.stringify(status)).not.toContain("super_secret_tok");

    await handlers.get("auth:sign-out")?.(validEvent, {});
    expect(encryptedStore.has("session_token")).toBe(false);
  });
});

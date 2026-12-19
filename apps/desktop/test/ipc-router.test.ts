import { DESKTOP_IPC_CHANNELS, IpcValidationError } from "@oa/desktop-core";
import { describe, expect, it } from "vitest";
import {
  type IpcInvokeEvent,
  registerDesktopIpc,
} from "../src/main/ipc-router.ts";
import { SignInError } from "../src/sign-in.ts";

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
      allowedInstanceOrigins: ["https://artifacts.example.com"],
      dialog: {
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: ["/Users/leo/Documents/Q4 Board"],
        }),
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
        navigateHistory: () => true,
        activate: () => true,
        openExternally: () => false,
        retry: async () => false,
      },
      auth: {
        retry: async () => false,
        startSignIn: async (origin) => {
          if (origin === "https://signup.open-artifacts.app") {
            throw new SignInError("error", "https://acme.open-artifacts.app");
          }
          return {
            authorizeUrl: `${origin}/auth/desktop/authorize`,
          };
        },
        reopenSignIn: async () => ({ ok: true }),
        isSignedIn: () => encryptedStore.has("session_token"),
        getInstanceOrigin: () => "https://artifacts.example.com",
      },
      connectors: {
        detect: async () => [],
        connect: async (id) => ({ ok: true, id, status: "connected" }),
        updateAll: async () => ({ updated: 0 }),
        openDocs: async () => ({ ok: true }),
        restartApp: async (id) => ({ ok: true, id }),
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
        newDoc: async () => ({ ok: true }),
        locate: async () => ({ ok: true }),
        retry: async () => ({ ok: true }),
      },
      app: {
        quit: async () => ({}),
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
            url: "https://artifacts.example.com/",
            isMainFrame: true,
          },
        },
        {},
      ),
    ).rejects.toThrow(IpcValidationError);

    // tabs:open validates allowedInstanceOrigins.
    await handlers.get("tabs:open")?.(validEvent, {
      url: "https://artifacts.example.com/a/abc",
    });
    expect(openedTabUrl).toBe("https://artifacts.example.com/a/abc");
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
      instanceOrigin: "https://artifacts.example.com",
    });
    expect(JSON.stringify(status)).not.toContain("super_secret_tok");

    await handlers.get("auth:sign-out")?.(validEvent, {});
    expect(encryptedStore.has("session_token")).toBe(false);

    // auth:reopen-browser delegates without accepting renderer URLs, and SignInError carries validated origin.
    await expect(
      handlers.get("auth:reopen-browser")?.(validEvent, {}),
    ).resolves.toEqual({ ok: true });
    await expect(
      handlers.get("auth:start-sign-in")?.(validEvent, {
        instanceOrigin: "https://signup.open-artifacts.app",
      }),
    ).resolves.toEqual({
      ok: false,
      reason: "error",
      instanceOrigin: "https://acme.open-artifacts.app",
    });
  });

  it("enforces expectedSender identity and supports dynamic allowedInstanceOrigins", async () => {
    const handlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const expectedSender = { id: "chrome_wc" };
    const allowedOrigins = ["https://open-artifacts.app"];

    registerDesktopIpc({
      ipcMain: {
        handle(channel, handler) {
          handlers.set(channel, handler);
        },
      },
      expectedSender,
      allowedInstanceOrigins: () => allowedOrigins,
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      tokenStore: { get: () => null, set: () => {}, delete: () => {} },
      tabs: {
        list: () => [],
        open: (url) => ({ id: "t1", url }),
        close: () => true,
        navigateHistory: () => true,
        activate: () => true,
        openExternally: () => false,
        retry: async () => false,
      },
      auth: {
        retry: async () => false,
        startSignIn: async () => ({ ok: true }),
        isSignedIn: () => false,
        getInstanceOrigin: () =>
          allowedOrigins[allowedOrigins.length - 1] ?? null,
      },
      connectors: {
        detect: async () => [],
        connect: async () => ({ ok: true }),
        updateAll: async () => ({ updated: 0 }),
        openDocs: () => ({ ok: true }),
        restartApp: async () => ({ ok: true }),
      },
      folders: {
        addPickedFolder: async () => ({}),
        list: () => [],
        remove: () => true,
        reveal: () => ({ ok: true }),
        pause: () => ({ ok: true }),
        resume: () => ({ ok: true }),
        newDoc: async () => ({ ok: true }),
        locate: async () => ({ ok: true }),
        retry: () => ({ ok: true }),
      },
      app: {
        quit: async () => ({}),
        status: () => ({}),
        checkUpdates: async () => ({}),
        restartToUpdate: async () => ({}),
        submitQuitDecision: async () => ({}),
        setViewVisible: () => ({}),
      },
      window: {
        minimize: () => ({}),
        maximize: () => ({}),
        close: () => ({}),
      },
    });

    await expect(
      handlers.get("app:status")?.(
        {
          sender: { id: "other_wc" },
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        {},
      ),
    ).rejects.toThrow(IpcValidationError);

    allowedOrigins.push("https://team.internal.example");
    await expect(
      handlers.get("tabs:open")?.(
        {
          sender: expectedSender,
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        { url: "https://team.internal.example/a/doc1" },
      ),
    ).resolves.toEqual({
      id: "t1",
      url: "https://team.internal.example/a/doc1",
    });

    // Real Electron WebFrameMain shape: no `isMainFrame` boolean, uses `parent === null` + `sender.mainFrame`.
    const realMainFrame = { url: "app://desktop/index.html", parent: null };
    const realSubFrame = {
      url: "app://desktop/index.html",
      parent: realMainFrame,
    };
    const senderWithMainFrame = Object.assign(expectedSender, {
      mainFrame: realMainFrame,
    });
    await expect(
      handlers.get("app:status")?.(
        { sender: senderWithMainFrame, senderFrame: realMainFrame },
        {},
      ),
    ).resolves.toEqual({});
    await expect(
      handlers.get("app:status")?.(
        { sender: senderWithMainFrame, senderFrame: realSubFrame },
        {},
      ),
    ).rejects.toThrow(IpcValidationError);
  });
});

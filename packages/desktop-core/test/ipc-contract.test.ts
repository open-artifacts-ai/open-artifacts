import { describe, expect, it } from "vitest";
import {
  DESKTOP_IPC_CHANNELS,
  IpcValidationError,
  isAllowedIpcChannel,
  validateIpcRequest,
} from "../src/ipc-contract.ts";

const VALID_SENDER = {
  url: "app://desktop/index.html",
  isMainFrame: true,
} as const;

describe("desktop IPC contract", () => {
  it("allows only explicitly enumerated verb channels", () => {
    expect(DESKTOP_IPC_CHANNELS).toContain("folders:pick-and-add");
    expect(DESKTOP_IPC_CHANNELS).toContain("connectors:connect");
    expect(isAllowedIpcChannel("tabs:open")).toBe(true);
    expect(isAllowedIpcChannel("fs:read")).toBe(false);
    expect(isAllowedIpcChannel("shell:exec")).toBe(false);
    expect(isAllowedIpcChannel("daemon:token")).toBe(false);
  });

  it("requires pinned app://desktop main-frame sender on every IPC request", () => {
    expect(
      validateIpcRequest("auth:reopen-browser", {}, { sender: VALID_SENDER }),
    ).toEqual({});
    expect(() =>
      validateIpcRequest(
        "auth:reopen-browser",
        { url: "https://evil.example" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    expect(
      validateIpcRequest("app:status", {}, { sender: VALID_SENDER }),
    ).toEqual({});

    // Missing sender fails closed.
    expect(() =>
      validateIpcRequest(
        "app:status",
        {},
        {} as unknown as { sender: typeof VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    // Unpinned app: host, port, non-app scheme, and subframe all fail closed.
    for (const badSender of [
      { url: "app://evil/index.html", isMainFrame: true },
      { url: "app://desktop:8080/index.html", isMainFrame: true },
      { url: "app://user@desktop/index.html", isMainFrame: true },
      { url: "https://artifacts.example.com/", isMainFrame: true },
      { url: "app://desktop/index.html", isMainFrame: false },
    ]) {
      expect(() =>
        validateIpcRequest("app:status", {}, { sender: badSender }),
      ).toThrow(IpcValidationError);
    }
  });

  it("only retries a tab by its opaque ID, never a renderer-supplied URL", () => {
    const payload = { tabId: "tab_home" };
    expect(
      validateIpcRequest("tabs:retry", payload, { sender: VALID_SENDER }),
    ).toEqual(payload);
    expect(() =>
      validateIpcRequest(
        "tabs:retry",
        { ...payload, url: "https://other.example.com/" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
  });

  it("rejects unknown channels with IpcValidationError", () => {
    expect(() =>
      validateIpcRequest(
        "fs:read",
        { path: "/etc/passwd" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
  });

  it("allows Quick Open searches but blocks the old invisible Find command", () => {
    const workspace = (action: string) =>
      validateIpcRequest(
        "app:workspace-action",
        { action, query: "ridge" },
        { sender: VALID_SENDER },
      );
    expect(workspace("search")).toEqual({ action: "search", query: "ridge" });
    expect(() => workspace("find")).toThrow(IpcValidationError);
  });

  it("rejects any filesystem path input on folders:pick-and-add", () => {
    expect(
      validateIpcRequest("folders:pick-and-add", {}, { sender: VALID_SENDER }),
    ).toEqual({});
    expect(() =>
      validateIpcRequest(
        "folders:pick-and-add",
        { path: "/Users/leo/secret" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
  });

  it("validates opaque folderId on folders:remove and blocks path traversal", () => {
    expect(
      validateIpcRequest(
        "folders:remove",
        { folderId: "fld_Q4Board-01" },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ folderId: "fld_Q4Board-01" });

    for (const badId of [
      "",
      "../etc/passwd",
      "/Users/leo",
      "folder/sub",
      "a".repeat(65),
    ]) {
      expect(() =>
        validateIpcRequest(
          "folders:remove",
          { folderId: badId },
          { sender: VALID_SENDER },
        ),
      ).toThrow(IpcValidationError);
    }
  });

  it("accepts only known ConnectorIds on connectors:connect", () => {
    expect(
      validateIpcRequest(
        "connectors:connect",
        { connectorId: "vscode" },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ connectorId: "vscode" });
    expect(
      validateIpcRequest(
        "connectors:connect",
        { connectorId: "claude-desktop" },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ connectorId: "claude-desktop" });

    expect(() =>
      validateIpcRequest(
        "connectors:connect",
        { connectorId: "/etc/hosts" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
    expect(() =>
      validateIpcRequest(
        "connectors:connect",
        { connectorId: "vscode", configPath: "/tmp/evil.json" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
  });

  it("restricts tabs:open to allowedInstanceOrigins and validates auth:start-sign-in", () => {
    const allowed = ["https://artifacts.example.com"];
    expect(
      validateIpcRequest(
        "tabs:open",
        {
          url: "https://artifacts.example.com/a/JhfiJFgc8fvNAGmq",
        },
        { sender: VALID_SENDER, allowedInstanceOrigins: allowed },
      ),
    ).toEqual({
      url: "https://artifacts.example.com/a/JhfiJFgc8fvNAGmq",
    });

    // Rejects arbitrary HTTPS origins not in allowedInstanceOrigins (prevents loadURL bypass).
    expect(() =>
      validateIpcRequest(
        "tabs:open",
        { url: "https://evil.example.com/phish" },
        { sender: VALID_SENDER, allowedInstanceOrigins: allowed },
      ),
    ).toThrow(IpcValidationError);

    // Fails closed if allowedInstanceOrigins is omitted for tabs:open.
    expect(() =>
      validateIpcRequest(
        "tabs:open",
        { url: "https://artifacts.example.com/a/JhfiJFgc8fvNAGmq" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    for (const badUrl of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@artifacts.example.com/a/1",
      "http://artifacts.example.com/a/1",
    ]) {
      expect(() =>
        validateIpcRequest(
          "tabs:open",
          { url: badUrl },
          { sender: VALID_SENDER, allowedInstanceOrigins: allowed },
        ),
      ).toThrow(IpcValidationError);
    }

    expect(
      validateIpcRequest(
        "auth:start-sign-in",
        { instanceOrigin: "http://localhost:8787/login" },
        { sender: VALID_SENDER, allowDevHttp: true },
      ),
    ).toEqual({ instanceOrigin: "http://localhost:8787" });

    expect(() =>
      validateIpcRequest(
        "auth:start-sign-in",
        { instanceOrigin: "http://localhost:8787" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
  });

  it("validates Slice 2b-2 host window, folder sync, connector docs, quit decision, and view visibility channels fail-closed", () => {
    for (const emptyCh of [
      "auth:cancel-sign-in",
      "window:minimize",
      "window:maximize",
      "window:close",
    ] as const) {
      expect(validateIpcRequest(emptyCh, {}, { sender: VALID_SENDER })).toEqual(
        {},
      );
      expect(() =>
        validateIpcRequest(emptyCh, { extra: true }, { sender: VALID_SENDER }),
      ).toThrow(IpcValidationError);
    }

    for (const folderCh of [
      "folders:reveal",
      "folders:pause",
      "folders:resume",
      "folders:newDoc",
      "folders:locate",
      "folders:retry",
    ] as const) {
      expect(
        validateIpcRequest(
          folderCh,
          { folderId: "fld_Q4Board" },
          { sender: VALID_SENDER },
        ),
      ).toEqual({ folderId: "fld_Q4Board" });
      expect(() =>
        validateIpcRequest(
          folderCh,
          { folderId: "../etc/passwd" },
          { sender: VALID_SENDER },
        ),
      ).toThrow(IpcValidationError);
    }

    expect(() =>
      validateIpcRequest(
        "folders:thumbnail",
        { folderId: "fld_Q4Board", artifactId: "../outside" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
    expect(
      validateIpcRequest(
        "connectors:open-docs",
        { connectorId: "claude-desktop" },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ connectorId: "claude-desktop" });
    expect(
      validateIpcRequest(
        "connectors:open-docs",
        { connectorId: "gemini" },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ connectorId: "gemini" });
    expect(() =>
      validateIpcRequest(
        "connectors:open-docs",
        { connectorId: "https://evil.example.com" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    // Copy accepts only a known id or an empty request for manual JSON.
    expect(
      validateIpcRequest(
        "connectors:copy",
        { connectorId: "gemini" },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ connectorId: "gemini" });
    for (const payload of [
      { text: "untrusted" },
      { connectorId: "/tmp/config" },
      { connectorId: "cursor", path: "/tmp/config" },
    ]) {
      expect(() =>
        validateIpcRequest("connectors:copy", payload, {
          sender: VALID_SENDER,
        }),
      ).toThrow(IpcValidationError);
    }

    // Restart takes a known connector id and nothing else: no path, no app name.
    expect(
      validateIpcRequest(
        "connectors:restart-app",
        { connectorId: "claude-desktop" },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ connectorId: "claude-desktop" });
    for (const bad of [
      { connectorId: "/Applications/Calculator.app" },
      { connectorId: "gemini" },
      {
        connectorId: "claude-desktop",
        appPath: "/Applications/Calculator.app",
      },
      {},
    ]) {
      for (const channel of [
        "connectors:restart-app",
        "connectors:download",
        "connectors:connect",
        "connectors:disconnect",
      ] as const)
        expect(() =>
          validateIpcRequest(channel, bad, {
            sender: VALID_SENDER,
          }),
        ).toThrow(IpcValidationError);
    }

    for (const decision of [
      "cancel",
      "quit-anyway",
      "wait-and-save",
    ] as const) {
      expect(
        validateIpcRequest(
          "app:quit-decision",
          { decision },
          { sender: VALID_SENDER },
        ),
      ).toEqual({ decision });
    }
    expect(() =>
      validateIpcRequest(
        "app:quit-decision",
        { decision: "force-rm" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    expect(
      validateIpcRequest(
        "app:set-view-visible",
        { visible: false },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ visible: false });
    expect(() =>
      validateIpcRequest(
        "app:set-view-visible",
        { visible: "yes" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    for (const action of [
      "theme-system",
      "theme-light",
      "theme-dark",
    ] as const) {
      expect(
        validateIpcRequest(
          "app:settings",
          { action },
          { sender: VALID_SENDER },
        ),
      ).toEqual({ action });
    }
    expect(() =>
      validateIpcRequest(
        "app:settings",
        { action: "theme-auto" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
  });
});

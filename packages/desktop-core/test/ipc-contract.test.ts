import { describe, expect, it } from "vitest";
import {
  DESKTOP_IPC_CHANNELS,
  IpcValidationError,
  isAllowedIpcChannel,
  validateIpcRequest,
} from "../src/ipc-contract.ts";

describe("desktop IPC contract", () => {
  it("allows only explicitly enumerated verb channels", () => {
    expect(DESKTOP_IPC_CHANNELS).toContain("folders:pick-and-add");
    expect(DESKTOP_IPC_CHANNELS).toContain("connectors:connect");
    expect(isAllowedIpcChannel("tabs:open")).toBe(true);
    expect(isAllowedIpcChannel("fs:read")).toBe(false);
    expect(isAllowedIpcChannel("shell:exec")).toBe(false);
    expect(isAllowedIpcChannel("daemon:token")).toBe(false);
  });

  it("rejects unknown channels with IpcValidationError", () => {
    expect(() =>
      validateIpcRequest("fs:read", { path: "/etc/passwd" }),
    ).toThrow(IpcValidationError);
  });

  it("rejects any filesystem path input on folders:pick-and-add", () => {
    expect(validateIpcRequest("folders:pick-and-add", {})).toEqual({});
    expect(() =>
      validateIpcRequest("folders:pick-and-add", { path: "/Users/leo/secret" }),
    ).toThrow(IpcValidationError);
  });

  it("validates opaque folderId on folders:remove and blocks path traversal", () => {
    expect(
      validateIpcRequest("folders:remove", { folderId: "fld_Q4Board-01" }),
    ).toEqual({ folderId: "fld_Q4Board-01" });

    for (const badId of [
      "",
      "../etc/passwd",
      "/Users/leo",
      "folder/sub",
      "a".repeat(65),
    ]) {
      expect(() =>
        validateIpcRequest("folders:remove", { folderId: badId }),
      ).toThrow(IpcValidationError);
    }
  });

  it("accepts only known ConnectorIds on connectors:connect", () => {
    expect(
      validateIpcRequest("connectors:connect", { connectorId: "vscode" }),
    ).toEqual({ connectorId: "vscode" });
    expect(
      validateIpcRequest("connectors:connect", {
        connectorId: "claude-desktop",
      }),
    ).toEqual({ connectorId: "claude-desktop" });

    expect(() =>
      validateIpcRequest("connectors:connect", {
        connectorId: "/etc/hosts",
      }),
    ).toThrow(IpcValidationError);
    expect(() =>
      validateIpcRequest("connectors:connect", {
        connectorId: "vscode",
        configPath: "/tmp/evil.json",
      }),
    ).toThrow(IpcValidationError);
  });

  it("restricts tabs:open to allowedInstanceOrigins and enforces chrome sender frame checks", () => {
    const allowed = ["https://artifacts.leourbina.com"];
    expect(
      validateIpcRequest(
        "tabs:open",
        {
          url: "https://artifacts.leourbina.com/a/JhfiJFgc8fvNAGmq",
        },
        { allowedInstanceOrigins: allowed },
      ),
    ).toEqual({
      url: "https://artifacts.leourbina.com/a/JhfiJFgc8fvNAGmq",
    });

    // Rejects arbitrary HTTPS origins not in allowedInstanceOrigins (prevents loadURL bypass).
    expect(() =>
      validateIpcRequest(
        "tabs:open",
        { url: "https://evil.example.com/phish" },
        { allowedInstanceOrigins: allowed },
      ),
    ).toThrow(IpcValidationError);

    // Fails closed if allowedInstanceOrigins is omitted for tabs:open.
    expect(() =>
      validateIpcRequest("tabs:open", {
        url: "https://artifacts.leourbina.com/a/JhfiJFgc8fvNAGmq",
      }),
    ).toThrow(IpcValidationError);

    for (const badUrl of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@artifacts.leourbina.com/a/1",
      "http://artifacts.leourbina.com/a/1",
    ]) {
      expect(() =>
        validateIpcRequest(
          "tabs:open",
          { url: badUrl },
          { allowedInstanceOrigins: allowed },
        ),
      ).toThrow(IpcValidationError);
    }

    // Sender frame verification rejects non-app: or subframe senders.
    expect(
      validateIpcRequest(
        "app:status",
        {},
        { sender: { url: "app://desktop/index.html", isMainFrame: true } },
      ),
    ).toEqual({});

    expect(() =>
      validateIpcRequest(
        "app:status",
        {},
        {
          sender: {
            url: "https://artifacts.leourbina.com/",
            isMainFrame: true,
          },
        },
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateIpcRequest(
        "app:status",
        {},
        { sender: { url: "app://desktop/index.html", isMainFrame: false } },
      ),
    ).toThrow(IpcValidationError);

    expect(
      validateIpcRequest(
        "auth:start-sign-in",
        { instanceOrigin: "http://localhost:8787/login" },
        { allowDevHttp: true },
      ),
    ).toEqual({ instanceOrigin: "http://localhost:8787" });

    expect(() =>
      validateIpcRequest("auth:start-sign-in", {
        instanceOrigin: "http://localhost:8787",
      }),
    ).toThrow(IpcValidationError);
  });
});

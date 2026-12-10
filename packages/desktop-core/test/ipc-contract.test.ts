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

  it("validates safe HTTPS URLs on tabs:open and auth:start-sign-in", () => {
    expect(
      validateIpcRequest("tabs:open", {
        url: "https://artifacts.leourbina.com/a/JhfiJFgc8fvNAGmq",
      }),
    ).toEqual({
      url: "https://artifacts.leourbina.com/a/JhfiJFgc8fvNAGmq",
    });

    for (const badUrl of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@artifacts.leourbina.com/a/1",
      "http://artifacts.leourbina.com/a/1",
    ]) {
      expect(() => validateIpcRequest("tabs:open", { url: badUrl })).toThrow(
        IpcValidationError,
      );
    }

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

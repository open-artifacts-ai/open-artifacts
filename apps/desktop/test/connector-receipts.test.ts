import { describe, expect, it, vi } from "vitest";
import type { DetectedConnector } from "../src/main/connector-executor.ts";
import {
  ConnectorReceipts,
  receiptStatus,
  registeredAttempt,
} from "../src/main/connector-receipts.ts";

const origin = "https://workspace.example";
const verified = {
  origin,
  connections: [{ client: "cursor", attempt: "current", state: "verified" }],
};
const item: DetectedConnector = {
  id: "cursor",
  category: "editor",
  displayName: "Cursor",
  detected: true,
  configPath: null,
  status: "settings_added",
  attempt: "current",
};

describe("Desktop setup receipts", () => {
  it("requires a registration echo and distinguishes a missing receipt from a failed read", async () => {
    const added = {
      origin,
      connections: [{ client: "cursor", attempt: "current", state: "added" }],
    };
    expect(registeredAttempt(added, origin, "cursor", "current")).toBe(true);
    for (const result of [
      undefined,
      verified,
      { ...added, origin: "https://other.example" },
      { origin, connections: [] },
    ])
      expect(registeredAttempt(result, origin, "cursor", "current")).toBe(
        false,
      );
    const change = vi.fn();
    const receipts = new ConnectorReceipts(change);
    const session = new AbortController();
    const runtime = {
      connectorSession: () => session.signal,
      connectionQuery: vi
        .fn()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({ origin, connections: [] }),
    };
    const detect = () =>
      receipts.apply(runtime, origin, [
        { ...item, id: "claude-desktop", status: "restart_needed" },
      ])[0]?.status;
    vi.useFakeTimers();
    try {
      expect(detect()).toBe("restart_needed");
      await vi.advanceTimersByTimeAsync(0);
      expect(detect()).toBe("restart_needed");
      await vi.advanceTimersByTimeAsync(5000);
      expect(change).toHaveBeenCalledOnce();
      expect(detect()).toBe("restart_needed");
      session.abort();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      receipts.reset();
      vi.useRealTimers();
    }
  });
  it("binds a reply to the workspace, app and current attempt", () => {
    expect(receiptStatus(verified, origin, "cursor", "current")).toBe(
      "connected",
    );
    expect(
      receiptStatus(verified, "https://other.example", "cursor", "current"),
    ).toBeUndefined();
    expect(receiptStatus(verified, origin, "codex", "current")).toBeUndefined();
    expect(
      receiptStatus(verified, origin, "cursor", "previous"),
    ).toBeUndefined();
    expect(
      receiptStatus(
        {
          origin,
          connections: [
            { client: "cursor", attempt: "current", state: "connected" },
          ],
        },
        origin,
        "cursor",
        "current",
      ),
    ).toBeUndefined();
  });
  it("discards a late reply on reconfiguration or sign-out and keeps setup ids in main", async () => {
    vi.useFakeTimers();
    const change = vi.fn();
    const receipts = new ConnectorReceipts(change);
    const session = new AbortController();
    let finish: (result: unknown) => void = () => {};
    const runtime = {
      connectorSession: () => (session.signal.aborted ? null : session.signal),
      connectionQuery: () =>
        new Promise<unknown>((resolve) => {
          finish = resolve;
        }),
    };
    try {
      const first = receipts.apply(runtime, origin, [item]);
      expect(first[0]).not.toHaveProperty("attempt");
      expect(first[0]?.status).toBe("settings_added");
      const late = finish;
      receipts.apply(runtime, origin, [{ ...item, attempt: "replacement" }]);
      late(verified);
      await vi.advanceTimersByTimeAsync(0);
      expect(change).not.toHaveBeenCalled();
      session.abort();
      finish(verified);
      await vi.advanceTimersByTimeAsync(0);
      expect(change).not.toHaveBeenCalled();
      expect(receipts.apply(runtime, origin, [item])[0]?.status).toBe(
        "settings_added",
      );
    } finally {
      receipts.reset();
      vi.useRealTimers();
    }
  });
});

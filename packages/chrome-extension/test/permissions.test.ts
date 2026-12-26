import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasInstanceOriginPermission,
  requestInstanceOriginPermission,
} from "../src/lib/permissions.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("requestInstanceOriginPermission (Firefox user-gesture safety)", () => {
  it("invokes permissions.request() synchronously on the first tick before any microtask and never awaits permissions.contains() first", async () => {
    const events: string[] = [];
    const contains = vi.fn(async () => {
      events.push("contains");
      return false;
    });
    const request = vi.fn(() => {
      events.push("request");
      return Promise.resolve(true);
    });

    vi.stubGlobal("browser", {
      permissions: { contains, request },
    });

    let microtaskRan = false;
    queueMicrotask(() => {
      microtaskRan = true;
    });

    const promise = requestInstanceOriginPermission(
      "https://hq.open-artifacts.app/path?ignored=1",
    );

    // Must have invoked permissions.request() synchronously before any microtask!
    expect(microtaskRan).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({
      origins: ["https://hq.open-artifacts.app/*"],
    });
    expect(contains).not.toHaveBeenCalled();
    expect(events).toEqual(["request"]);

    await expect(promise).resolves.toBe(true);
  });

  it("falls back to chrome.permissions when browser.permissions is absent", async () => {
    const request = vi.fn(async () => true);
    const contains = vi.fn(async () => true);
    vi.stubGlobal("chrome", { permissions: { request, contains } });

    await expect(
      requestInstanceOriginPermission("https://oa.example.com"),
    ).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith({
      origins: ["https://oa.example.com/*"],
    });
    expect(contains).not.toHaveBeenCalled();

    await expect(
      hasInstanceOriginPermission("https://oa.example.com"),
    ).resolves.toBe(true);
    expect(contains).toHaveBeenCalledWith({
      origins: ["https://oa.example.com/*"],
    });
  });
});

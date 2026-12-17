import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiFetch,
  createBuildMonitor,
  dashboardBuild,
  hasPendingWrites,
  observeUpload,
  PRELOAD_FAILURE,
  subscribeWrites,
} from "../src/api/dashboardBuild";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("stale dashboard builds (#4951)", () => {
  it("does not infer an upgrade without a bundle stamp", () => {
    const monitor = createBuildMonitor("");
    monitor.report("1.2.3+456");
    expect(monitor.snapshot()).toBeNull();
  });

  it("keeps a monotone build across matching, malformed and out-of-order responses", () => {
    const monitor = createBuildMonitor("1.9.4+100");
    const onChange = vi.fn();
    const unsubscribe = monitor.subscribe(onChange);
    for (const id of [
      null,
      "",
      "garbage",
      "1.9",
      "2.0.0<script>",
      "0.99.9",
      "1.9.4",
      "1.9.4+90",
      "1.9.4+100",
    ]) {
      monitor.report(id);
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(monitor.snapshot()).toBeNull();
    monitor.report("1.9.4+101");
    expect(monitor.snapshot()).toBe("1.9.4+101");
    monitor.report("1.10.0");
    monitor.report("1.9.5+110");
    monitor.report("1.10.0");
    monitor.preloadFailed();
    expect(monitor.snapshot()).toBe("1.10.0");
    expect(onChange).toHaveBeenCalledTimes(2);
    unsubscribe();
    monitor.report("2.0.0");
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("uses neutral copy until the first confirmed upgrade, including when tab storage is unavailable", () => {
    vi.stubGlobal("sessionStorage", {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    });
    const monitor = createBuildMonitor("1.1.1");
    monitor.preloadFailed();
    expect(monitor.snapshot()).toBe(PRELOAD_FAILURE);
    monitor.dismiss();
    monitor.preloadFailed();
    expect(monitor.snapshot()).toBeNull();
    monitor.report("1.1.2");
    expect(monitor.snapshot()).toBe("1.1.2");
    monitor.dismiss();
    monitor.report("1.1.2");
    monitor.preloadFailed();
    expect(monitor.snapshot()).toBeNull();
    monitor.report("1.1.3");
    expect(monitor.snapshot()).toBe("1.1.3");
  });

  it("remembers a dismissed build across a document navigation in this tab only", () => {
    const tab = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: tab.get.bind(tab),
      setItem: tab.set.bind(tab),
    });
    const monitor = createBuildMonitor("1.0.0");
    monitor.report("1.0.2");
    monitor.dismiss();
    const next = createBuildMonitor("1.0.0");
    next.report("1.0.1");
    next.report("1.0.2");
    next.preloadFailed();
    expect(next.snapshot()).toBeNull();
    next.report("1.0.3");
    expect(next.snapshot()).toBe("1.0.3");
    vi.unstubAllGlobals();
    const other = createBuildMonitor("1.0.0");
    other.report("1.0.2");
    expect(other.snapshot()).toBe("1.0.2");
  });

  it("reads only same-origin API responses, even on errors, without fetching a version", async () => {
    vi.stubGlobal("location", new URL("https://here.test/"));
    const report = vi.spyOn(dashboardBuild, "report");
    const request = vi.fn(
      async () =>
        new Response(null, { status: 404, headers: { "X-OA-Build": "2.1.0" } }),
    );
    vi.stubGlobal("fetch", request);
    await apiFetch("https://another.test/api/v1/foreign");
    await apiFetch("/assets/index.js");
    expect(report).not.toHaveBeenCalled();
    const res = await apiFetch("/api/v1/artifacts");
    expect(res.status).toBe(404);
    expect(report).toHaveBeenCalledExactlyOnceWith("2.1.0");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("holds for overlapping writes and uploads until both settle, including a failed save", async () => {
    vi.stubGlobal("location", new URL("https://here.test/"));
    const report = vi.spyOn(dashboardBuild, "report");
    let reject!: (error: Error) => void;
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((_, fail) => {
          reject = fail;
        }),
    );
    const changed = vi.fn();
    const unsubscribe = subscribeWrites(changed);
    const saving = apiFetch("/api/v1/me", { method: "PATCH" });
    const xhr = {
      responseURL: "https://here.test/api/v1/uploads/abcd",
      getResponseHeader: (name: string) =>
        name === "X-OA-Build" ? "2.1.1" : null,
    } as XMLHttpRequest;
    observeUpload(xhr);
    xhr.onloadstart?.({} as ProgressEvent<XMLHttpRequestEventTarget>);
    expect(hasPendingWrites()).toBe(true);
    reject(new Error("offline"));
    await expect(saving).rejects.toThrow("offline");
    expect(hasPendingWrites()).toBe(true);
    xhr.onloadend?.({} as ProgressEvent<XMLHttpRequestEventTarget>);
    expect(hasPendingWrites()).toBe(false);
    expect(report).toHaveBeenCalledExactlyOnceWith("2.1.1");
    expect(changed).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

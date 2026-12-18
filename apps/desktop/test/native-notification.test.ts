import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { notifyNative } from "../src/main/native-notification.ts";

const alert = () => ({
  title: "title",
  body: "secret",
  open: vi.fn(),
  snooze: vi.fn(),
});
it.each(["constructor", "show", "event"])(
  "retries once without actions on %s failure",
  (failure) => {
    const options: Record<string, unknown>[] = [];
    const toasts: Native[] = [];
    class Native extends EventEmitter {
      static isSupported() {
        return true;
      }
      constructor(opts: Record<string, unknown>) {
        super();
        options.push(opts);
        if (opts.actions && failure === "constructor") throw Error("secret");
        toasts.push(this);
      }
      show() {
        if (options.length === 1 && failure === "show") throw Error("secret");
      }
      close = vi.fn();
    }
    const input = alert();
    const report = vi.fn();
    const close = notifyNative(Native, true, input, report);
    if (failure === "event") {
      toasts[0]?.emit("failed", {}, "secret");
      toasts[0]?.emit("click");
      toasts[0]?.emit("failed");
    }
    expect(options[0]?.actions).toHaveLength(2);
    expect(options[1]).toEqual({ title: "title", body: "secret" });
    const plain = toasts.at(-1);
    plain?.emit("click");
    expect(input.open).toHaveBeenCalledOnce();
    plain?.emit("failed", {}, "secret");
    expect(options).toHaveLength(2);
    expect(report.mock.calls).toEqual([["actions-failed"], ["show-failed"]]);
    close?.();
    expect(plain?.close).toHaveBeenCalledOnce();
  },
);
it("handles actions and ignores late events after dismissal", () => {
  const input = alert();
  const report = vi.fn();
  const instances: Native[] = [];
  class Native extends EventEmitter {
    static isSupported() {
      return true;
    }
    show() {
      instances.push(this);
    }
    close() {}
  }
  const close = notifyNative(Native, true, input, report);
  const toast = instances[0];
  toast?.emit("action", {}, 1);
  toast?.emit("action", {}, 0);
  close?.();
  toast?.emit("failed");
  toast?.emit("click");
  expect(input.open).toHaveBeenCalledOnce();
  expect(input.snooze).toHaveBeenCalledOnce();
  expect(report).not.toHaveBeenCalled();
  notifyNative(undefined, false, input, report);
  expect(report).toHaveBeenCalledWith("unsupported");
});

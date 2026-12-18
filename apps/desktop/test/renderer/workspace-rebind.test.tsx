import type { WorkspaceBridge } from "@oa/desktop-core";
import { expect, it, vi } from "vitest";
import { install } from "../../src/renderer/workspace.ts";

type Transport = {
  next(): Promise<unknown>;
  reply(ok: boolean, value?: unknown): void;
};
it("rebinds a surviving tab after expiry without replaying old requests or reinstalling Mac history", async () => {
  const subscribe = vi.spyOn(window, "addEventListener");
  install("first", true);
  const host = window as unknown as {
    oaDesktop: WorkspaceBridge;
    first: Transport;
    second: Transport;
    third: Transport;
  };
  const api = host.oaDesktop;
  const old = host.first;
  const listener = vi.fn();
  const unsubscribe = api.subscribeDesktopSidebarState(listener);
  const pending = api.openAgentsPanel();
  expect(await old.next()).toEqual({ action: "agents" });
  install("second", true);
  await expect(pending).rejects.toThrow("Workspace request failed");
  expect(host.first).toBeUndefined();
  expect(host.oaDesktop).toBe(api);
  expect(await host.second.next()).toEqual({ action: "state" });
  old.reply(true, { folders: ["stale"] });
  host.second.reply(true, { folders: [] });
  await Promise.resolve();
  expect(listener).toHaveBeenCalledExactlyOnceWith({ folders: [] });
  unsubscribe();
  const waiting = host.second.next();
  install("third", true);
  await expect(waiting).resolves.toBeUndefined();
  const fresh = api.openAgentsPanel();
  expect(await host.third.next()).toEqual({ action: "agents" });
  host.third.reply(true);
  await expect(fresh).resolves.toBeUndefined();
  expect(
    subscribe.mock.calls.filter(([name]) => name === "wheel"),
  ).toHaveLength(1);
  subscribe.mockRestore();
});

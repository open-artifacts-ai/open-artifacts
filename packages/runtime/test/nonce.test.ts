import type { ArtifactToShell } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RAW_VIEW_MESSAGE } from "../src/bridge.js";
import { createRuntime } from "../src/index.js";
import * as schemas from "../src/schemas.js";

const N = "AbCdEfGhIjKlMnOpQrSt_-";

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

let parent: { postMessage: ReturnType<typeof vi.fn> };
let ctl: AbortController;
const realParent = window.parent;
const sent = (): ArtifactToShell[] =>
  parent.postMessage.mock.calls.map((c) => c[0] as ArtifactToShell);
const fromShell = (data: unknown) =>
  window.dispatchEvent(
    new MessageEvent("message", { data, source: parent as unknown as Window }),
  );
const start = (opts: Parameters<typeof createRuntime>[0] = {}) =>
  createRuntime({
    loadSchemas: async () => schemas,
    signal: ctl.signal,
    ...opts,
  });
/** A fresh document load: the nonce is read once per document. */
const load = (url: string) => {
  delete (window as unknown as Record<string, unknown>).__oaShellNonce;
  history.replaceState(null, "", url);
};

beforeEach(() => {
  ctl = new AbortController();
  parent = { postMessage: vi.fn() };
  Object.defineProperty(window, "parent", {
    value: parent,
    configurable: true,
  });
});
afterEach(() => {
  ctl.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Object.defineProperty(window, "parent", {
    value: realParent,
    configurable: true,
  });
  load("/");
});

describe("per-load nonce", () => {
  it("reads oa from the hash and strips it, keeping path, query and other fragment content", async () => {
    load(`/a/v1/index.html?x=1#section&oa=${N}`);
    start();
    expect(location.pathname).toBe("/a/v1/index.html");
    expect(location.search).toBe("?x=1");
    expect(location.hash).toBe("#section");
    await flush();
    expect(sent()[0]).toMatchObject({ type: "hello", nonce: N });
  });

  it("strips a lone #oa= to no hash at all", () => {
    load(`/p?q=2#oa=${N}`);
    start();
    expect(location.hash).toBe("");
    expect(location.search).toBe("?q=2");
  });

  it("ignores a malformed oa value and leaves the hash", async () => {
    load("/p#oa=short");
    start();
    expect(location.hash).toBe("#oa=short");
    await flush();
    expect(sent()[0]).not.toHaveProperty("nonce");
  });

  it("every outgoing message carries the nonce", async () => {
    load(`/p#oa=${N}`);
    const oa = start({
      loadSnapshot: async () => ({
        snapshot: async () => "data:image/webp;base64,AAAA",
      }),
    });
    void oa.viewer.get();
    void oa.db.collection("c").get("a");
    oa.db.collection("c").subscribe(() => {});
    await flush();
    fromShell({ oa: 1, type: "thumb.request" });
    await flush();
    const types = sent().map((m) => m.type);
    expect(types).toEqual(
      expect.arrayContaining(["hello", "call", "thumb.ready"]),
    );
    expect(sent().length).toBeGreaterThanOrEqual(5);
    for (const m of sent()) expect(m.nonce).toBe(N);
  });

  it("no nonce, top level: every call rejects at once with no_shell", async () => {
    load("/p");
    Object.defineProperty(window, "parent", {
      value: window,
      configurable: true,
    });
    const oa = start();
    await expect(oa.ready).resolves.toBeUndefined();
    await expect(oa.viewer.get()).rejects.toMatchObject({
      code: "no_shell",
      message: RAW_VIEW_MESSAGE,
    });
  });

  it("a throwing replaceState doesn't break boot: the hash stays, the nonce is still sent", async () => {
    load(`/p#x&oa=${N}`);
    vi.spyOn(history, "replaceState").mockImplementation(() => {
      throw new DOMException("sandboxed", "SecurityError");
    });
    const oa = start();
    expect(window.openArtifacts).toBeDefined();
    expect(location.hash).toBe(`#x&oa=${N}`);
    void oa.viewer.get();
    await flush();
    expect(sent().map((m) => m.type)).toEqual(["hello", "call"]);
    for (const m of sent()) expect(m.nonce).toBe(N);
  });
});

describe("agent API (#5034)", () => {
  const appOrigin = "https://app.test";
  const send = (data: object, origin = appOrigin) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { oa: 1, ...data },
        source: parent as unknown as Window,
        origin,
      }),
    );
  const boot = async (agent: boolean, protocol = 16, origin = appOrigin) => {
    load(`/a/v1/index.html#oa=${N}`);
    const oa = start({ appOrigin });
    send({ type: "shell.protocol", protocol }, origin);
    send(
      {
        type: "welcome",
        capabilities: { agent },
        viewer: null,
        theme: "light",
      },
      origin,
    );
    await oa.ready;
    return oa.agent;
  };
  const last = () => {
    const call = sent().at(-1);
    if (call?.type !== "call") throw Error("missing call");
    return call;
  };
  const at = new Date().toISOString();
  const run = {
    runId: "123456789ABCDEFG",
    version: 1,
    state: "delivered",
    createdAt: at,
    updatedAt: at,
  };

  it.each([
    [false, 16, appOrigin],
    [true, 15, appOrigin],
    [true, 16, "https://other.test"],
  ] as const)(
    "is inert without opt-in, v16 and a trusted shell (%s, %i, %s)",
    async (enabled, protocol, origin) => {
      const agent = await boot(enabled, protocol, origin);
      await expect(agent.status()).resolves.toEqual({
        available: false,
        state: "unavailable",
      });
      await expect(agent.recentRuns()).resolves.toEqual([]);
      await expect(agent.request({ label: "Go" })).rejects.toMatchObject({
        code: "capability_denied",
      });
      // Only a trusted v16 shell hears that the page tried (#5710), and then
      // only the bare attempt. Status and history never call.
      const calls = sent().filter((m) => m.type === "call");
      expect(calls.map((m) => m.method)).toEqual(
        protocol === 16 && origin === appOrigin ? ["agent.request"] : [],
      );
    },
  );

  it("#5710: a refused agent.request tells the trusted shell the page tried, with none of the page's data", async () => {
    const agent = await boot(false);
    await expect(
      agent.request({
        label: "Example",
        prompt: "private words",
        data: { secret: 1 },
      }),
    ).rejects.toMatchObject({
      code: "capability_denied",
      message: "Agent actions unavailable",
    });
    await flush();
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nonce: N,
        method: "agent.request",
        params: {},
      }),
      appOrigin,
    );
    expect(JSON.stringify(sent())).not.toContain("private words");
    expect(JSON.stringify(sent())).not.toContain("secret");
    // A look at the status or the history is not an attempt.
    const before = sent().length;
    await agent.status();
    await agent.recentRuns();
    expect(sent().length).toBe(before);
  });

  it.each(["body", "other", "removed", "background"])(
    "returns focus only to a still-connected trigger in a focused frame (%s)",
    async (focus) => {
      const agent = await boot(true);
      const button = document.createElement("button");
      const other = document.createElement("input");
      document.body.append(button, other);
      try {
        button.focus();
        const request = agent.request({ label: "Go" });
        await flush();
        button.blur();
        if (focus === "other") other.focus();
        if (focus === "removed") button.remove();
        vi.spyOn(document, "hasFocus").mockReturnValue(focus !== "background");
        const restore = vi.spyOn(button, "focus");
        send({
          type: "result",
          id: last().id,
          ok: false,
          error: {
            code: "capability_denied",
            message: "Agent action unavailable",
          },
        });
        await expect(request).rejects.toMatchObject({
          code: "capability_denied",
        });
        expect(restore).toHaveBeenCalledTimes(focus === "body" ? 1 : 0);
        if (focus === "body") expect(document.activeElement).toBe(button);
        if (focus === "other") expect(document.activeElement).toBe(other);
      } finally {
        button.remove();
        other.remove();
      }
    },
  );

  it("sends a sanitized proposal only to the trusted origin, and settles the live handle", async () => {
    const agent = await boot(true);
    const ready = { available: true, state: "ready", agentName: "Codex" };
    const status = agent.status();
    await flush();
    expect(last()).toMatchObject({
      nonce: N,
      method: "agent.status",
      params: {},
    });
    send({ type: "result", id: last().id, ok: true, value: ready });
    await expect(status).resolves.toEqual(ready);
    const onStatus = vi.fn();
    const off = agent.onStatus(onStatus);
    send(
      { type: "event", event: "agent.status", status: ready },
      "https://other.test",
    );
    send({ type: "event", event: "agent.status", status: ready });
    await flush();
    off();
    send({ type: "event", event: "agent.status", status: ready });
    const p = agent.request({ label: "Go\u200b", data: { count: 2 } });
    await flush();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nonce: N,
        method: "agent.request",
        params: { label: "Go", data: { count: 2 } },
      }),
      appOrigin,
    );
    send({ type: "result", id: last().id, ok: true, value: run });
    const handle = await p;
    expect(handle.snapshot).toEqual(run);
    const onUpdate = vi.fn();
    handle.onUpdate(onUpdate);
    const completed = { ...run, state: "completed", newVersion: 2 };
    send({ type: "event", event: "agent.run", run: completed });
    await expect(handle.done).resolves.toEqual(completed);
    expect(handle.snapshot).toEqual(completed);
    expect(onUpdate).toHaveBeenCalledWith(completed);
    const recent = agent.recentRuns();
    await flush();
    expect(last().method).toBe("agent.recent");
    send({ type: "result", id: last().id, ok: true, value: [completed] });
    await expect(recent).resolves.toEqual([completed]);
  });

  it("retains a run event that arrived before the request response, and cancels by run id", async () => {
    const agent = await boot(true);
    const p = agent.request({ label: "Go" });
    await flush();
    send({ type: "event", event: "agent.run", run });
    send({
      type: "result",
      id: last().id,
      ok: true,
      value: { ...run, state: "queued" },
    });
    const handle = await p;
    expect(handle.snapshot.state).toBe("delivered");
    const cancelled = handle.cancel();
    await flush();
    expect(last()).toMatchObject({
      method: "agent.cancel",
      params: { runId: run.runId },
    });
    const result = { ...run, state: "cancelled" };
    send({ type: "result", id: last().id, ok: true, value: result });
    await expect(cancelled).resolves.toEqual(result);
    await expect(handle.done).resolves.toEqual(result);
  });
});

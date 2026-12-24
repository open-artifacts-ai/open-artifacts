import {
  ANON_ID_HEADER,
  type ArtifactSummary,
  ASK_SLOT_WHEEL_MAX,
  LIMITS,
  PROTOCOL_ASK_SLOT_WHEEL,
  PROTOCOL_BLOCK_ANCHORS,
  PROTOCOL_VERSION,
  R,
  ShellToArtifactSchema,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setEmbedForTests } from "../src/embed";
import {
  ANON_ID_KEY,
  ANON_SHORT_KEY,
  isAnonToken,
  MINT_LOCK,
  resetAnonMemory,
} from "../src/viewer/anonId";
import { createBridge } from "../src/viewer/bridge";
import { asFrame, FakeFrame, stamped } from "./fake-frame";

const ART = {
  id: "art1",
  title: "T",
  format: "html",
  capabilities: { db: true, viewer: true, storage: false },
} as unknown as ArtifactSummary;
const VIEWER = { email: "a@b.c", name: "A" };
const DOC = { id: "d1", data: { x: 1 }, updatedAt: "now", updatedBy: null };

class FakeWS {
  static all: FakeWS[] = [];
  static CONNECTING = 0;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeWS.all.push(this);
  }
  close() {
    this.closed = true;
  }
}

let win = new EventTarget();
const live: { dispose(): void }[] = [];
const post = vi.fn();
const contentWindow = { postMessage: post };
let frame = new FakeFrame(contentWindow);
let iframe = asFrame(frame);
const URL_ = "https://content.test/a/v1/index.html";
let fetchMock: ReturnType<typeof vi.fn>;

/** Sends as the frame's runtime: stamped with the current nonce unless `raw`. */
const send = (
  data: unknown,
  o: { source?: unknown; origin?: string; raw?: boolean } = {},
) => {
  const ev = new Event("message");
  Object.assign(ev, {
    data: o.raw ? data : stamped(frame, data),
    source: "source" in o ? o.source : contentWindow,
    origin: o.origin ?? "null",
  });
  win.dispatchEvent(ev);
};
// Zero-delay turn on the fake clock: queued promise work and 0 ms timers run.
const flush = () => vi.advanceTimersByTimeAsync(0);
const call = (method: string, params: unknown, id = "c1") =>
  send({ oa: 1, type: "call", id, method, params });
const mk = (art = ART) => {
  const b = mkRaw(art);
  live.push(b);
  return b;
};
const mkRaw = (art: ArtifactSummary) =>
  createBridge({
    iframe,
    url: URL_,
    artifact: art,
    version: 1,
    viewer: VIEWER,
    theme: "light",
    onPdfText: vi.fn(),
    onThumb: vi.fn(),
  });
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status });

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.all = [];
  frame = new FakeFrame(contentWindow);
  iframe = asFrame(frame);
  win = new EventTarget();
  post.mockReset();
  fetchMock = vi.fn(async () => json(DOC));
  vi.stubGlobal("window", win);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeWS);
  vi.stubGlobal("location", { protocol: "https:", host: "app.test" });
});
afterEach(() => {
  for (const b of live.splice(0)) b.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("bridge message gating", () => {
  it("forged sources get no fetch and no reply", async () => {
    mk();
    const msg = {
      oa: 1,
      type: "call",
      id: "x",
      method: "db.get",
      params: { collection: "c", id: "d" },
    };
    send(msg, { source: window });
    send(msg, { source: { postMessage: vi.fn() } });
    send(msg, { source: null });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("ignores origin !== 'null'", async () => {
    mk();
    send(
      { oa: 1, type: "hello", protocol: 1, kind: "html" },
      { origin: "https://evil" },
    );
    await flush();
    expect(post).not.toHaveBeenCalled();
  });

  it("drops malformed messages silently", async () => {
    mk();
    send({ oa: 1, type: "call", id: "1", method: "nope", params: {} });
    send("garbage");
    await flush();
    expect(post).not.toHaveBeenCalled();
  });

  it("dispose removes the listener", async () => {
    const b = mk();
    b.dispose();
    send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
    await flush();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("hello / welcome", () => {
  it("#2644: the welcome and viewer.get carry exactly { email, name }, whatever else the caller passed", async () => {
    const b = createBridge({
      iframe,
      url: URL_,
      artifact: ART,
      version: 1,
      viewer: { ...VIEWER, id: "u-1" } as typeof VIEWER,
      theme: "light",
      onPdfText: vi.fn(),
      onThumb: vi.fn(),
    });
    live.push(b);
    send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
    const welcome = post.mock.calls.find((c) => c[0].type === "welcome")?.[0];
    expect(ShellToArtifactSchema.safeParse(welcome).success).toBe(true);
    expect(welcome.viewer).toEqual(VIEWER);
    call("viewer.get", {}, "v");
    await flush();
    expect(post.mock.calls.find((c) => c[0].id === "v")?.[0].value).toEqual(
      VIEWER,
    );
  });

  it("sends viewer when capability set, targeting '*'", () => {
    mk();
    send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "welcome",
        viewer: VIEWER,
        theme: "light",
      }),
      "*",
    );
  });

  it("announces its own protocol after welcome (#2408)", () => {
    mk();
    send({ oa: 1, type: "hello", protocol: PROTOCOL_VERSION, kind: "html" });
    const types = post.mock.calls.map((c) => c[0].type);
    expect(types.slice(0, 2)).toEqual(["welcome", "shell.protocol"]);
    expect(post.mock.calls[1]?.[0].protocol).toBe(PROTOCOL_VERSION);
  });

  it("does not announce to a runtime older than the announcement (#2408)", () => {
    mk();
    send({ oa: 1, type: "hello", protocol: 5, kind: "html" });
    expect(post.mock.calls.map((c) => c[0].type)).toEqual(["welcome"]);
  });

  it("viewer is null when capabilities.viewer is false", () => {
    mk({ ...ART, capabilities: { db: true, viewer: false, storage: false } });
    send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
    expect(post.mock.calls[0]?.[0].viewer).toBeNull();
  });

  it("viewer.get mirrors the same rule", async () => {
    mk({ ...ART, capabilities: { db: true, viewer: false, storage: false } });
    call("viewer.get", {});
    await flush();
    // capability denied: viewer not declared
    expect(post.mock.calls[0]?.[0].error.code).toBe("capability_denied");
  });
});

describe("calls", () => {
  it("reports the live data box a call reaches for, denied or not (#3037)", async () => {
    const used: string[] = [];
    const b = createBridge({
      iframe,
      url: URL_,
      artifact: ART,
      version: 1,
      viewer: VIEWER,
      theme: "light",
      onPdfText: vi.fn(),
      onThumb: vi.fn(),
      onCapability: (cap) => used.push(cap),
    });
    live.push(b);
    call("db.get", { collection: "c", id: "d" }, "a");
    // storage is off on this artifact: the refused call still marks the box.
    call("storage.get", { key: "k" }, "b");
    // The Welcome page's own call is not viewer identity.
    call("onboarding.get", {}, "c");
    await flush();
    expect(used).toEqual(["db", "storage"]);
  });

  it("reports Agent actions only when a page tries to send a request (#5710)", async () => {
    const used: string[] = [];
    const b = createBridge({
      iframe,
      url: URL_,
      artifact: ART,
      version: 1,
      viewer: VIEWER,
      theme: "light",
      onPdfText: vi.fn(),
      onThumb: vi.fn(),
      onCapability: (cap) => used.push(cap),
    });
    live.push(b);
    // A look at the status or the history is not a request.
    call("agent.status", {}, "a");
    call("agent.recent", {}, "b");
    await flush();
    expect(used).toEqual([]);
    call("agent.request", { text: "Summarize" }, "c");
    await flush();
    expect(used).toEqual(["agent"]);
    // Asked again with the grant on (and later revoked): it still reports, as
    // db, storage and viewer do.
    b.setArtifact({
      ...ART,
      capabilities: { ...ART.capabilities, agent: true },
    });
    call("agent.request", { text: "Summarize" }, "d");
    await flush();
    expect(used).toEqual(["agent", "agent"]);
  });

  it("capability_denied makes zero fetches", async () => {
    mk();
    call("storage.get", { key: "k" });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(post.mock.calls[0]?.[0]).toMatchObject({
      type: "result",
      id: "c1",
      ok: false,
      error: { code: "capability_denied" },
    });
  });

  it("params with another artifactId are bad_request with zero fetches", async () => {
    mk();
    call("db.get", { artifactId: "other", collection: "c", id: "d1" });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(post.mock.calls[0]?.[0].error.code).toBe("bad_request");
  });

  it("db.get hits only this artifact's route and replies ok", async () => {
    mk();
    call("db.get", { collection: "c", id: "d1" });
    await flush();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(R.dataDoc("art1", "c", "d1"));
    expect(post.mock.calls[0]?.[0]).toMatchObject({
      type: "result",
      ok: true,
      value: DOC,
    });
  });

  it("maps ApiClientError to code/message", async () => {
    fetchMock.mockImplementation(async () =>
      json({ error: { code: "rate_limited", message: "slow" } }, 429),
    );
    mk();
    call("db.set", { collection: "c", id: "d1", data: { a: 1 } });
    await flush();
    expect(post.mock.calls[0]?.[0].error).toEqual({
      code: "rate_limited",
      message: "slow",
    });
  });

  it("invalid server response becomes an error reply", async () => {
    fetchMock.mockImplementation(async () => json({ nope: 1 }));
    mk();
    call("db.get", { collection: "c", id: "d1" });
    await flush();
    expect(post.mock.calls[0]?.[0]).toMatchObject({ ok: false });
  });

  it("db.get not_found resolves null", async () => {
    fetchMock.mockImplementation(async () =>
      json({ error: { code: "not_found", message: "x" } }, 404),
    );
    mk();
    call("db.get", { collection: "c", id: "d1" });
    await flush();
    expect(post.mock.calls[0]?.[0]).toMatchObject({ ok: true, value: null });
  });

  it("storage.set sends {value}", async () => {
    fetchMock.mockResolvedValue(json({ key: "k", value: 1, updatedAt: "n" }));
    mk({ ...ART, capabilities: { db: false, viewer: false, storage: true } });
    call("storage.set", { key: "k", value: 1 });
    await flush();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(R.storageKey("art1", "k"));
    expect(init.method).toBe("PUT");
    expect(init.body).toBe('{"value":1}');
    expect(post.mock.calls[0]?.[0]).toMatchObject({ ok: true, value: null });
  });
});

const webp = (n = 0) =>
  `data:image/webp;base64,${btoa(`RIFF\0\0\0\0WEBP${"x".repeat(n)}`)}`;

describe("pdf / thumb / resize", () => {
  const opts = (art = ART) => ({
    iframe,
    url: URL_,
    artifact: art,
    version: 1,
    viewer: null,
    theme: "dark" as const,
    onPdfText: vi.fn(),
    onThumb: vi.fn(),
    onResize: vi.fn(),
  });
  const PDF = { ...ART, format: "pdf" } as unknown as ArtifactSummary;

  it("routes pdf text for this version of a pdf artifact", () => {
    const o = { ...opts(), formatOf: () => "pdf" };
    live.push(createBridge(o));
    send({ oa: 1, type: "pdf.text", version: 1, text: "hi" });
    expect(o.onPdfText).toHaveBeenCalledWith("hi");
  });

  it("uses the shown version's format, not the artifact's", () => {
    const o = { ...opts(PDF), formatOf: () => "html" };
    live.push(createBridge(o));
    send({ oa: 1, type: "pdf.text", version: 1, text: "x" });
    expect(o.onPdfText).not.toHaveBeenCalled();
  });

  it("ignores pdf text from non-pdf artifacts or other versions", () => {
    const o = opts();
    live.push(createBridge(o));
    send({ oa: 1, type: "pdf.text", version: 1, text: "x" });
    const p = { ...opts(), formatOf: () => "pdf" };
    live.push(createBridge(p));
    send({ oa: 1, type: "pdf.text", version: 99, text: "x" });
    expect(o.onPdfText).not.toHaveBeenCalled();
    expect(p.onPdfText).not.toHaveBeenCalled();
  });

  it("routes resize and drops out-of-range heights", () => {
    const o = opts();
    live.push(createBridge(o));
    send({ oa: 1, type: "resize", height: 42 });
    expect(o.onResize).toHaveBeenCalledWith(42);
    send({ oa: 1, type: "resize", height: -1 });
    send({ oa: 1, type: "resize", height: 1e9 });
    expect(o.onResize).toHaveBeenCalledTimes(1);
  });

  it("accepts one thumb only after requestThumbnail", () => {
    const o = opts();
    const b = createBridge(o);
    live.push(b);
    send({ oa: 1, type: "thumb.ready", dataUrl: webp() });
    expect(o.onThumb).not.toHaveBeenCalled();
    b.requestThumbnail();
    send({ oa: 1, type: "thumb.ready", dataUrl: webp() });
    send({ oa: 1, type: "thumb.ready", dataUrl: webp() });
    expect(o.onThumb).toHaveBeenCalledTimes(1);
    const blob = o.onThumb.mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe("image/webp");
    expect(blob.size).toBe(12);
  });

  it("rejects thumbs that are not RIFF/WEBP or are too large", () => {
    const o = opts();
    const b = createBridge(o);
    live.push(b);
    for (const dataUrl of [
      "data:image/webp;base64,PHN2Zz4=",
      webp(LIMITS.thumbnailBytes),
    ]) {
      b.requestThumbnail();
      send({ oa: 1, type: "thumb.ready", dataUrl });
    }
    expect(o.onThumb).not.toHaveBeenCalled();
  });

  it("malformed base64 never throws from the listener", () => {
    const b = mk();
    b.requestThumbnail();
    expect(() =>
      send({ oa: 1, type: "thumb.ready", dataUrl: "data:image/webp;base64,A" }),
    ).not.toThrow();
  });

  it("requestThumbnail and setTheme post to the frame", () => {
    const b = mk();
    b.requestThumbnail();
    b.setTheme("dark");
    expect(post).toHaveBeenCalledWith({ oa: 1, type: "thumb.request" }, "*");
    expect(post).toHaveBeenCalledWith(
      { oa: 1, type: "theme", theme: "dark" },
      "*",
    );
  });
});

describe("comments (#682)", () => {
  const withCb = () => {
    const o = {
      iframe,
      url: URL_,
      artifact: ART,
      version: 1,
      viewer: null,
      theme: "light" as const,
      onPdfText: vi.fn(),
      onThumb: vi.fn(),
      onCommentSelect: vi.fn(),
      onCommentPositions: vi.fn(),
      onCommentOpen: vi.fn(),
      onCommentPin: vi.fn(),
    };
    live.push(createBridge(o));
    return o;
  };
  const sel = { kind: "text", exact: "x", prefix: "", suffix: "" };

  it("forwards valid comment messages from the frame", () => {
    const o = withCb();
    send({ oa: 1, type: "comment.select", anchor: sel });
    send({ oa: 1, type: "comment.open", id: "t1" });
    send({
      oa: 1,
      type: "comment.positions",
      positions: [{ id: "t1", state: "exact", top: 5 }],
    });
    expect(o.onCommentSelect).toHaveBeenCalledWith(sel);
    expect(o.onCommentOpen).toHaveBeenCalledWith("t1");
    expect(o.onCommentPositions).toHaveBeenCalledWith(
      [{ id: "t1", state: "exact", top: 5 }],
      undefined,
    );
  });

  it("a newer runtime's extra top-level field no longer drops the message (#2408)", () => {
    const o = withCb();
    send({
      oa: 1,
      type: "comment.pin",
      pin: { x: 0.5, y: 0.25 },
      at: { x: 10, y: 20 },
      someFutureField: { a: 1 },
    });
    expect(o.onCommentPin).toHaveBeenCalledWith(
      { x: 0.5, y: 0.25 },
      {
        x: 10,
        y: 20,
      },
    );
    send({
      oa: 1,
      type: "comment.positions",
      positions: [{ id: "t1", state: "exact", top: 5 }],
      someFutureField: 1,
    });
    expect(o.onCommentPositions).toHaveBeenCalledTimes(1);
    // Still strict where it counts: a bad value, a key inside a nested object,
    // an unknown key plus a second fault, and another message's field on this type.
    send({ oa: 1, type: "comment.pin", pin: { x: 9, y: 0 }, future: 1 });
    send({
      oa: 1,
      type: "comment.pin",
      pin: { x: 0, y: 0, text: "hi" },
      future: 1,
    });
    send({ oa: 1, type: "comment.open", id: "bad id!", future: 1 });
    // `at` belongs to comment.pin: on comment.open it is unknown, but the open is fine without it.
    send({ oa: 1, type: "comment.open", id: "t1", at: { x: 1, y: 1 } });
    // `ghost` belongs to comment.positions; with a bad positions value it stays refused.
    send({ oa: 1, type: "comment.open", id: "bad id!", ghost: { x: 1, y: 1 } });
    expect(o.onCommentPin).toHaveBeenCalledTimes(1);
    expect(o.onCommentOpen).toHaveBeenCalledTimes(1);
    expect(o.onCommentOpen).toHaveBeenCalledWith("t1");
  });

  it("forwards a valid comment.pin and drops one that fails the schema", () => {
    const o = withCb();
    send({ oa: 1, type: "comment.pin", pin: { x: 0.5, y: 0.25, page: 2 } });
    expect(o.onCommentPin).toHaveBeenCalledWith(
      { x: 0.5, y: 0.25, page: 2 },
      undefined,
    );
    send({ oa: 1, type: "comment.pin", pin: { x: 1.5, y: 0 } });
    send({ oa: 1, type: "comment.pin", pin: { x: 0, y: 0, text: "hi" } });
    send({ oa: 1, type: "comment.pin", pin: { x: 0, y: 0 } }, { raw: true });
    expect(o.onCommentPin).toHaveBeenCalledTimes(1);
  });

  it("passes where the pin was clicked (#2019) and drops a bad position", () => {
    const o = withCb();
    send({
      oa: 1,
      type: "comment.pin",
      pin: { x: 0.5, y: 0.25 },
      at: { x: 120, y: 80 },
    });
    expect(o.onCommentPin).toHaveBeenCalledWith(
      { x: 0.5, y: 0.25 },
      { x: 120, y: 80 },
    );
    send({
      oa: 1,
      type: "comment.pin",
      pin: { x: 0.5, y: 0.25 },
      at: { x: -1, y: 80 },
    });
    send({
      oa: 1,
      type: "comment.pin",
      pin: { x: 0.5, y: 0.25 },
      at: { x: 1, y: 2, z: 3 },
    });
    expect(o.onCommentPin).toHaveBeenCalledTimes(1);
  });

  it("drops comment messages that fail the shared schemas, or lack the nonce", () => {
    const o = withCb();
    send({ oa: 1, type: "comment.open", id: "not valid!" });
    send({ oa: 1, type: "comment.select", anchor: { ...sel, body: "text" } });
    send({ oa: 1, type: "comment.select", anchor: { ...sel, exact: "" } });
    send({ oa: 1, type: "comment.open", id: "t1" }, { raw: true });
    expect(o.onCommentOpen).not.toHaveBeenCalled();
    expect(o.onCommentSelect).not.toHaveBeenCalled();
  });

  it("leaves `changed` out for a runtime older than this shell (#1698)", () => {
    const b = mk();
    const pins = [
      {
        id: "t1",
        n: 1,
        changed: true,
        anchor: {
          kind: "pin" as const,
          version: 1,
          x: 0,
          y: 0,
          contentHash: "h",
        },
      },
    ];
    // No hello yet: the frame's protocol is unknown, so send only what every
    // runtime reads. One unknown field would have the strict schemas drop the
    // whole message and every pin with it.
    b.setComments(pins);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "comments.set",
        threads: [expect.not.objectContaining({ changed: true })],
      }),
      "*",
    );
    // A runtime that said hello with an older protocol: same.
    send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
    b.setComments(pins);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threads: [expect.not.objectContaining({ changed: true })],
      }),
      "*",
    );
    // This shell's protocol: the marker goes through.
    send({ oa: 1, type: "hello", protocol: 2, kind: "html" });
    b.setComments(pins);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threads: [expect.objectContaining({ changed: true })],
      }),
      "*",
    );
    // A `load` event is not a new runtime: it waits for subresources, so the
    // runtime's hello can arrive first. The marker must survive it (#1698).
    frame.loaded();
    b.setComments(pins);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threads: [expect.objectContaining({ changed: true })],
      }),
      "*",
    );
  });

  it("leaves `ask` out for a runtime older than protocol 7, sends it from 7 (#2426)", () => {
    const b = mk();
    const t = [
      {
        id: "t1",
        ask: true,
        anchor: {
          kind: "text" as const,
          version: 1,
          exact: "a",
          prefix: "",
          suffix: "",
        },
      },
    ];
    b.setComments(t);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threads: [expect.not.objectContaining({ ask: true })],
      }),
      "*",
    );
    send({ oa: 1, type: "hello", protocol: 6, kind: "html" });
    b.setComments(t);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threads: [expect.not.objectContaining({ ask: true })],
      }),
      "*",
    );
    send({ oa: 1, type: "hello", protocol: 7, kind: "html" });
    b.setComments(t);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threads: [expect.objectContaining({ ask: true })],
      }),
      "*",
    );
  });

  it("strips `blockId` from thread anchors and draft for runtimes older than PROTOCOL_BLOCK_ANCHORS (#3999)", () => {
    const b = mk();
    const anchorWithBlockId = {
      kind: "text" as const,
      version: 1,
      exact: "a",
      prefix: "",
      suffix: "",
      blockId: "oa-b-pricing-p-1",
    };
    const draftWithBlockId = {
      kind: "text" as const,
      exact: "draft",
      prefix: "",
      suffix: "",
      blockId: "oa-b-pricing-p-1",
    };
    const threads = [{ id: "t1", anchor: anchorWithBlockId }];

    // Before hello: frameProtocol is 0 -> strip blockId (and omit draft since < 3).
    b.setComments(threads, undefined, draftWithBlockId);
    const beforeHello = post.mock.calls.at(-1)?.[0];
    expect(beforeHello.threads[0].anchor).not.toHaveProperty("blockId");
    expect(beforeHello).not.toHaveProperty("draft");

    // Older runtime (protocol 11): keeps draft, strips blockId from both thread anchor and draft.
    send({
      oa: 1,
      type: "hello",
      protocol: PROTOCOL_BLOCK_ANCHORS - 1,
      kind: "html",
    });
    b.setComments(threads, undefined, draftWithBlockId);
    const oldRuntime = post.mock.calls.at(-1)?.[0];
    expect(oldRuntime.threads[0].anchor).not.toHaveProperty("blockId");
    expect(oldRuntime.draft).toEqual({
      kind: "text",
      exact: "draft",
      prefix: "",
      suffix: "",
    });
    expect(oldRuntime.draft).not.toHaveProperty("blockId");

    // Current runtime (PROTOCOL_BLOCK_ANCHORS): preserves blockId on both.
    send({
      oa: 1,
      type: "hello",
      protocol: PROTOCOL_BLOCK_ANCHORS,
      kind: "html",
    });
    b.setComments(threads, undefined, draftWithBlockId);
    const newRuntime = post.mock.calls.at(-1)?.[0];
    expect(newRuntime.threads[0].anchor.blockId).toBe("oa-b-pricing-p-1");
    expect(newRuntime.draft.blockId).toBe("oa-b-pricing-p-1");
  });

  it("hands a mark click to the shell, dropping the old rect key (#3048)", () => {
    const o = withCb();
    // An older runtime still sends the mark's box (#2426 A): the shell no
    // longer uses it, and the unknown key is dropped, not the message.
    const rect = { x: 1, y: 2, width: 30, height: 10 };
    send({ oa: 1, type: "comment.open", id: "t1", rect });
    expect(o.onCommentOpen).toHaveBeenLastCalledWith("t1");
    send({ oa: 1, type: "comment.open", id: "t2" });
    expect(o.onCommentOpen).toHaveBeenLastCalledWith("t2");
  });

  describe("ask slots (#2426 B, protocol 8)", () => {
    const rect = { x: 1, y: 2, width: 300, height: 40 };
    const slots = [{ key: "launch-day", rect }];
    const withSlots = () => {
      const onAskSlots = vi.fn();
      const b = createBridge({
        iframe,
        url: URL_,
        artifact: ART,
        version: 1,
        viewer: null,
        theme: "light",
        onPdfText: vi.fn(),
        onThumb: vi.fn(),
        onAskSlots,
      });
      live.push(b);
      return { b, onAskSlots };
    };

    it("negotiates live marker reports only for runtimes supporting PROTOCOL_LIVE_ASKS", () => {
      const { onAskSlots } = withSlots();
      const ref = { ...slots[0], kind: "reference", instance: 1 };
      send({
        oa: 1,
        type: "hello",
        protocol: PROTOCOL_BLOCK_ANCHORS,
        kind: "html",
      });
      send({ oa: 1, type: "ask.slots", slots: [ref, ...slots] });
      expect(onAskSlots).toHaveBeenCalledWith(slots);
      post.mockClear();
      onAskSlots.mockClear();
      send({
        oa: 1,
        type: "hello",
        protocol: PROTOCOL_VERSION,
        kind: "html",
      });
      expect(post.mock.calls[1]?.[0].protocol).toBe(PROTOCOL_VERSION);
      send({ oa: 1, type: "ask.slots", slots: [ref, ...slots] });
      expect(onAskSlots).toHaveBeenCalledWith([ref, ...slots]);
    });
    it("takes ask.slots only from a frame that said protocol 8", () => {
      const { onAskSlots } = withSlots();
      send({ oa: 1, type: "hello", protocol: 7, kind: "html" });
      send({ oa: 1, type: "ask.slots", slots });
      expect(onAskSlots).not.toHaveBeenCalled();
      send({ oa: 1, type: "hello", protocol: 8, kind: "html" });
      send({ oa: 1, type: "ask.slots", slots });
      expect(onAskSlots).toHaveBeenCalledWith(slots);
    });

    it("sends ask.slotSize only to a frame that said protocol 8", () => {
      const { b } = withSlots();
      send({ oa: 1, type: "hello", protocol: 7, kind: "html" });
      post.mockClear();
      b.setAskSlotSize("launch-day", 120);
      expect(post).not.toHaveBeenCalled();
      send({ oa: 1, type: "hello", protocol: 8, kind: "html" });
      post.mockClear();
      b.setAskSlotSize("launch-day", 120);
      expect(post).toHaveBeenCalledWith(
        { oa: 1, type: "ask.slotSize", key: "launch-day", h: 120 },
        "*",
      );
    });

    it("sends only marker identity and bounded wheel input to a supporting runtime", () => {
      const { b } = withSlots();
      const marker = {
        key: "gate",
        kind: "reference" as const,
        instance: 7,
        rect,
      };
      send({
        oa: 1,
        type: "hello",
        protocol: PROTOCOL_ASK_SLOT_WHEEL - 1,
        kind: "html",
      });
      post.mockClear();
      expect(b.scrollAskSlot(marker, 1, 2, 0)).toBe(false);
      expect(post).not.toHaveBeenCalled();
      send({
        oa: 1,
        type: "hello",
        protocol: PROTOCOL_ASK_SLOT_WHEEL,
        kind: "html",
      });
      post.mockClear();
      for (const [x, y, mode] of [
        [Infinity, 2, 0],
        [1, NaN, 0],
        [1, -Infinity, 0],
        [0, 1, 0.5],
        [0, 1, 3],
        [0, 1, NaN],
      ] as const) {
        expect(b.scrollAskSlot(marker, x, y, mode)).toBe(false);
      }
      expect(post).not.toHaveBeenCalled();
      for (const deltaMode of [0, 1, 2]) {
        expect(b.scrollAskSlot(marker, -1e20, 1e20, deltaMode)).toBe(true);
        expect(post).toHaveBeenLastCalledWith(
          {
            oa: 1,
            type: "ask.slotWheel",
            key: marker.key,
            instance: 7,
            deltaX: -ASK_SLOT_WHEEL_MAX,
            deltaY: ASK_SLOT_WHEEL_MAX,
            deltaMode,
          },
          "*",
        );
      }
    });

    it("drops a malformed ask.slots whole: bad key, bad rect, too many, extra field", () => {
      const { onAskSlots } = withSlots();
      send({ oa: 1, type: "hello", protocol: 8, kind: "html" });
      send({ oa: 1, type: "ask.slots", slots: [{ key: "Bad Key", rect }] });
      send({
        oa: 1,
        type: "ask.slots",
        slots: [{ key: "a", rect: { ...rect, width: -1 } }],
      });
      send({
        oa: 1,
        type: "ask.slots",
        slots: [{ key: "a", rect: { ...rect, x: Number.NaN } }],
      });
      send({
        oa: 1,
        type: "ask.slots",
        slots: Array.from({ length: 21 }, (_, i) => ({ key: `k${i}`, rect })),
      });
      send({ oa: 1, type: "ask.slots", slots: [{ key: "a", rect, id: "x" }] });
      send({ oa: 1, type: "ask.slots", slots: "no" });
      expect(onAskSlots).not.toHaveBeenCalled();
    });
  });

  it("holds `changed` back until the frame's own runtime says hello (#1698)", () => {
    // A frame loaded from here says nothing until its runtime is up: until
    // then the shell cannot know its protocol, so it sends core fields only.
    const b = mk();
    b.setComments([
      {
        id: "t1",
        n: 1,
        changed: true,
        anchor: {
          kind: "pin" as const,
          version: 1,
          x: 0,
          y: 0,
          contentHash: "h",
        },
      },
    ]);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threads: [expect.not.objectContaining({ changed: true })],
      }),
      "*",
    );
    send({ oa: 1, type: "hello", protocol: 2, kind: "html" });
    b.setComments([
      {
        id: "t1",
        n: 1,
        changed: true,
        anchor: {
          kind: "pin" as const,
          version: 1,
          x: 0,
          y: 0,
          contentHash: "h",
        },
      },
    ]);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threads: [expect.objectContaining({ changed: true })],
      }),
      "*",
    );
  });

  it("omits legacy element threads and element draft paths from frame messages", () => {
    const b = mk();
    const anchor = {
      kind: "element",
      version: 1,
      path: "#heading",
      label: "heading",
      x: 0.2,
      y: 0.3,
    } as const;
    const threads = [{ id: "p", anchor, n: 1 }];
    const ghost = { path: anchor.path, x: anchor.x, y: anchor.y };
    send({ oa: 1, type: "hello", protocol: 10, kind: "html" });
    b.setComments(threads, ghost);
    expect(post).toHaveBeenLastCalledWith(
      { oa: 1, type: "comments.set", threads: [] },
      "*",
    );
  });

  it("sends the mode, the threads and a focus to the frame", () => {
    const b = mk();
    b.setCommentsMode("select");
    b.setComments([
      {
        id: "t1",
        n: 1,
        active: true,
        anchor: { kind: "pin", version: 1, x: 0, y: 0, contentHash: "h" },
      },
    ]);
    b.focusComment("t1");
    expect(post).toHaveBeenCalledWith(
      { oa: 1, type: "comments.mode", mode: "select" },
      "*",
    );
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: "comments.set" }),
      "*",
    );
    expect(post).toHaveBeenCalledWith(
      { oa: 1, type: "comments.focus", id: "t1" },
      "*",
    );
  });
});

describe("db.subscribe", () => {
  const sub = (id: string, collection = "c") =>
    call("db.subscribe", { collection }, id);
  const unsub = (id: string, collection = "c") =>
    call("db.unsubscribe", { collection }, id);

  it("refcounts one socket per collection", async () => {
    mk();
    sub("1");
    sub("2");
    await flush();
    expect(FakeWS.all).toHaveLength(1);
    expect(FakeWS.all[0]?.url).toBe(
      `wss://app.test${R.dataSubscribe("art1", "c")}`,
    );
    unsub("3");
    await flush();
    expect(FakeWS.all[0]?.closed).toBe(false);
    unsub("4");
    await flush();
    expect(FakeWS.all[0]?.closed).toBe(true);
  });

  it("forwards change events and drops malformed frames", async () => {
    mk();
    sub("1");
    await flush();
    const ws = FakeWS.all[0];
    post.mockClear();
    ws?.onmessage?.({ data: "not json" });
    ws?.onmessage?.({ data: JSON.stringify({ type: "db.change", docs: 5 }) });
    ws?.onmessage?.({ data: new ArrayBuffer(2) });
    expect(post).not.toHaveBeenCalled();
    ws?.onmessage?.({
      data: JSON.stringify({
        type: "db.change",
        collection: "c",
        docs: [DOC],
        deleted: ["z"],
      }),
    });
    expect(post).toHaveBeenCalledWith(
      {
        oa: 1,
        type: "event",
        event: "db.change",
        collection: "c",
        docs: [DOC],
        deleted: ["z"],
      },
      "*",
    );
  });

  it("reconnects with exponential backoff capped at 30s", async () => {
    vi.useFakeTimers();
    mk();
    sub("1");
    await vi.advanceTimersByTimeAsync(0);
    const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
    for (const [i, d] of delays.entries()) {
      expect(FakeWS.all).toHaveLength(i + 1);
      FakeWS.all[i]?.onclose?.();
      await vi.advanceTimersByTimeAsync(d - 1);
      expect(FakeWS.all).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWS.all).toHaveLength(i + 2);
    }
  });

  it("dispose closes sockets and stops reconnecting", async () => {
    vi.useFakeTimers();
    const b = mk();
    sub("1");
    await vi.advanceTimersByTimeAsync(0);
    FakeWS.all[0]?.onclose?.();
    b.dispose();
    await vi.advanceTimersByTimeAsync(60000);
    expect(FakeWS.all).toHaveLength(1);
  });

  it("dispose closes live sockets", async () => {
    const b = mk();
    sub("1");
    await flush();
    b.dispose();
    expect(FakeWS.all[0]?.closed).toBe(true);
  });

  describe("db.resync", () => {
    const resync = (collection: string) => ({
      oa: 1,
      type: "event",
      event: "db.resync",
      collection,
    });
    const resyncs = () =>
      post.mock.calls.filter(([m]) => m?.event === "db.resync");
    const close = (ws: FakeWS | undefined, code: number) =>
      (ws?.onclose as ((e: { code: number }) => void) | null)?.({ code });

    it("posts one on first open", async () => {
      mk();
      sub("1");
      await flush();
      expect(resyncs()).toHaveLength(0);
      FakeWS.all[0]?.onopen?.();
      expect(resyncs()).toEqual([[resync("c"), "*"]]);
    });

    it("posts another on reconnect after 4408", async () => {
      vi.useFakeTimers();
      mk();
      sub("1");
      await vi.advanceTimersByTimeAsync(0);
      FakeWS.all[0]?.onopen?.();
      close(FakeWS.all[0], 4408);
      await vi.advanceTimersByTimeAsync(1000);
      expect(FakeWS.all).toHaveLength(2);
      FakeWS.all[1]?.onopen?.();
      expect(resyncs()).toHaveLength(2);
    });

    it("posts none when unsubscribed before open", async () => {
      mk();
      sub("1");
      await flush();
      unsub("2");
      await flush();
      FakeWS.all[0]?.onopen?.();
      expect(resyncs()).toHaveLength(0);
    });

    it("posts none after dispose", async () => {
      const b = mk();
      sub("1");
      await flush();
      b.dispose();
      FakeWS.all[0]?.onopen?.();
      expect(resyncs()).toHaveLength(0);
    });

    it("posts one per collection", async () => {
      mk();
      sub("1", "a");
      sub("2", "b");
      await flush();
      FakeWS.all[0]?.onopen?.();
      FakeWS.all[1]?.onopen?.();
      expect(resyncs().map(([m]) => m.collection)).toEqual(["a", "b"]);
    });
  });
});

describe("db.offline", () => {
  const sub = (id: string, collection = "c") =>
    call("db.subscribe", { collection }, id);
  const offlines = () =>
    post.mock.calls.filter(([m]) => m?.event === "db.offline");
  const resyncs = () =>
    post.mock.calls.filter(([m]) => m?.event === "db.resync");
  const close = (ws: FakeWS | undefined, code = 1006) =>
    (ws?.onclose as ((e: { code: number }) => void) | null)?.({ code });

  it("a refused first socket is offline at once, once, then resyncs on recovery", async () => {
    vi.useFakeTimers();
    mk();
    sub("1");
    await vi.advanceTimersByTimeAsync(0);
    close(FakeWS.all[0]);
    expect(offlines()).toEqual([
      [{ oa: 1, type: "event", event: "db.offline", collection: "c" }, "*"],
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    close(FakeWS.all[1]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeWS.all).toHaveLength(3);
    expect(offlines()).toHaveLength(1);
    FakeWS.all[2]?.onopen?.();
    expect(resyncs()).toHaveLength(1);
  });

  it("a dropped socket is offline after 3 failed reconnects, and again for a new outage", async () => {
    vi.useFakeTimers();
    mk();
    sub("1");
    await vi.advanceTimersByTimeAsync(0);
    FakeWS.all[0]?.onopen?.();
    close(FakeWS.all[0]);
    for (const [i, wait] of [
      [1, 1000],
      [2, 2000],
      [3, 4000],
    ] as const) {
      await vi.advanceTimersByTimeAsync(wait);
      expect(offlines()).toHaveLength(0);
      close(FakeWS.all[i]);
    }
    expect(offlines()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(8000);
    FakeWS.all[4]?.onopen?.();
    expect(resyncs()).toHaveLength(2);
    // A blip that recovers on the first retry stays silent.
    close(FakeWS.all[4]);
    await vi.advanceTimersByTimeAsync(1000);
    FakeWS.all[5]?.onopen?.();
    expect(offlines()).toHaveLength(1);
  });

  it("a handshake that hangs is closed after 10 s and counts as a failure", async () => {
    vi.useFakeTimers();
    mk();
    sub("1");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(FakeWS.all[0]?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWS.all[0]?.closed).toBe(true);
    // The browser then fires close: a first socket that never opened is offline.
    close(FakeWS.all[0]);
    expect(offlines()).toHaveLength(1);
  });

  it("an open socket is never closed by the connect timeout", async () => {
    vi.useFakeTimers();
    mk();
    sub("1");
    await vi.advanceTimersByTimeAsync(0);
    FakeWS.all[0]?.onopen?.();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeWS.all[0]?.closed).toBe(false);
  });

  it("a dropped socket is offline once it has been down 30 s", async () => {
    vi.useFakeTimers();
    mk();
    sub("1");
    await vi.advanceTimersByTimeAsync(0);
    FakeWS.all[0]?.onopen?.();
    close(FakeWS.all[0]);
    await vi.advanceTimersByTimeAsync(31_000);
    close(FakeWS.all[1]);
    expect(offlines()).toHaveLength(1);
  });
});

describe("bridge limits", () => {
  it("caps subscribed collections at 32 and replies rate_limited", async () => {
    mk();
    for (let i = 0; i < 33; i++)
      call("db.subscribe", { collection: `c${i}` }, `s${i}`);
    await flush();
    expect(FakeWS.all).toHaveLength(32);
    const last = post.mock.calls.find((c) => c[0].id === "s32")?.[0];
    expect(last.error.code).toBe("rate_limited");
  });

  it("caps in-flight calls at 64 with no extra fetch", async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    mk({ ...ART, capabilities: { db: false, viewer: false, storage: true } });
    for (let i = 0; i < 65; i++) call("storage.get", { key: "k" }, `g${i}`);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(64);
    expect(post.mock.calls[0]?.[0]).toMatchObject({
      id: "g64",
      error: { code: "rate_limited" },
    });
  });

  it("posts nothing for a call that resolves after dispose", async () => {
    let release!: (r: Response) => void;
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((r) => (release = r)),
    );
    const b = mk();
    call("db.get", { collection: "c", id: "d1" });
    await flush();
    b.dispose();
    release(json(DOC));
    await flush();
    await flush();
    expect(post).not.toHaveBeenCalled();
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.signal?.aborted).toBe(true);
  });
});

describe("anonymous id", () => {
  const TOKEN = `${"a".repeat(21)}A.${"b".repeat(42)}A`;
  const TOKEN2 = `${"c".repeat(21)}A.${"d".repeat(42)}A`;
  const OPT_IN = {
    ...ART,
    visibility: "public",
    dataWriters: "viewers",
  } as ArtifactSummary;
  const mkAnon = (
    art: ArtifactSummary,
    viewer: typeof VIEWER | null = null,
  ) => {
    const b = createBridge({
      iframe,
      url: URL_,
      artifact: art,
      version: 1,
      viewer,
      theme: "light",
      onPdfText: vi.fn(),
      onThumb: vi.fn(),
    });
    live.push(b);
    return b;
  };
  const headerOf = (i: number) =>
    new Headers(
      (fetchMock.mock.calls[i]?.[1] as RequestInit | undefined)?.headers,
    ).get(ANON_ID_HEADER);
  const withToken = (t: string, body: unknown = DOC) =>
    new Response(JSON.stringify(body), { headers: { [ANON_ID_HEADER]: t } });
  let store: Map<string, string>;
  const okStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  const blocked = {
    getItem: () => {
      throw new DOMException("denied", "SecurityError");
    },
    setItem: () => {
      throw new DOMException("denied", "SecurityError");
    },
  };
  const resultOf = (rid: string) =>
    post.mock.calls.find((c) => c[0].id === rid)?.[0];

  beforeEach(() => {
    store = new Map();
    resetAnonMemory();
    // Node has Web Locks; the lock tests stub their own.
    vi.stubGlobal("navigator", { ...navigator, locks: undefined });
  });

  it("stores a minted token under one key and sends it on later calls", async () => {
    vi.stubGlobal("localStorage", okStorage);
    fetchMock.mockImplementationOnce(async () => withToken(TOKEN));
    mkAnon(OPT_IN);
    call("db.get", { collection: "c", id: "d1" }, "a");
    await flush();
    expect(headerOf(0)).toBeNull();
    expect([...store]).toEqual([[ANON_ID_KEY, TOKEN]]);
    call("db.set", { collection: "c", id: "d1", data: 1 }, "b");
    await flush();
    expect(headerOf(1)).toBe(TOKEN);
  });

  it("replaces the token when the server mints a new one", async () => {
    vi.stubGlobal("localStorage", okStorage);
    store.set(ANON_ID_KEY, TOKEN);
    fetchMock.mockImplementationOnce(async () => withToken(TOKEN2));
    mkAnon(OPT_IN);
    call("db.get", { collection: "c", id: "d1" });
    await flush();
    expect(headerOf(0)).toBe(TOKEN);
    expect(store.get(ANON_ID_KEY)).toBe(TOKEN2);
  });

  it("accepts 2-part (v1) and 3-part (v2) tokens, rejects malformed ones", () => {
    const id = `${"a".repeat(21)}A`;
    const sig = `${"b".repeat(42)}A`;
    expect(isAnonToken(`${id}.${sig}`)).toBe(true);
    expect(isAnonToken(`${id}.t2k9z0.${sig}`)).toBe(true);
    for (const bad of [
      `${id}.t2k9z0.x.${sig}`, // 4 parts
      `${id}.T2K9Z0.${sig}`, // uppercase iat
      `${id}.t2k9z0.${sig}A`, // wrong sig length
      `${id}.t2k9z0.${sig.slice(1)}`,
      `${id}..${sig}`, // empty iat
      `${id}.${"1".repeat(11)}.${sig}`, // iat too long
    ])
      expect(isAnonToken(bad)).toBe(false);
  });

  it("stores a renewed 3-part token in place of the old one", async () => {
    vi.stubGlobal("localStorage", okStorage);
    const RENEWED = `${"a".repeat(21)}A.${Math.floor(Date.now() / 1000).toString(36)}.${"e".repeat(42)}A`;
    store.set(ANON_ID_KEY, TOKEN);
    fetchMock.mockImplementationOnce(async () => withToken(RENEWED));
    mkAnon(OPT_IN);
    call("db.set", { collection: "c", id: "d1", data: 1 }, "a");
    await flush();
    expect(headerOf(0)).toBe(TOKEN);
    expect(store.get(ANON_ID_KEY)).toBe(RENEWED);
    call("db.set", { collection: "c", id: "d1", data: 2 }, "b");
    await flush();
    expect(headerOf(1)).toBe(RENEWED);
  });

  it("falls back to memory when storage is blocked, never throwing", async () => {
    vi.stubGlobal("localStorage", blocked);
    fetchMock.mockImplementationOnce(async () => withToken(TOKEN));
    mkAnon(OPT_IN);
    call("db.get", { collection: "c", id: "d1" }, "a");
    await flush();
    expect(resultOf("a")).toMatchObject({ ok: true });
    call("db.get", { collection: "c", id: "d1" }, "b");
    await flush();
    expect(headerOf(1)).toBe(TOKEN);
  });

  it("works with no localStorage at all", async () => {
    vi.stubGlobal("localStorage", undefined);
    fetchMock.mockImplementationOnce(async () => withToken(TOKEN));
    mkAnon(OPT_IN);
    call("db.get", { collection: "c", id: "d1" }, "a");
    await flush();
    call("db.get", { collection: "c", id: "d1" }, "b");
    await flush();
    expect(headerOf(1)).toBe(TOKEN);
  });

  it("ignores a malformed token from the server or storage", async () => {
    vi.stubGlobal("localStorage", okStorage);
    store.set(ANON_ID_KEY, "bad token");
    fetchMock.mockImplementationOnce(async () => withToken("nope"));
    mkAnon(OPT_IN);
    call("db.get", { collection: "c", id: "d1" }, "a");
    await flush();
    expect(headerOf(0)).toBeNull();
    expect(store.get(ANON_ID_KEY)).toBe("bad token");
  });

  it("concurrent first writes wait for one minted token; reads don't", async () => {
    vi.stubGlobal("localStorage", okStorage);
    let release!: (r: Response) => void;
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((r) => (release = r)),
    );
    mkAnon(OPT_IN);
    call("db.set", { collection: "c", id: "d1", data: 1 }, "a");
    call("db.set", { collection: "c", id: "d2", data: 2 }, "b");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    call("db.get", { collection: "c", id: "d1" }, "r");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mock.calls.pop();
    release(withToken(TOKEN));
    await flush();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(headerOf(1)).toBe(TOKEN);
  });

  it("after a failed first mint, a burst of writes mints exactly once more", async () => {
    vi.stubGlobal("localStorage", okStorage);
    let fail!: (r: Response) => void;
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((r) => (fail = r)),
    );
    fetchMock.mockImplementationOnce(async () => withToken(TOKEN));
    mkAnon(OPT_IN);
    call("db.set", { collection: "c", id: "d0", data: 0 }, "a");
    await flush();
    for (const n of [1, 2, 3])
      call("db.set", { collection: "c", id: `d${n}`, data: n }, `w${n}`);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fail(json({ error: { code: "internal", message: "boom" } }, 500));
    for (let i = 0; i < 6; i++) await flush();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // Only one of the three went token-less (the one mint); the rest carry it.
    expect([1, 2, 3].map(headerOf).filter((h) => h === null)).toHaveLength(1);
    expect([1, 2, 3].map(headerOf).filter((h) => h === TOKEN)).toHaveLength(2);
    expect(resultOf("a")).toMatchObject({ ok: false });
  });

  it("a mint waits on the browser-wide lock and reuses a token another tab minted meanwhile", async () => {
    vi.stubGlobal("localStorage", okStorage);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const request = vi.fn(
      async (_n: string, _o: unknown, fn: () => Promise<unknown>) => {
        await held;
        return fn();
      },
    );
    vi.stubGlobal("navigator", { ...navigator, locks: { request } });
    fetchMock.mockImplementation(async () => json(DOC));
    mkAnon(OPT_IN);
    call("db.set", { collection: "c", id: "d1", data: 1 }, "a");
    await flush();
    expect(request).toHaveBeenCalledWith(
      MINT_LOCK,
      expect.anything(),
      expect.any(Function),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    // Another tab minted while this one waited for the lock.
    store.set(ANON_ID_KEY, TOKEN);
    release();
    for (let i = 0; i < 4; i++) await flush();
    expect(headerOf(0)).toBe(TOKEN);
    expect(resultOf("a")).toMatchObject({ ok: true });
  });

  it("mints without the lock when Web Locks are missing", async () => {
    vi.stubGlobal("localStorage", okStorage);
    vi.stubGlobal("navigator", { ...navigator, locks: undefined });
    fetchMock.mockImplementationOnce(async () => withToken(TOKEN));
    mkAnon(OPT_IN);
    call("db.set", { collection: "c", id: "d1", data: 1 }, "a");
    await flush();
    expect(headerOf(0)).toBeNull();
    expect(store.get(ANON_ID_KEY)).toBe(TOKEN);
  });

  it("write methods: db writes are never POST (POST is only db.query)", async () => {
    vi.stubGlobal("localStorage", okStorage);
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/query")
        ? json({ items: [], nextCursor: null })
        : json(DOC),
    );
    mkAnon(OPT_IN);
    call("db.set", { collection: "c", id: "d1", data: 1 }, "s");
    call("db.update", { collection: "c", id: "d1", patch: { x: 1 } }, "u");
    call("db.delete", { collection: "c", id: "d1" }, "d");
    call("db.query", { collection: "c", query: {} }, "q");
    for (let i = 0; i < 4; i++) await flush();
    const sent = fetchMock.mock.calls
      .map((c) => `${(c[1] as RequestInit).method} ${c[0]}`)
      .sort();
    const doc = R.dataDoc("art1", "c", "d1");
    expect(sent).toEqual(
      [
        `DELETE ${doc}`,
        `PATCH ${doc}`,
        `POST ${R.dataQuery("art1", "c")}`,
        `PUT ${doc}`,
      ].sort(),
    );
  });

  it("no header when logged in, even with a stored token", async () => {
    vi.stubGlobal("localStorage", okStorage);
    store.set(ANON_ID_KEY, TOKEN);
    fetchMock.mockImplementation(async () => withToken(TOKEN2));
    mkAnon(OPT_IN, VIEWER);
    call("db.set", { collection: "c", id: "d1", data: 1 }, "a");
    call("viewer.get", {}, "b");
    call("viewer.anonId", {}, "c");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(headerOf(0)).toBeNull();
    expect(store.get(ANON_ID_KEY)).toBe(TOKEN);
    expect(resultOf("b")?.value).toEqual(VIEWER);
    expect(resultOf("c")).toMatchObject({ ok: true, value: null });
  });

  it("no header unless public with dataWriters viewers", async () => {
    vi.stubGlobal("localStorage", okStorage);
    store.set(ANON_ID_KEY, TOKEN);
    mkAnon(ART);
    call("db.get", { collection: "c", id: "d1" }, "a");
    call("viewer.get", {}, "b");
    call("viewer.anonId", {}, "c");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(headerOf(0)).toBeNull();
    expect(resultOf("b")?.value).toBeNull();
    expect(resultOf("c")).toMatchObject({ ok: true, value: null });
  });

  it("regression: viewer.get stays null for an anonymous viewer of an opt-in artifact", async () => {
    vi.stubGlobal("localStorage", okStorage);
    store.set(ANON_ID_KEY, TOKEN);
    mkAnon(OPT_IN);
    send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
    call("viewer.get", {}, "g");
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resultOf("g")).toMatchObject({ ok: true, value: null });
    expect(
      post.mock.calls.find((c) => c[0].type === "welcome")?.[0].viewer,
    ).toBeNull();
  });

  it("viewer.anonId gives the frame only the short id, never the token", async () => {
    vi.stubGlobal("localStorage", okStorage);
    store.set(ANON_ID_KEY, TOKEN);
    fetchMock.mockImplementation(async () => json({ anonId: "aaaaaaaa" }));
    mkAnon(OPT_IN);
    send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
    call("viewer.anonId", {}, "v");
    await flush();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(R.anonId("art1"));
    expect(headerOf(0)).toBe(TOKEN);
    expect(resultOf("v")).toMatchObject({ ok: true, value: "aaaaaaaa" });
    expect(JSON.stringify(post.mock.calls)).not.toContain(TOKEN.slice(0, 22));
  });

  it("viewer.anonId is cached per token id and artifact, so a reload doesn't refetch it", async () => {
    vi.stubGlobal("localStorage", okStorage);
    store.set(ANON_ID_KEY, TOKEN);
    fetchMock.mockImplementation(async () => json({ anonId: "aaaaaaaa" }));
    mkAnon(OPT_IN);
    call("viewer.anonId", {}, "v1");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // A reload: a new bridge, same browser.
    mkAnon(OPT_IN);
    call("viewer.anonId", {}, "v2");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resultOf("v2")).toMatchObject({ ok: true, value: "aaaaaaaa" });
    // Another artifact, or another id in the token, asks the server.
    mkAnon({ ...OPT_IN, id: "art2" } as ArtifactSummary);
    call("viewer.anonId", {}, "v3");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    store.set(ANON_ID_KEY, TOKEN2);
    mkAnon(OPT_IN);
    call("viewer.anonId", {}, "v4");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(store.get(ANON_SHORT_KEY)).not.toContain(TOKEN.slice(22));
  });

  it("viewer.anonId needs the viewer capability", async () => {
    mkAnon({
      ...OPT_IN,
      capabilities: { db: true, viewer: false, storage: false },
    });
    call("viewer.anonId", {}, "v");
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resultOf("v")?.error.code).toBe("capability_denied");
  });
});

// Review item 38: the shell's bridge follows the artifact's live settings, so
// a change in Share applies to the open frame without a reload.
describe("setArtifact", () => {
  it("a capability turned off in Share is refused from the next call", async () => {
    const b = mk({
      ...ART,
      capabilities: { db: true, viewer: true, storage: true },
    });
    b.setArtifact({
      ...ART,
      capabilities: { db: true, viewer: true, storage: false },
    });
    call("storage.get", { key: "k" });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(post.mock.calls[0]?.[0].error.code).toBe("capability_denied");
  });

  it("a capability turned on is honoured without a new bridge", async () => {
    fetchMock.mockImplementation(async () =>
      json({ key: "k", value: 1, updatedAt: "n" }),
    );
    const b = mk();
    b.setArtifact({
      ...ART,
      capabilities: { db: true, viewer: true, storage: true },
    });
    call("storage.get", { key: "k" });
    await flush();
    expect(fetchMock).toHaveBeenCalled();
    expect(post.mock.calls[0]?.[0]).toMatchObject({ ok: true, value: 1 });
  });

  it("viewer identity follows capabilities.viewer", async () => {
    const b = mk();
    b.setArtifact({
      ...ART,
      capabilities: { db: true, viewer: false, storage: false },
    });
    call("viewer.get", {});
    await flush();
    expect(post.mock.calls[0]?.[0].error.code).toBe("capability_denied");
  });

  it("another artifact's summary is ignored", async () => {
    const b = mk();
    b.setArtifact({
      ...ART,
      id: "other",
      capabilities: { db: true, viewer: true, storage: true },
    });
    call("storage.get", { key: "k" });
    await flush();
    expect(post.mock.calls[0]?.[0].error.code).toBe("capability_denied");
  });
});

// The Manager's condition on item 38: only the shell's own server data reaches
// setArtifact. Nothing the frame posts can widen its capabilities.
describe("the frame can't change the bridge's artifact", () => {
  it.each([
    {
      oa: 1,
      type: "setArtifact",
      artifact: { capabilities: { storage: true } },
    },
    {
      oa: 1,
      type: "welcome",
      capabilities: { db: true, viewer: true, storage: true },
    },
    { oa: 1, type: "capabilities", capabilities: { storage: true } },
    {
      oa: 1,
      type: "hello",
      protocol: 1,
      kind: "html",
      capabilities: { storage: true },
    },
  ])("a frame message ($type) leaves storage refused", async (msg) => {
    mk();
    send(msg);
    post.mockClear();
    call("storage.get", { key: "k" });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(post.mock.calls[0]?.[0].error.code).toBe("capability_denied");
  });

  it("setArtifact isn't reachable through any message type the bridge handles", () => {
    // The bridge's API is the shell's; the frame only ever sends messages.
    const b = mk();
    expect(typeof b.setArtifact).toBe("function");
    expect(Object.keys(b).sort()).toEqual(
      [
        "applyInlineEditRemotePatch",
        "clearSelection",
        "commentOnSelection",
        "disableSlides",
        "dispose",
        "flushInlineEdit",
        "focusComment",
        "print",
        "requestThumbnail",
        "scrollTo",
        "scrollAskSlot",
        "setAskSlotSize",
        "setAgentRun",
        "setAgentStatus",
        "setArtifact",
        "setComments",
        "setCommentsMode",
        "setInlineEditMode",
        "setInlineEditRemoteFocus",
        "setShortcuts",
        "setTheme",
        "slide",
        "slideEdit",
      ].sort(),
    );
  });
});

it("accepts bounded slide reports only from the active sandboxed load", () => {
  const onSlideState = vi.fn();
  const onSlideEscape = vi.fn();
  const onCommentPositions = vi.fn();
  const bridge = createBridge({
    iframe,
    url: URL_,
    artifact: ART,
    version: 1,
    formatOf: () => "slides",
    slidesEnabled: () => true,
    viewer: VIEWER,
    theme: "light",
    onPdfText: vi.fn(),
    onThumb: vi.fn(),
    onSlideState,
    onSlideEscape,
    onCommentPositions,
  });
  live.push(bridge);
  const escapeSignal = { oa: 1, type: "slides.escape", protocol: 1 };
  send(escapeSignal, { source: window });
  send(escapeSignal, { origin: "https://content.test" });
  send({ ...escapeSignal, nonce: "stale" }, { raw: true });
  send({ ...escapeSignal, protocol: 2 });
  send({ ...escapeSignal, extra: true });
  expect(onSlideEscape).not.toHaveBeenCalled();
  send(escapeSignal);
  expect(onSlideEscape).toHaveBeenCalledOnce();
  const state = {
    oa: 1,
    type: "slides.state",
    protocol: 1,
    count: 4,
    index: 0,
    step: 0,
    steps: 0,
  };
  send(state, { source: window });
  send(state, { origin: "https://content.test" });
  send({ ...state, nonce: "stale" }, { raw: true });
  send({ ...state, protocol: 2 });
  send({ ...state, index: 4 });
  send({ ...state, step: 1 });
  send({ ...state, href: "https://example.test" });
  expect(onSlideState).not.toHaveBeenCalled();
  send(state);
  expect(onSlideState).toHaveBeenCalledExactlyOnceWith({
    count: 4,
    index: 0,
    step: 0,
    steps: 0,
  });
  bridge.slide("next");
  expect(post).toHaveBeenLastCalledWith(
    stamped(frame, { oa: 1, type: "slides.next", protocol: 1 }),
    "*",
  );
  send({ oa: 1, type: "comment.positions", positions: [] });
  expect(onCommentPositions).not.toHaveBeenCalled();
  bridge.setCommentsMode("select");
  expect(post).toHaveBeenLastCalledWith(
    { oa: 1, type: "comments.mode", mode: "off" },
    "*",
  );
  bridge.dispose();
  send(state);
  send(escapeSignal);
  expect(onSlideEscape).toHaveBeenCalledOnce();
  expect(onSlideState).toHaveBeenCalledTimes(1);
});

it("ignores slide state, escape, and commands when slidesEnabled returns false", () => {
  const onSlideState = vi.fn();
  const onSlideEscape = vi.fn();
  let slidesOn = false;
  const bridge = createBridge({
    iframe,
    url: URL_,
    artifact: { ...ART, format: "slides" },
    version: 1,
    formatOf: () => "slides",
    slidesEnabled: () => slidesOn,
    viewer: VIEWER,
    theme: "light",
    onPdfText: vi.fn(),
    onThumb: vi.fn(),
    onSlideState,
    onSlideEscape,
  });
  live.push(bridge);
  const state = {
    oa: 1,
    type: "slides.state",
    protocol: 1,
    count: 4,
    index: 1,
    step: 0,
    steps: 0,
  };
  const escapeSignal = { oa: 1, type: "slides.escape", protocol: 1 };

  send(state);
  send(escapeSignal);
  bridge.slide("next");
  bridge.disableSlides();
  expect(onSlideState).not.toHaveBeenCalled();
  expect(onSlideEscape).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();

  slidesOn = true;
  send(state);
  send(escapeSignal);
  bridge.slide("next");
  expect(onSlideState).toHaveBeenCalledExactlyOnceWith({
    count: 4,
    index: 1,
    step: 0,
    steps: 0,
  });
  expect(onSlideEscape).toHaveBeenCalledOnce();
  expect(post).toHaveBeenLastCalledWith(
    stamped(frame, { oa: 1, type: "slides.next", protocol: 1 }),
    "*",
  );

  // Mid-session true -> false: proactive disableSlides sends slides.disable once,
  // and subsequent slide commands/messages are dropped without posting.
  post.mockClear();
  onSlideState.mockClear();
  onSlideEscape.mockClear();
  slidesOn = false;
  bridge.disableSlides();
  expect(post).toHaveBeenCalledExactlyOnceWith(
    stamped(frame, { oa: 1, type: "slides.disable", protocol: 1 }),
    "*",
  );
  post.mockClear();
  bridge.disableSlides();
  bridge.slide("next");
  send(state);
  send(escapeSignal);
  expect(onSlideState).not.toHaveBeenCalled();
  expect(onSlideEscape).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();

  // Re-activating then flipping off without calling disableSlides directly:
  // a late slides.state is dropped AND triggers one slides.disable teardown.
  slidesOn = true;
  bridge.slide("state");
  post.mockClear();
  slidesOn = false;
  send(state);
  expect(onSlideState).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledExactlyOnceWith(
    stamped(frame, { oa: 1, type: "slides.disable", protocol: 1 }),
    "*",
  );
  post.mockClear();
  send(state);
  expect(post).not.toHaveBeenCalled();
  bridge.dispose();
});

it("relays a frame's Cmd/Ctrl+K as palette.open only from the active sandboxed load (#4513)", () => {
  const onPaletteOpen = vi.fn();
  const bridge = createBridge({
    iframe,
    url: URL_,
    artifact: ART,
    version: 1,
    viewer: VIEWER,
    theme: "light",
    onPdfText: vi.fn(),
    onThumb: vi.fn(),
    shortcutsEnabled: true,
    onPaletteOpen,
  });
  live.push(bridge);
  const open = { oa: 1, type: "palette.open", protocol: 1 };
  send(open, { source: window });
  send(open, { origin: "https://content.test" });
  send({ ...open, nonce: "stale" }, { raw: true });
  send({ ...open, protocol: 2 });
  send({ ...open, extra: true });
  expect(onPaletteOpen).not.toHaveBeenCalled();
  send(open);
  expect(onPaletteOpen).toHaveBeenCalledOnce();
});

it("accepts only opted-in navigation keys from the current sandboxed load", () => {
  const onNavigationChord = vi.fn();
  const bridge = createBridge({
    iframe,
    url: URL_,
    artifact: ART,
    version: 1,
    viewer: VIEWER,
    theme: "light",
    onPdfText: vi.fn(),
    onThumb: vi.fn(),
    onNavigationChord,
  });
  live.push(bridge);
  const chord = { oa: 1, type: "shortcuts.navigate", protocol: 1, key: "L" };
  send(chord);
  bridge.setShortcuts(true);
  send({ oa: 1, type: "hello", protocol: PROTOCOL_VERSION, kind: "html" });
  expect(post).toHaveBeenCalledWith(
    { oa: 1, type: "shortcuts.set", protocol: 1, enabled: true },
    "*",
  );
  send(chord, { source: window });
  send(chord, { origin: "https://content.test" });
  send({ ...chord, nonce: "stale" }, { raw: true });
  send({ ...chord, protocol: 2 });
  send({ ...chord, key: "X" });
  send({ ...chord, href: "/settings" });
  expect(onNavigationChord).not.toHaveBeenCalled();
  send(chord);
  bridge.setShortcuts(false);
  expect(post).toHaveBeenLastCalledWith(
    { oa: 1, type: "shortcuts.set", protocol: 1, enabled: false },
    "*",
  );
  send(chord);
  expect(onNavigationChord.mock.calls).toEqual([["L"]]);
});

describe("host-mediated agent actions (#5034)", () => {
  const agentArt = {
    ...ART,
    currentVersion: 1,
    access: "owner" as const,
    capabilities: { ...ART.capabilities, agent: true },
  };
  const time = new Date(0).toISOString();
  const run = {
    runId: "123456789ABCDEFG",
    state: "cancelled" as const,
    version: 1,
    createdAt: time,
    updatedAt: time,
  };
  const proposal = { label: "Go", prompt: "Update", data: { count: 1 } };
  const open = (
    options: Partial<Parameters<typeof createBridge>[0]> = {},
    protocol = 16,
  ) => {
    const b = createBridge({
      iframe,
      url: URL_,
      artifact: agentArt,
      version: 1,
      viewer: VIEWER,
      theme: "light",
      onPdfText: vi.fn(),
      onThumb: vi.fn(),
      agentActionsEnabled: () => true,
      ...options,
    });
    live.push(b);
    send({ oa: 1, type: "hello", protocol, kind: "html" });
    return b;
  };
  const result = (id: string) =>
    post.mock.calls.find((c) => c[0].id === id)?.[0];
  const unavailable = { available: false, state: "unavailable" };
  it("announces confirmed permission changes to the current frame and keeps its theme", () => {
    let active = false;
    const bridge = open({ agentActionsEnabled: () => active });
    bridge.setTheme("dark");
    post.mockClear();
    bridge.setArtifact(agentArt);
    expect(post).not.toHaveBeenCalled();
    active = true;
    bridge.setArtifact(agentArt);
    expect(post.mock.calls.map(([m]) => m.type)).toEqual([
      "shell.protocol",
      "welcome",
    ]);
    expect(post.mock.calls[1]?.[0]).toMatchObject({
      capabilities: { agent: true },
      theme: "dark",
    });
    post.mockClear();
    bridge.setArtifact(agentArt);
    expect(post).not.toHaveBeenCalled();
    active = false;
    bridge.setArtifact(agentArt);
    expect(post.mock.calls[0]?.[0].capabilities).not.toHaveProperty("agent");
    post.mockClear();
    bridge.setAgentRun(run);
    expect(post).not.toHaveBeenCalled();
  });
  it.each([
    { options: { agentActionsEnabled: () => false } },
    { options: { viewer: null } },
    { options: { artifact: { ...agentArt, access: "viewer" as const } } },
    { options: { version: 2 } },
    { options: { artifact: { ...agentArt, capabilities: ART.capabilities } } },
    { options: {}, protocol: 15 },
  ])(
    "withholds the capability and never opens a proposal when disabled %#",
    async ({ options, protocol }) => {
      const onAgentRequest = vi.fn();
      const bridge = open({ ...options, onAgentRequest }, protocol);
      const welcome = post.mock.calls.find((c) => c[0].type === "welcome")?.[0];
      expect(welcome.capabilities).not.toHaveProperty("agent");
      call("agent.status", {}, "status");
      call("agent.request", proposal, "request");
      call("agent.recent", {}, "recent");
      bridge.setAgentRun(run);
      await flush();
      expect(result("status").value).toEqual(unavailable);
      expect(result("recent").value).toEqual([]);
      expect(result("request").error.code).toBe("capability_denied");
      expect(onAgentRequest).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(post.mock.calls.some((c) => c[0].event === "agent.run")).toBe(
        false,
      );
    },
  );

  it("blocks action calls and events even for a cookie-bearing embedded owner", async () => {
    const onAgentRequest = vi.fn();
    const onAgentStatus = vi.fn();
    const onAgentCancel = vi.fn();
    setEmbedForTests(true);
    try {
      const bridge = open({ onAgentRequest, onAgentStatus, onAgentCancel });
      call("agent.status", {}, "status");
      call("agent.request", proposal, "request");
      call("agent.cancel", { runId: run.runId }, "cancel");
      bridge.setAgentStatus({ available: true, state: "ready" });
      bridge.setAgentRun(run);
      await flush();
      expect(result("status").value).toEqual(unavailable);
      expect(result("request").error.code).toBe("capability_denied");
      expect(result("cancel").error.code).toBe("capability_denied");
      expect(onAgentRequest).not.toHaveBeenCalled();
      expect(onAgentStatus).not.toHaveBeenCalled();
      expect(onAgentCancel).not.toHaveBeenCalled();
      expect(
        post.mock.calls.some((c) => c[0].event?.startsWith("agent.")),
      ).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      setEmbedForTests(false);
    }
  });

  it("cannot dispatch by forging Send, confirmation fields, events, a nonce or a valid proposal without a controller", async () => {
    vi.stubGlobal("document", { hidden: false });
    open();
    call(
      "agent.request",
      { ...proposal, typed: true, answer: { yes: true }, confirmed: true },
      "spoof",
    );
    call(
      "agent.request",
      { ...proposal, selectedAgent: { key: "agent:spoof", startedAt: time } },
      "redirect",
    );
    send({ oa: 1, type: "agent.send", ...proposal });
    call("agent.request", proposal, "no-ui");
    await flush();
    expect(result("spoof").error.code).toBe("bad_request");
    expect(result("redirect").error.code).toBe("bad_request");
    expect(result("no-ui").error.code).toBe("capability_denied");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hands only a sanitized proposal to the host, blocking hidden, concurrent and rapid requests", async () => {
    const tab = { hidden: true };
    vi.stubGlobal("document", tab);
    let resolve!: (value: typeof run) => void;
    const onAgentRequest = vi.fn(
      () =>
        new Promise<typeof run>((r) => {
          resolve = r;
        }),
    );
    const bridge = open({ onAgentRequest });
    call("agent.request", proposal, "hidden");
    await flush();
    expect(onAgentRequest).not.toHaveBeenCalled();
    tab.hidden = false;
    send(
      {
        oa: 1,
        type: "call",
        method: "agent.request",
        params: proposal,
        id: "wrong",
        nonce: "bad",
      },
      { raw: true },
    );
    call("agent.request", { ...proposal, prompt: "Up\u202edate" }, "one");
    call("agent.request", proposal, "two");
    await flush();
    expect(onAgentRequest).toHaveBeenCalledExactlyOnceWith(
      proposal,
      expect.any(AbortSignal),
    );
    expect(result("two").error.code).toBe("rate_limited");
    resolve(run);
    await flush();
    expect(result("one").value).toEqual(run);
    call("agent.request", proposal, "cooldown");
    await flush();
    expect(result("cooldown").error.code).toBe("rate_limited");
    expect(onAgentRequest).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    bridge.setAgentRun(run);
    expect(post).toHaveBeenLastCalledWith(
      { oa: 1, type: "event", event: "agent.run", run },
      "*",
    );
    bridge.setArtifact({ ...agentArt, capabilities: ART.capabilities });
    post.mockClear();
    bridge.setAgentRun(run);
    expect(post).not.toHaveBeenCalled();
  });

  it("sets up private MessageChannel swipe port on hello and rejects window swipe.wheel (#5227)", async () => {
    const portMessages: Array<{
      data: unknown;
      origin: string;
      transfer?: unknown[];
    }> = [];
    const origPost = contentWindow.postMessage;
    contentWindow.postMessage = vi.fn(
      (data: unknown, origin: string, transfer?: unknown[]) => {
        portMessages.push({ data, origin, transfer });
      },
    );
    const bridge = createBridge({
      iframe,
      url: URL_,
      artifact: ART,
      version: 1,
      viewer: VIEWER,
      theme: "light",
      onPdfText: vi.fn(),
      onThumb: vi.fn(),
    });
    live.push(bridge);
    const wheelEvents: Array<Record<string, unknown>> = [];
    const keyEvents: Array<Record<string, unknown>> = [];
    const onWheel = (e: Event) =>
      wheelEvents.push((e as CustomEvent).detail as Record<string, unknown>);
    const onKey = (e: Event) =>
      keyEvents.push((e as CustomEvent).detail as Record<string, unknown>);
    window.addEventListener("oa-desktop-frame-wheel", onWheel);
    window.addEventListener("oa-desktop-frame-key", onKey);
    const prevDesktop = window.oaDesktop;
    try {
      // Non-Desktop browser does not create a swipe port or forward swipe.key.
      delete (window as { oaDesktop?: unknown }).oaDesktop;
      send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
      send({ oa: 1, type: "swipe.key", protocol: 1, direction: "back" });
      expect(
        portMessages.some(
          (m) => (m.data as { t?: string } | null)?.t === "swipe.port",
        ),
      ).toBe(false);
      expect(keyEvents).toHaveLength(0);

      // Desktop creates a private MessageChannel on hello and transfers port2.
      (window as { oaDesktop?: unknown }).oaDesktop = { isDesktop: true };
      send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
      const portMsgs = portMessages.filter(
        (m) => (m.data as { t?: string } | null)?.t === "swipe.port",
      );
      expect(portMsgs).toHaveLength(1);
      const portMsg = portMsgs[0];
      expect(portMsg?.transfer).toHaveLength(1);
      const port2 = portMsg?.transfer?.[0] as MessagePort;
      expect(port2).toBeInstanceOf(MessagePort);

      // A duplicate hello from an untrusted artifact script MUST NOT mint or
      // transfer a second swipe.port.
      send({ oa: 1, type: "hello", protocol: 1, kind: "html" });
      expect(
        portMessages.filter(
          (m) => (m.data as { t?: string } | null)?.t === "swipe.port",
        ),
      ).toHaveLength(1);

      // Window-level swipe.wheel is ALWAYS ignored (must arrive on private port1).
      send({
        oa: 1,
        type: "swipe.wheel",
        protocol: 1,
        deltaX: -120,
        deltaY: 0,
        cancelable: true,
      });
      expect(wheelEvents).toHaveLength(0);

      // Valid swipe.key forwards in Desktop; bad origin/direction rejected.
      send({ oa: 1, type: "swipe.key", protocol: 1, direction: "forward" });
      send(
        { oa: 1, type: "swipe.key", protocol: 1, direction: "back" },
        { origin: "https://evil.test" },
      );
      send({ oa: 1, type: "swipe.key", protocol: 1, direction: "up" });
      expect(keyEvents).toEqual([{ direction: "forward" }]);

      // Deliver a valid wheel sample over the private MessageChannel port2 -> port1.
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          try {
            expect(wheelEvents).toHaveLength(1);
            expect(wheelEvents[0]).toMatchObject({
              deltaX: -2000,
              deltaY: 12,
              cancelable: true,
            });
            expect(typeof wheelEvents[0]?.timeStamp).toBe("number");
            resolve();
          } catch (err) {
            reject(err);
          } finally {
            const closeSpy = vi.spyOn(MessagePort.prototype, "close");
            bridge.dispose();
            expect(closeSpy).toHaveBeenCalledTimes(1);
            closeSpy.mockRestore();
            port2.close();
          }
        };
        window.addEventListener("oa-desktop-frame-wheel", done, { once: true });
        // Invalid payloads on port are ignored.
        port2.postMessage({
          oa: 1,
          type: "swipe.wheel",
          deltaX: Number.NaN,
          deltaY: 0,
          cancelable: true,
        });
        port2.postMessage({
          oa: 1,
          type: "swipe.wheel",
          deltaX: -100,
          deltaY: 0,
          cancelable: true,
          extra: 1,
        });
        port2.postMessage({
          oa: 1,
          type: "swipe.wheel",
          deltaX: -5000,
          deltaY: 12,
          cancelable: true,
        });
      });
    } finally {
      contentWindow.postMessage = origPost;
      window.removeEventListener("oa-desktop-frame-wheel", onWheel);
      window.removeEventListener("oa-desktop-frame-key", onKey);
      (window as { oaDesktop?: unknown }).oaDesktop = prevDesktop;
    }
  });
});

it("passes slide object messages only for a live deck that said it is ready, and edits only when allowed (#5257)", () => {
  const onSlideEdit = vi.fn();
  let allowed = false;
  const bridge = createBridge({
    iframe,
    url: URL_,
    artifact: ART,
    formatOf: () => "slides",
    version: 1,
    viewer: VIEWER,
    theme: "light",
    onPdfText: vi.fn(),
    onThumb: vi.fn(),
    slidesEnabled: () => true,
    onSlideEdit,
    slideEditEnabled: () => allowed,
  });
  live.push(bridge);
  const thumb = {
    oa: 1,
    type: "slideEdit.thumb",
    requestId: "t",
    dataUrl: null,
  };
  const change = {
    oa: 1,
    type: "slideEdit.change",
    requestId: "c",
    slideIndex: 0,
    target: null,
    decls: [],
  };
  // An older runtime never says it is ready: nothing is asked of it.
  send(thumb);
  expect(onSlideEdit).not.toHaveBeenCalled();
  expect(
    bridge.slideEdit({ type: "slideEdit.thumb", requestId: "t", index: 0 }),
  ).toBe(false);

  send({ oa: 1, type: "slideEdit.ready" }, { source: window });
  expect(onSlideEdit).not.toHaveBeenCalled();
  send({ oa: 1, type: "slideEdit.ready" });
  send(thumb);
  send(change);
  expect(onSlideEdit.mock.calls.map(([m]) => m.type)).toEqual([
    "slideEdit.ready",
    "slideEdit.thumb",
  ]);
  post.mockClear();
  expect(
    bridge.slideEdit({ type: "slideEdit.thumb", requestId: "t", index: 0 }),
  ).toBe(true);
  expect(bridge.slideEdit({ type: "slideEdit.mode", active: true })).toBe(
    false,
  );
  expect(bridge.slideEdit({ type: "slideEdit.remove", requestId: "r" })).toBe(
    false,
  );
  expect(post).toHaveBeenCalledTimes(1);

  allowed = true;
  send(change);
  expect(onSlideEdit).toHaveBeenCalledTimes(3);
  expect(bridge.slideEdit({ type: "slideEdit.remove", requestId: "r" })).toBe(
    true,
  );
  bridge.dispose();
  expect(bridge.slideEdit({ type: "slideEdit.cancel" })).toBe(false);
});

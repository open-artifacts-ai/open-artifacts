import { afterEach, expect, it, vi } from "vitest";
import { frameLoad, loadArtifactFrame } from "../src/viewer/frame";
import {
  connectSlidesPresenterChannel,
  postSlideFrameCommand,
  type SlidesPresenterSignal,
} from "../src/viewer/slides";
import { asFrame, FakeFrame } from "./fake-frame";

class Channel {
  static all: Channel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  constructor(readonly name: string) {
    Channel.all.push(this);
  }
  postMessage(data: unknown) {
    for (const peer of Channel.all) {
      if (!peer.closed && peer !== this && peer.name === this.name)
        peer.onmessage?.({ data } as MessageEvent);
    }
  }
  close() {
    this.closed = true;
  }
}

afterEach(() => {
  Channel.all = [];
  vi.unstubAllGlobals();
});

it("keeps presenter messages inside one artifact, version and random session", () => {
  vi.stubGlobal("BroadcastChannel", Channel);
  const token = "a".repeat(22);
  const received: SlidesPresenterSignal[] = [];
  const audience = connectSlidesPresenterChannel(
    "deckA",
    2,
    token,
    "audience",
    (message) => received.push(message),
  );
  const presenter = connectSlidesPresenterChannel(
    "deckA",
    2,
    token,
    "presenter",
    () => {},
  );
  const otherVersion = connectSlidesPresenterChannel(
    "deckA",
    3,
    token,
    "presenter",
    () => {},
  );
  const otherToken = connectSlidesPresenterChannel(
    "deckA",
    2,
    "b".repeat(22),
    "presenter",
    () => {},
  );
  presenter.send({
    type: "command",
    command: "goto",
    target: { index: 2, step: 0 },
  });
  otherVersion.send({ type: "command", command: "next" });
  otherToken.send({ type: "command", command: "last" });
  expect(received).toEqual([
    { type: "command", command: "goto", target: { index: 2, step: 0 } },
  ]);
  // Even an in-channel message from the wrong role or with malformed state is ignored.
  Channel.all[0]?.onmessage?.({
    data: {
      id: "deckA",
      version: 2,
      from: "audience",
      signal: { type: "blank", color: "white" },
    },
  } as MessageEvent);
  Channel.all[0]?.onmessage?.({
    data: {
      id: "deckA",
      version: 2,
      from: "presenter",
      signal: { type: "command", command: "goto", target: { index: -1 } },
    },
  } as MessageEvent);
  expect(received).toHaveLength(1);
  // Explicit bye signals and peerId pass validation; malformed peerId or extra keys are rejected;
  // sending after close is a safe no-op.
  const peerId = "peer_12345678";
  presenter.send({ type: "ready", version: 2, contentRev: 0, peerId });
  presenter.send({ type: "blank", color: "black", peerId });
  presenter.send({ type: "bye", peerId });
  Channel.all[0]?.onmessage?.({
    data: {
      id: "deckA",
      version: 2,
      from: "presenter",
      signal: { type: "bye", extra: true },
    },
  } as MessageEvent);
  Channel.all[0]?.onmessage?.({
    data: {
      id: "deckA",
      version: 2,
      from: "presenter",
      signal: { type: "bye", peerId: "short" },
    },
  } as MessageEvent);
  Channel.all[0]?.onmessage?.({
    data: {
      id: "deckA",
      version: 2,
      from: "presenter",
      signal: { type: "command", command: "next", peerId: "bad space!" },
    },
  } as MessageEvent);
  expect(received).toEqual([
    { type: "command", command: "goto", target: { index: 2, step: 0 } },
    { type: "ready", version: 2, contentRev: 0, peerId },
    { type: "blank", color: "black", peerId },
    { type: "bye", peerId },
  ]);
  presenter.close();
  expect(() => presenter.send({ type: "bye", peerId })).not.toThrow();
  expect(received).toHaveLength(4);
  audience.close();
  otherVersion.close();
  otherToken.close();
});

it("sends only nonce-bound, bounded slide commands to intentional frame loads", () => {
  const post = vi.fn();
  const frame = asFrame(new FakeFrame({ postMessage: post }));
  expect(postSlideFrameCommand(frame, "next")).toBe(false);
  loadArtifactFrame(frame, "https://content.example/deck/index.html");
  const nonce = frameLoad(frame)?.nonce;
  expect(postSlideFrameCommand(frame, "goto", { index: 4, step: 1 })).toBe(
    true,
  );
  expect(post).toHaveBeenCalledWith(
    { oa: 1, type: "slides.goto", protocol: 1, nonce, index: 4, step: 1 },
    "*",
  );
  post.mockClear();
  expect(postSlideFrameCommand(frame, "goto", { index: 250 })).toBe(false);
  expect(postSlideFrameCommand(frame, "goto", { index: -1 })).toBe(false);
  expect(post).not.toHaveBeenCalled();
});

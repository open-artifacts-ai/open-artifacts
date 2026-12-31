import {
  DEFAULT_RUNTIME_FLAGS,
  R,
  SLIDES_MANIFEST_PATH,
  type SlidesManifest,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { frameLoad } from "../src/viewer/frame";
import { PresenterConsole } from "../src/viewer/PresenterConsole";
import {
  connectSlidesPresenterChannel,
  type SlidesPresenterSignal,
} from "../src/viewer/slides";
import { events, installHarness, mount, server } from "./harness";

installHarness();

const DECK_ID = fixtures.artifacts[0]?.id ?? "deck-6156";

const MANIFEST: SlidesManifest = {
  schemaVersion: 1,
  assets: [],
  slides: [
    { id: "s1", title: "Cover", text: "Intro", alt: [] },
    { id: "s2", title: "Opportunity", text: "Body", alt: [] },
  ],
};

class FakeChannel {
  static all: FakeChannel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  constructor(readonly name: string) {
    FakeChannel.all.push(this);
  }
  postMessage(data: unknown) {
    if (this.closed) throw new Error("Channel is closed");
    for (const peer of FakeChannel.all) {
      if (!peer.closed && peer !== this && peer.name === this.name)
        peer.onmessage?.({ data } as MessageEvent);
    }
  }
  close() {
    this.closed = true;
  }
}

function pageTransitionEvent(
  type: "pagehide" | "pageshow",
  persisted: boolean,
) {
  const event = new Event(type);
  Object.defineProperty(event, "persisted", { value: persisted });
  return event;
}

function setupDeckApi(opts?: { holdManifest?: () => Promise<void> }) {
  const defaultVersion = events.currentVersion;
  events.currentVersion = (id) => (id === DECK_ID ? 1 : defaultVersion?.(id));
  const artifact = {
    ...fixtures.artifacts[0],
    id: DECK_ID,
    title: "Sync Deck",
    format: "slides" as const,
    currentVersion: 1,
    access: "owner" as const,
    comments: true,
    can: {
      edit: true,
      delete: true,
      share: true,
      setVisibility: true,
      transfer: true,
      move: true,
      comment: true,
      dataWrite: true,
    },
  };
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "slides.enabled": true,
          "slides.live_present": true,
        },
      }),
    ),
    http.get(`*${R.artifact(DECK_ID)}`, () => HttpResponse.json(artifact)),
    http.get(`*${R.versions(DECK_ID)}`, () =>
      HttpResponse.json([
        {
          version: 1,
          entry: "index.html",
          format: "slides",
          language: null,
          message: null,
          createdAt: "2026-12-31T00:00:00.000Z",
          createdBy: fixtures.me.user,
          agent: null,
          contentHash: null,
          textIndexed: true,
          files: [
            {
              path: "index.html",
              size: 128,
              contentType: "text/html; charset=utf-8",
            },
            {
              path: SLIDES_MANIFEST_PATH,
              size: JSON.stringify(MANIFEST).length,
              contentType: "application/json; charset=utf-8",
            },
          ],
        },
      ]),
    ),
    http.get(`*${R.contentUrl(DECK_ID)}`, () =>
      HttpResponse.json({
        url: `https://content.example/p/${DECK_ID}/v1/__view`,
        expiresAt: null,
        version: 1,
      }),
    ),
    http.get(
      `*${R.versionFile(DECK_ID, 1, SLIDES_MANIFEST_PATH)}`,
      async () => {
        if (opts?.holdManifest) await opts.holdManifest();
        return HttpResponse.json(MANIFEST);
      },
    ),
    http.get(`*${R.presenterNotes(DECK_ID, 1)}`, () =>
      HttpResponse.json({ notes: { s1: "Note 1", s2: "Note 2" } }),
    ),
  );
}

afterEach(() => {
  cleanup();
  FakeChannel.all = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("#6156 slides presenter blank-screen sync and close cleanup", () => {
  it("routes LiveConsole commands before slides.json loads and only emits bye on confirmed close", async () => {
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    let releaseManifest!: () => void;
    const manifestGate = new Promise<void>((resolve) => {
      releaseManifest = resolve;
    });
    setupDeckApi({ holdManifest: () => manifestGate });

    const token = "e".repeat(24);
    const received: SlidesPresenterSignal[] = [];
    const audience = connectSlidesPresenterChannel(
      DECK_ID,
      1,
      token,
      "audience",
      (sig) => {
        received.push(sig);
        if (sig.type === "ready") {
          audience.send({
            type: "state",
            state: { index: 1, count: 2, step: 0, steps: 0 },
            blank: null,
            version: 1,
            contentRev: 0,
          });
        }
      },
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={qc}>
        <PresenterConsole id={DECK_ID} version={1} session={token} />
      </QueryClientProvider>,
    );

    const scoped = within(view.container);
    await waitFor(() =>
      expect(
        scoped.getByRole("main", { name: "Presenter view" }),
      ).toBeVisible(),
    );
    await waitFor(() => expect(scoped.getByText(/Slide 2 \/ 2/)).toBeVisible());

    const readySig = received.find((sig) => sig.type === "ready");
    expect(readySig?.type === "ready" && readySig.peerId).toBeTruthy();
    const peerId = readySig?.type === "ready" ? readySig.peerId : undefined;

    // slides.json is still held pending; pressing "b" and ArrowRight must still
    // dispatch over BroadcastChannel stamped with this presenter's peerId.
    received.length = 0;
    fireEvent.keyDown(window, { key: "b" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(received).toContainEqual({ type: "blank", color: "black", peerId });
    expect(received).toContainEqual({
      type: "command",
      command: "next",
      peerId,
    });

    // Cancellable beforeunload and bfcache-persisted pagehide must NOT emit bye.
    received.length = 0;
    fireEvent(window, new Event("beforeunload", { cancelable: true }));
    fireEvent(window, pageTransitionEvent("pagehide", true));
    expect(received.filter((sig) => sig.type === "bye")).toEqual([]);

    // Persisted pageshow re-announces ready with the same peerId.
    fireEvent(window, pageTransitionEvent("pageshow", true));
    expect(received).toContainEqual({
      type: "ready",
      version: 1,
      contentRev: 0,
      peerId,
    });

    // Non-persisted pagehide confirms close and emits bye with the same peerId.
    received.length = 0;
    fireEvent(window, pageTransitionEvent("pagehide", false));
    expect(received).toContainEqual({ type: "bye", peerId });

    releaseManifest();
    view.unmount();
    audience.close();
  });

  it("tracks live presenters per peerId and preserves blanking until the last presenter departs", async () => {
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    setupDeckApi();
    let openedUrl = "";
    const openSpy = vi.spyOn(window, "open").mockImplementation((url) => {
      openedUrl = String(url ?? "");
      return { focus: vi.fn(), opener: window } as unknown as Window;
    });

    mount(`/a/${DECK_ID}`);
    const { iframe, nonce } = await waitFor(() => {
      const frame =
        document.querySelector<HTMLIFrameElement>("iframe.oa-vframe");
      const load = frame && frameLoad(frame);
      if (!frame?.contentWindow || !load) throw Error("Waiting for deck frame");
      return { iframe: frame, nonce: load.nonce };
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            oa: 1,
            type: "slides.state",
            protocol: 1,
            nonce,
            index: 0,
            count: 2,
            step: 0,
            steps: 0,
          },
        }),
      );
    });

    fireEvent.click(await screen.findByRole("button", { name: "Present" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Presenter view" }),
    );
    expect(openedUrl).toContain("#session=");
    const token = new URLSearchParams(new URL(openedUrl).hash.slice(1)).get(
      "session",
    );
    expect(token).toBeTruthy();

    const viewer = document.querySelector(".oa-viewer") as HTMLElement;
    const presenter = connectSlidesPresenterChannel(
      DECK_ID,
      1,
      token as string,
      "presenter",
      () => {},
    );

    const peerA = "peer_aaaaaaaaaa";
    const peerB = "peer_bbbbbbbbbb";
    const peerC = "peer_cccccccccc";

    vi.useFakeTimers();
    act(() => {
      presenter.send({ type: "ready", peerId: peerA });
      presenter.send({ type: "ready", peerId: peerB });
      presenter.send({ type: "blank", color: "black", peerId: peerA });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();

    // Duplicate presenter B leaving must NOT disconnect or clear A's blank screen.
    act(() => {
      presenter.send({ type: "bye", peerId: peerB });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();

    // A stale bye from an already-departed peer must also be ignored.
    act(() => {
      presenter.send({ type: "bye", peerId: peerB });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();

    // Another duplicate peer C timing out while A keeps heartbeating leaves blanking intact.
    act(() => {
      presenter.send({ type: "ready", peerId: peerC });
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
      presenter.send({ type: "ready", peerId: peerA });
      vi.advanceTimersByTime(1_500);
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();

    // Last live presenter A departing clears connected state and blank overlay immediately.
    act(() => {
      presenter.send({ type: "bye", peerId: peerA });
    });
    expect(viewer).not.toHaveAttribute("data-presenter-connected");
    expect(document.querySelector(".oa-slide-blank")).toBeNull();

    // Re-arming liveness via "blank" after silence expiry still cleans up after 3s without bye.
    act(() => {
      presenter.send({ type: "blank", color: "black", peerId: peerA });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(3_100);
    });
    expect(viewer).not.toHaveAttribute("data-presenter-connected");
    expect(document.querySelector(".oa-slide-blank")).toBeNull();

    presenter.close();
    openSpy.mockRestore();
  });
});

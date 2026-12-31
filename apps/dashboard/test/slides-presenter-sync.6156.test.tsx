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
  type SlideBlank,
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

/** Strict signal validator matching the pre-#6156 (`main`) audience receiver. */
function isLegacyValidSignal(signal: unknown): boolean {
  if (!signal || typeof signal !== "object") return false;
  const s = signal as Record<string, unknown>;
  switch (s.type) {
    case "ready":
      return !Object.keys(s).some(
        (k) => k !== "type" && k !== "version" && k !== "contentRev",
      );
    case "command":
      return (
        Object.keys(s).length === (s.command === "goto" ? 3 : 2) &&
        ["next", "previous", "first", "last", "goto"].includes(
          String(s.command),
        )
      );
    case "blank":
      return (
        Object.keys(s).length === 2 &&
        (s.color === null || s.color === "black" || s.color === "white")
      );
    default:
      return false;
  }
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
    const received: Array<{ signal: SlidesPresenterSignal; peerId?: string }> =
      [];
    const audience = connectSlidesPresenterChannel(
      DECK_ID,
      1,
      token,
      "audience",
      (sig, peerId) => {
        received.push({ signal: sig, peerId });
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

    const readyEntry = received.find((entry) => entry.signal.type === "ready");
    expect(readyEntry?.peerId).toBeTruthy();
    const peerId = readyEntry?.peerId;

    // slides.json is still held pending; pressing "b" and ArrowRight must still
    // dispatch over BroadcastChannel with peerId on the outer envelope.
    received.length = 0;
    fireEvent.keyDown(window, { key: "b" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(received).toContainEqual({
      signal: { type: "blank", color: "black" },
      peerId,
    });
    expect(received).toContainEqual({
      signal: { type: "command", command: "next" },
      peerId,
    });

    // Cancellable beforeunload and bfcache-persisted pagehide must NOT emit bye.
    received.length = 0;
    fireEvent(window, new Event("beforeunload", { cancelable: true }));
    fireEvent(window, pageTransitionEvent("pagehide", true));
    expect(received.filter((entry) => entry.signal.type === "bye")).toEqual([]);

    // Persisted pageshow re-announces ready with the same outer peerId.
    fireEvent(window, pageTransitionEvent("pageshow", true));
    expect(received).toContainEqual({
      signal: { type: "ready", version: 1, contentRev: 0 },
      peerId,
    });

    // Non-persisted pagehide confirms close and emits bye with the same outer peerId.
    received.length = 0;
    fireEvent(window, pageTransitionEvent("pagehide", false));
    expect(received).toContainEqual({ signal: { type: "bye" }, peerId });

    releaseManifest();
    view.unmount();
    audience.close();
  });

  it("stays compatible with an older audience tab across a release (mixed-version reopened presenter)", async () => {
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    setupDeckApi();

    const token = "f".repeat(24);
    let legacyBlank: SlideBlank = null;
    const legacyAccepted: SlidesPresenterSignal[] = [];
    const legacyChannel = new FakeChannel(`oa-slides:${DECK_ID}:1:${token}`);
    const sendLegacyState = () => {
      legacyChannel.postMessage({
        id: DECK_ID,
        version: 1,
        from: "audience",
        signal: {
          type: "state",
          state: { index: 1, count: 2, step: 0, steps: 0 },
          blank: legacyBlank,
          version: 1,
          contentRev: 0,
        },
      });
    };
    legacyChannel.onmessage = (event) => {
      const packet = event.data as Record<string, unknown> | null;
      if (
        !packet ||
        packet.id !== DECK_ID ||
        packet.version !== 1 ||
        packet.from !== "presenter" ||
        !isLegacyValidSignal(packet.signal)
      )
        return;
      const sig = packet.signal as SlidesPresenterSignal;
      legacyAccepted.push(sig);
      if (sig.type === "ready") {
        sendLegacyState();
      } else if (sig.type === "blank") {
        legacyBlank = sig.color;
        sendLegacyState();
      }
    };

    const mountPresenter = () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      return render(
        <QueryClientProvider client={qc}>
          <PresenterConsole id={DECK_ID} version={1} session={token} />
        </QueryClientProvider>,
      );
    };

    // First presenter connects to the older audience tab, blanks, then closes.
    const first = mountPresenter();
    await waitFor(() =>
      expect(within(first.container).getByText(/Slide 2 \/ 2/)).toBeVisible(),
    );
    fireEvent.keyDown(window, { key: "b" });
    await waitFor(() => expect(legacyBlank).toBe("black"));
    await waitFor(() =>
      expect(
        within(first.container).getByText("Screen blanked (B)"),
      ).toBeVisible(),
    );
    first.unmount();

    // Older audience clears blank on its silence timeout, then user reopens Presenter.
    legacyBlank = null;
    legacyAccepted.length = 0;

    const reopened = mountPresenter();
    await waitFor(() =>
      expect(
        within(reopened.container).getByText(/Slide 2 \/ 2/),
      ).toBeVisible(),
    );
    expect(legacyAccepted).toContainEqual({
      type: "ready",
      version: 1,
      contentRev: 0,
    });

    // Reopened R3 presenter blanks and unblanks the older audience tab cleanly.
    fireEvent.keyDown(window, { key: "b" });
    await waitFor(() => expect(legacyBlank).toBe("black"));
    await waitFor(() =>
      expect(
        within(reopened.container).getByText("Screen blanked (B)"),
      ).toBeVisible(),
    );
    fireEvent.keyDown(window, { key: "b" });
    await waitFor(() => expect(legacyBlank).toBeNull());
    await waitFor(() =>
      expect(
        within(reopened.container).queryByText("Screen blanked (B)"),
      ).toBeNull(),
    );
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(legacyAccepted).toContainEqual({ type: "command", command: "next" });

    reopened.unmount();
    legacyChannel.close();
  });

  it("tracks live presenters per outer peerId and preserves blanking until the last presenter departs", async () => {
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
    const presenterA = connectSlidesPresenterChannel(
      DECK_ID,
      1,
      token as string,
      "presenter",
      () => {},
      "peer_aaaaaaaaaa",
    );
    const presenterB = connectSlidesPresenterChannel(
      DECK_ID,
      1,
      token as string,
      "presenter",
      () => {},
      "peer_bbbbbbbbbb",
    );
    const presenterC = connectSlidesPresenterChannel(
      DECK_ID,
      1,
      token as string,
      "presenter",
      () => {},
      "peer_cccccccccc",
    );

    vi.useFakeTimers();
    act(() => {
      presenterA.send({ type: "ready" });
      presenterB.send({ type: "ready" });
      presenterA.send({ type: "blank", color: "black" });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();

    // Duplicate presenter B leaving must NOT disconnect or clear A's blank screen.
    act(() => {
      presenterB.send({ type: "bye" });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();

    // A stale bye from an already-departed peer must also be ignored.
    act(() => {
      presenterB.send({ type: "bye" });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();

    // Another duplicate peer C timing out while A keeps heartbeating leaves blanking intact.
    act(() => {
      presenterC.send({ type: "ready" });
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
      presenterA.send({ type: "ready" });
      vi.advanceTimersByTime(1_500);
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();

    // Last live presenter A departing clears connected state and blank overlay immediately.
    act(() => {
      presenterA.send({ type: "bye" });
    });
    expect(viewer).not.toHaveAttribute("data-presenter-connected");
    expect(document.querySelector(".oa-slide-blank")).toBeNull();

    // Re-arming liveness via "blank" after silence expiry still cleans up after 3s without bye.
    act(() => {
      presenterA.send({ type: "blank", color: "black" });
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

    // An omitted-peerId legacy presenter and a literal "__default__" peerId
    // must occupy distinct Map keys and never clear each other's blank state.
    const legacyPresenter = connectSlidesPresenterChannel(
      DECK_ID,
      1,
      token as string,
      "presenter",
      () => {},
    );
    const literalDefaultPresenter = connectSlidesPresenterChannel(
      DECK_ID,
      1,
      token as string,
      "presenter",
      () => {},
      "__default__",
    );

    // Direction 1: legacy (undefined peerId) blanks; "__default__" bye must not clear it.
    act(() => {
      legacyPresenter.send({ type: "ready" });
      legacyPresenter.send({ type: "blank", color: "black" });
      literalDefaultPresenter.send({ type: "bye" });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();
    act(() => {
      legacyPresenter.send({ type: "bye" });
    });
    expect(viewer).not.toHaveAttribute("data-presenter-connected");
    expect(document.querySelector(".oa-slide-blank")).toBeNull();

    // Direction 2: literal "__default__" blanks; omitted-peerId bye must not clear it.
    act(() => {
      literalDefaultPresenter.send({ type: "ready" });
      literalDefaultPresenter.send({ type: "blank", color: "black" });
      legacyPresenter.send({ type: "bye" });
    });
    expect(viewer).toHaveAttribute("data-presenter-connected");
    expect(
      document.querySelector('.oa-slide-blank[data-color="black"]'),
    ).not.toBeNull();
    act(() => {
      literalDefaultPresenter.send({ type: "bye" });
    });
    expect(viewer).not.toHaveAttribute("data-presenter-connected");
    expect(document.querySelector(".oa-slide-blank")).toBeNull();

    legacyPresenter.close();
    literalDefaultPresenter.close();
    presenterA.close();
    presenterB.close();
    presenterC.close();
    openSpy.mockRestore();
  });
});

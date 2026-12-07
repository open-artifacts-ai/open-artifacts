import { type ChatMessage, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ChatMessages,
  chatScrollerOf,
} from "../src/viewer/comments/chat/ChatMessages";
import { arts, installHarness, mount, server } from "./harness";

installHarness();
const [artifact] = arts;
if (!artifact) throw new Error("Missing page fixture");

const meId = fixtures.me.user.id;

function makeMessage(
  index: number,
  kind: "user" | "agent" = index % 2 === 0 ? "user" : "agent",
): ChatMessage {
  return {
    id: `m-${index}`,
    author:
      kind === "user"
        ? { kind: "user", id: meId, name: "Leo" }
        : { kind: "agent", id: "coach-1", name: "Coach" },
    text: `Message number ${index}`,
    createdAt: `2026-12-03T12:${String(index % 60).padStart(2, "0")}:00Z`,
    inReplyTo: null,
    done: false,
    suggestedByPage: false,
  };
}

function makeMetrics(
  el: HTMLElement,
  initial: { scrollHeight: number; clientHeight: number },
) {
  let sh = initial.scrollHeight;
  let ch = initial.clientHeight;
  el.style.overflowY = "auto";
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => sh,
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => ch,
  });
  return {
    setScrollHeight(next: number) {
      sh = next;
    },
    setClientHeight(next: number) {
      ch = next;
    },
  };
}

describe("ChatMessages auto-scroll (#3902)", () => {
  it("opens scrolled to the latest message immediately without calling scrollIntoView", () => {
    const scrollIntoView = vi.fn();
    const prev = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    onTestFinished(() => {
      Element.prototype.scrollIntoView = prev;
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    makeMetrics(host, { scrollHeight: 2000, clientHeight: 500 });

    const messages = Array.from({ length: 31 }, (_, i) => makeMessage(i + 1));
    render(
      <ChatMessages
        artifactId={artifact.id}
        messages={messages}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
      { container: host },
    );

    expect(host.scrollTop).toBe(2000);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("auto-scrolls on incoming reply when pinned at bottom or within 64px, and does not yank when scrolled up", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const metrics = makeMetrics(host, {
      scrollHeight: 2000,
      clientHeight: 500,
    });

    const initial = Array.from({ length: 20 }, (_, i) => makeMessage(i + 1));
    const { rerender } = render(
      <ChatMessages
        artifactId={artifact.id}
        messages={initial}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
      { container: host },
    );
    expect(host.scrollTop).toBe(2000);

    // Pinned at bottom -> incoming reply keeps latest in view.
    const withReply1 = [...initial, makeMessage(21, "agent")];
    metrics.setScrollHeight(2100);
    rerender(
      <ChatMessages
        artifactId={artifact.id}
        messages={withReply1}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
    );
    expect(host.scrollTop).toBe(2100);

    // Scrolled up slightly (48px from bottom: 2100 - 500 - 1552 = 48 <= 64) -> still auto-scrolls.
    host.scrollTop = 1552;
    fireEvent.scroll(host);
    const withReply2 = [...withReply1, makeMessage(22, "agent")];
    metrics.setScrollHeight(2200);
    rerender(
      <ChatMessages
        artifactId={artifact.id}
        messages={withReply2}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
    );
    expect(host.scrollTop).toBe(2200);

    // User scrolls up to read earlier history (1500px from bottom) -> do NOT yank scroll!
    host.scrollTop = 200;
    fireEvent.scroll(host);
    const withReply3 = [...withReply2, makeMessage(23, "agent")];
    metrics.setScrollHeight(2300);
    rerender(
      <ChatMessages
        artifactId={artifact.id}
        messages={withReply3}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
    );
    expect(host.scrollTop).toBe(200);

    // User scrolls back down near bottom -> stick-to-bottom re-engages.
    host.scrollTop = 1780; // 2300 - 500 - 1780 = 20 <= 64
    fireEvent.scroll(host);
    const withReply4 = [...withReply3, makeMessage(24, "agent")];
    metrics.setScrollHeight(2400);
    rerender(
      <ChatMessages
        artifactId={artifact.id}
        messages={withReply4}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
    );
    expect(host.scrollTop).toBe(2400);
  });

  it("re-engages stick-to-bottom on sendSeq even if user was scrolled up", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const metrics = makeMetrics(host, {
      scrollHeight: 2000,
      clientHeight: 500,
    });

    const initial = Array.from({ length: 20 }, (_, i) => makeMessage(i + 1));
    const { rerender } = render(
      <ChatMessages
        artifactId={artifact.id}
        messages={initial}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
        sendSeq={0}
      />,
      { container: host },
    );
    expect(host.scrollTop).toBe(2000);

    // Scroll up to read old messages.
    host.scrollTop = 120;
    fireEvent.scroll(host);

    // User sends a message: sendSeq increments before refetch finishes, then the new message arrives.
    rerender(
      <ChatMessages
        artifactId={artifact.id}
        messages={initial}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
        sendSeq={1}
      />,
    );
    expect(host.scrollTop).toBe(2000);

    const withSent = [...initial, makeMessage(21, "user")];
    metrics.setScrollHeight(2120);
    rerender(
      <ChatMessages
        artifactId={artifact.id}
        messages={withSent}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
        sendSeq={1}
      />,
    );
    expect(host.scrollTop).toBe(2120);
  });

  it("handles empty chat and switching artifacts cleanly", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const metrics = makeMetrics(host, { scrollHeight: 0, clientHeight: 500 });

    const { rerender } = render(
      <ChatMessages
        artifactId="art-a"
        messages={[]}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
      { container: host },
    );
    expect(host.scrollTop).toBe(0);

    // First message arrives on empty chat -> scrolls to bottom.
    metrics.setScrollHeight(1200);
    rerender(
      <ChatMessages
        artifactId="art-a"
        messages={[makeMessage(1, "user")]}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
    );
    expect(host.scrollTop).toBe(1200);

    // Scroll up on art-a, then switch to art-b -> art-b opens at its bottom.
    host.scrollTop = 50;
    fireEvent.scroll(host);
    metrics.setScrollHeight(1800);
    rerender(
      <ChatMessages
        artifactId="art-b"
        messages={Array.from({ length: 15 }, (_, i) => makeMessage(i + 1))}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
    );
    expect(host.scrollTop).toBe(1800);
  });

  it("jumps to bottom once a deferred scroller becomes scrollable (Radix ScrollArea)", () => {
    let scheduled: FrameRequestCallback | null = null;
    const raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        scheduled = cb;
        return 1;
      });
    const caf = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});
    onTestFinished(() => {
      raf.mockRestore();
      caf.mockRestore();
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    // Initially overflow-hidden until Radix measures.
    host.style.overflowY = "hidden";
    Object.defineProperty(host, "scrollHeight", {
      configurable: true,
      get: () => 1600,
    });
    Object.defineProperty(host, "clientHeight", {
      configurable: true,
      get: () => 400,
    });

    render(
      <ChatMessages
        artifactId={artifact.id}
        messages={Array.from({ length: 15 }, (_, i) => makeMessage(i + 1))}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
      { container: host },
    );
    expect(host.scrollTop).toBe(0);
    expect(scheduled).not.toBeNull();

    // Radix finishes measuring and enables scrolling.
    host.style.overflowY = "scroll";
    (scheduled as unknown as FrameRequestCallback)(16);
    expect(host.scrollTop).toBe(1600);
  });

  it("stays pinned when height grows (e.g. async img decode) between jumpToBottom and the scroll event", () => {
    let roCallback: ResizeObserverCallback | null = null;
    const prevRO = globalThis.ResizeObserver;
    class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver;
    onTestFinished(() => {
      globalThis.ResizeObserver = prevRO;
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());

    let sh = 2000;
    const ch = 500;
    let st = 0;
    host.style.overflowY = "auto";
    Object.defineProperty(host, "scrollHeight", {
      configurable: true,
      get: () => sh,
    });
    Object.defineProperty(host, "clientHeight", {
      configurable: true,
      get: () => ch,
    });
    Object.defineProperty(host, "scrollTop", {
      configurable: true,
      get: () => st,
      set: (v: number) => {
        // Mirror browser clamping to [0, scrollHeight - clientHeight].
        st = Math.max(0, Math.min(v, Math.max(0, sh - ch)));
      },
    });

    const messages = Array.from({ length: 20 }, (_, i) => makeMessage(i + 1));
    render(
      <ChatMessages
        artifactId={artifact.id}
        messages={messages}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
      { container: host },
    );
    expect(host.scrollTop).toBe(1500);

    // An <img> decodes and grows scrollHeight by 200px BEFORE the programmatic scroll event fires.
    sh = 2200;
    fireEvent.scroll(host);

    // ResizeObserver fires for the height growth: must still be pinned and catch up to the new bottom.
    expect(roCallback).not.toBeNull();
    (roCallback as unknown as ResizeObserverCallback)([], {} as ResizeObserver);
    expect(host.scrollTop).toBe(1700);
  });

  it("does not yank a user who scrolls up after deferred scroller mount when rAF or an incoming message arrives", () => {
    let scheduled: FrameRequestCallback | null = null;
    const raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        scheduled = cb;
        return 1;
      });
    const caf = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});
    onTestFinished(() => {
      raf.mockRestore();
      caf.mockRestore();
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    let sh = 1600;
    host.style.overflowY = "hidden";
    Object.defineProperty(host, "scrollHeight", {
      configurable: true,
      get: () => sh,
    });
    Object.defineProperty(host, "clientHeight", {
      configurable: true,
      get: () => 400,
    });

    const initial = Array.from({ length: 15 }, (_, i) => makeMessage(i + 1));
    const { rerender } = render(
      <ChatMessages
        artifactId={artifact.id}
        messages={initial}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
      { container: host },
    );
    expect(scheduled).not.toBeNull();

    // Deferred scroller becomes scrollable and user scrolls up before rAF fires.
    host.style.overflowY = "scroll";
    host.scrollTop = 120;
    fireEvent.scroll(host);

    // Late rAF look frame must not reset pinnedRef and yank the user down.
    (scheduled as unknown as FrameRequestCallback)(16);
    expect(host.scrollTop).toBe(120);

    // Subsequent incoming message must also not yank the scrolled-up user.
    sh = 1720;
    rerender(
      <ChatMessages
        artifactId={artifact.id}
        messages={[...initial, makeMessage(16, "agent")]}
        viewerId={meId}
        ownerId={meId}
        ownerName="Leo"
      />,
    );
    expect(host.scrollTop).toBe(120);
  });

  it("ignores 1px subpixel rounding on .chat-log when selecting the scroller", () => {
    const ancestor = document.createElement("div");
    const log = document.createElement("div");
    ancestor.appendChild(log);
    document.body.appendChild(ancestor);
    onTestFinished(() => ancestor.remove());

    makeMetrics(ancestor, { scrollHeight: 1200, clientHeight: 400 });
    const logMetrics = makeMetrics(log, {
      scrollHeight: 401,
      clientHeight: 400,
    });

    expect(chatScrollerOf(log)).toBe(ancestor);

    logMetrics.setScrollHeight(402);
    expect(chatScrollerOf(log)).toBe(log);
  });
});

function mockViewport(mode: "desktop" | "phone") {
  const spy = vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches:
          mode === "desktop"
            ? q === "(min-width: 960px)"
            : q === "(max-width: 600px)" || q === "(max-width: 599.98px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
  onTestFinished(() => spy.mockRestore());
}

describe("ChatPanel end-to-end scroll behavior (#3902)", () => {
  it("opens a long thread at the bottom on desktop (1280px) and scrolls to a sent message even after scrolling up", async () => {
    mockViewport("desktop");
    let messages = Array.from({ length: 31 }, (_, i) => makeMessage(i + 1));
    let scrollerScrollHeight = 2200;

    server.use(
      http.get(`*${R.artifact(artifact.id)}`, () =>
        HttpResponse.json({
          ...artifact,
          comments: false,
          chat: true,
          access: "owner",
          can: {
            edit: true,
            share: true,
            setVisibility: true,
            delete: true,
            transfer: true,
            move: true,
            dataWrite: true,
            chat: true,
          },
        }),
      ),
      http.get(`*${R.chat(artifact.id)}`, () =>
        HttpResponse.json({
          agent: "Coach",
          answering: true,
          unread: null,
          messages,
        }),
      ),
      http.post(`*${R.chat(artifact.id)}`, async ({ request }) => {
        const body = (await request.json()) as { text: string };
        const sent: ChatMessage = {
          id: "m-32",
          author: { kind: "user", id: meId, name: "Leo" },
          text: body.text,
          createdAt: "2026-12-03T13:00:00Z",
          inReplyTo: null,
          done: false,
          suggestedByPage: false,
        };
        messages = [...messages, sent];
        scrollerScrollHeight = 2350;
        return HttpResponse.json(sent, { status: 201 });
      }),
    );

    mount(`/a/${artifact.id}`);
    fireEvent.click(await screen.findByRole("button", { name: "Chat" }));

    const aside = await screen.findByRole("complementary", {
      name: "Comments",
    });
    aside.style.overflowY = "auto";
    Object.defineProperty(aside, "scrollHeight", {
      configurable: true,
      get: () => scrollerScrollHeight,
    });
    Object.defineProperty(aside, "clientHeight", {
      configurable: true,
      get: () => 600,
    });

    const log = await screen.findByRole("log", { name: "Messages" });
    await within(log).findByText("Message number 31");
    // Opens scrolled to the latest message.
    await waitFor(() => expect(aside.scrollTop).toBe(2200));

    // User scrolls up to read message 1.
    aside.scrollTop = 100;
    fireEvent.scroll(aside);
    expect(aside.scrollTop).toBe(100);

    // User sends a new message from the sticky composer.
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "Follow-up question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await within(log).findByText("Follow-up question");
    // Sending scrolls the newest message into view (re-engaging stick-to-bottom).
    await waitFor(() => expect(aside.scrollTop).toBe(2350));
  });

  it("opens a long thread at the bottom in the mobile sheet (390px)", async () => {
    mockViewport("phone");
    const messages = Array.from({ length: 31 }, (_, i) => makeMessage(i + 1));

    server.use(
      http.get(`*${R.artifact(artifact.id)}`, () =>
        HttpResponse.json({
          ...artifact,
          comments: false,
          chat: true,
          access: "owner",
        }),
      ),
      http.get(`*${R.chat(artifact.id)}`, () =>
        HttpResponse.json({
          agent: "Coach",
          answering: true,
          unread: null,
          messages,
        }),
      ),
    );

    mount(`/a/${artifact.id}`);
    fireEvent.click(await screen.findByRole("button", { name: "Chat" }));

    const dialog = await screen.findByRole("dialog", { name: "Comments" });
    const scroller = dialog.querySelector<HTMLElement>(".overflow-y-auto");
    if (!scroller) throw new Error("Missing phone sheet scroller");
    scroller.style.overflowY = "auto";
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => 1900,
    });
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: () => 420,
    });

    const log = await within(dialog).findByRole("log", { name: "Messages" });
    await within(log).findByText("Message number 31");
    await waitFor(() => expect(scroller.scrollTop).toBe(1900));
  });
});

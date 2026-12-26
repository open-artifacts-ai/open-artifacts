import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { libraryThreadQk } from "../src/api/libraryThread";
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

afterEach(() => {
  vi.useRealTimers();
});

const nowIso = () => new Date().toISOString();

const makeMe = (opts: { hosted?: boolean; thread?: boolean }) => ({
  ...fixtures.me,
  canConnect: true,
  user: {
    ...fixtures.me.user,
    role: "owner" as const,
  },
  instance: {
    ...fixtures.me.instance,
    hosted: opts.hosted ?? false,
    ...(opts.hosted
      ? { billing: { tier: "solo" as const, status: "active" as const } }
      : {}),
  },
  flags: {
    ...fixtures.me.flags,
    [HOSTED_AI_FLAG]: true,
    [LIBRARY_THREAD_FLAG]: opts.thread ?? true,
  },
});

const emptyThread = (): LibraryThread => ({
  status: "idle",
  entries: [],
  hasEarlier: false,
  summarized: false,
  draft: null,
  steps: [],
  pending: [],
  unread: false,
  empty: true,
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const libraryDest: LibraryDestination = {
  label: "Library",
  readOnly: false,
};

function renderPanel(opts: {
  hosted?: boolean;
  threadFlag?: boolean;
  open?: boolean;
  sendTimeoutMs?: number;
  stallTimeoutMs?: number;
}) {
  lastClient.setQueryData(
    qk.me,
    makeMe({ hosted: opts.hosted ?? false, thread: opts.threadFlag ?? true }),
  );
  const onOpenChange = vi.fn();
  const result = render(
    <LibraryAssistant
      destination={libraryDest}
      docs
      slides
      open={opts.open ?? true}
      onOpenChange={onOpenChange}
      hidden={false}
      onCreated={vi.fn()}
      sendTimeoutMs={opts.sendTimeoutMs}
      stallTimeoutMs={opts.stallTimeoutMs}
    />,
    { wrapper },
  );
  return { ...result, onOpenChange };
}

describe("LibraryThreadAssistant pending/working indicator & stuck/timeout escape hatch (#6025)", () => {
  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "immediately renders optimistic bubble, working indicator, and Stop before POST resolves, survives background refetches, and transitions cleanly to reply (%s)",
    async (_label, hosted) => {
      const sendGate = deferred();
      let current: LibraryThread = emptyThread();
      let threadReads = 0;

      server.use(
        http.get("*/api/v1/assistant/thread", () => {
          threadReads += 1;
          return HttpResponse.json(current);
        }),
        http.post("*/api/v1/assistant/thread/messages", async () => {
          await sendGate.promise;
          return HttpResponse.json(
            { id: "entrySent6025001", status: "delivered" },
            { status: 202 },
          );
        }),
      );

      renderPanel({ hosted, threadFlag: true });
      const panel = within(screen.getByRole("dialog"));
      const input = (await panel.findByLabelText(
        "Message @Assistant",
      )) as HTMLTextAreaElement;
      await panel.findByText("What changed recently?");

      // Click Send while POST /messages is still pending.
      fireEvent.change(input, { target: { value: "Summarize launch status" } });
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

      // Immediately visible BEFORE fetch resolves: user bubble, working spinner + text, Stop button.
      expect(panel.getByText("Summarize launch status")).toBeTruthy();
      const status = panel.getByRole("status");
      expect(status.textContent).toContain("Working on it…");
      expect(status.querySelector(".oa-lib-spin")).toBeTruthy();
      expect(panel.getByRole("button", { name: "Stop" })).toBeTruthy();
      expect(input.value).toBe("");

      // Concurrent background refetch returning stale emptyThread MUST NOT clobber the indicator!
      const readsBefore = threadReads;
      await lastClient.invalidateQueries({ queryKey: libraryThreadQk });
      await waitFor(() => expect(threadReads).toBeGreaterThan(readsBefore));
      expect(panel.getByText("Summarize launch status")).toBeTruthy();
      expect(panel.getByRole("status").textContent).toContain("Working on it…");
      expect(panel.getByRole("button", { name: "Stop" })).toBeTruthy();

      // POST /messages resolves with 202, while GET /thread STILL returns stale emptyThread:
      // optimistic bubble + Delivered + working indicator MUST stay visible (no blank gap!).
      sendGate.resolve();
      await panel.findByText("Delivered");
      expect(panel.getByText("Summarize launch status")).toBeTruthy();
      expect(panel.getByRole("status").textContent).toContain("Working on it…");
      expect(panel.getByRole("button", { name: "Stop" })).toBeTruthy();

      // Server catches up with entry in "delivered" state -> STILL shows working indicator + single bubble.
      current = {
        status: "delivered",
        entries: [
          {
            id: "entrySent6025001",
            seq: 1,
            role: "user",
            body: "Summarize launch status",
            status: "delivered",
            createdAt: nowIso(),
          },
        ],
        hasEarlier: false,
        summarized: false,
        draft: null,
        steps: [],
        pending: [],
        unread: false,
        empty: false,
      };
      await lastClient.invalidateQueries({ queryKey: libraryThreadQk });
      await waitFor(() =>
        expect(document.querySelectorAll(".oa-lib-bubble")).toHaveLength(1),
      );
      expect(panel.getByText("Delivered")).toBeTruthy();
      expect(panel.getByRole("status").textContent).toContain("Working on it…");
      expect(panel.getByRole("button", { name: "Stop" })).toBeTruthy();

      // Transitions into "working" with live steps -> no duplicate bubbles.
      current = {
        ...current,
        status: "working",
        entries: [
          {
            ...current.entries[0],
            status: "working",
          },
        ],
        steps: ["Searched “launch status”"],
      };
      await lastClient.invalidateQueries({ queryKey: libraryThreadQk });
      expect(await panel.findByText("Searching “launch status”")).toBeTruthy();
      expect(document.querySelectorAll(".oa-lib-bubble")).toHaveLength(1);

      // Transitions into "answered" -> working indicator and Stop clear cleanly.
      current = {
        ...current,
        status: "answered",
        steps: [],
        entries: [
          {
            ...current.entries[0],
            status: "answered",
          },
          {
            id: "entryRep60250001",
            seq: 2,
            role: "assistant",
            replyTo: 1,
            body: "Everything is green for Monday.",
            saveable: true,
            createdAt: nowIso(),
          },
        ],
      };
      await lastClient.invalidateQueries({ queryKey: libraryThreadQk });
      expect(
        await panel.findByText("Everything is green for Monday."),
      ).toBeTruthy();
      expect(panel.queryByRole("status")).toBeNull();
      expect(panel.queryByRole("button", { name: "Stop" })).toBeNull();
    },
  );

  it("Stop aborts an in-flight POST /messages cleanly via AbortController and lets the user retry or send another message", async () => {
    let aborted = false;
    let sendCalls = 0;
    let stopCalls = 0;
    const hungGate = deferred();
    let current: LibraryThread = emptyThread();

    server.use(
      http.get("*/api/v1/assistant/thread", () => HttpResponse.json(current)),
      http.post("*/api/v1/assistant/thread/stop", () => {
        stopCalls += 1;
        return HttpResponse.json({ stopped: true });
      }),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        sendCalls += 1;
        if (sendCalls === 1) {
          request.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              hungGate.resolve();
            },
            { once: true },
          );
          await hungGate.promise;
          return new HttpResponse(null, { status: 499 });
        }
        current = {
          status: "answered",
          entries: [
            {
              id: "entryRetry602501",
              seq: 1,
              role: "user",
              body: "Check Q4 notes",
              status: "answered",
              createdAt: nowIso(),
            },
            {
              id: "entryRetry602502",
              seq: 2,
              role: "assistant",
              replyTo: 1,
              body: "Q4 notes are ready.",
              createdAt: nowIso(),
            },
          ],
          hasEarlier: false,
          summarized: false,
          draft: null,
          steps: [],
          pending: [],
          unread: false,
          empty: false,
        };
        return HttpResponse.json(
          { id: "entryRetry602501", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    const input = (await panel.findByLabelText(
      "Message @Assistant",
    )) as HTMLTextAreaElement;
    await panel.findByText("What changed recently?");

    fireEvent.change(input, { target: { value: "Check Q4 notes" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

    // Working indicator & Stop are live immediately; wait for MSW to receive the request.
    expect(panel.getByRole("status").textContent).toContain("Working on it…");
    const stopBtn = panel.getByRole("button", { name: "Stop" });
    await waitFor(() => expect(sendCalls).toBe(1));

    // Click Stop -> aborts the hung fetch via AbortController, no POST /stop needed.
    fireEvent.click(stopBtn);
    await waitFor(() => expect(aborted).toBe(true));
    expect(stopCalls).toBe(0);
    expect(panel.getByText("Stopped. Nothing was saved.")).toBeTruthy();
    expect(panel.queryByRole("status")).toBeNull();
    expect(panel.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(input.disabled).toBe(false);

    // Clicking "Try again" resends cleanly and resolves to the answer.
    fireEvent.click(panel.getByRole("button", { name: "Try again" }));
    expect(await panel.findByText("Q4 notes are ready.")).toBeTruthy();
    expect(sendCalls).toBe(2);
  });

  it("times out a hung POST /messages deterministically with fake timers, aborts it, and succeeds on Retry", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    let firstAborted = false;
    let sendCalls = 0;
    const hungGate = deferred();
    let current: LibraryThread = emptyThread();

    server.use(
      http.get("*/api/v1/assistant/thread", () => HttpResponse.json(current)),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        sendCalls += 1;
        if (sendCalls === 1) {
          request.signal.addEventListener(
            "abort",
            () => {
              firstAborted = true;
              hungGate.resolve();
            },
            { once: true },
          );
          await hungGate.promise;
          return new HttpResponse(null, { status: 499 });
        }
        current = {
          status: "answered",
          entries: [
            {
              id: "entryAfterTo6025",
              seq: 1,
              role: "user",
              body: "Find launch checklist",
              status: "answered",
              createdAt: nowIso(),
            },
            {
              id: "entryRepTo602501",
              seq: 2,
              role: "assistant",
              replyTo: 1,
              body: "Found the launch checklist.",
              createdAt: nowIso(),
            },
          ],
          hasEarlier: false,
          summarized: false,
          draft: null,
          steps: [],
          pending: [],
          unread: false,
          empty: false,
        };
        return HttpResponse.json(
          { id: "entryAfterTo6025", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true, sendTimeoutMs: 5_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const input = panel.getByLabelText(
      "Message @Assistant",
    ) as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: "Find launch checklist" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

    expect(panel.getByRole("status").textContent).toContain("Working on it…");
    expect(panel.queryByRole("alert")).toBeNull();

    // Advance just short of timeout: still working.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_900);
    });
    expect(firstAborted).toBe(false);
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    // Cross timeout threshold -> aborts hung request and shows clear stuck/error state with Retry.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(firstAborted).toBe(true);
    const alert = panel.getByRole("alert");
    expect(alert.textContent).toContain("Taking too long to send");
    expect(panel.queryByRole("status")).toBeNull();
    const retryBtn = panel.getByRole("button", { name: "Retry" });
    expect(retryBtn).toBeTruthy();

    // Clicking Retry succeeds cleanly.
    fireEvent.click(retryBtn);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getByText("Found the launch checklist.")).toBeTruthy();
    expect(panel.queryByRole("alert")).toBeNull();
    expect(sendCalls).toBe(2);
  });

  it("times out a stalled server turn with zero progress, resets timer on step progress, cancels on server, scrolls Retry into view, and succeeds on Retry", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    let stopCalls = 0;
    let sendCalls = 0;
    let current: LibraryThread = {
      status: "delivered",
      entries: [
        {
          id: "entryStuck602501",
          seq: 1,
          role: "user",
          body: "Review roadmap",
          status: "delivered",
          createdAt: nowIso(),
        },
      ],
      hasEarlier: false,
      summarized: false,
      draft: null,
      steps: [],
      pending: [],
      unread: false,
      empty: false,
    };

    server.use(
      http.get("*/api/v1/assistant/thread", () => HttpResponse.json(current)),
      http.post("*/api/v1/assistant/thread/stop", () => {
        stopCalls += 1;
        current = {
          ...current,
          status: "stopped",
          steps: [],
          entries: current.entries.map((e) =>
            e.status === "delivered" || e.status === "working"
              ? { ...e, status: "stopped" }
              : e,
          ),
        };
        return HttpResponse.json({ stopped: true });
      }),
      http.post("*/api/v1/assistant/thread/messages", () => {
        sendCalls += 1;
        current = {
          status: "answered",
          entries: [
            ...current.entries,
            {
              id: "entryRetryStuck2",
              seq: 2,
              role: "user",
              body: "Review roadmap",
              status: "answered",
              createdAt: nowIso(),
            },
            {
              id: "entryRetryAns003",
              seq: 3,
              role: "assistant",
              replyTo: 2,
              body: "Roadmap reviewed.",
              createdAt: nowIso(),
            },
          ],
          hasEarlier: false,
          summarized: false,
          draft: null,
          steps: [],
          pending: [],
          unread: false,
          empty: false,
        };
        return HttpResponse.json(
          { id: "entryRetryStuck2", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    const scrolledRows: HTMLElement[] = [];
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (
      this: HTMLElement,
      arg?: boolean | ScrollIntoViewOptions,
    ) {
      if (
        this.classList.contains("oa-lib-result") &&
        typeof arg === "object" &&
        arg?.block === "nearest"
      ) {
        scrolledRows.push(this);
      }
    };

    try {
      renderPanel({ threadFlag: true, stallTimeoutMs: 10_000 });
      const panel = within(screen.getByRole("dialog"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Server delivered turn immediately shows working indicator.
      expect(panel.getByText("Delivered")).toBeTruthy();
      expect(panel.getByRole("status").textContent).toContain("Working on it…");

      // Advance 8s, then server makes progress (delivered -> working with a step) -> timer MUST reset!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(panel.queryByRole("alert")).toBeNull();

      current = {
        ...current,
        status: "working",
        entries: [{ ...current.entries[0], status: "working" }],
        steps: ["Searched “roadmap”"],
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_100);
      });
      expect(panel.getByText("Searching “roadmap”")).toBeTruthy();

      // Advance another 8s (17.1s total, only 8s since step update) -> still NOT stalled!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(panel.queryByRole("alert")).toBeNull();
      expect(stopCalls).toBe(0);

      // Advance past stallTimeoutMs with zero further progress -> transitions to stuck/error state + Retry!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      const alert = panel.getByRole("alert");
      expect(alert.textContent).toContain(
        "This is taking longer than expected",
      );
      expect(stopCalls).toBe(1);
      expect(scrolledRows).toContain(alert);
      expect(panel.queryByRole("status")).toBeNull();
      expect(panel.queryByText("Stopped. Nothing was saved.")).toBeNull();

      // Clicking Retry sends a fresh turn and displays the reply.
      fireEvent.click(panel.getByRole("button", { name: "Retry" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(panel.getByText("Roadmap reviewed.")).toBeTruthy();
      expect(panel.queryByRole("alert")).toBeNull();
      expect(sendCalls).toBe(1);
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("keeps polling when POST /messages succeeds but GET /thread stays stale, then surfaces stuck Retry on stall timeout", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    let threadReads = 0;
    let stopCalls = 0;
    let sendCalls = 0;
    let syncNow = false;
    let current: LibraryThread = emptyThread();

    server.use(
      http.get("*/api/v1/assistant/thread", () => {
        threadReads += 1;
        return HttpResponse.json(current);
      }),
      http.post("*/api/v1/assistant/thread/stop", () => {
        stopCalls += 1;
        return HttpResponse.json({ stopped: true });
      }),
      http.post("*/api/v1/assistant/thread/messages", () => {
        sendCalls += 1;
        if (syncNow) {
          current = {
            status: "answered",
            entries: [
              {
                id: "entrySynced60252",
                seq: 1,
                role: "user",
                body: "Check D1 lag",
                status: "answered",
                createdAt: nowIso(),
              },
              {
                id: "entrySyncedAns02",
                seq: 2,
                role: "assistant",
                replyTo: 1,
                body: "All caught up.",
                createdAt: nowIso(),
              },
            ],
            hasEarlier: false,
            summarized: false,
            draft: null,
            steps: [],
            pending: [],
            unread: false,
            empty: false,
          };
          return HttpResponse.json(
            { id: "entrySynced60252", status: "delivered" },
            { status: 202 },
          );
        }
        // Server accepts message, but GET /thread remains stale (still emptyThread).
        return HttpResponse.json(
          { id: "entryLag60250001", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true, stallTimeoutMs: 4_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const input = panel.getByLabelText("Message @Assistant");
    fireEvent.change(input, { target: { value: "Check D1 lag" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // POST returned 202, GET returned stale emptyThread -> bubble + Delivered + working stay visible AND polling continues!
    const readsAfterSend = threadReads;
    expect(panel.getByText("Check D1 lag")).toBeTruthy();
    expect(panel.getByText("Delivered")).toBeTruthy();
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    expect(threadReads).toBeGreaterThan(readsAfterSend);
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    // Cross stallTimeoutMs with GET still stale -> transitions cleanly to Retry alert.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    const alert = panel.getByRole("alert");
    expect(alert.textContent).toContain("This is taking longer than expected");
    expect(stopCalls).toBe(1);

    // Retry succeeds cleanly.
    syncNow = true;
    fireEvent.click(panel.getByRole("button", { name: "Retry" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getByText("All caught up.")).toBeTruthy();
    expect(sendCalls).toBe(2);
  });

  it("shows working spinner on the closed pill while an optimistic send is in flight", async () => {
    const sendGate = deferred();
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(emptyThread()),
      ),
      http.post("*/api/v1/assistant/thread/messages", async () => {
        await sendGate.promise;
        return HttpResponse.json(
          { id: "entryPill6025001", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    const { rerender } = renderPanel({ threadFlag: true, open: true });
    const panel = within(screen.getByRole("dialog"));
    const input = await panel.findByLabelText("Message @Assistant");
    fireEvent.change(input, { target: { value: "Check open items" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

    // Close the panel while POST /messages is still in flight -> pill immediately shows working spinner.
    rerender(
      <LibraryAssistant
        destination={libraryDest}
        docs
        slides
        open={false}
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
    );
    const pill = screen.getByRole("button", {
      name: "Open Assistant, working",
    });
    expect(pill.querySelector(".oa-lib-spin")).toBeTruthy();
    sendGate.resolve();
  });
});

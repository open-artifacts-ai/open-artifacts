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
import {
  libraryThreadQk,
  libraryThreadScopeQk,
} from "../src/api/libraryThread";
import {
  clearAllLibraryThreadCaches,
  libraryThreadCacheScope,
} from "../src/api/libraryThreadCache";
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

    // Click Stop -> aborts the hung fetch via AbortController and calls best-effort POST /stop to reconcile.
    fireEvent.click(stopBtn);
    await waitFor(() => expect(aborted).toBe(true));
    await waitFor(() => expect(stopCalls).toBe(1));
    expect(panel.getByText("Stopped. Nothing was saved.")).toBeTruthy();
    expect(panel.queryByRole("status")).toBeNull();
    expect(panel.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(input.disabled).toBe(false);

    // Clicking "Try again" once reconciliation settles resends cleanly and resolves to the answer.
    const tryAgain = panel.getByRole("button", {
      name: "Try again",
    }) as HTMLButtonElement;
    await waitFor(() => expect(tryAgain.disabled).toBe(false));
    fireEvent.click(tryAgain);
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
      http.post("*/api/v1/assistant/thread/stop", () =>
        HttpResponse.json({ stopped: false }),
      ),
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

  it("keeps unsynced outgoing send and forceBusy polling alive if an intermediate stale GET returns empty after prior history", async () => {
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
    let current: LibraryThread = {
      status: "answered",
      entries: [
        {
          id: "entryOld10000001",
          seq: 1,
          role: "user",
          body: "Old question",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryOld20000002",
          seq: 2,
          role: "assistant",
          replyTo: 1,
          body: "Old answer",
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
      http.get("*/api/v1/assistant/thread", () => {
        threadReads += 1;
        return HttpResponse.json(current);
      }),
      http.post("*/api/v1/assistant/thread/messages", () => {
        // Stale intermediate GET right after 202 returns empty before the new entry appears.
        current = emptyThread();
        return HttpResponse.json(
          { id: "entryNew30000003", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true, stallTimeoutMs: 30_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getByText("Old answer")).toBeTruthy();

    const input = panel.getByLabelText("Message @Assistant");
    fireEvent.change(input, { target: { value: "Follow-up question" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Even after the stale empty GET settled, unsynced outgoing send stays visible and polling continues!
    expect(panel.getByText("Follow-up question")).toBeTruthy();
    expect(panel.getByRole("status").textContent).toContain("Working on it…");
    const readsAfterEmpty = threadReads;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    expect(threadReads).toBeGreaterThan(readsAfterEmpty);
    expect(panel.getByText("Follow-up question")).toBeTruthy();
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    // Once the server catches up with the real entry + answer, everything reconciles cleanly.
    current = {
      status: "answered",
      entries: [
        {
          id: "entryNew30000003",
          seq: 3,
          role: "user",
          body: "Follow-up question",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryAns40000004",
          seq: 4,
          role: "assistant",
          replyTo: 3,
          body: "Follow-up answer",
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(panel.getByText("Follow-up answer")).toBeTruthy();
    expect(document.querySelectorAll(".oa-lib-bubble")).toHaveLength(1);
    expect(panel.queryByRole("status")).toBeNull();
  });

  it("suppresses duplicate bubbles when GET beats POST 202 and clears forceBusy polling once answered", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    const postGate = deferred();
    let threadReads = 0;
    let current: LibraryThread = {
      status: "answered",
      entries: [
        {
          id: "entryBase1000001",
          seq: 1,
          role: "user",
          body: "Initial",
          status: "answered",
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
      http.get("*/api/v1/assistant/thread", () => {
        threadReads += 1;
        return HttpResponse.json(current);
      }),
      http.post("*/api/v1/assistant/thread/messages", async () => {
        await postGate.promise;
        return HttpResponse.json(
          { id: "entryFast2000002", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const input = panel.getByLabelText("Message @Assistant");
    fireEvent.change(input, { target: { value: "Fast committed prompt" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    expect(document.querySelectorAll(".oa-lib-bubble")).toHaveLength(2);

    // Server already committed & answered the entry BEFORE POST 202 returns!
    current = {
      status: "answered",
      entries: [
        ...current.entries,
        {
          id: "entryFast2000002",
          seq: 2,
          role: "user",
          body: "Fast committed prompt",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryFastAns0003",
          seq: 3,
          role: "assistant",
          replyTo: 2,
          body: "Fast reply",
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
    await act(async () => {
      await lastClient.invalidateQueries({ queryKey: libraryThreadQk });
      await vi.advanceTimersByTimeAsync(0);
    });

    // Must render ZERO duplicate bubbles even while POST 202 is still pending!
    expect(panel.getByText("Fast reply")).toBeTruthy();
    expect(panel.getAllByText("Fast committed prompt")).toHaveLength(1);

    // Now POST 202 resolves late -> outgoing prunes immediately and forceBusy polling stops!
    postGate.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const readsAfterSettle = threadReads;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(threadReads).toBe(readsAfterSettle);
    expect(panel.getAllByText("Fast committed prompt")).toHaveLength(1);
  });

  it("reconciles Stop and send timeout against a server-accepted in-flight POST without leaving a running turn or duplicate stub", async () => {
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
    let current: LibraryThread = emptyThread();

    server.use(
      http.get("*/api/v1/assistant/thread", () => HttpResponse.json(current)),
      http.post("*/api/v1/assistant/thread/stop", () => {
        stopCalls += 1;
        current = {
          ...current,
          status: "stopped",
          steps: [],
          entries: current.entries.map((e) =>
            e.status === "working" || e.status === "delivered"
              ? { ...e, status: "stopped" }
              : e,
          ),
        };
        return HttpResponse.json({ stopped: true });
      }),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        sendCalls += 1;
        const body = (await request.json()) as { prompt: string };
        // Server accepts & starts the turn even though the HTTP response hangs until client aborts!
        const seq = current.entries.length + 1;
        current = {
          ...current,
          empty: false,
          status: "working",
          entries: [
            ...current.entries,
            {
              id: `entryAcc6025000${seq}`,
              seq,
              role: "user",
              body: body.prompt,
              status: "working",
              createdAt: nowIso(),
            },
          ],
        };
        const gate = deferred();
        request.signal.addEventListener("abort", () => gate.resolve(), {
          once: true,
        });
        await gate.promise;
        return new HttpResponse(null, { status: 499 });
      }),
    );

    renderPanel({ threadFlag: true, sendTimeoutMs: 5_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const input = panel.getByLabelText("Message @Assistant");

    // 1. User clicks Stop on hung POST that server already accepted -> stops server turn & drops duplicate stub.
    fireEvent.change(input, { target: { value: "Accepted then stopped" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sendCalls).toBe(1);

    fireEvent.click(panel.getByRole("button", { name: "Stop" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(stopCalls).toBe(1);
    expect(current.status).toBe("stopped");
    expect(panel.getAllByText("Accepted then stopped")).toHaveLength(1);
    expect(panel.getByText("Stopped. Nothing was saved.")).toBeTruthy();

    // 2. Hung POST times out after server already accepted it -> stops server turn & anchors Retry on single server entry.
    fireEvent.change(input, { target: { value: "Accepted then timed out" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_200);
    });
    expect(stopCalls).toBe(2);
    expect(current.status).toBe("stopped");
    expect(panel.getAllByText("Accepted then timed out")).toHaveLength(1);
    expect(panel.getByRole("alert").textContent).toContain(
      "This is taking longer than expected",
    );
    expect(panel.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("triggers the stall timeout escape hatch on a queued-only snapshot with no running row", async () => {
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
      status: "idle",
      entries: [
        {
          id: "entryQueuedOnly1",
          seq: 1,
          role: "user",
          body: "Stuck in queue",
          status: "queued",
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
          entries: current.entries.map((e) =>
            e.status === "queued" ? { ...e, status: "stopped" } : e,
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
              id: "entryQueuedRetr2",
              seq: 2,
              role: "user",
              body: "Stuck in queue",
              status: "answered",
              createdAt: nowIso(),
            },
            {
              id: "entryQueuedAns03",
              seq: 3,
              role: "assistant",
              replyTo: 2,
              body: "Queue cleared and answered.",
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
          { id: "entryQueuedRetr2", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true, stallTimeoutMs: 6_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getByText("Queued. Goes next.")).toBeTruthy();
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    // Advance past stallTimeoutMs -> transitions cleanly to stuck/error alert with Retry!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_200);
    });
    expect(stopCalls).toBe(1);
    expect(panel.getByRole("alert").textContent).toContain(
      "This is taking longer than expected",
    );
    expect(panel.queryByRole("status")).toBeNull();

    // Retry succeeds cleanly.
    fireEvent.click(panel.getByRole("button", { name: "Retry" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getByText("Queue cleared and answered.")).toBeTruthy();
    expect(sendCalls).toBe(1);
  });

  it("gates Retry on an in-flight automatic stall stopThread() and never fires a duplicate automatic stop for an already-stalled run", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    const stopGate = deferred();
    const events: string[] = [];
    let stopCalls = 0;
    let sendCalls = 0;
    let current: LibraryThread = {
      status: "working",
      entries: [
        {
          id: "entryRaceStall01",
          seq: 1,
          role: "user",
          body: "Check stall race",
          status: "working",
          createdAt: nowIso(),
        },
      ],
      hasEarlier: false,
      summarized: false,
      draft: null,
      steps: ["Searched “race”"],
      pending: [],
      unread: false,
      empty: false,
    };

    server.use(
      http.get("*/api/v1/assistant/thread", () => HttpResponse.json(current)),
      http.post("*/api/v1/assistant/thread/stop", async () => {
        stopCalls += 1;
        events.push(`stop-start:${stopCalls}`);
        await stopGate.promise;
        events.push(`stop-end:${stopCalls}`);
        // Deliberately leave current still returning old working row briefly to prove no second stall stop fires!
        return HttpResponse.json({ stopped: true });
      }),
      http.post("*/api/v1/assistant/thread/messages", () => {
        sendCalls += 1;
        events.push(`send:${sendCalls}`);
        current = {
          status: "working",
          entries: [
            { ...current.entries[0], status: "stopped" },
            {
              id: "entryRetriedRun2",
              seq: 2,
              role: "user",
              body: "Check stall race",
              status: "working",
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
          { id: "entryRetriedRun2", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true, stallTimeoutMs: 5_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Trigger first stall -> automatic stopThread() starts and stays in flight on stopGate.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_200);
    });
    expect(stopCalls).toBe(1);
    const retryBtn = panel.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    // Retry is disabled while automatic stopThread() is still in flight.
    expect(retryBtn.disabled).toBe(true);

    // Even if another full stall window passes while GET still shows the old working row,
    // NO duplicate automatic stopThread() may fire for entryRaceStall01!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(stopCalls).toBe(1);

    // Settle the in-flight stop -> Retry unlocks and dispatches strictly AFTER stop ended.
    stopGate.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(retryBtn.disabled).toBe(false);

    fireEvent.click(retryBtn);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sendCalls).toBe(1);
    expect(events).toEqual(["stop-start:1", "stop-end:1", "send:1"]);
    // Still only 1 stop call (never killed the newly retried turn).
    expect(stopCalls).toBe(1);
  });

  it("gates Try again while manual Stop is in flight on an already-accepted POST and drops duplicate stub on reconciliation", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    const stopGate = deferred();
    const retryGate = deferred();
    let sendCalls = 0;
    let stopCalls = 0;
    let current: LibraryThread = emptyThread();

    server.use(
      http.get("*/api/v1/assistant/thread", () => HttpResponse.json(current)),
      http.post("*/api/v1/assistant/thread/stop", async () => {
        stopCalls += 1;
        await stopGate.promise;
        current = {
          ...current,
          status: "stopped",
          steps: [],
          entries: current.entries.map((e) =>
            e.status === "working" ? { ...e, status: "stopped" } : e,
          ),
        };
        return HttpResponse.json({ stopped: true });
      }),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        sendCalls += 1;
        if (sendCalls === 1) {
          // Hold POST 202 open until aborted, while server already committed the working row.
          const gate = deferred();
          request.signal.addEventListener("abort", () => gate.resolve(), {
            once: true,
          });
          await gate.promise;
          return new HttpResponse(null, { status: 499 });
        }
        await retryGate.promise;
        current = {
          status: "answered",
          entries: [
            ...current.entries,
            {
              id: "entryManualRetry2",
              seq: 2,
              role: "user",
              body: "Held POST with working row",
              status: "answered",
              createdAt: nowIso(),
            },
            {
              id: "entryManualAns003",
              seq: 3,
              role: "assistant",
              replyTo: 2,
              body: "Manual retry succeeded.",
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
          { id: "entryManualRetry2", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const input = panel.getByLabelText("Message @Assistant");
    fireEvent.change(input, {
      target: { value: "Held POST with working row" },
    });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sendCalls).toBe(1);

    // Publish accepted working row to query cache while POST 202 is STILL held open.
    current = {
      status: "working",
      entries: [
        {
          id: "entryAcceptedRow1",
          seq: 1,
          role: "user",
          body: "Held POST with working row",
          status: "working",
          createdAt: nowIso(),
        },
      ],
      hasEarlier: false,
      summarized: false,
      draft: null,
      steps: ["Searched “held”"],
      pending: [],
      unread: false,
      empty: false,
    };
    await act(async () => {
      const me = lastClient.getQueryData<ReturnType<typeof makeMe>>(qk.me);
      lastClient.setQueryData(
        libraryThreadScopeQk(libraryThreadCacheScope(me)?.key ?? null),
        current,
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getAllByText("Held POST with working row")).toHaveLength(1);

    // Click Stop while POST /stop is held on stopGate -> Try again MUST stay disabled & zero duplicate bubbles!
    fireEvent.click(panel.getByRole("button", { name: "Stop" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(stopCalls).toBe(1);
    expect(panel.getAllByText("Held POST with working row")).toHaveLength(1);
    const tryAgainWhileStopping = panel.getByRole("button", {
      name: "Try again",
    }) as HTMLButtonElement;
    expect(tryAgainWhileStopping.disabled).toBe(true);
    fireEvent.click(tryAgainWhileStopping);
    expect(sendCalls).toBe(1);

    // Release POST /stop -> reconciles cleanly, drops local stub, enables Try again on single server entry.
    stopGate.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getAllByText("Held POST with working row")).toHaveLength(1);
    const tryAgainReady = panel.getByRole("button", {
      name: "Try again",
    }) as HTMLButtonElement;
    expect(tryAgainReady.disabled).toBe(false);

    // Rapid double-click on Try again while Retry POST is held pending MUST dispatch 0 extra POSTs
    // and hide Try again immediately while busy!
    fireEvent.click(tryAgainReady);
    fireEvent.click(tryAgainReady);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sendCalls).toBe(2);
    expect(panel.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    retryGate.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sendCalls).toBe(2);
    expect(panel.getByText("Manual retry succeeded.")).toBeTruthy();
  });

  it("preserves fallback-busy stall alert and Retry button after automatic /stop refreshes thread to stopped", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    const retryGate = deferred();
    let stopCalls = 0;
    let sendCalls = 0;
    // Working status with NO visible working/delivered/queued user entry -> __fallback__ busy!
    let current: LibraryThread = {
      status: "working",
      entries: [
        {
          id: "entryPrevUser001",
          seq: 1,
          role: "user",
          body: "Summarize older thread",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryPrevAsst002",
          seq: 2,
          role: "assistant",
          replyTo: 1,
          body: "Earlier answer.",
          createdAt: nowIso(),
        },
      ],
      hasEarlier: true,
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
        // Server stops and marks the visible user row stopped too -> Try again MUST NOT reappear during Retry!
        current = {
          ...current,
          status: "stopped",
          steps: [],
          entries: current.entries.map((e) =>
            e.role === "user" ? { ...e, status: "stopped" } : e,
          ),
        };
        return HttpResponse.json({ stopped: true });
      }),
      http.post("*/api/v1/assistant/thread/messages", async () => {
        sendCalls += 1;
        await retryGate.promise;
        current = {
          ...current,
          status: "answered",
          entries: [
            ...current.entries,
            {
              id: "entryFallbackRty",
              seq: 3,
              role: "user",
              body: "Summarize older thread",
              status: "answered",
              createdAt: nowIso(),
            },
            {
              id: "entryFallbackAns",
              seq: 4,
              role: "assistant",
              replyTo: 3,
              body: "Recovered from fallback stall.",
              createdAt: nowIso(),
            },
          ],
        };
        return HttpResponse.json(
          { id: "entryFallbackRty", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true, stallTimeoutMs: 5_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    // Advance past stallTimeoutMs -> /stop succeeds and refreshes thread to status:"stopped".
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_200);
    });
    expect(stopCalls).toBe(1);
    expect(current.status).toBe("stopped");

    // Fallback stall alert + Retry MUST remain visible (not cleared by threadBusy becoming false)!
    const alert = panel.getByRole("alert");
    expect(alert.textContent).toContain("This is taking longer than expected");
    const retryBtn = panel.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);

    // Rapid double-click on fallback Retry while POST is pending sends 0 extra POSTs
    // and MUST NOT reveal a stopped "Try again" button while busy!
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sendCalls).toBe(1);
    expect(panel.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(panel.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    retryGate.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sendCalls).toBe(1);
    expect(panel.getByText("Recovered from fallback stall.")).toBeTruthy();
    expect(panel.queryByRole("alert")).toBeNull();
  });

  it("cancels an armed stall timer when cache generation changes so no unintended Stop fires", async () => {
    vi.useFakeTimers();
    let stopCalls = 0;

    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(emptyThread()),
      ),
      http.post("*/api/v1/assistant/thread/messages", () =>
        HttpResponse.json(
          { id: "entryGenGuard1", status: "delivered" },
          { status: 202 },
        ),
      ),
      http.post("*/api/v1/assistant/thread/stop", () => {
        stopCalls += 1;
        return HttpResponse.json({ stopped: true });
      }),
    );

    renderPanel({ threadFlag: true, stallTimeoutMs: 5_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const input = panel.getByLabelText("Message @Assistant");
    fireEvent.change(input, { target: { value: "Wait for cache bump" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    // 2.2s of empty GET polls while the confirmed send is still waiting for sync.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    expect(stopCalls).toBe(0);

    // Bump cache generation (e.g., erase / sign-out / 401 cache purge) while mounted.
    clearAllLibraryThreadCaches();

    // Advance well past stallTimeoutMs -> armed stall timer MUST bail without calling /stop.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(stopCalls).toBe(0);
  });

  it("re-enables Retry when clearAllLibraryThreadCaches() runs during an in-flight auto-stop", async () => {
    vi.useFakeTimers();
    const stopGate = deferred<void>();
    let stopCalls = 0;

    const workingThread: LibraryThread = {
      status: "working",
      entries: [
        {
          id: "entryAutoStopGen1",
          seq: 1,
          role: "user",
          body: "Check stalled auto-stop finalizer",
          status: "working",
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
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(workingThread),
      ),
      http.post("*/api/v1/assistant/thread/stop", async () => {
        stopCalls += 1;
        await stopGate.promise;
        return HttpResponse.json({ stopped: true });
      }),
    );

    renderPanel({ threadFlag: true, stallTimeoutMs: 5_000 });
    const panel = within(screen.getByRole("dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(panel.getByRole("status").textContent).toContain("Working on it…");

    // Advance past stallTimeoutMs -> auto-stop fires and blocks on stopGate; Retry is disabled while stopping.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_200);
    });
    expect(stopCalls).toBe(1);
    const retryWhileStopping = panel.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(retryWhileStopping.disabled).toBe(true);

    // Bump cache generation while stopThread() is in flight (same scope & epoch), then resolve stopGate.
    clearAllLibraryThreadCaches();
    stopGate.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // autoStoppingCount MUST have decremented in finally() so Retry is enabled!
    const retryAfterStop = panel.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(retryAfterStop.disabled).toBe(false);
  });
});

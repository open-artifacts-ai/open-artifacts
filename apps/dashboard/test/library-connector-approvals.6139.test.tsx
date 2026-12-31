// #6139: Inline personal connector approval & elicitation cards inside LibraryThreadAssistant.
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryApprovalDecision,
  type LibraryConnectorApproval,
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
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

afterEach(() => {
  vi.useRealTimers();
});

const makeMe = (hosted: boolean) => ({
  ...fixtures.me,
  canConnect: true,
  user: {
    ...fixtures.me.user,
    role: "owner" as const,
  },
  instance: {
    ...fixtures.me.instance,
    hosted,
    ...(hosted
      ? { billing: { tier: "team" as const, status: "active" as const } }
      : {}),
  },
  flags: {
    ...fixtures.me.flags,
    [HOSTED_AI_FLAG]: true,
    [LIBRARY_THREAD_FLAG]: true,
  },
});

const libraryDest: LibraryDestination = {
  label: "Library",
  readOnly: false,
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeApproval(
  overrides: Partial<LibraryConnectorApproval> = {},
): LibraryConnectorApproval {
  return {
    approvalId: "apr-gmail-1",
    connectorId: "conn-gmail-1",
    connectorName: "Google Gmail",
    presetId: "gmail",
    toolName: "search_messages",
    access: "read",
    title: "Search your inbox for 'Q1 board memo'?",
    scopeText: "Scope: messages.read · Max 10 results",
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    state: "pending",
    allowScopes: ["once", "1h", "always"],
    retryPrompt: "Find the latest Q1 board memo in my Gmail.",
    ...overrides,
  };
}

function threadWithApproval(
  approval: LibraryConnectorApproval,
  extraEntries: LibraryThread["entries"] = [],
): LibraryThread {
  const now = new Date().toISOString();
  return {
    status: "answered",
    entries: [
      {
        id: "entryUser0001",
        seq: 1,
        role: "user",
        body:
          approval.retryPrompt ?? "Find the latest Q1 board memo in my Gmail.",
        status: "answered",
        createdAt: now,
      },
      {
        id: "entryAsst0002",
        seq: 2,
        role: "assistant",
        replyTo: 1,
        body:
          approval.access === "write"
            ? `This action will run in ${approval.connectorName}. Review the details before allowing it.`
            : `${approval.connectorName} asked for confirmation before searching your inbox.`,
        createdAt: now,
        connectorApproval: approval,
      },
      ...extraEntries,
    ],
    hasEarlier: false,
    summarized: false,
    draft: null,
    steps: [],
    pending: [],
    unread: false,
    empty: false,
  };
}

function renderLibrary(hosted: boolean) {
  lastClient.setQueryData(qk.me, makeMe(hosted));
  return render(
    <LibraryAssistant
      destination={libraryDest}
      docs
      slides
      open
      onOpenChange={vi.fn()}
      hidden={false}
      onCreated={vi.fn()}
    />,
    { wrapper },
  );
}

describe("LibraryThreadAssistant inline connector approvals (#6139)", () => {
  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "renders real Gmail logo tile, split Allow menu (once/1h/always), optimistic Approving state, and collapsed confirmation (%s)",
    async (_mode, hosted) => {
      const gate = deferred();
      let postedBody: {
        entryId: string;
        approvalId: string;
        connectorId: string;
        decision: LibraryApprovalDecision;
      } | null = null;
      const initialApproval = makeApproval();
      let currentThread = threadWithApproval(initialApproval);

      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(currentThread),
        ),
        http.post(
          "*/api/v1/assistant/thread/approvals",
          async ({ request }) => {
            postedBody = (await request.json()) as typeof postedBody;
            await gate.promise;
            const approved: LibraryConnectorApproval = {
              ...initialApproval,
              state: "approved",
              grantedScope: "1h",
              decidedAt: new Date().toISOString(),
            };
            currentThread = threadWithApproval(approved, [
              {
                id: "entryAsst0003",
                seq: 3,
                role: "assistant",
                replyTo: 1,
                body: "Found 2 matching emails: Revenue +18% QoQ.",
                steps: ["Checked Google Gmail (search_messages)"],
                createdAt: new Date().toISOString(),
              },
            ]);
            return HttpResponse.json({
              status: "approved",
              approval: approved,
              resuming: true,
            });
          },
        ),
      );

      renderLibrary(hosted);
      const panel = within(screen.getByRole("dialog"));

      // Pending card + real Gmail integration tile + Read-only chip.
      await panel.findByText("Search your inbox for 'Q1 board memo'?");
      const tile = panel
        .getByText("Google Gmail")
        .closest(".oa-lib-approval-top")
        ?.querySelector('[data-connector-tile="gmail"]');
      expect(tile).toBeTruthy();
      expect(panel.getByText("Read-only")).toBeTruthy();
      expect(
        panel.getByText("Scope: messages.read · Max 10 results"),
      ).toBeTruthy();

      // Open split caret menu -> shows Allow once, Allow for 1 hour, Allow always.
      const caret = panel.getByRole("button", {
        name: "Choose allow duration",
      });
      expect(caret.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(caret);
      expect(caret.getAttribute("aria-expanded")).toBe("true");
      expect(
        panel.getByRole("menuitemradio", { name: /Allow once/i }),
      ).toBeTruthy();
      const opt1h = panel.getByRole("menuitemradio", {
        name: /Allow for 1 hour/i,
      });
      expect(
        panel.getByRole("menuitemradio", { name: /Allow always/i }),
      ).toBeTruthy();

      // Pick "Allow for 1 hour" -> enters optimistic Approving state (never spoofs Approved!).
      fireEvent.click(opt1h);
      await waitFor(() => {
        expect(
          document.querySelector('[data-approval-state="approving"]'),
        ).toBeTruthy();
      });
      expect(panel.getAllByText("Allowing...").length).toBeGreaterThanOrEqual(
        1,
      );
      expect(panel.queryByText("Allowed for 1 hour")).toBeNull();
      expect(
        panel.getByRole("button", { name: "Deny" }).hasAttribute("disabled"),
      ).toBe(true);

      // Resolve server request -> collapses to calm Approved card showing exact granted scope!
      gate.resolve();
      await waitFor(() => {
        expect(panel.getByText("Allowed for 1 hour")).toBeTruthy();
      });
      expect(
        panel.getByText("Allowed Google Gmail read · for 1 hour"),
      ).toBeTruthy();
      expect(postedBody).toEqual({
        entryId: "entryAsst0002",
        approvalId: "apr-gmail-1",
        connectorId: "conn-gmail-1",
        decision: "1h",
      });
      await waitFor(() => {
        expect(
          panel.getByText(/Found 2 matching emails: Revenue \+18% QoQ\./),
        ).toBeTruthy();
      });
    },
  );

  it("rolls back optimistic Approving state cleanly with visible error on server refusal", async () => {
    const gate = deferred();
    const initialApproval = makeApproval({
      presetId: "google-drive",
      connectorName: "Google Drive",
      title: "List files in Google Drive?",
    });

    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(threadWithApproval(initialApproval)),
      ),
      http.post("*/api/v1/assistant/thread/approvals", async () => {
        await gate.promise;
        return HttpResponse.json(
          { error: { code: "forbidden", message: "Reconnect this account." } },
          { status: 503 },
        );
      }),
    );

    renderLibrary(true);
    const panel = within(screen.getByRole("dialog"));
    await panel.findByText("List files in Google Drive?");

    // Verify Google Drive logo tile rendered.
    expect(
      document.querySelector('[data-connector-tile="google-drive"]'),
    ).toBeTruthy();

    fireEvent.click(panel.getByRole("button", { name: "Allow once" }));
    await waitFor(() => {
      expect(
        document.querySelector('[data-approval-state="approving"]'),
      ).toBeTruthy();
    });

    gate.resolve();
    // Clean rollback back to pending + visible alert!
    await waitFor(() => {
      expect(panel.getByRole("alert").textContent).toContain(
        "Reconnect this account.",
      );
    });
    expect(panel.getByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(panel.queryByText("Allowed once")).toBeNull();
  });

  it("renders Write approval fields, Deny -> muted Denied state, and client-side Expired state with Ask/Request again", async () => {
    const writeApproval = makeApproval({
      approvalId: "apr-gcal-1",
      connectorId: "conn-gcal-1",
      connectorName: "Google Calendar",
      presetId: "google-calendar",
      toolName: "create_event",
      access: "write",
      title: "Create event 'Board Sync'?",
      scopeText: undefined,
      argsSummary: { summary: "Board Sync", attendees: "maya@example.com" },
      // Even if extra scopes were ever supplied, write cards stay strictly single-run ("This run only").
      allowScopes: ["once", "1h", "always"],
      allowLabel: "Approve & create",
      retryPrompt: "Schedule Board Sync with Maya",
    });

    let currentThread = threadWithApproval(writeApproval);
    const sentPrompts: string[] = [];

    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(currentThread),
      ),
      http.post("*/api/v1/assistant/thread/approvals", async () => {
        const denied: LibraryConnectorApproval = {
          ...writeApproval,
          state: "denied",
          decidedAt: new Date().toISOString(),
        };
        currentThread = threadWithApproval(denied);
        return HttpResponse.json({ status: "denied", approval: denied });
      }),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        const body = (await request.json()) as { prompt: string };
        sentPrompts.push(body.prompt);
        return HttpResponse.json(
          { id: "entryRetry0001", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderLibrary(false);
    const panel = within(screen.getByRole("dialog"));
    await panel.findByText("Create event 'Board Sync'?");
    expect(
      document.querySelector('[data-connector-tile="google-calendar"]'),
    ).toBeTruthy();
    expect(panel.getByText("Write action")).toBeTruthy();
    expect(panel.getByText("This run only")).toBeTruthy();
    expect(
      panel.getByText(
        "Write actions always ask before running. Expires in 5 minutes.",
      ),
    ).toBeTruthy();
    expect(
      panel.queryByRole("button", { name: "Choose allow duration" }),
    ).toBeNull();
    expect(panel.getByText("Board Sync")).toBeTruthy();
    expect(panel.getByText("maya@example.com")).toBeTruthy();
    expect(
      panel.getByRole("button", { name: "Approve & create" }),
    ).toBeTruthy();

    // Deny -> muted Denied card + Ask again re-sends prompt.
    fireEvent.click(panel.getByRole("button", { name: "Deny" }));
    await waitFor(() => {
      expect(panel.getByText("Denied")).toBeTruthy();
    });
    expect(
      panel.getByText(
        "You denied access to Google Calendar. Nothing was read or changed.",
      ),
    ).toBeTruthy();

    fireEvent.click(panel.getByRole("button", { name: "Ask again" }));
    await waitFor(() => {
      expect(sentPrompts).toEqual(["Schedule Board Sync with Maya"]);
    });
  });

  it("renders custom MCP fallback tile and fails closed visually when a pending approval expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const baseTime = new Date("2026-12-31T12:00:00Z").getTime();
    vi.setSystemTime(baseTime);

    const customApproval = makeApproval({
      connectorName: "Internal Billing MCP",
      presetId: null,
      access: "read",
      title: "Query invoice #42?",
      expiresAt: new Date(baseTime + 30_000).toISOString(),
    });

    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(threadWithApproval(customApproval)),
      ),
    );

    renderLibrary(true);
    const panel = within(screen.getByRole("dialog"));
    await vi.waitFor(() => {
      expect(panel.getByText("Query invoice #42?")).toBeTruthy();
    });
    expect(
      document.querySelector('[data-connector-tile="custom"]'),
    ).toBeTruthy();

    // Advance fake timers past expiry -> card automatically flips to Expired!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(panel.getByText("Expired")).toBeTruthy();
    expect(
      panel.getByText(
        "This request expired before you responded. Nothing was read.",
      ),
    ).toBeTruthy();
    expect(panel.getByRole("button", { name: "Ask again" })).toBeTruthy();
  });
});

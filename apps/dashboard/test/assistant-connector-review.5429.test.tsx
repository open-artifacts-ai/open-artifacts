import type { Comment, CommentThread, ConnectorReview } from "@oa/shared";
import { R } from "@oa/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { PendingAnswer } from "../src/api/comments";
import { qk } from "../src/api/queries";
import { AskBlock } from "../src/viewer/comments/asks";
import {
  installHarness,
  lastClient,
  mountHosted,
  server,
  wrapper,
} from "./harness";

installHarness();

const payload = JSON.stringify(
  {
    name: "</pre><b>hello</b>",
    enabled: false,
    rows: [{ data: null, index: 7 }],
  },
  null,
  2,
);
function renderCard(
  state: ConnectorReview["state"] = "proposal",
  flag = true,
  input = payload,
  stage = vi.fn(() => vi.fn()),
) {
  const createdAt = new Date().toISOString();
  if (!lastClient.getQueryData(qk.me))
    lastClient.setQueryData(qk.me, {
      instance: { name: "Research" },
      user: { id: "owner", role: "member" },
      flags: {
        "agents.hosted_ai": true,
        "ai.connectors": true,
        "ai.tool_search": flag,
      },
    });
  const c: Comment = {
    id: "c",
    createdAt,
    editedAt: null,
    body: "Private request",
    author: { kind: "agent", me: false, name: "Assistant", hosted: true },
    typed: false,
    can: { edit: false, delete: false },
    ask: {
      closed: false,
      question: "Allow one connector write?",
      role: "decide",
      to: [{ kind: "user", me: true, name: "Leo" }],
      options: [
        { id: "approve_once", label: "Approve once" },
        { id: "cancel", label: "Cancel" },
      ],
      connectorApproval: {
        kind: "connector_write",
        once: true,
        approvalId: "1234",
        connectorId: "tasks",
        connectorName: "Personal",
        toolName: "send",
        callCount: 1,
        argsSummary: {},
        options: { approveOnce: "approve_once", cancel: "cancel" },
        review: {
          host: "example.org:9000",
          state,
          input,
          expiresAt: Date.now() + 60000,
        },
      },
    },
  };
  const thread: CommentThread = {
    id: "th",
    status: "open",
    anchor: { kind: "note" },
    version: 1,
    createdAt,
    resolvedAt: null,
    resolvedBy: null,
    comments: [c],
  };
  return render(
    <PendingAnswer.Provider value={stage}>
      <AskBlock thread={thread} c={c} artifactId="art" />
    </PendingAnswer.Provider>,
    {
      wrapper,
    },
  );
}
it("presents the exact JSON as inert text and offers one decision", () => {
  const view = renderCard();
  expect(view.container.querySelector("pre")?.textContent).toBe(payload);
  expect(view.container.querySelector("pre b")).toBeNull();
  screen.getByText("example.org:9000");
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
    "Cancel",
    "Approve once",
  ]);
});
it("shows an empty request explicitly", () => {
  renderCard("proposal", true, "{}");
  screen.getByText("No input fields");
  screen.getByText("{}");
});
it("redacts even a cached proposal when search is off", () => {
  renderCard("proposal", false);
  screen.getByText("Private request");
  expect(screen.queryByText("example.org:9000")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});
it.each([
  "changed",
  "expired",
  "completed",
  "cancelled",
  "failed",
  "applying",
  "unknown",
] as const)("never resubmits a %s call", (state) => {
  renderCard(state);
  expect(screen.queryByText("Approve once")).toBeNull();
  expect(screen.queryByText("Cancel")).toBeNull();
  screen.getByRole("status");
  expect(!!screen.queryByText("Check status")).toBe(state === "unknown");
});
it.each(["approve_once", "cancel"])(
  "keeps a lost %s receipt unknown without staging a retry",
  async (optionId) => {
    mountHosted("/settings/agents", true, (m) => ({
      ...m,
      flags: {
        ...m.flags,
        "agents.hosted_ai": true,
        "ai.connectors": true,
        "ai.tool_search": true,
      },
    }));
    await screen.findByText("Your built-in assistant");
    const writes: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(
        `*${R.commentAnswer("art", "th", "c")}`,
        async ({ request }) => {
          writes.push(await request.json());
          await gate;
          return HttpResponse.error();
        },
      ),
    );
    const stage = vi.fn(() => vi.fn());
    renderCard("proposal", true, payload, stage);
    const choice = screen.getByText(
      optionId === "cancel" ? "Cancel" : "Approve once",
    );
    fireEvent.click(choice);
    fireEvent.click(choice);
    try {
      await waitFor(() => expect(writes).toEqual([{ optionId }]));
      expect(stage).not.toHaveBeenCalled();
      if (optionId === "cancel") {
        const cancelling = await screen.findByText("Cancelling…");
        expect(cancelling.closest(".result")?.getAttribute("role")).toBe(
          "status",
        );
        screen.getByText("Waiting for confirmation.");
        expect(screen.queryByText("Applying once…")).toBeNull();
        expect(screen.queryByText("Cancelled")).toBeNull();
        for (const label of ["Cancel", "Approve once"]) {
          const button = screen.getByRole("button", { name: label });
          expect(button.hasAttribute("disabled")).toBe(true);
          expect(button.closest('[aria-busy="true"]')).not.toBeNull();
        }
      } else await screen.findByText("Applying once…");
    } finally {
      release();
    }

    const button = await screen.findByText("Check status");
    const read = vi.spyOn(lastClient, "invalidateQueries");
    fireEvent.click(button);
    await waitFor(() =>
      expect(read).toHaveBeenCalledWith(
        { queryKey: ["comments", "art"] },
        { throwOnError: true },
      ),
    );
    expect(writes).toEqual([{ optionId }]);
    expect(stage).not.toHaveBeenCalled();
    expect(screen.queryByText("Approve once")).toBeNull();
    read.mockRestore();
  },
);

it.each([
  ["Allow once", "approve_once"],
  ["Don't allow", "cancel"],
] as const)(
  "renders private 2-option Google confirmation card with unclipped prompt and supplied label %s (#6066)",
  async (label, expectedOptionId) => {
    const createdAt = new Date().toISOString();
    const tail = "PRIVATE_UNCLIPPED_TAIL_6066";
    const longPrompt = `${"**Board Sync**\n".repeat(40)}Attendees: dana@example.com\n${tail}`;
    expect(longPrompt.length).toBeGreaterThan(600);
    const question =
      "Allow Open Artifacts to use create_event for dana@example.com?";
    const reviewPayload = JSON.stringify(
      {
        confirmationQuestion: question,
        confirmationPrompt: longPrompt,
        arguments: { summary: "Board Sync" },
      },
      null,
      2,
    );

    lastClient.setQueryData(qk.me, {
      instance: { name: "Research" },
      user: { id: "owner", role: "member" },
      flags: {
        "agents.hosted_ai": true,
        "ai.connectors": true,
        "ai.tool_search": true,
      },
    });

    const c: Comment = {
      id: "c-gcal",
      createdAt,
      editedAt: null,
      body: "Private request",
      author: { kind: "agent", me: false, name: "Assistant", hosted: true },
      typed: false,
      can: { edit: false, delete: false },
      ask: {
        closed: false,
        question,
        role: "decide",
        to: [{ kind: "user", me: true, name: "Leo" }],
        options: [
          { id: "approve_once", label: "Allow once" },
          { id: "cancel", label: "Don't allow" },
        ],
        connectorApproval: {
          kind: "connector_write",
          once: true,
          approvalId: "gcal-1",
          connectorId: "gcal",
          connectorName: "Google Calendar",
          toolName: "create_event",
          callCount: 1,
          argsSummary: {},
          confirmation: {
            question,
            message: longPrompt,
            allowLabel: "Allow once",
            denyLabel: "Don't allow",
          },
          options: { approveOnce: "approve_once", cancel: "cancel" },
          review: {
            host: "calendarmcp.googleapis.com",
            state: "proposal",
            input: reviewPayload,
            expiresAt: Date.now() + 60000,
          },
        },
      },
    };
    const thread: CommentThread = {
      id: "th",
      status: "open",
      anchor: { kind: "note" },
      version: 1,
      createdAt,
      resolvedAt: null,
      resolvedBy: null,
      comments: [c],
    };

    const writes: unknown[] = [];
    server.use(
      http.post(
        `*${R.commentAnswer("art", "th", "c-gcal")}`,
        async ({ request }) => {
          writes.push(await request.json());
          return HttpResponse.json({ comment: c });
        },
      ),
    );

    const view = render(
      <PendingAnswer.Provider value={vi.fn(() => vi.fn())}>
        <AskBlock thread={thread} c={c} artifactId="art" />
      </PendingAnswer.Provider>,
      { wrapper },
    );

    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      question,
    );
    const pres = Array.from(view.container.querySelectorAll("pre"));
    expect(pres[0]?.textContent).toBe(longPrompt);
    expect(pres[0]?.textContent).toContain(tail);
    expect(pres[1]?.textContent).toBe(reviewPayload);

    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual([
      "Don't allow",
      "Allow once",
    ]);
    expect(screen.queryByText(/writes automatically/i)).toBeNull();
    expect(screen.queryByText("Approval unavailable.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() =>
      expect(writes).toEqual([{ optionId: expectedOptionId }]),
    );
  },
);

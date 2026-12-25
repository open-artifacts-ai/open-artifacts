import {
  CONTEXT_BOOTSTRAP_FLAG,
  type MemoryDistillReceipt,
  type MemoryProposal,
  type MemoryProposalsOutput,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

const LONG_BODY = [
  "Lead with the change someone can use. Put the feature name in the first sentence only if it helps them find it.",
  "For a new control, name the screen, the action and the result. For a fix, explain which behavior changed and who was affected.",
  "Before publishing, check the instructions with a member account as well as an owner. Remove internal links and unconfirmed dates.",
].join("\n\n");

function makeProposal(
  i: number,
  overrides: Partial<MemoryProposal> = {},
): MemoryProposal {
  const num = i + 1;
  return {
    id: `prop-${num}`,
    batchId: "batch-1",
    source: "distill",
    title:
      i === 0 ? "Write release notes for the reader" : `Standing rule ${num}`,
    summary: `Summary for standing rule ${num}.`,
    body: i === 0 ? LONG_BODY : `Full rule body for suggestion ${num}.`,
    scope: i % 3 === 0 ? "global" : "project",
    project: i % 3 === 0 ? null : "github.com/acme/atlas",
    cadence: "onDemand",
    provenance: {
      harnesses: [i % 2 === 0 ? "Claude Code" : "Codex"],
      occurrences: (i % 4) + 1,
    },
    redactionCount: i === 1 ? 2 : 0,
    status: "pending",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: `2026-12-24T00:${String(i).padStart(2, "0")}:00.000Z`,
    ...overrides,
  };
}

function makeBatch(count = 15): MemoryProposalsOutput {
  return {
    batches: [
      {
        id: "batch-1",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
        proposals: Array.from({ length: count }, (_, i) => makeProposal(i)),
      },
    ],
  };
}

function serve({
  bootstrap = true,
  memory = true,
  hostedAi = true,
  hosted = true,
  readOnly = false,
  method = "access",
}: {
  bootstrap?: boolean;
  memory?: boolean;
  hostedAi?: boolean;
  hosted?: boolean;
  readOnly?: boolean;
  method?: "access" | "pat" | "oauth" | "session";
} = {}) {
  server.use(
    ...createHandlers({
      hosted,
      seedFolders: true,
      flags: {
        "memory.enabled": memory,
        [CONTEXT_BOOTSTRAP_FLAG]: bootstrap,
        "agents.hosted_ai": hostedAi,
      },
    }),
  );
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: { ...fixtures.me.instance, hosted },
        flags: {
          ...fixtures.me.flags,
          "memory.enabled": memory,
          [CONTEXT_BOOTSTRAP_FLAG]: bootstrap,
          "agents.hosted_ai": hostedAi,
        },
        auth: {
          method,
          readOnly,
          cap: null,
          expiresAt: null,
        },
        canConnect: true,
      }),
    ),
    http.get(`*${R.folders}`, () =>
      HttpResponse.json({ items: [], nextCursor: null }),
    ),
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("#5643 Slice 3B feature flag gating (flag OFF fails closed)", () => {
  it("hides /memory/import, /memory/review, and makes zero proposals requests when flag is false", async () => {
    const proposalsHit = vi.fn();
    serve({ bootstrap: false, memory: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () => {
        proposalsHit();
        return HttpResponse.json(makeBatch(5));
      }),
    );

    mount("/memory/import");
    expect(
      await screen.findByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    cleanup();

    mount("/memory/review");
    expect(
      await screen.findByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    cleanup();

    mount("/memory");
    await screen.findByText("1. Connect an agent to Memory");
    expect(screen.queryByText("Import from conversations")).toBeNull();
    expect(screen.queryByText(/suggested memor/i)).toBeNull();
    cleanup();

    expect(proposalsHit).not.toHaveBeenCalled();
  });

  it("renders no Memory proposal card in Inbox when flag is false", async () => {
    const proposalsHit = vi.fn();
    serve({ bootstrap: false, memory: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () => {
        proposalsHit();
        return HttpResponse.json(makeBatch(5));
      }),
    );

    mount("/inbox");
    await waitFor(() => {
      expect(screen.queryByText(/suggested memor/i)).toBeNull();
    });
    expect(proposalsHit).not.toHaveBeenCalled();
  });
});

describe("#5643 Slice 3B review UI (flag ON)", () => {
  it("pages 5 suggestions at a time, reads long rules in full, and retains selection across pages", async () => {
    serve({ bootstrap: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(makeBatch(15))),
    );

    mount("/memory/review");
    expect(await screen.findByText("1–5 of 15")).toBeVisible();
    expect(screen.getByText("Rule 1 of 15")).toBeVisible();

    // Full multi-paragraph body is rendered in the reader without truncation.
    const reader = screen.getByLabelText("Full rule");
    expect(reader.textContent).toContain(
      "Lead with the change someone can use.",
    );
    expect(reader.textContent).toContain(
      "Remove internal links and unconfirmed dates.",
    );

    // Select rule 1 on page 1.
    fireEvent.click(
      screen.getByLabelText("Select Write release notes for the reader"),
    );
    expect(
      screen.getByRole("button", { name: /Import selected \(1\)/ }),
    ).toBeEnabled();

    // Move to page 2 via index pagination.
    const pager = screen.getByText("1–5 of 15").parentElement;
    if (!pager) throw new Error("Missing pager");
    fireEvent.click(within(pager).getByRole("button", { name: "Next" }));
    expect(await screen.findByText("6–10 of 15")).toBeVisible();
    expect(screen.getByText("Rule 6 of 15")).toBeVisible();

    // Selection count persists across pages.
    expect(
      screen.getByRole("button", { name: /Import selected \(1\)/ }),
    ).toBeVisible();

    // Select rule 6 as well -> count is 2.
    fireEvent.click(screen.getByLabelText("Select Standing rule 6"));
    expect(
      screen.getByRole("button", { name: /Import selected \(2\)/ }),
    ).toBeVisible();

    // Navigate back to page 1 via reader Previous across page boundary.
    const readerPane = screen
      .getByLabelText("Full rule")
      .closest("[data-memory-review-reader]");
    if (!readerPane) throw new Error("Missing reader pane");
    fireEvent.click(
      within(readerPane as HTMLElement).getByRole("button", {
        name: "Previous",
      }),
    );
    expect(await screen.findByText("Rule 5 of 15")).toBeVisible();
    expect(screen.getByText("1–5 of 15")).toBeVisible();
    expect(
      screen.getByLabelText("Select Write release notes for the reader"),
    ).toBeChecked();

    // Select all covers the entire batch of 15.
    fireEvent.click(screen.getByRole("button", { name: "Select all 15" }));
    expect(
      screen.getByRole("button", { name: /Import selected \(15\)/ }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Select none" }));
    expect(
      screen.getByRole("button", { name: /Import selected \(0\)/ }),
    ).toBeDisabled();
  });

  it("supports inline edit with optimistic update and rolls back cleanly on server error", async () => {
    serve({ bootstrap: true });
    const data = makeBatch(3);
    let shouldFail = true;
    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(data)),
      http.patch(
        "*/api/v1/memory/proposals/:id",
        async ({ request, params }) => {
          if (shouldFail) {
            return HttpResponse.json(
              {
                error: {
                  code: "conflict",
                  message: "Proposal changed in another tab.",
                },
              },
              { status: 409 },
            );
          }
          const body = (await request.json()) as Partial<MemoryProposal>;
          const orig = data.batches[0]?.proposals.find(
            (p) => p.id === params.id,
          );
          return HttpResponse.json({
            ...orig,
            ...body,
            updatedAt: "2026-12-24T01:00:00.000Z",
          });
        },
      ),
    );

    mount("/memory/review");
    await screen.findByRole("heading", {
      name: "Write release notes for the reader",
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const titleInput = screen.getByLabelText("Title");
    fireEvent.change(titleInput, { target: { value: "Updated rule title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save edit" }));

    // Server error rolls back title and shows error alert.
    expect(
      await screen.findByText("Proposal changed in another tab."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.getByRole("heading", {
        name: "Write release notes for the reader",
      }),
    ).toBeVisible();

    // Retry when server succeeds.
    shouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Updated rule title" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save edit" }));
    expect(
      await screen.findByRole("heading", { name: "Updated rule title" }),
    ).toBeVisible();
    expect(screen.getByText(/· Edited/)).toBeVisible();
  });

  it("handles bulk confirmation, always-on budget warning, partial failure, and unknown network recovery", async () => {
    serve({ bootstrap: true });
    const batch = makeBatch(3);
    if (batch.batches[0]?.proposals[0]) {
      batch.batches[0].proposals[0].cadence = "alwaysOn";
    }
    let attempt = 0;
    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(batch)),
      http.post(`*${R.memoryProposalsReview}`, async ({ request }) => {
        attempt++;
        const payload = (await request.json()) as {
          action: string;
          items?: { id: string; confirmNew?: boolean }[];
        };
        if (attempt === 1) {
          return HttpResponse.json({
            results: [
              {
                id: "prop-1",
                outcome: "saved",
                status: "approved",
                artifactId: "art-1",
                alwaysOn: true,
              },
              {
                id: "prop-2",
                outcome: "similar_exists",
                status: "failed",
                error: {
                  code: "conflict",
                  message: "A similar memory already exists.",
                },
              },
            ],
            pending: 2,
          });
        }
        if (attempt === 2) {
          return HttpResponse.error();
        }
        return HttpResponse.json({
          results: (payload.items ?? []).map((item) => ({
            id: item.id,
            outcome: "saved",
            status: "approved",
            artifactId: `art-${item.id}`,
            alwaysOn: false,
          })),
          pending: 1,
        });
      }),
    );

    mount("/memory/review");
    await screen.findByRole("heading", {
      name: "Write release notes for the reader",
    });

    fireEvent.click(
      screen.getByLabelText("Select Write release notes for the reader"),
    );
    fireEvent.click(screen.getByLabelText("Select Standing rule 2"));
    fireEvent.click(
      screen.getByRole("button", { name: /Import selected \(2\)/ }),
    );

    // Always-on confirmation modal shows character budget.
    expect(
      await screen.findByRole("heading", {
        name: "Use these memories automatically?",
      }),
    ).toBeVisible();
    expect(screen.getByText(/100,000 characters/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Import 2" }));

    // Partial success keeps prop-2 pending with Save as new action.
    expect(
      await screen.findByText(
        /1 saved privately\. A similar memory already exists\./,
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Save as new" })).toBeVisible();

    // Network drop triggers Approval status unknown state.
    fireEvent.click(screen.getByRole("button", { name: "Save as new" }));
    expect(await screen.findByText("Approval status unknown")).toBeVisible();

    // Check status recovers to review view.
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    expect(
      await screen.findByRole("heading", { name: "Suggested memories" }),
    ).toBeVisible();
  });

  it("hides mutation buttons when not an interactive human browser session", async () => {
    serve({ bootstrap: true, method: "pat", readOnly: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(makeBatch(2))),
    );

    mount("/memory/review");
    expect(await screen.findByText("Rule 1 of 2")).toBeVisible();
    expect(
      screen.getByText(/Sign in with a browser session to edit/i),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Import rule" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Dismiss all" })).toBeNull();
  });
});

describe("#5643 Slice 3B web import flow & receipt recovery (flag ON)", () => {
  it("masks pasted summary on-device, sends one idempotent packet, and checks receipt on return", async () => {
    serve({ bootstrap: true, hosted: true, hostedAi: true });
    let capturedKey: string | null = null;
    server.use(
      http.get(`*${R.memoryProposals}`, () =>
        HttpResponse.json({ batches: [] }),
      ),
      http.post(`*${R.memoryProposalsDistill}`, async ({ request }) => {
        capturedKey = request.headers.get("Idempotency-Key");
        return HttpResponse.json(
          {
            batchId: "batch-new",
            staged: [{ id: "p-1", title: "Release notes", redactionCount: 1 }],
            skipped: [],
            pending: 1,
            receiptId: capturedKey ?? "rec_test",
          },
          { status: 201 },
        );
      }),
    );

    mount("/memory/import");
    const claudeBtn = await screen.findByRole("button", { name: "Claude" });

    // Switch channels and verify honest capability copy.
    fireEvent.click(claudeBtn);
    expect(
      screen.getByText("Claude · Prompt or summary · Compatible exports only"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "ChatGPT" }));
    expect(
      screen.getByText(
        "ChatGPT · Prompt or summary · conversations.json supported",
      ),
    ).toBeVisible();

    // Try sample and mask & preview.
    fireEvent.click(screen.getByRole("button", { name: "Try sample" }));
    fireEvent.click(screen.getByRole("button", { name: "Mask & preview" }));

    expect(
      await screen.findByRole("heading", {
        name: "Review what leaves this device",
      }),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Only the selected excerpts and their labels will be sent/,
      ),
    ).toBeVisible();
    expect(screen.getByText(/Uses your Assistant credits\./)).toBeVisible();
    expect(
      screen.getByText(
        "Check for sensitive details before sending. You'll review each suggestion before saving it.",
      ),
    ).toBeVisible();
    expect(screen.getByText(/About \d+ \/ 64 KiB/)).toBeVisible();
    // Email address is masked before previewing/sending.
    expect(screen.queryByText(/sample@example\.org/)).toBeNull();

    // Remove and undo removal.
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(
      screen.getByRole("button", { name: "Suggest memories" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Undo removal" }));
    expect(
      screen.getByRole("button", { name: "Suggest memories" }),
    ).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Suggest memories" }));
    expect(await screen.findByText("1 suggested memory")).toBeVisible();
    expect(capturedKey).toMatch(/^rec_/);
  });

  it("groups multi-paragraph pasted sources with character/excerpt counts and visible end markers (DoR v14-v16)", async () => {
    serve({ bootstrap: true, hosted: true, hostedAi: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () =>
        HttpResponse.json({ batches: [] }),
      ),
    );

    const multiParagraph = [
      "Release note guidelines",
      "Please lead with what changed for the user and keep each note to one sentence. Start from the change someone can actually see, and group commits by the task the reader wants to complete.",
      "Audience and access: check who gets the change. If an owner can set a rule but a member can only see the result, write two short notes under the appropriate headings using labels on the screen.",
      "Evidence before publishing: verify in a running build across fresh and existing workspaces, with feature flags both on and off, and omit internal ticket IDs and test accounts such as leak@example.org.",
      "Final handoff: read the notes aloud once, keep one action per note, and leave announcements in draft until audience and dates are confirmed.",
    ].join("\n\n");

    mount("/memory/import");
    const textarea = await screen.findByLabelText("Paste a summary");
    fireEvent.change(textarea, { target: { value: multiParagraph } });
    fireEvent.click(screen.getByRole("button", { name: "Mask & preview" }));

    expect(
      await screen.findByRole("heading", {
        name: "Review what leaves this device",
      }),
    ).toBeVisible();
    expect(screen.getByText("Release note guidelines")).toBeVisible();
    expect(
      screen.getByText(/characters · \d+ excerpts sent together/),
    ).toBeVisible();
    const region = screen.getByRole("region", { name: "Full source text" });
    expect(region.textContent).toContain("Final handoff:");
    expect(region.textContent).not.toContain("leak@example.org");
    // In jsdom (scrollHeight === clientHeight === 0), end marker resolves to "End of source".
    expect(screen.getByText("End of source")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Suggest memories" }),
    ).toBeEnabled();
  });

  it("optimistically removes a dismissed suggestion and rolls back cleanly on server refusal", async () => {
    serve({ bootstrap: true });
    const batch = makeBatch(2);
    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(batch)),
      http.post(`*${R.memoryProposalsReview}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "internal",
              message: "Could not dismiss right now.",
            },
          },
          { status: 500 },
        ),
      ),
    );

    mount("/memory/review");
    await screen.findByRole("heading", {
      name: "Write release notes for the reader",
    });

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(
      await screen.findByText("Could not dismiss right now."),
    ).toBeVisible();
    // Rolled back cleanly so the suggestion remains visible.
    expect(
      screen.getByRole("heading", {
        name: "Write release notes for the reader",
      }),
    ).toBeVisible();
  });

  it("resets scroll progress from End of rule after cancelling Dismiss all", async () => {
    serve({ bootstrap: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(makeBatch(2))),
    );

    const origScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollHeight",
    );
    const origClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.classList?.contains("oa-mi-full13")
          ? 800
          : (origScrollHeight?.get?.call(this) ?? 0);
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.classList?.contains("oa-mi-full13")
          ? 200
          : (origClientHeight?.get?.call(this) ?? 0);
      },
    });

    try {
      mount("/memory/review");
      const reader = await screen.findByLabelText("Full rule");
      expect(
        await screen.findByText("Scroll for more · 25% shown"),
      ).toBeVisible();

      reader.scrollTop = 600;
      fireEvent.scroll(reader);
      expect(await screen.findByText("End of rule")).toBeVisible();

      fireEvent.click(
        screen.getAllByRole("button", {
          name: "Dismiss all",
        })[0] as HTMLElement,
      );
      expect(
        await screen.findByText("Dismiss all 2 suggestions?"),
      ).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(
        await screen.findByText("Scroll for more · 25% shown"),
      ).toBeVisible();
      expect(screen.queryByText("End of rule")).toBeNull();
      expect(screen.getByLabelText("Full rule").scrollTop).toBe(0);
    } finally {
      if (origScrollHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollHeight",
          origScrollHeight,
        );
      }
      if (origClientHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "clientHeight",
          origClientHeight,
        );
      }
    }
  });

  it("shows self-hosted billing wording and recovers a stored receipt on return", async () => {
    serve({ bootstrap: true, hosted: false, hostedAi: true });
    const receipt: MemoryDistillReceipt = {
      receiptId: "rec_saved_123456",
      status: "completed",
      result: {
        batchId: "batch-rec",
        staged: [{ id: "p-1", title: "Saved", redactionCount: 0 }],
        skipped: [],
        pending: 1,
        receiptId: "rec_saved_123456",
      },
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:01:00.000Z",
      expiresAt: "2026-12-31T00:00:00.000Z",
    };
    window.localStorage.setItem(
      `oa:memory-distill-receipt:${window.location.host}:${fixtures.me.user.id}`,
      JSON.stringify({
        receiptId: receipt.receiptId,
        createdAt: receipt.createdAt,
      }),
    );

    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(makeBatch(1))),
      http.get("*/api/v1/memory/proposals/distill/:receiptId", () =>
        HttpResponse.json(receipt),
      ),
    );

    mount("/memory/import");
    expect(await screen.findByText("Check your import")).toBeVisible();
    expect(screen.getByText(/Receipt rec_saved_123456/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    expect(await screen.findByText("1 suggested memory")).toBeVisible();
  });

  it("shows Processing unavailable when agents.hosted_ai is off", async () => {
    serve({ bootstrap: true, hosted: false, hostedAi: false });
    server.use(
      http.get(`*${R.memoryProposals}`, () =>
        HttpResponse.json({ batches: [] }),
      ),
    );

    mount("/memory/import");
    fireEvent.click(await screen.findByRole("button", { name: "Try sample" }));
    fireEvent.click(screen.getByRole("button", { name: "Mask & preview" }));
    expect(
      await screen.findByText(/Subject to workspace usage limits\./),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Suggest memories" }));
    expect(await screen.findByText("Processing unavailable")).toBeVisible();
  });

  it("shows the waiting batch card in Memory and Inbox when flag is on", async () => {
    serve({ bootstrap: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(makeBatch(4))),
    );

    mount("/memory");
    expect(await screen.findByText("4 suggested memories")).toBeVisible();
    cleanup();

    mount("/inbox");
    expect(await screen.findByText("4 suggested memories")).toBeVisible();
    // Unified waiting group: shows 1 waiting, suppresses Settled / Nothing is waiting on you.
    expect(screen.getByText("1 waiting")).toBeVisible();
    expect(screen.queryByText("0 waiting")).toBeNull();
    expect(screen.queryByText("Settled")).toBeNull();
    expect(screen.queryByText("Nothing is waiting on you.")).toBeNull();

    // Switching to Approvals pill keeps the private batch visible with no Settled/0 results.
    const approvalsBtn = screen.getByRole("button", { name: /Approvals\s*1/i });
    fireEvent.click(approvalsBtn);
    expect(await screen.findByText("4 suggested memories")).toBeVisible();
    expect(screen.getByText("1 waiting")).toBeVisible();
    expect(screen.queryByText("0 results")).toBeNull();
    expect(screen.queryByText("Settled")).toBeNull();

    // Switching back to All pill also keeps the private batch visible.
    const allBtn = screen.getByRole("button", { name: /^All\s*1/i });
    fireEvent.click(allBtn);
    expect(await screen.findByText("4 suggested memories")).toBeVisible();
    expect(screen.getByText("1 waiting")).toBeVisible();
    expect(screen.queryByText("Settled")).toBeNull();
  });

  it("blocks new import entry when pending proposals already exist", async () => {
    serve({ bootstrap: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () => HttpResponse.json(makeBatch(15))),
    );

    mount("/memory/import");
    expect(
      await screen.findByText("Finish your current import first."),
    ).toBeVisible();
    expect(screen.getByText("15 suggested memories")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try sample" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mask & preview" })).toBeNull();
  });

  it("rejects oversized ZIP and JSON exports before reading file bytes", async () => {
    serve({ bootstrap: true });
    server.use(
      http.get(`*${R.memoryProposals}`, () =>
        HttpResponse.json({ batches: [] }),
      ),
    );

    mount("/memory/import");
    fireEvent.click(await screen.findByRole("button", { name: "Export ZIP" }));

    const input = screen.getByLabelText("Choose export file");
    const bigZip = new File(["x"], "huge.zip", { type: "application/zip" });
    Object.defineProperty(bigZip, "size", { value: 65 * 1024 * 1024 });
    const arrayBufferSpy = vi.spyOn(bigZip, "arrayBuffer");
    fireEvent.change(input, { target: { files: [bigZip] } });

    expect(await screen.findByText(/max 64 MiB/i)).toBeVisible();
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    const bigJson = new File(["{}"], "huge.json", { type: "application/json" });
    Object.defineProperty(bigJson, "size", { value: 33 * 1024 * 1024 });
    const textSpy = vi.spyOn(bigJson, "text");
    fireEvent.change(input, { target: { files: [bigJson] } });

    expect(await screen.findByText(/max 32 MiB/i)).toBeVisible();
    expect(textSpy).not.toHaveBeenCalled();
  });

  it("allows clearing an unknown receipt and classifies 409 batch_full and 503 ai_unavailable accurately", async () => {
    serve({ bootstrap: true, hosted: true, hostedAi: true });
    const unknownReceipt: MemoryDistillReceipt = {
      receiptId: "rec_unknown_1234",
      status: "unknown",
      errorMessage: "Outcome could not be confirmed after timeout.",
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:05:00.000Z",
      expiresAt: "2026-12-31T00:00:00.000Z",
    };
    window.localStorage.setItem(
      `oa:memory-distill-receipt:${window.location.host}:${fixtures.me.user.id}`,
      JSON.stringify({
        receiptId: unknownReceipt.receiptId,
        createdAt: unknownReceipt.createdAt,
      }),
    );

    let distillCall = 0;
    server.use(
      http.get(`*${R.memoryProposals}`, () =>
        HttpResponse.json({ batches: [] }),
      ),
      http.get("*/api/v1/memory/proposals/distill/:receiptId", () =>
        HttpResponse.json(unknownReceipt),
      ),
      http.post(`*${R.memoryProposalsDistill}`, () => {
        distillCall++;
        if (distillCall === 1) {
          return HttpResponse.json(
            {
              error: {
                code: "ai_unavailable",
                message: "Assistant temporarily unavailable.",
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "Batch is full.",
              details: { reason: "batch_full" },
            },
          },
          { status: 409 },
        );
      }),
    );

    mount("/memory/import");
    await screen.findByText("Check your import");
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    expect(
      await screen.findByText("Outcome could not be confirmed after timeout."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    await screen.findByRole("button", { name: "Try sample" });

    // 503 ai_unavailable stays on preview instead of showing receipt card.
    fireEvent.click(screen.getByRole("button", { name: "Try sample" }));
    fireEvent.click(screen.getByRole("button", { name: "Mask & preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Suggest memories" }));
    expect(
      await screen.findByText("Assistant temporarily unavailable."),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Review what leaves this device" }),
    ).toBeVisible();

    // 409 batch_full clears receipt and sends user back to web view.
    fireEvent.click(screen.getByRole("button", { name: "Suggest memories" }));
    expect(
      await screen.findByText(/already has 15 pending suggestions/i),
    ).toBeVisible();
    expect(screen.queryByText("Check your import")).toBeNull();
  });

  it("refetches proposals on stale_edit and blocks guests on /memory/review", async () => {
    serve({ bootstrap: true });
    let gets = 0;
    server.use(
      http.get(`*${R.memoryProposals}`, () => {
        gets++;
        return HttpResponse.json(makeBatch(2));
      }),
      http.post(`*${R.memoryProposalsReview}`, () =>
        HttpResponse.json({
          results: [
            {
              id: "prop-1",
              outcome: "stale_edit",
              status: "failed",
              error: {
                code: "conflict",
                message: "This proposal changed elsewhere.",
              },
            },
          ],
          pending: 2,
        }),
      ),
    );

    mount("/memory/review");
    await screen.findByText("Rule 1 of 2");
    const getsBefore = gets;
    fireEvent.click(screen.getByRole("button", { name: "Import rule" }));
    expect(
      (await screen.findAllByText("This proposal changed elsewhere.")).length,
    ).toBeGreaterThanOrEqual(1);
    await waitFor(() => {
      expect(gets).toBeGreaterThan(getsBefore);
    });
    cleanup();

    // Guest / canConnect=false fails closed on /memory/review with zero proposals requests.
    const guestHits = vi.fn();
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
          flags: {
            ...fixtures.me.flags,
            "memory.enabled": true,
            [CONTEXT_BOOTSTRAP_FLAG]: true,
          },
          canConnect: false,
        }),
      ),
      http.get(`*${R.memoryProposals}`, () => {
        guestHits();
        return HttpResponse.json(makeBatch(2));
      }),
    );

    mount("/memory/review");
    expect(
      await screen.findByText("Memory is unavailable for this account."),
    ).toBeVisible();
    expect(guestHits).not.toHaveBeenCalled();
  });
});

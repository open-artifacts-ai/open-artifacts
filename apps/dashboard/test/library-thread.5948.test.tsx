import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryAudience,
  type LibraryThread,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { HostedAssistantSettingsCard } from "../src/ai/HostedAssistantSettingsCard";
import { libraryThreadQk } from "../src/api/libraryThread";
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

const nowIso = () => new Date().toISOString();

const makeMe = (opts: {
  hosted?: boolean;
  thread?: boolean;
  role?: "owner" | "admin" | "member" | "guest";
}) => ({
  ...fixtures.me,
  canConnect: true,
  user: {
    ...fixtures.me.user,
    role: opts.role ?? "owner",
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

const draftThread = (): LibraryThread => ({
  status: "answered",
  entries: [
    {
      id: "entryUser1",
      seq: 1,
      role: "user",
      body: "Draft a launch note",
      status: "answered",
      createdAt: nowIso(),
    },
    {
      id: "entryAsst1",
      seq: 2,
      role: "assistant",
      body: "Here is a draft.",
      replyTo: 1,
      drafted: true,
      createdAt: nowIso(),
    },
  ],
  hasEarlier: false,
  summarized: false,
  draft: {
    id: "mockDraft1111111",
    revision: 1,
    format: "doc",
    title: "Launch note",
    content: "We ship on Monday.",
  },
  steps: [],
  pending: [],
  unread: false,
  empty: false,
});

const workingThread = (): LibraryThread => ({
  status: "working",
  entries: [
    {
      id: "entryRun1",
      seq: 1,
      role: "user",
      body: "Compare the last three launch reviews",
      status: "working",
      createdAt: nowIso(),
    },
  ],
  hasEarlier: false,
  summarized: false,
  draft: null,
  steps: ["Searched “launch review”", "Read October launch review"],
  pending: [],
  unread: false,
  empty: false,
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

const folderDest: LibraryDestination = {
  label: "Q4 Launch",
  folderId: "FldQ4Launch11111",
  readOnly: false,
};

function renderPanel(opts: {
  hosted?: boolean;
  threadFlag?: boolean;
  destination?: LibraryDestination;
  open?: boolean;
}) {
  lastClient.setQueryData(
    qk.me,
    makeMe({ hosted: opts.hosted ?? false, thread: opts.threadFlag ?? true }),
  );
  const onOpenChange = vi.fn();
  const result = render(
    <LibraryAssistant
      destination={opts.destination ?? libraryDest}
      docs
      slides
      open={opts.open ?? true}
      onOpenChange={onOpenChange}
      hidden={false}
      onCreated={vi.fn()}
    />,
    { wrapper },
  );
  return { ...result, onOpenChange };
}

describe("LibraryThreadAssistant flag gating and modes (#5948)", () => {
  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "renders the existing one-shot panel untouched when ai.library_thread is off (%s)",
    async (_label, hosted) => {
      const threadReads = vi.fn();
      server.use(
        http.get("*/api/v1/assistant/thread", () => {
          threadReads();
          return HttpResponse.json(emptyThread());
        }),
      );
      renderPanel({ hosted, threadFlag: false });
      const panel = within(screen.getByRole("dialog"));
      expect(panel.getByLabelText("Prompt")).toBeTruthy();
      expect(panel.queryByLabelText("Message @Assistant")).toBeNull();
      await waitFor(() => expect(lastClient.isFetching()).toBe(0));
      expect(threadReads).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "renders the single-thread panel with zero new-chat or erase controls when flag is on (%s)",
    async (_label, hosted) => {
      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(emptyThread()),
        ),
      );
      renderPanel({ hosted, threadFlag: true });
      const panel = within(screen.getByRole("dialog"));
      expect(panel.getByLabelText("Message @Assistant")).toBeTruthy();
      expect(await panel.findByText("What changed recently?")).toBeTruthy();
      expect(panel.queryByText(/new chat/i)).toBeNull();
      expect(panel.queryByText(/erase/i)).toBeNull();
      if (hosted) {
        expect(panel.getByRole("button", { name: /model/i })).toBeTruthy();
      } else {
        expect(panel.getByText(/Self-hosted/)).toBeTruthy();
        expect(panel.queryByRole("button", { name: /model/i })).toBeNull();
      }
    },
  );
});

describe("LibraryThreadAssistant optimistic updates and rollback (#5948)", () => {
  it("optimistically appends a sent message and rolls back with error feedback on failure", async () => {
    const gate = deferred();
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(emptyThread()),
      ),
      http.post("*/api/v1/assistant/thread/messages", async () => {
        await gate.promise;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    const input = (await panel.findByLabelText(
      "Message @Assistant",
    )) as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: "Where did pricing land?" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

    // Optimistic state: bubble appears immediately and composer clears.
    expect(panel.getByText("Where did pricing land?")).toBeTruthy();
    expect(input.value).toBe("");

    // Server fails -> rollback restores composer text, removes optimistic bubble, shows error.
    gate.resolve();
    const alert = await panel.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t send");
    expect(input.value).toBe("Where did pricing land?");
    expect(document.querySelector(".oa-lib-bubble")).toBeNull();
  });

  it("optimistically stops a running turn and rolls back on failure", async () => {
    const gate = deferred();
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(workingThread()),
      ),
      http.post("*/api/v1/assistant/thread/stop", async () => {
        await gate.promise;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    const stopBtn = await panel.findByRole("button", { name: "Stop" });

    fireEvent.click(stopBtn);

    // Optimistic stop: shows stopped banner and hides Stop immediately.
    expect(panel.getByText("Stopped. Nothing was saved.")).toBeTruthy();
    expect(panel.queryByRole("button", { name: "Stop" })).toBeNull();

    // Server refuses -> rolls back to running state and shows visible error.
    gate.resolve();
    const alert = await panel.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t stop");
    expect(await panel.findByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("optimistically hides the draft during promote and rolls back on failure", async () => {
    const gate = deferred();
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(draftThread()),
      ),
      http.get("*/api/v1/ai/library/audience", () =>
        HttpResponse.json({ audience: "private" satisfies LibraryAudience }),
      ),
      http.post("*/api/v1/assistant/thread/promote", async () => {
        await gate.promise;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    const createBtn = (await panel.findByRole("button", {
      name: "Create Doc",
    })) as HTMLButtonElement;
    await waitFor(() => expect(createBtn.disabled).toBe(false));

    fireEvent.click(createBtn);

    // Optimistic creating indicator replaces draft card while in flight.
    expect(panel.getByText("Creating Doc in Library…")).toBeTruthy();
    expect(panel.queryByRole("button", { name: "Create Doc" })).toBeNull();

    // Server fails -> restores draft card and shows alert.
    gate.resolve();
    const alert = await panel.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t create");
    expect(
      await panel.findByRole("button", { name: "Create Doc" }),
    ).toBeTruthy();
  });

  it("optimistically discards the draft and restores it if the server refuses", async () => {
    const gate = deferred();
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(draftThread()),
      ),
      http.get("*/api/v1/ai/library/audience", () =>
        HttpResponse.json({ audience: "private" satisfies LibraryAudience }),
      ),
      http.delete("*/api/v1/assistant/thread/draft", async () => {
        await gate.promise;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    const discardBtn = await panel.findByRole("button", { name: "Discard" });

    fireEvent.click(discardBtn);
    expect(panel.queryByRole("button", { name: "Discard" })).toBeNull();

    gate.resolve();
    const alert = await panel.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t discard");
    expect(await panel.findByRole("button", { name: "Discard" })).toBeTruthy();
  });

  it("gates shared folder creation on the audience checkbox and resets folder chip across folders", async () => {
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(draftThread()),
      ),
      http.get("*/api/v1/ai/library/audience", () =>
        HttpResponse.json({ audience: "folder" satisfies LibraryAudience }),
      ),
    );
    const { rerender } = renderPanel({
      threadFlag: true,
      destination: folderDest,
    });
    const panel = within(screen.getByRole("dialog"));
    const createBtn = (await panel.findByRole("button", {
      name: "Create Doc",
    })) as HTMLButtonElement;
    await panel.findByText("Q4 Launch · Shared folder");
    expect(createBtn.disabled).toBe(true);

    // Dismiss Q4 Launch folder chip.
    fireEvent.click(
      panel.getByRole("button", { name: "Remove Q4 Launch folder" }),
    );
    expect(panel.queryByText("Q4 Launch folder")).toBeNull();

    // Switching to another folder shows the new folder's chip.
    rerender(
      <LibraryAssistant
        destination={{
          label: "Design",
          folderId: "FldDesign2222222",
          readOnly: false,
        }}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
    );
    expect(panel.getByText("Design folder")).toBeTruthy();
  });

  it("keeps a failed agent reply isolated from newly typed text so the next send never targets the wrong agent", async () => {
    const sentPayloads: Array<{ prompt: string; to?: { name: string } }> = [];
    const firstGate = deferred();
    const agentThread: LibraryThread = {
      status: "idle",
      entries: [
        {
          id: "entryAskAgent1",
          seq: 1,
          role: "user",
          body: "Are signup screens final?",
          status: "sent",
          sentTo: [{ name: "Design", state: "delivered" }],
          createdAt: nowIso(),
        },
        {
          id: "entryAgentRep1",
          seq: 2,
          role: "agent",
          agent: "Design",
          replyTo: 1,
          body: "Almost done.",
          saveable: true,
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
        HttpResponse.json(agentThread),
      ),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        const body = (await request.json()) as {
          prompt: string;
          to?: { name: string };
        };
        sentPayloads.push(body);
        if (sentPayloads.length === 1) {
          await firstGate.promise;
          return new HttpResponse(null, { status: 503 });
        }
        return HttpResponse.json(
          { id: "mockMsgOk1111111", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    const input = (await panel.findByLabelText(
      "Message @Assistant",
    )) as HTMLTextAreaElement;

    // 1. Click Reply to Design -> targets Design.
    fireEvent.click(
      await panel.findByRole("button", { name: "Reply to Design" }),
    );
    expect(panel.getByText("To Design")).toBeTruthy();

    // 2. Send A to Design (held in flight).
    fireEvent.change(input, { target: { value: "Message A for Design" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    expect(input.value).toBe("");

    // 3. While A is in flight, type unrelated message B in composer.
    fireEvent.change(input, { target: { value: "Message B for Assistant" } });

    // 4. First send A fails -> composer keeps B with NO Design chip; A stays visible with Retry.
    firstGate.resolve();
    const alert = await panel.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t send");
    expect(input.value).toBe("Message B for Assistant");
    expect(
      panel.queryByRole("button", { name: "Remove To Design" }),
    ).toBeNull();
    expect(panel.getByText("Message A for Design")).toBeTruthy();

    // 5. Send B -> must NOT carry `to: { name: "Design" }`!
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(sentPayloads).toHaveLength(2));
    expect(sentPayloads[0]).toMatchObject({
      prompt: "Message A for Design",
      to: { name: "Design" },
    });
    expect(sentPayloads[1]).toMatchObject({
      prompt: "Message B for Assistant",
    });
    expect(sentPayloads[1].to).toBeUndefined();

    // 6. Retrying A explicitly still targets Design.
    fireEvent.click(panel.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(sentPayloads).toHaveLength(3));
    expect(sentPayloads[2]).toMatchObject({
      prompt: "Message A for Design",
      to: { name: "Design" },
    });
  });

  it("pins Create and Discard to draft revision, disables them while busy, and resets consent on revision change", async () => {
    let current = draftThread();
    const promoteBodies: Array<Record<string, unknown>> = [];
    const discardUrls: string[] = [];
    server.use(
      http.get("*/api/v1/assistant/thread", () => HttpResponse.json(current)),
      http.get("*/api/v1/ai/library/audience", () =>
        HttpResponse.json({ audience: "folder" satisfies LibraryAudience }),
      ),
      http.post("*/api/v1/assistant/thread/promote", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        promoteBodies.push(body);
        if (body.draftRevision === 1) {
          current = {
            ...current,
            draft: { ...current.draft!, revision: 2, content: "Updated v2." },
          };
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message: "A newer draft arrived. Review it before creating.",
                details: { reason: "draft_changed", revision: 2 },
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json({ id: "mockMadePage1111" }, { status: 201 });
      }),
      http.delete("*/api/v1/assistant/thread/draft", ({ request }) => {
        discardUrls.push(request.url);
        return HttpResponse.json({ ok: true });
      }),
    );

    renderPanel({ threadFlag: true, destination: folderDest });
    const panel = within(screen.getByRole("dialog"));
    const createBtn = (await panel.findByRole("button", {
      name: "Create Doc",
    })) as HTMLButtonElement;
    const box = (await panel.findByRole("checkbox")) as HTMLInputElement;
    fireEvent.click(box);
    expect(createBtn.disabled).toBe(false);

    // Promote sends draftRevision=1 -> server returns 409 draft_changed & refreshes to rev 2.
    fireEvent.click(createBtn);
    await panel.findByText("Updated v2.");
    expect(promoteBodies[0]).toMatchObject({
      draftId: "mockDraft1111111",
      draftRevision: 1,
    });
    // Consent checkbox must have reset for revision 2.
    expect((panel.getByRole("checkbox") as HTMLInputElement).checked).toBe(
      false,
    );
    expect(
      (panel.getByRole("button", { name: "Create Doc" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Discard pins draftId and revision=2 on the DELETE request.
    fireEvent.click(panel.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(discardUrls).toHaveLength(1));
    expect(discardUrls[0]).toContain("draftId=mockDraft1111111");
    expect(discardUrls[0]).toContain("revision=2");
  });

  it("correlates Save as page title by replyTo and only previews sources for private destinations", async () => {
    const queuedThread: LibraryThread = {
      status: "answered",
      entries: [
        {
          id: "entryPromptA1111",
          seq: 1,
          role: "user",
          body: "Summarize Q4 plan",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryPromptB2222",
          seq: 2,
          role: "user",
          body: "Unrelated private salary note",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryAnswerA3333",
          seq: 3,
          role: "assistant",
          replyTo: 1,
          body: "Ship on Friday.",
          saveable: true,
          sources: [{ id: "mockSecretPage11", title: "Private Compensation" }],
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
    let currentAudience: LibraryAudience = "private";
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(queuedThread),
      ),
      http.get("*/api/v1/ai/library/audience", () =>
        HttpResponse.json({ audience: currentAudience }),
      ),
    );

    const { rerender } = renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    fireEvent.click(await panel.findByRole("button", { name: "Save as page" }));

    // Title comes from replyTo=1 ("Summarize Q4 plan"), never from later seq 2.
    expect(
      panel.getAllByText("Summarize Q4 plan").length,
    ).toBeGreaterThanOrEqual(2);
    // Private destination preview shows the exact appended Sources section.
    await panel.findByText("Library · Only me");
    const previewCard = () =>
      within(document.querySelector(".oa-lib-preview") as HTMLElement);
    expect(previewCard().getByText("Sources")).toBeTruthy();
    expect(previewCard().getByText("Private Compensation")).toBeTruthy();

    // Switching to a shared folder omits sources from the preview before confirmation.
    currentAudience = "folder";
    rerender(
      <LibraryAssistant
        destination={folderDest}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
    );
    await panel.findByText("Q4 Launch · Shared folder");
    expect(previewCard().queryByText("Sources")).toBeNull();
    expect(previewCard().queryByText("Private Compensation")).toBeNull();
  });

  it("preserves intervening rows across sliding-window shifts and clears local history and preview on erase", async () => {
    const makeEntry = (seq: number, body: string) => ({
      id: `entrySeq${String(seq).padStart(8, "0")}`,
      seq,
      role: "user" as const,
      body,
      status: "answered" as const,
      createdAt: nowIso(),
    });
    let current: LibraryThread = {
      status: "answered",
      entries: [
        makeEntry(51, "Row 51"),
        makeEntry(52, "Row 52"),
        {
          id: "entryAns53000000",
          seq: 53,
          role: "assistant",
          replyTo: 52,
          body: "Answer 53",
          saveable: true,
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
      http.get("*/api/v1/assistant/thread", ({ request }) => {
        if (new URL(request.url).searchParams.has("before")) {
          return HttpResponse.json({
            ...emptyThread(),
            empty: false,
            hasEarlier: false,
            entries: [makeEntry(49, "Row 49"), makeEntry(50, "Row 50")],
          });
        }
        return HttpResponse.json(current);
      }),
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    await panel.findByText("Row 51");

    // Load earlier rows 49-50 (exhausts earlier pages).
    fireEvent.click(
      panel.getByRole("button", { name: "Show earlier messages" }),
    );
    await panel.findByText("Row 49");
    expect(panel.getByText("Row 50")).toBeTruthy();

    // Sliding window shifts forward so 51 drops out of the latest server page (now 52-54).
    current = {
      ...current,
      entries: [
        makeEntry(52, "Row 52"),
        {
          id: "entryAns53000000",
          seq: 53,
          role: "assistant",
          replyTo: 52,
          body: "Answer 53",
          saveable: true,
          createdAt: nowIso(),
        },
        makeEntry(54, "Row 54"),
      ],
    };
    await lastClient.invalidateQueries({ queryKey: libraryThreadQk });
    await panel.findByText("Row 54");
    // Row 51 must STILL be present (zero dropped intervening rows).
    expect(panel.getByText("Row 51")).toBeTruthy();
    expect(panel.getByText("Row 49")).toBeTruthy();

    // Open Save as page preview, then erase the thread -> both local history and preview clear!
    fireEvent.click(panel.getByRole("button", { name: "Save as page" }));
    expect(
      await panel.findByRole("button", { name: "Create Doc" }),
    ).toBeTruthy();

    current = emptyThread();
    lastClient.setQueryData<LibraryThread>(libraryThreadQk, emptyThread());
    await waitFor(() => expect(panel.queryByText("Row 49")).toBeNull());
    expect(panel.queryByText("Row 51")).toBeNull();
    expect(panel.queryByRole("button", { name: "Create Doc" })).toBeNull();
  });

  it("uses server-resolved saveTitle when replyTo prompt is outside the 50-row window and sends it on promote", async () => {
    const promoted: Array<Record<string, unknown>> = [];
    const windowWithoutRow1: LibraryThread = {
      status: "idle",
      entries: [
        {
          id: "entryFiller51000",
          seq: 51,
          role: "user",
          body: "Unrelated recent message",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryDelayed5200",
          seq: 52,
          role: "agent",
          agent: "Legal",
          replyTo: 1,
          body: "Legal signed off.",
          saveable: true,
          saveTitle: "Confidential Q1 merger brief",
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
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(windowWithoutRow1),
      ),
      http.get("*/api/v1/ai/library/audience", () =>
        HttpResponse.json({ audience: "folder" satisfies LibraryAudience }),
      ),
      http.post("*/api/v1/assistant/thread/promote", async ({ request }) => {
        promoted.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ id: "mockMadeOutWin11" }, { status: 201 });
      }),
    );

    renderPanel({ threadFlag: true, destination: folderDest });
    const panel = within(screen.getByRole("dialog"));
    fireEvent.click(await panel.findByRole("button", { name: "Save as page" }));

    // Preview shows exact server-resolved title before shared-folder confirmation.
    const preview = within(
      document.querySelector(".oa-lib-preview") as HTMLElement,
    );
    expect(preview.getAllByText("Confidential Q1 merger brief").length).toBe(2);
    expect(preview.queryByText("Saved answer")).toBeNull();

    fireEvent.click(await panel.findByRole("checkbox"));
    fireEvent.click(panel.getByRole("button", { name: "Create Doc" }));
    await waitFor(() => expect(promoted).toHaveLength(1));
    expect(promoted[0]).toMatchObject({
      entryId: "entryDelayed5200",
      title: "Confidential Q1 merger brief",
      audience: "folder",
    });
  });

  it("keeps Create, Discard, and Format disabled while Stop is in flight and if Stop fails", async () => {
    const firstStop = deferred();
    let stopAttempts = 0;
    let current: LibraryThread = {
      ...draftThread(),
      status: "working",
      steps: ["Revising draft"],
      entries: [
        ...draftThread().entries,
        {
          id: "entryRevise33333",
          seq: 3,
          role: "user",
          body: "Rewrite paragraph two",
          status: "working",
          createdAt: nowIso(),
        },
      ],
    };
    server.use(
      http.get("*/api/v1/assistant/thread", () => HttpResponse.json(current)),
      http.get("*/api/v1/ai/library/audience", () =>
        HttpResponse.json({ audience: "private" satisfies LibraryAudience }),
      ),
      http.post("*/api/v1/assistant/thread/stop", async () => {
        stopAttempts += 1;
        if (stopAttempts === 1) {
          await firstStop.promise;
          return new HttpResponse(null, { status: 503 });
        }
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
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    await panel.findByText("Library · Only me");
    const createBtn = panel.getByRole("button", {
      name: "Create Doc",
    }) as HTMLButtonElement;
    const discardBtn = panel.getByRole("button", {
      name: "Discard",
    }) as HTMLButtonElement;
    const formatSel = panel.getByLabelText("Format") as HTMLSelectElement;

    // Locked while turn is working.
    expect(createBtn.disabled).toBe(true);
    expect(discardBtn.disabled).toBe(true);
    expect(formatSel.disabled).toBe(true);

    // Click Stop while POST /stop is held -> controls MUST stay disabled!
    fireEvent.click(panel.getByRole("button", { name: "Stop" }));
    expect(createBtn.disabled).toBe(true);
    expect(discardBtn.disabled).toBe(true);
    expect(formatSel.disabled).toBe(true);

    // POST /stop fails -> server still working -> controls MUST remain disabled!
    firstStop.resolve();
    await panel.findByRole("alert");
    expect(createBtn.disabled).toBe(true);
    expect(discardBtn.disabled).toBe(true);
    expect(formatSel.disabled).toBe(true);

    // Second Stop succeeds and thread refreshes to stopped -> controls unlock.
    fireEvent.click(await panel.findByRole("button", { name: "Stop" }));
    await waitFor(() => expect(createBtn.disabled).toBe(false));
    expect(discardBtn.disabled).toBe(false);
    expect(formatSel.disabled).toBe(false);
  });

  it("renders selected page chips (capped at 5), allows removing them, and sends context.pageIds", async () => {
    const sent: Array<Record<string, unknown>> = [];
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(emptyThread()),
      ),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        sent.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(
          { id: "mockMsgPages1111", status: "delivered" },
          { status: 202 },
        );
      }),
    );
    const pages = Array.from({ length: 6 }, (_, i) => ({
      id: `PageId000000000${i}`,
      title: `Page ${i + 1}`,
    }));
    lastClient.setQueryData(qk.me, makeMe({ hosted: false, thread: true }));
    render(
      <LibraryAssistant
        destination={folderDest}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden
        selectedPages={pages}
        onCreated={vi.fn()}
      />,
      { wrapper },
    );
    const panel = within(screen.getByRole("dialog"));
    expect(await panel.findByText("Q4 Launch folder")).toBeTruthy();
    expect(panel.getByText("Page 1")).toBeTruthy();
    expect(panel.getByText("Page 5")).toBeTruthy();
    expect(panel.queryByText("Page 6")).toBeNull();

    // Remove Page 2 chip before sending -> remaining 4 pageIds are sent (plus Page 6 promoted into top 5).
    fireEvent.click(panel.getByRole("button", { name: "Remove Page 2" }));
    expect(panel.queryByText("Page 2")).toBeNull();
    const input = panel.getByLabelText("Message @Assistant");
    fireEvent.change(input, { target: { value: "Compare these" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      prompt: "Compare these",
      context: {
        folderId: folderDest.folderId,
        pageIds: [
          "PageId0000000000",
          "PageId0000000002",
          "PageId0000000003",
          "PageId0000000004",
          "PageId0000000005",
        ],
      },
    });
  });

  it("sets full title on long page chips and preserves context.pageIds + folderId on Retry", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;
    let currentThread: LibraryThread = emptyThread();
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(currentThread),
      ),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        sent.push(body);
        calls += 1;
        if (calls === 1) {
          await firstGate;
          return HttpResponse.json({ error: "unavailable" }, { status: 503 });
        }
        if (calls === 2) {
          currentThread = {
            status: "failed",
            entries: [
              {
                id: "entryFailedPage1",
                seq: 1,
                role: "user",
                body: String(body.prompt),
                status: "failed",
                error: "Assistant couldn’t finish. Your message is kept.",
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
            { id: "entryFailedPage1", status: "delivered" },
            { status: 202 },
          );
        }
        return HttpResponse.json(
          { id: "entryRetryOk1111", status: "delivered" },
          { status: 202 },
        );
      }),
    );

    const longTitle =
      "Quarterly Enterprise Pricing & Margin Analysis With Very Long Title That Should Ellipsize";
    lastClient.setQueryData(qk.me, makeMe({ hosted: false, thread: true }));
    render(
      <LibraryAssistant
        destination={folderDest}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden
        selectedPages={[{ id: "LongPageId000001", title: longTitle }]}
        onCreated={vi.fn()}
      />,
      { wrapper },
    );

    const panel = within(screen.getByRole("dialog"));
    const chipText = await panel.findByText(longTitle);
    const chipEl = chipText.closest(".oa-lib-chip");
    expect(chipEl?.getAttribute("title")).toBe(longTitle);
    expect(chipText.tagName).toBe("SPAN");

    // 1. Client-side failed outgoing message: send -> move on to type newer text -> 503 -> remove chip -> Retry still sends original pageIds + folderId!
    const input = panel.getByLabelText("Message @Assistant");
    fireEvent.change(input, { target: { value: "Summarize pricing" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    fireEvent.change(input, { target: { value: "Unrelated draft" } });
    releaseFirst();
    const retryOutgoing = await panel.findByRole("button", { name: "Retry" });
    fireEvent.click(panel.getByRole("button", { name: `Remove ${longTitle}` }));
    expect(panel.queryByText(longTitle)).toBeNull();
    fireEvent.click(retryOutgoing);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({
      prompt: "Summarize pricing",
      context: {
        folderId: folderDest.folderId,
        pageIds: ["LongPageId000001"],
      },
    });

    // 2. Server-side failed turn: Retry also preserves the sent context (folderId + pageIds).
    const retryServer = await panel.findByRole("button", { name: "Retry" });
    fireEvent.click(retryServer);
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toMatchObject({
      prompt: "Summarize pricing",
      context: {
        folderId: folderDest.folderId,
        pageIds: ["LongPageId000001"],
      },
    });
  });

  it("matches Design fixes: replaced draft hides old body & suggestion, away sits after reply, nomatch shows closestPage & Search, loadfail uses Ask a follow-up", async () => {
    const sentAndDraft2: LibraryThread = {
      status: "answered",
      entries: [
        {
          id: "entrySentUser111",
          seq: 1,
          role: "user",
          body: "Ask Design if final",
          status: "answered",
          sentTo: [{ name: "Design", state: "queued" }],
          createdAt: nowIso(),
        },
        {
          id: "entrySentReply11",
          seq: 2,
          role: "assistant",
          replyTo: 1,
          body: "Sent to Design. Their reply will show here.",
          createdAt: nowIso(),
        },
        {
          id: "entryNoMatchAsk1",
          seq: 3,
          role: "user",
          body: "What was our churn forecast?",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryNoMatchRep1",
          seq: 4,
          role: "assistant",
          replyTo: 3,
          body: "No page you can open covers a churn forecast.",
          steps: ["Searched “churn forecast”"],
          closestPage: {
            id: "mockRetentPage11",
            title: "Retention notes, November",
          },
          searchTerm: "cancellations",
          createdAt: nowIso(),
        },
        {
          id: "entryDraftAsk111",
          seq: 5,
          role: "user",
          body: "Draft launch note",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryDraftRep111",
          seq: 6,
          role: "assistant",
          replyTo: 5,
          drafted: true,
          body: "Here is a draft.",
          createdAt: nowIso(),
        },
        {
          id: "entryDraftAsk222",
          seq: 7,
          role: "user",
          body: "Shorter",
          status: "answered",
          createdAt: nowIso(),
        },
        {
          id: "entryDraftRep222",
          seq: 8,
          role: "assistant",
          replyTo: 7,
          drafted: true,
          body: "Shortened.",
          createdAt: nowIso(),
        },
      ],
      hasEarlier: false,
      summarized: false,
      draft: {
        id: "mockDraft1111111",
        revision: 2,
        format: "doc",
        title: "Launch note",
        content: "Short version.",
      },
      steps: [],
      pending: [],
      unread: false,
      empty: false,
    };
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(sentAndDraft2),
      ),
    );
    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));

    // Fix #6: "Sent to Design..." appears BEFORE "Design is away...".
    const sentReply = await panel.findByText(
      "Sent to Design. Their reply will show here.",
    );
    const awayLine = panel.getByText(
      "Design is away. They get it when they are back.",
    );
    expect(
      Boolean(
        sentReply.compareDocumentPosition(awayLine) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    // Fix #1: No-match renders Closest page link and Search button before Ask an agent.
    expect(panel.getByText("Closest page")).toBeTruthy();
    expect(
      panel.getByRole("link", { name: "Retention notes, November" }),
    ).toBeTruthy();
    const searchBtn = panel.getByRole("button", {
      name: /Search “cancellations”/,
    });
    const askAgentBtn = panel.getByRole("button", { name: "Ask an agent" });
    expect(
      Boolean(
        searchBtn.compareDocumentPosition(askAgentBtn) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    // Fix #4 & #5: Replaced draft hides old "Here is a draft." body and hides "Make it shorter".
    expect(panel.getByText("Draft replaced by the one below")).toBeTruthy();
    expect(panel.queryByText("Here is a draft.")).toBeNull();
    expect(panel.queryByRole("button", { name: "Make it shorter" })).toBeNull();
  });

  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "never labels a live agent away on pending, shows away on queued, and clears away -> delivered on reconnect (#6024, %s)",
    async (_label, hosted) => {
      let currentState: "pending" | "queued" | "delivered" = "pending";
      const makeThread = (): LibraryThread => ({
        status: "answered",
        entries: [
          {
            id: "entryLiveProdAsk1",
            seq: 1,
            role: "user",
            body: "Ask Product about launch readiness",
            status: "answered",
            sentTo: [{ name: "Product", state: currentState }],
            createdAt: nowIso(),
          },
          {
            id: "entryLiveProdRep1",
            seq: 2,
            role: "assistant",
            replyTo: 1,
            body: "Sent to Product. Their reply will show here.",
            createdAt: nowIso(),
          },
        ],
        hasEarlier: false,
        summarized: false,
        draft: null,
        steps: [],
        pending: [{ agent: "Product", sentAt: nowIso() }],
        unread: false,
        empty: false,
      });
      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(makeThread()),
        ),
      );

      // 1. Live agent in-flight ("pending"): NEVER renders "Product is away...".
      renderPanel({ hosted, threadFlag: true });
      const panel = within(screen.getByRole("dialog"));
      await panel.findByText("Sent to Product. Their reply will show here.");
      expect(
        panel.queryByText("Product is away. They get it when they are back."),
      ).toBeNull();

      // 2. Truly away agent ("queued"): away banner IS shown accurately.
      currentState = "queued";
      await lastClient.invalidateQueries({ queryKey: ["assistant", "thread"] });
      expect(
        await panel.findByText(
          "Product is away. They get it when they are back.",
        ),
      ).toBeTruthy();

      // 3. Agent reconnects (away -> live "pending"): away banner clears immediately.
      currentState = "pending";
      await lastClient.invalidateQueries({ queryKey: ["assistant", "thread"] });
      await waitFor(() =>
        expect(
          panel.queryByText("Product is away. They get it when they are back."),
        ).toBeNull(),
      );

      // 4. Delivery acked ("delivered"): receipt shown, away banner stays absent.
      currentState = "delivered";
      await lastClient.invalidateQueries({ queryKey: ["assistant", "thread"] });
      expect(await panel.findByText("Delivered to Product")).toBeTruthy();
      expect(
        panel.queryByText("Product is away. They get it when they are back."),
      ).toBeNull();
    },
  );

  it("never labels a direct-to-agent live message away on pending and clears queued -> delivered (#6024)", async () => {
    let currentState: "pending" | "queued" | "delivered" = "pending";
    const makeDirectThread = (): LibraryThread => ({
      status: "idle",
      entries: [
        {
          id: "entryDirectProd1",
          seq: 1,
          role: "user",
          body: "Status update please",
          status: "sent",
          sentTo: [{ name: "Product", state: currentState }],
          createdAt: nowIso(),
        },
      ],
      hasEarlier: false,
      summarized: false,
      draft: null,
      steps: [],
      pending: [{ agent: "Product", sentAt: nowIso() }],
      unread: false,
      empty: false,
    });
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(makeDirectThread()),
      ),
    );

    renderPanel({ hosted: true, threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    await panel.findByText("Status update please");
    expect(
      panel.queryByText("Product is away. They get it when they are back."),
    ).toBeNull();

    currentState = "queued";
    await lastClient.invalidateQueries({ queryKey: ["assistant", "thread"] });
    expect(
      await panel.findByText(
        "Product is away. They get it when they are back.",
      ),
    ).toBeTruthy();

    currentState = "delivered";
    await lastClient.invalidateQueries({ queryKey: ["assistant", "thread"] });
    expect(await panel.findByText("Delivered to Product")).toBeTruthy();
    expect(
      panel.queryByText("Product is away. They get it when they are back."),
    ).toBeNull();
  });
});

describe("Settings Erase row (#5948)", () => {
  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "hides the Erase row when ai.library_thread is off (%s)",
    (_label, hosted) => {
      lastClient.setQueryData(qk.me, makeMe({ hosted, thread: false }));
      render(<HostedAssistantSettingsCard />, { wrapper });
      expect(screen.queryByText("Your Library conversation")).toBeNull();
      expect(
        screen.queryByRole("button", { name: /Erase history/ }),
      ).toBeNull();
    },
  );

  it("hides the Erase row for guests even when the flag is on", () => {
    lastClient.setQueryData(
      qk.me,
      makeMe({ hosted: true, thread: true, role: "guest" }),
    );
    render(<HostedAssistantSettingsCard />, { wrapper });
    expect(screen.queryByText("Your Library conversation")).toBeNull();
  });

  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "confirms, surfaces erase failure with Try again, then erases and reconciles cache (%s)",
    async (_label, hosted) => {
      let erasedOnServer = false;
      let shouldFail = true;
      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(erasedOnServer ? emptyThread() : draftThread()),
        ),
        http.delete("*/api/v1/assistant/thread", () => {
          if (shouldFail) {
            return HttpResponse.json(
              { error: { code: "ai_unavailable", message: "down" } },
              { status: 503 },
            );
          }
          erasedOnServer = true;
          return HttpResponse.json({ ok: true });
        }),
      );
      lastClient.setQueryData(qk.me, makeMe({ hosted, thread: true }));
      render(<HostedAssistantSettingsCard />, { wrapper });

      const trigger = (await screen.findByRole("button", {
        name: "Erase history…",
      })) as HTMLButtonElement;
      await waitFor(() => expect(trigger.disabled).toBe(false));
      expect(
        screen.getByText(
          "One lasting conversation with @Assistant, across your spaces.",
        ),
      ).toBeTruthy();

      fireEvent.click(trigger);
      const alertDialog = await screen.findByRole("alertdialog");
      expect(
        within(alertDialog).getByText("Erase your @Assistant history?"),
      ).toBeTruthy();

      // First attempt fails -> stays open with visible error and "Try again".
      fireEvent.click(
        within(alertDialog).getByRole("button", { name: "Erase history" }),
      );
      expect(
        await within(alertDialog).findByText(
          "Couldn’t erase. Nothing was removed.",
        ),
      ).toBeTruthy();
      const retry = within(alertDialog).getByRole("button", {
        name: "Try again",
      });

      // Retry succeeds -> closes dialog, shows toast, disables button, reconciles cache.
      shouldFail = false;
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(await screen.findByText("History erased")).toBeTruthy();
      expect(screen.getByText("Nothing to erase.")).toBeTruthy();
      expect(trigger.disabled).toBe(true);
      expect(
        lastClient.getQueryData<LibraryThread>(libraryThreadQk)?.empty,
      ).toBe(true);
    },
  );
});

describe("LibraryThreadAssistant failed-send scroll (#5999)", () => {
  const tallThread = (): LibraryThread => ({
    status: "answered",
    entries: Array.from({ length: 12 }, (_, idx) => {
      const seq = idx + 1;
      const isUser = seq % 2 === 1;
      return {
        id: `tallEntry${String(seq).padStart(7, "0")}`,
        seq,
        role: isUser ? ("user" as const) : ("assistant" as const),
        body: isUser
          ? `Question ${Math.ceil(seq / 2)}`
          : `Answer ${Math.ceil(seq / 2)}`,
        ...(isUser ? { status: "answered" as const } : { replyTo: seq - 1 }),
        createdAt: nowIso(),
      };
    }),
    hasEarlier: false,
    summarized: false,
    draft: null,
    steps: [],
    pending: [],
    unread: false,
    empty: false,
  });

  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "scrolls the failed Retry row into view when a send fails after typing a new message, and preserves manual scroll-up (%s)",
    async (_label, hosted) => {
      const firstGate = deferred();
      const retryGate = deferred();
      let posts = 0;
      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(tallThread()),
        ),
        http.post("*/api/v1/assistant/thread/messages", async () => {
          posts += 1;
          await (posts === 1 ? firstGate.promise : retryGate.promise);
          return new HttpResponse(null, { status: 503 });
        }),
      );

      renderPanel({ hosted, threadFlag: true });
      const panel = within(screen.getByRole("dialog"));
      await panel.findByText("Answer 6");

      const trail = document.querySelector(".oa-lib-trail") as HTMLDivElement;
      expect(trail).toBeTruthy();
      let height = 1200;
      Object.defineProperty(trail, "scrollHeight", {
        configurable: true,
        get: () => height,
      });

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
        const input = panel.getByLabelText(
          "Message @Assistant",
        ) as HTMLTextAreaElement;
        fireEvent.change(input, { target: { value: "First question" } });
        fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
        await waitFor(() => expect(posts).toBe(1));

        // User types a new message while first send is in flight, and failure grows trail height.
        fireEvent.change(input, { target: { value: "Second draft" } });
        trail.scrollTop = 700;
        height = 1280;

        firstGate.resolve();
        const alert = await panel.findByRole("alert");
        expect(alert.textContent).toContain("Couldn’t send");
        expect(trail.scrollTop).toBe(1280);
        expect(scrolledRows).toContain(alert);

        // Manual scroll-up stays put while reading earlier messages and editing the composer.
        trail.scrollTop = 40;
        fireEvent.change(input, { target: { value: "Edited second draft" } });
        expect(trail.scrollTop).toBe(40);

        // Clicking Retry and failing again (even if scrolled up in the meantime) scrolls the new row into view.
        fireEvent.click(panel.getByRole("button", { name: "Retry" }));
        await waitFor(() => expect(posts).toBe(2));
        trail.scrollTop = 0;
        height = 1320;
        retryGate.resolve();
        const retryAlert = await panel.findByRole("alert");
        expect(trail.scrollTop).toBe(1320);
        expect(scrolledRows[scrolledRows.length - 1]).toBe(retryAlert);
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      }
    },
  );

  it("scrolls an earlier failed outgoing row into view via scrollIntoView when another outgoing message sits below it", async () => {
    const firstGate = deferred();
    const secondGate = deferred();
    let posts = 0;
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(tallThread()),
      ),
      http.post("*/api/v1/assistant/thread/messages", async () => {
        posts += 1;
        await (posts === 1 ? firstGate.promise : secondGate.promise);
        return new HttpResponse(null, { status: 503 });
      }),
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    await panel.findByText("Answer 6");

    const trail = document.querySelector(".oa-lib-trail") as HTMLDivElement;
    Object.defineProperty(trail, "scrollHeight", {
      configurable: true,
      get: () => 1500,
    });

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
      const input = panel.getByLabelText("Message @Assistant");
      fireEvent.change(input, { target: { value: "First in-flight" } });
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
      await waitFor(() => expect(posts).toBe(1));

      fireEvent.change(input, { target: { value: "Second in-flight" } });
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
      await waitFor(() => expect(posts).toBe(2));

      // Keep composer non-empty so first failure renders its inline Retry row above Second in-flight.
      fireEvent.change(input, { target: { value: "Third draft" } });
      trail.scrollTop = 900;
      firstGate.resolve();
      const alert = await panel.findByRole("alert");
      expect(scrolledRows).toContain(alert);
      // Because Second in-flight sits below the failed row, we do not blindly scroll past it to 1500.
      expect(trail.scrollTop).toBe(900);
    } finally {
      secondGate.resolve();
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("nudges fractional scrollIntoView offsets on mid-list failures so top/bottom clearance is >= 0px", async () => {
    const firstGate = deferred();
    const secondGate = deferred();
    let posts = 0;
    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(tallThread()),
      ),
      http.post("*/api/v1/assistant/thread/messages", async () => {
        posts += 1;
        await (posts === 1 ? firstGate.promise : secondGate.promise);
        return new HttpResponse(null, { status: 503 });
      }),
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    await panel.findByText("Answer 6");

    const trail = document.querySelector(".oa-lib-trail") as HTMLDivElement;
    Object.defineProperty(trail, "scrollHeight", {
      configurable: true,
      get: () => 1500,
    });
    Object.defineProperty(trail, "clientHeight", {
      configurable: true,
      get: () => 500,
    });
    trail.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 600,
        left: 0,
        right: 500,
        width: 500,
        height: 500,
        x: 0,
        y: 100,
        toJSON: () => {},
      }) as DOMRect;

    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      if (this.classList.contains("oa-lib-result")) {
        // Simulate Chromium landing with a -0.48px subpixel top clip at scrollTop=413.
        trail.scrollTop = 413;
        this.getBoundingClientRect = () =>
          ({
            top: 99.52,
            bottom: 160.52,
            left: 16,
            right: 484,
            width: 468,
            height: 61,
            x: 16,
            y: 99.52,
            toJSON: () => {},
          }) as DOMRect;
      }
    };

    try {
      const input = panel.getByLabelText("Message @Assistant");
      fireEvent.change(input, { target: { value: "First in-flight" } });
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
      await waitFor(() => expect(posts).toBe(1));

      fireEvent.change(input, { target: { value: "Second in-flight" } });
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
      await waitFor(() => expect(posts).toBe(2));

      fireEvent.change(input, { target: { value: "Third draft" } });
      firstGate.resolve();
      await panel.findByRole("alert");
      // Math.floor(413 - (108 - 99.52)) = Math.floor(404.52) = 404 -> >=8px top clearance, 0 clip.
      expect(trail.scrollTop).toBe(404);
    } finally {
      secondGate.resolve();
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("keeps the failed Retry row in view when a delayed Show earlier messages settles after failure, while preserving normal Show earlier scroll", async () => {
    const earlierGate = deferred();
    const sendGate = deferred();
    let earlierCalls = 0;
    const baseThread = (): LibraryThread => ({
      ...tallThread(),
      hasEarlier: true,
    });
    server.use(
      http.get("*/api/v1/assistant/thread", async ({ request }) => {
        if (new URL(request.url).searchParams.has("before")) {
          earlierCalls += 1;
          if (earlierCalls === 2) await earlierGate.promise;
          return HttpResponse.json({
            ...emptyThread(),
            empty: false,
            hasEarlier: earlierCalls === 1,
            entries: [
              {
                id: `earlierRow${earlierCalls}00000`,
                seq: earlierCalls === 1 ? -1 : -2,
                role: "user" as const,
                body: `Earlier message ${earlierCalls}`,
                status: "answered" as const,
                createdAt: nowIso(),
              },
            ],
          });
        }
        return HttpResponse.json(baseThread());
      }),
      http.post("*/api/v1/assistant/thread/messages", async () => {
        await sendGate.promise;
        return new HttpResponse(null, { status: 503 });
      }),
    );

    renderPanel({ threadFlag: true });
    const panel = within(screen.getByRole("dialog"));
    await panel.findByText("Answer 6");

    const trail = document.querySelector(".oa-lib-trail") as HTMLDivElement;
    const baseBubbles = trail.querySelectorAll(".oa-lib-bubble").length;
    Object.defineProperty(trail, "scrollHeight", {
      configurable: true,
      get: () => {
        const extraBubbles =
          trail.querySelectorAll(".oa-lib-bubble").length - baseBubbles;
        const alerts = trail.querySelectorAll(".oa-lib-result").length;
        return 1200 + extraBubbles * 400 + alerts * 100;
      },
    });

    // 1. Normal Show earlier messages preserves reading position at top (0 -> +400px prepended -> scrollTop=400).
    trail.scrollTop = 0;
    fireEvent.click(
      panel.getByRole("button", { name: "Show earlier messages" }),
    );
    await panel.findByText("Earlier message 1");
    expect(trail.scrollTop).toBe(400);

    // 2. Click Show earlier messages again (held in flight while scrolled at top),
    // then send & fail a message before earlierThread resolves -> delayed prepend keeps bottom in view!
    trail.scrollTop = 0;
    fireEvent.click(
      panel.getByRole("button", { name: "Show earlier messages" }),
    );
    await waitFor(() => expect(earlierCalls).toBe(2));

    const input = panel.getByLabelText("Message @Assistant");
    fireEvent.change(input, { target: { value: "Will fail during prepend" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    fireEvent.change(input, { target: { value: "Next message" } });
    sendGate.resolve();
    await panel.findByRole("alert");
    // Failure scrolled to bottom (2 bubbles added + 1 alert = 1200 + 800 + 100 = 2100).
    // Simulate clamped bottom scroll offset (clientHeight=500 -> scrollTop=1600, fromEnd=500).
    expect(trail.scrollTop).toBe(2100);
    trail.scrollTop = 1600;

    // Now delayed Show earlier resolves and prepends +400px -> scrollHeight becomes 2500.
    // Must stay pinned at bottom (2500 - 500 = 2000), NOT reset to stale pre-failure anchor (2500 - 1600 = 900)!
    earlierGate.resolve();
    await panel.findByText("Earlier message 2");
    expect(trail.scrollTop).toBe(2000);
  });
});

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

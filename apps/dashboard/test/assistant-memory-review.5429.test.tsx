import type { SystemAsk } from "@oa/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import * as system from "../src/api/systemAsks";
import { inboxKey } from "../src/foryou/api";
import { PrivateReview } from "../src/inbox/PrivateReview";
import { installHarness, lastClient, wrapper } from "./harness";

installHarness();
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(sessionStorage))
    if (key.startsWith("oa:watch-check:")) sessionStorage.removeItem(key);
});

const owner = { kind: "user" as const, id: "owner", me: true, name: "Leo" };
function fixture(passkey = false): SystemAsk {
  return {
    id: "forget_7K2F",
    kind: "assistant_memory_forget",
    createdAt: new Date().toISOString(),
    artifactId: null,
    memoryReview: {
      title: "<img src=x>",
      version: 4,
      scope: "Personal memory",
      noteId: "mem_9D23",
      state: "proposal",
    },
    ask: {
      question: "Forget this memory?",
      irreversible: true,
      decider: owner,
      role: "decide",
      to: [owner],
      expiresAt: new Date(Date.now() + 480000).toISOString(),
      ...(passkey ? { confirm: "passkey" as const } : {}),
      options: [
        { id: "approve_once", label: "Approve once", action: "delete" },
        { id: "cancel", label: "Cancel" },
      ],
      closed: false,
    },
  };
}
function mount(card: SystemAsk, who = "owner", off = "") {
  lastClient.setQueryData(qk.me, {
    user: { id: who },
    flags: {
      "agents.hosted_ai": true,
      "ai.tool_search": true,
      "ai.guarded_authoring": true,
      "asks.system": true,
      "memory.enabled": true,
      "ai.workspace_reads": true,
      "ai.assistant_watches": true,
      "design.enabled": true,
      "artifacts.attachments": true,
      "artifacts.esigning": true,
      "folders.enabled": true,
      [off]: false,
    },
  });
  return render(<PrivateReview systemAsk={card} />, { wrapper });
}
function finish(card: SystemAsk, yes = true): SystemAsk {
  if (!card.memoryReview) throw new Error("Missing review");
  return {
    ...card,
    memoryReview: {
      ...card.memoryReview,
      state: yes ? "completed" : "cancelled",
    },
    ask: {
      ...card.ask,
      closed: true,
      answer: {
        by: owner,
        typed: true,
        at: new Date().toISOString(),
        optionId: yes ? "approve_once" : "cancel",
        yes,
      },
    },
  };
}
it.each([
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.guarded_authoring",
  "memory.enabled",
  "asks.system",
  "other",
])("omits all private fields for %s", (off) => {
  expect(
    mount(fixture(), off === "other" ? "other" : "owner", off).container
      .textContent,
  ).toBe("");
});
it("shows an inert title and only reports completion after the server confirms", async () => {
  const invalidate = vi.spyOn(lastClient, "invalidateQueries");
  const card = fixture();
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockResolvedValue({ systemAsk: finish(card), result: {} });
  const view = mount(card);
  expect(view.container.querySelector("img")).toBeNull();
  expect(screen.getByText("<img src=x> · rev 4 · mem_9D23")).toBeTruthy();
  const button = screen.getByText("Approve once");
  fireEvent.click(button);
  fireEvent.click(button);
  expect(screen.queryByText("Completed")).toBeNull();
  expect(await screen.findByText("Completed")).toBeTruthy();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.me, exact: true });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(card.id, {
    optionId: "approve_once",
    assertion: undefined,
  });
});
it("dismisses a passkey prompt without posting and allows cancellation", async () => {
  const invalidate = vi.spyOn(lastClient, "invalidateQueries");
  const card = fixture(true);
  const verify = vi
    .spyOn(system, "obtainSystemAskPasskeyAssertion")
    .mockResolvedValue({
      ok: false,
      reason: "cancelled",
      message: "Cancelled",
    });
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockResolvedValue({ systemAsk: finish(card, false), result: {} });
  mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  expect(await screen.findByText("Verification cancelled")).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Cancel"));
  expect(await screen.findByText("Request cancelled")).toBeTruthy();
  expect(verify).toHaveBeenCalledTimes(1);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.me, exact: true });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(card.id, {
    optionId: "cancel",
    assertion: undefined,
  });
});
it.each([0, 429, 503, undefined])(
  "allows a fresh prompt after a transient challenge failure (%s) without submitting",
  async (status) => {
    const card = fixture(true);
    const verify = vi
      .spyOn(system, "obtainSystemAskPasskeyAssertion")
      .mockResolvedValueOnce({
        ok: false,
        reason: "error",
        status,
        message: "internal server details",
      })
      .mockResolvedValueOnce({
        ok: false,
        reason: "cancelled",
        message: "Cancelled",
      });
    const submit = vi.spyOn(system, "submitSystemAskAnswer");
    mount(card);
    fireEvent.click(screen.getByText("Approve once"));
    expect(await screen.findByText("Couldn’t start verification")).toBeTruthy();
    expect(
      screen.getByText("No approval was sent. Try again in a moment."),
    ).toBeTruthy();
    const retry = screen.getByText("Approve once");
    expect(
      screen.queryByText("Use a device with your registered passkey."),
    ).toBeNull();
    expect(screen.queryByText("internal server details")).toBeNull();
    expect(screen.getByText("Cancel")).toBeTruthy();
    expect(verify).toHaveBeenCalledTimes(1);
    fireEvent.click(retry);
    expect(await screen.findByText("Verification cancelled")).toBeTruthy();
    expect(verify).toHaveBeenCalledTimes(2);
    expect(submit).not.toHaveBeenCalled();
  },
);
it.each(["missing", "cooling", "unsupported"] as const)(
  "only allows cancellation for an unavailable passkey (%s)",
  async (reason) => {
    const card = fixture(true);
    vi.spyOn(system, "obtainSystemAskPasskeyAssertion").mockResolvedValue({
      ok: false,
      reason,
      message: "Unavailable",
    });
    const submit = vi.spyOn(system, "submitSystemAskAnswer");
    mount(card);
    fireEvent.click(screen.getByText("Approve once"));
    expect(
      await screen.findByText("Use a device with your registered passkey."),
    ).toBeTruthy();
    expect(screen.queryByText("Approve once")).toBeNull();
    expect(screen.getByText("Cancel")).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  },
);
it("keeps a failed challenge cancellable and never retries on its own", async () => {
  const card = fixture(true);
  const verify = vi
    .spyOn(system, "obtainSystemAskPasskeyAssertion")
    .mockRejectedValue(new Error("network"));
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockResolvedValue({ systemAsk: finish(card, false), result: {} });
  mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  expect(await screen.findByText("Couldn’t start verification")).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Cancel"));
  expect(await screen.findByText("Request cancelled")).toBeTruthy();
  expect(submit).toHaveBeenCalledExactlyOnceWith(card.id, {
    optionId: "cancel",
    assertion: undefined,
  });
  expect(verify).toHaveBeenCalledOnce();
});
it.each([403, 404, 409])(
  "expires or hides a challenge without allowing retry (%s)",
  async (status) => {
    const card = fixture(true);
    vi.spyOn(system, "obtainSystemAskPasskeyAssertion").mockResolvedValue({
      ok: false,
      reason: "error",
      status,
      code: status === 409 ? "preview_stale" : "forbidden",
      message: "internal",
    });
    const submit = vi.spyOn(system, "submitSystemAskAnswer");
    const view = mount(card);
    fireEvent.click(screen.getByText("Approve once"));
    if (status === 409)
      expect(await screen.findByText("Time expired")).toBeTruthy();
    else await waitFor(() => expect(view.container.textContent).toBe(""));
    expect(screen.queryByRole("button")).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  },
);
it("reads status after a lost response and never replays the pick", async () => {
  const invalidate = vi.spyOn(lastClient, "invalidateQueries");
  const card = fixture();
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockRejectedValue(new Error("lost"));
  const read = vi
    .spyOn(system, "fetchSystemAsk")
    .mockResolvedValueOnce(card)
    .mockResolvedValueOnce(finish(card));
  mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  fireEvent.click(await screen.findByText("Check status"));
  expect(screen.getByText("Checking status…")).toBeTruthy();
  const button = screen.getByText("Check status");
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button);
  expect(read).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(screen.getByText("Check status").hasAttribute("disabled")).toBe(
      false,
    ),
  );
  expect(screen.queryByText("Approve once")).toBeNull();
  fireEvent.click(await screen.findByText("Check status"));
  expect(await screen.findByText("Action completed")).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(2);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.me, exact: true });
  expect(submit).toHaveBeenCalledTimes(1);
});
it("closes expired proposals without a pick", () => {
  const card = fixture();
  card.ask.expiresAt = new Date(Date.now() - 1000).toISOString();
  mount(card);
  expect(screen.getByText("Time expired")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});
function restoreFixture(): SystemAsk {
  const { memoryReview: _memory, ...base } = fixture();
  return {
    ...base,
    id: "restore_R4dm9K7wL2sF8xQt",
    kind: "assistant_version_restore",
    restoreReview: {
      pageId: "U7jd4LzQ8fK5x3aB",
      title: "A private <script> proposal",
      workspace: "acme.open-artifacts.app:8443",
      currentVersion: 12,
      sourceVersion: 7,
      sourceAt: "2026-12-16T14:32:00.000Z",
      state: "proposal",
    },
    ask: {
      ...base.ask,
      question: "Restore version 7?",
      options: [
        { id: "approve_once", label: "Approve once", action: "command" },
        { id: "cancel", label: "Cancel" },
      ],
    },
  };
}
function restored(card: SystemAsk, version?: number): SystemAsk {
  if (!card.restoreReview) throw Error("No restore proposal");
  return {
    ...card,
    restoreReview: {
      ...card.restoreReview,
      state: "completed",
      resultVersion: version,
    },
    ask: {
      ...card.ask,
      closed: true,
      answer: {
        by: owner,
        typed: true,
        at: new Date().toISOString(),
        optionId: "approve_once",
        yes: true,
      },
    },
  };
}
it.each([
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.guarded_authoring",
  "ai.workspace_reads",
  "asks.system",
  "other",
])("omits a private restore with %s missing", (off) => {
  expect(
    mount(restoreFixture(), off === "other" ? "other" : "owner", off).container
      .textContent,
  ).toBe("");
});
it("binds the private review to a single page and both versions", async () => {
  const card = restoreFixture();
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockResolvedValue({ systemAsk: restored(card, 13), result: {} });
  const view = mount(card, "owner", "memory.enabled");
  expect(view.container.querySelector("script")).toBeNull();
  const text = view.container.textContent;
  for (const field of [
    "R4dm9K7wL2sF8xQt",
    "A private <script> proposal",
    "acme.open-artifacts.app:8443 · Owner only",
    "ID · U7jd4LzQ8fK5x3aB",
    "v12",
    "v7 · 16 Dec, 14:32 UTC",
    "Edits made after v7 will remain in history.",
  ])
    expect(text).toContain(field);
  const approve = screen.getByText("Approve once");
  fireEvent.click(approve);
  fireEvent.click(approve);
  expect(
    await screen.findByText(
      "Published v7 as v13. Version 12 remains in history.",
    ),
  ).toBeTruthy();
  expect(submit).toHaveBeenCalledTimes(1);
});
it("never guesses the published version or resubmits after a missing receipt", async () => {
  const card = restoreFixture();
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockResolvedValue({ systemAsk: restored(card), result: {} });
  const read = vi
    .spyOn(system, "fetchSystemAsk")
    .mockResolvedValue(restored(card, 13));
  mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  const check = await screen.findByText("Check status");
  expect(screen.queryByText(/v13/)).toBeNull();
  expect(screen.queryByText("Approve once")).toBeNull();
  fireEvent.click(check);
  expect(
    await screen.findByText(
      "Published v7 as v13. Version 12 remains in history.",
    ),
  ).toBeTruthy();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(card.id, expect.any(AbortSignal));
});
it("removes the private preview on a changed server binding", async () => {
  const card = restoreFixture();
  const next = restored(card, 13);
  if (!next.restoreReview) throw Error();
  next.restoreReview.sourceVersion = 9;
  lastClient.setQueryData(inboxKey, {
    pages: [
      {
        needsYou: [{ id: `system:${card.id}`, systemAsk: card }],
        updates: [],
        counts: { needsYou: 1, unreadUpdates: 0 },
      },
    ],
    pageParams: [null],
  });
  vi.spyOn(system, "submitSystemAskAnswer").mockResolvedValue({
    systemAsk: next,
    result: {},
  });
  const view = mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  await waitFor(() => expect(view.container.textContent).toBe(""));
  expect(lastClient.getQueryData(inboxKey)).toMatchObject({
    pages: [{ needsYou: [] }],
  });
});
it("never offers approval for a mismatched action or mixed private payload", () => {
  const wrong = restoreFixture();
  wrong.ask.options = fixture().ask.options;
  expect(mount(wrong).container.textContent).toBe("");
  const mixed = { ...restoreFixture(), memoryReview: fixture().memoryReview };
  expect(mount(mixed).container.textContent).toBe("");
});

function undoFixture(count = 2): SystemAsk {
  const { restoreReview: _restore, ...base } = restoreFixture();
  return {
    ...base,
    id: "undo_V8aS6mU2pQ9jE4yX",
    kind: "assistant_design_undo",
    undoReview: {
      pageId: "D8cZ4mQ2tN7vY6sR",
      title: "Checkout flow · Mobile confirmation",
      workspace: "acme.open-artifacts.app:8443",
      currentVersion: 12,
      changeVersion: 9,
      state: "proposal",
      fields: Array.from({ length: count }, (_, i) => ({
        boardId: "a5f8d7e1-432b-47af-825e-c40290a02bc1",
        boardName: "Confirmation",
        layerId: "c7285c9d-980d-4872-b15c-16f0e839ba0" + i,
        kind: "button",
        after: "Place order  " + i,
        before: "<script>Pay now " + i,
      })),
    },
    ask: {
      ...base.ask,
      question:
        count === 1
          ? "Undo the label change from v9?"
          : "Undo " + count + " label changes from v9?",
    },
  };
}
function undone(card: SystemAsk, version?: number): SystemAsk {
  if (!card.undoReview) throw Error();
  return {
    ...card,
    ask: restored(restoreFixture(), version).ask,
    undoReview: {
      ...card.undoReview,
      state: "completed",
      resultVersion: version,
    },
  };
}
it.each([
  "other",
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.workspace_reads",
  "ai.guarded_authoring",
  "design.enabled",
  "asks.system",
])("hides all label details with %s missing", (off) => {
  expect(
    mount(undoFixture(), off === "other" ? "other" : "owner", off).container
      .textContent,
  ).toBe("");
});
it.each([1, 8])(
  "shows the full ordered change of %i labels before a single decision",
  async (count) => {
    const card = undoFixture(count);
    const submit = vi
      .spyOn(system, "submitSystemAskAnswer")
      .mockResolvedValue({ systemAsk: undone(card, 13), result: {} });
    const view = mount(card);
    expect(view.container.querySelector("script")).toBeNull();
    const changes = view.container.querySelectorAll(".change");
    expect(changes).toHaveLength(count);
    for (const [i, field] of (card.undoReview?.fields ?? []).entries()) {
      const text = changes[i]?.textContent;
      expect(text).toContain("Label " + (i + 1) + " of " + count);
      expect(text).toContain(field.boardId);
      expect(text).toContain(field.layerId);
      expect(text).toContain("Now" + field.after + "After undo" + field.before);
    }
    expect(view.container.textContent).toContain("Request V8aS6mU2pQ9jE4yX");
    const button = screen.getByText("Approve once");
    fireEvent.click(button);
    fireEvent.click(button);
    expect(
      await screen.findByText(
        "Reversed " +
          count +
          " label change" +
          (count === 1 ? "" : "s") +
          " from v9 in v13. Other edits were preserved.",
      ),
    ).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(1);
  },
);
it("never displays partial or mixed proposals", () => {
  for (const card of [
    undoFixture(0),
    undoFixture(9),
    { ...undoFixture(), restoreReview: restoreFixture().restoreReview },
  ])
    expect(mount(card).container.textContent).toBe("");
});
it("rejects a receipt for a different label or order", async () => {
  const card = undoFixture();
  const next = undone(structuredClone(card), 13);
  next.undoReview?.fields.reverse();
  vi.spyOn(system, "submitSystemAskAnswer").mockResolvedValue({
    systemAsk: next,
    result: {},
  });
  const view = mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  await waitFor(() => expect(view.container.textContent).toBe(""));
});
it.each([undefined, 14])(
  "requires a confirmed next version, received %s",
  async (version) => {
    const card = undoFixture();
    const submit = vi
      .spyOn(system, "submitSystemAskAnswer")
      .mockResolvedValue({ systemAsk: undone(card, version), result: {} });
    vi.spyOn(system, "fetchSystemAsk").mockResolvedValue(undone(card, 13));
    mount(card);
    fireEvent.click(screen.getByText("Approve once"));
    fireEvent.click(await screen.findByText("Check status"));
    expect(await screen.findByText("Completed")).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(1);
  },
);

function removalFixture(): SystemAsk {
  const { memoryReview: _memory, ...base } = fixture();
  return {
    ...base,
    id: "record_D9nQ7jV4kM2wS8eX",
    kind: "assistant_record_delete",
    ask: { ...base.ask, question: "Delete this record?" },
    recordReview: {
      pageId: "L4qZ7eN8uS6jH3cP",
      title: "Launch checklist",
      workspace: "acme.open-artifacts.app:8443",
      currentVersion: 12,
      collection: "tasks",
      docId: "review_042",
      updatedAt: "2026-12-20T20:54:18.347Z",
      state: "proposal",
      data: { title: "<script>  demo", build: "007", priority: 2, done: false },
    },
  };
}
function removed(card: SystemAsk): SystemAsk {
  if (!card.recordReview) throw Error();
  return {
    ...card,
    ask: {
      ...card.ask,
      closed: true,
      answer: {
        by: owner,
        typed: true,
        at: new Date().toISOString(),
        optionId: "approve_once",
        yes: true,
      },
    },
    recordReview: { ...card.recordReview, state: "completed" },
  };
}
it.each([
  "other",
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.workspace_reads",
  "ai.guarded_authoring",
  "asks.system",
])("hides private record content for %s", (off) => {
  expect(
    mount(removalFixture(), off === "other" ? "other" : "owner", off).container
      .textContent,
  ).toBe("");
});
it("shows the exact typed record and complete request before a single pick", async () => {
  const card = removalFixture();
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockResolvedValue({ systemAsk: removed(card), result: {} });
  const view = mount(card, "owner", "design.enabled");
  expect(view.container.querySelector("script,a")).toBeNull();
  for (const text of [
    "Current page · v12",
    "Launch checklist",
    "L4qZ7eN8uS6jH3cP",
    "acme.open-artifacts.app:8443",
    "tasks",
    "review_042",
    "2026-12-20T20:54:18.347Z",
    "Request D9nQ7jV4kM2wS8eX",
  ])
    expect(view.container.textContent).toContain(text);
  expect(view.container.querySelector("pre code")?.textContent).toBe(
    JSON.stringify(card.recordReview?.data, null, 2),
  );
  const button = screen.getByText("Approve once");
  fireEvent.click(button);
  fireEvent.click(button);
  expect(
    await screen.findByText(
      "Deleted one record. Other records were unchanged.",
    ),
  ).toBeTruthy();
  expect(submit).toHaveBeenCalledTimes(1);
});
it("checks a lost result without resubmitting a deletion", async () => {
  const card = removalFixture();
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockRejectedValue(new Error("lost"));
  vi.spyOn(system, "fetchSystemAsk").mockResolvedValue(removed(card));
  mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  fireEvent.click(await screen.findByText("Check status"));
  expect(await screen.findByText("Completed")).toBeTruthy();
  expect(submit).toHaveBeenCalledTimes(1);
});
it("drops a receipt for a different record even if it has the same timestamp", async () => {
  const card = removalFixture();
  const next = removed(structuredClone(card));
  if (!next.recordReview) throw Error();
  next.recordReview.data.build = 7;
  vi.spyOn(system, "submitSystemAskAnswer").mockResolvedValue({
    systemAsk: next,
    result: {},
  });
  const view = mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  await waitFor(() => expect(view.container.textContent).toBe(""));
});
it("never displays a mixed Memory or record request", () => {
  const mixed = { ...fixture(), recordReview: removalFixture().recordReview };
  expect(mount(mixed).container.textContent).toBe("");
});

function askFixture(slot: boolean): SystemAsk {
  const { memoryReview: _memory, ...base } = fixture();
  return {
    ...base,
    id: "ask_change_Wa9fT3p7Qe2Ls5hN",
    kind: "assistant_ask_change",
    ask: {
      ...base.ask,
      question: slot ? "Remove this placement?" : "Withdraw this Ask?",
    },
    askReview: {
      pageId: "L4qZ7eN8uS6jH3cP",
      title: "Launch checklist",
      workspace: "acme.open-artifacts.app:8443",
      currentVersion: 12,
      threadId: "9Kd3mXc7KpR4tWbZ",
      commentId: "Bd4mXc7KpR4tWbZ9",
      question: "<script>Should we open early access on Thursday?",
      operation: slot
        ? { name: "remove_ask_slot", key: "launch-decision" }
        : { name: "withdraw_ask" },
      state: "proposal",
    },
  };
}

it.each([true, false])(
  "shows the full Ask separately and recovers only the original operation (slot=%s)",
  async (slot) => {
    const card = askFixture(slot);
    if (!card.askReview) throw Error();
    const receipt: SystemAsk = {
      ...card,
      ask: {
        ...card.ask,
        closed: true,
        answer: {
          by: owner,
          typed: true,
          at: new Date().toISOString(),
          optionId: "approve_once",
          yes: true,
        },
      },
      askReview: { ...card.askReview, state: "completed" },
    };
    const submit = vi
      .spyOn(system, "submitSystemAskAnswer")
      .mockRejectedValue(new Error("lost"));
    vi.spyOn(system, "fetchSystemAsk").mockResolvedValue(receipt);
    const view = mount(card);
    for (const text of [
      card.ask.question,
      card.askReview.threadId,
      card.askReview.commentId,
      card.askReview.question,
      "Request Wa9fT3p7Qe2Ls5hN",
      slot ? "launch-decision" : "Assistant · Unanswered at review",
      slot ? "On this page" : "Nobody will be notified.",
    ])
      expect(view.container.textContent).toContain(text);
    expect(view.container.querySelector("script,a")).toBeNull();
    fireEvent.click(screen.getByText("Approve once"));
    fireEvent.click(await screen.findByText("Check status"));
    expect(
      await screen.findByText(
        slot
          ? "Placement removed. The original Ask, its answers and other placements are unchanged."
          : "Ask withdrawn. It remains in the thread and can no longer be answered.",
      ),
    ).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(1);
  },
);

it.each(["action", "key", "question", "threadId", "commentId"])(
  "refuses a receipt with changed %s",
  async (field) => {
    const card = askFixture(true);
    const next = structuredClone(card);
    const r = next.askReview;
    if (!r) throw Error();
    if (field === "action") r.operation = { name: "withdraw_ask" };
    else if (field === "key")
      r.operation = { name: "remove_ask_slot", key: "changed" };
    else if (
      field === "threadId" ||
      field === "commentId" ||
      field === "question"
    )
      r[field] += "x";
    vi.spyOn(system, "submitSystemAskAnswer").mockResolvedValue({
      systemAsk: next,
      result: {},
    });
    const view = mount(card);
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(view.container.textContent).toBe(""));
  },
);
it.each([
  "other",
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.workspace_reads",
  "ai.guarded_authoring",
  "asks.system",
])("hides private Ask reviews for %s", (off) => {
  expect(
    mount(askFixture(true), off === "other" ? "other" : "owner", off).container
      .textContent,
  ).toBe("");
});

function linkFixture(
  mode: "link" | "change" | "clear" | "remove" = "change",
): SystemAsk {
  const { memoryReview: _memory, ...base } = fixture();
  return {
    ...base,
    id: "attachment_La7kP2s8mQ4zV6tN",
    kind: "assistant_attachment",
    ask: {
      ...base.ask,
      options: [
        {
          id: "approve_once",
          label: "Approve once",
          action: mode === "remove" ? "delete" : "command",
        },
        { id: "cancel", label: "Cancel" },
      ],
    },
    attachmentReview: {
      workspace: "acme.open-artifacts.app",
      state: "proposal",
      parent: { id: "L4qZ7eN8uS6jH3cP", title: "Launch", version: 12 },
      child: { id: "U7jd4LzQ8fK5x3aB", title: "<script>Notes", version: 7 },
      before:
        mode === "link" ? null : { label: mode === "clear" ? "Notes" : null },
      after:
        mode === "remove"
          ? null
          : { label: mode === "clear" ? null : "No label" },
    },
  };
}
it.each(["link", "change", "remove", "clear"] as const)(
  "shows exactly the reviewed pages and label states for %s",
  async (mode) => {
    const card = linkFixture(mode);
    const r = card.attachmentReview;
    if (!r) throw Error();
    const receipt: SystemAsk = {
      ...card,
      ask: {
        ...card.ask,
        closed: true,
        answer: {
          by: owner,
          typed: true,
          at: new Date().toISOString(),
          optionId: "approve_once",
          yes: true,
        },
      },
      attachmentReview: { ...r, state: "completed" },
    };
    const submit = vi
      .spyOn(system, "submitSystemAskAnswer")
      .mockRejectedValue(new Error("lost"));
    vi.spyOn(system, "fetchSystemAsk").mockResolvedValue(receipt);
    const view = mount(card);
    for (const text of [
      r.parent.id,
      r.child.id,
      r.child.title,
      "Request La7kP2s8mQ4zV6tN",
      mode === "link" ? "No link" : "No label",
      mode === "remove"
        ? "No link"
        : mode === "clear"
          ? "Clear this link’s label?"
          : "“No label”",
    ])
      expect(view.container.textContent).toContain(text);
    expect(view.container.querySelector("script,a")).toBeNull();
    fireEvent.click(screen.getByText("Approve once"));
    fireEvent.click(await screen.findByText("Check status"));
    await screen.findByText("Action completed");
    if (mode === "clear")
      expect(view.container.textContent).toContain(
        "Label cleared. The link and both pages were kept.",
      );
    expect(submit).toHaveBeenCalledTimes(1);
  },
);
it.each(["before", "after", "parent", "child", "title", "workspace"])(
  "refuses a link receipt with a changed %s",
  async (key) => {
    const card = linkFixture();
    const next = structuredClone(card);
    const r = next.attachmentReview;
    if (!r) throw Error();
    if (key === "parent") r.parent.version++;
    if (key === "child") r.child.id = "L4qZ7eN8uS6jH3cP";
    if (key === "title") r.child.title = "Changed";
    if (key === "before") r.before = null;
    if (key === "after") r.after = { label: "Changed" };
    if (key === "workspace") r.workspace = "example.test";
    vi.spyOn(system, "submitSystemAskAnswer").mockResolvedValue({
      systemAsk: next,
      result: {},
    });
    const view = mount(card);
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(view.container.textContent).toBe(""));
  },
);
it.each([
  "artifacts.attachments",
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.workspace_reads",
  "ai.guarded_authoring",
  "asks.system",
])("hides link review without %s", (flag) =>
  expect(mount(linkFixture(), "owner", flag).container.textContent).toBe(""),
);
function signingFixture(withdraw = false): SystemAsk {
  const { memoryReview: _memory, ...base } = fixture();
  return {
    ...base,
    id: "signature_Cr8sJ6x9Yp3Na2Wv",
    kind: "assistant_signature",
    ask: {
      ...base.ask,
      question: withdraw
        ? "Withdraw this pending request?"
        : "Create this signature request?",
      options: [
        {
          id: "approve_once",
          label: "Approve once",
          action: withdraw ? "delete" : "command",
        },
        { id: "cancel", label: "Cancel" },
      ],
    },
    signatureReview: {
      workspace: "acme.open-artifacts.app",
      state: "proposal",
      page: { id: "L4qZ7eN8uS6jH3cP", title: "Service agreement", version: 12 },
      requestId: withdraw ? "Qg6Yp2Ks8tL3Nc4W" : null,
      title: null,
      message: "<b>Line one</b>\nLine two",
      parties: Array.from({ length: 25 }, (_, i) => ({
        name: `Signer ${i + 1}`,
        email: `signer${i}@example.com`,
        role: "signer",
        org: null,
      })),
    },
  };
}
it.each([false, true])(
  "shows the full signing proposal and checks status without retry (withdraw=%s)",
  async (withdraw) => {
    const card = signingFixture(withdraw);
    const r = card.signatureReview;
    if (!r) throw Error();
    const receipt: SystemAsk = {
      ...card,
      ask: {
        ...card.ask,
        closed: true,
        answer: {
          by: owner,
          typed: true,
          at: new Date().toISOString(),
          optionId: "approve_once",
          yes: true,
        },
      },
      signatureReview: { ...r, state: "completed" },
    };
    const submit = vi
      .spyOn(system, "submitSystemAskAnswer")
      .mockRejectedValue(new Error("lost"));
    vi.spyOn(system, "fetchSystemAsk").mockResolvedValue(receipt);
    const view = mount(card);
    for (const text of [
      r.page.id,
      "Signer 25 of 25",
      "signer24@example.com",
      "Not supplied",
      "<b>Line one</b>\nLine two",
      "Request Cr8sJ6x9Yp3Na2Wv",
      withdraw
        ? "Qg6Yp2Ks8tL3Nc4W"
        : "Sending invitations requires a separate confirmation.",
    ])
      expect(view.container.textContent).toContain(text);
    expect(view.container.querySelector("code b,a")).toBeNull();
    fireEvent.click(screen.getByText("Approve once"));
    fireEvent.click(await screen.findByText("Check status"));
    await screen.findByText("Action completed");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain(
      withdraw
        ? "No further signatures can be added."
        : "No invitations were sent.",
    );
  },
);
it.each([
  "request",
  "email",
  "order",
  "page",
  "version",
  "host",
  "title",
  "message",
  "organization",
  "role",
])("refuses a signing receipt with a changed %s", async (key) => {
  const card = signingFixture(true);
  const next = structuredClone(card);
  const r = next.signatureReview;
  const first = r?.parties[0];
  if (!r || !first) throw Error();
  if (key === "request") r.requestId = null;
  if (key === "order") r.parties.reverse();
  if (key === "email") first.email = "elsewhere@example.org";
  if (key === "role") first.role = "witness";
  if (key === "organization") first.org = "Group";
  if (key === "page") r.page.id = "U7jd4LzQ8fK5x3aB";
  if (key === "version") r.page.version++;
  if (key === "host") r.workspace = "example.org";
  if (key === "title") r.title = "Changed";
  if (key === "message") r.message = null;
  vi.spyOn(system, "submitSystemAskAnswer").mockResolvedValue({
    systemAsk: next,
    result: {},
  });
  const view = mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  await waitFor(() => expect(view.container.textContent).toBe(""));
});
it.each([
  "other",
  "artifacts.esigning",
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.workspace_reads",
  "ai.guarded_authoring",
  "asks.system",
])("hides private signing requests for %s", (off) =>
  expect(
    mount(signingFixture(), off === "other" ? "other" : "owner", off).container
      .textContent,
  ).toBe(""),
);
function trashFixture(folder = false, restore = false): SystemAsk {
  const { memoryReview: _memory, ...base } = fixture();
  return {
    ...base,
    id: "trash_Tm3pK8v7S6xQ2eNr",
    kind: "assistant_trash",
    ask: {
      ...base.ask,
      options: [
        {
          id: "approve_once",
          label: "Approve once",
          action: restore ? "command" : "delete",
        },
        { id: "cancel", label: "Cancel" },
      ],
    },
    trashReview: {
      state: "proposal",
      workspace: "acme.open-artifacts.app",
      operation: folder
        ? restore
          ? "restore_folder"
          : "trash_folder"
        : restore
          ? "undelete_artifact"
          : "delete_artifact",
      version: folder ? null : 12,
      id: "L4qZ7eN8uS6jH3cP",
      title: "Launch checklist",
      retentionDays: 30,
      purgeAt: restore ? new Date(Date.now() + 86400000).toISOString() : null,
    },
  };
}
for (const folder of [false, true])
  for (const restore of [false, true]) {
    it(`displays only confirmed deadlines in Trash receipts (folder=${folder}, restore=${restore})`, async () => {
      const card = trashFixture(folder, restore);
      const r = card.trashReview;
      if (!r) throw Error();
      const receipt: SystemAsk = {
        ...card,
        ask: {
          ...card.ask,
          closed: true,
          answer: {
            by: owner,
            typed: true,
            at: new Date().toISOString(),
            optionId: "approve_once",
            yes: true,
          },
        },
        trashReview: {
          ...r,
          state: "completed",
          purgeAt: r.purgeAt ?? "2030-01-19T21:08:00.000Z",
        },
      };
      const submit = vi
        .spyOn(system, "submitSystemAskAnswer")
        .mockRejectedValue(new Error("lost"));
      vi.spyOn(system, "fetchSystemAsk").mockResolvedValue(receipt);
      const view = mount(card);
      for (const text of [
        r.id,
        folder ? "Empty folder" : "Page · v12",
        restore ? "Restore deadline" : "30 days after the move.",
        "Request Tm3pK8v7S6xQ2eNr",
      ])
        expect(view.container.textContent).toContain(text);
      expect(view.container.textContent).not.toContain("19 Jan 2030");
      if (folder) expect(view.container.textContent).not.toContain("· v");
      fireEvent.click(screen.getByText("Approve once"));
      fireEvent.click(await screen.findByText("Check status"));
      await screen.findByText("Action completed");
      expect(submit).toHaveBeenCalledTimes(1);
      expect(view.container.textContent).toContain(
        restore ? "Original restore deadline" : "19 Jan 2030, 21:08 UTC",
      );
    });
  }
it.each([
  "folders.enabled",
  "agents.hosted_ai",
  "asks.system",
  "ai.tool_search",
  "ai.workspace_reads",
  "ai.guarded_authoring",
])("hides folder approval without %s", (flag) =>
  expect(mount(trashFixture(true), "owner", flag).container.textContent).toBe(
    "",
  ),
);
it("hides invalid restore proposals without a deadline", () => {
  const card = trashFixture(false, true);
  if (!card.trashReview) throw Error();
  card.trashReview.purgeAt = null;
  expect(mount(card).container.textContent).toBe("");
});
it("distinguishes the closed restore window from an expired decision", () => {
  const card = trashFixture(false, true);
  if (!card.trashReview) throw Error();
  card.trashReview.purgeAt = card.ask.expiresAt = new Date(
    Date.now() - 120000,
  ).toISOString();
  card.trashReview.state = "expired";
  mount(card);
  expect(screen.getByText("Restore window closed")).toBeTruthy();
  expect(screen.queryByText("Approve once")).toBeNull();
});
type AccessChange = NonNullable<SystemAsk["accessReview"]>["change"];
function accessFixture(
  change: AccessChange = {
    kind: "member",
    email: "alex@example.com",
    before: "viewer",
    after: "editor",
  },
): SystemAsk {
  const { memoryReview: _memory, ...base } = fixture();
  return {
    ...base,
    id: "access_Ma5qT8x3S7pJ6wNr",
    kind: "assistant_access",
    ask: {
      ...base.ask,
      options: [
        { id: "approve_once", label: "Approve once", action: "share" },
        { id: "cancel", label: "Cancel" },
      ],
    },
    accessReview: {
      change,
      state: "proposal",
      workspace: "acme.open-artifacts.app",
      page: { id: "L4qZ7eN8uS6jH3cP", title: "Launch checklist", version: 12 },
    },
  };
}
it.each([
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.guarded_authoring",
  "ai.workspace_reads",
  "asks.system",
  "other",
])("hides access details for %s", (off) => {
  expect(
    mount(accessFixture(), off === "other" ? "other" : "owner", off).container
      .textContent,
  ).toBe("");
});
for (const change of [
  {
    kind: "member",
    email: "alex@example.com",
    before: null,
    after: "commenter",
  },
  { kind: "member", email: "alex@example.com", before: "editor", after: null },
  {
    kind: "member",
    email: "alex@example.com",
    before: "viewer",
    after: "editor",
  },
  { kind: "visibility", before: "private", after: "public" },
  { kind: "visibility", before: "public", after: "team" },
  { kind: "visibility", before: "team", after: "private" },
] as const)
  it(`confirms ${change.before} to ${change.after} with server status after a lost response`, async () => {
    const card = accessFixture(change);
    if (!card.accessReview) throw Error();
    const receipt: SystemAsk = {
      ...card,
      ask: {
        ...card.ask,
        closed: true,
        answer: {
          by: owner,
          typed: true,
          at: new Date().toISOString(),
          optionId: "approve_once",
          yes: true,
        },
      },
      accessReview: { ...card.accessReview, state: "completed" },
    };
    const submit = vi
      .spyOn(system, "submitSystemAskAnswer")
      .mockRejectedValue(new Error("lost"));
    vi.spyOn(system, "fetchSystemAsk").mockResolvedValue(receipt);
    const view = mount(card);
    const text = view.container.textContent;
    expect(text).toContain(
      change.kind === "member" ? change.email : "Proposed audience",
    );
    if (change.after === "public")
      expect(text).toContain(
        "People can forward the link outside your workspace.",
      );
    expect(text).toContain("Request Ma5qT8x3S7pJ6wNr");
    fireEvent.click(screen.getByText("Approve once"));
    fireEvent.click(await screen.findByText("Check status"));
    await screen.findByText("Action completed");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain(
      change.kind === "visibility"
        ? "Visibility set to " + change.after
        : change.after
          ? "Direct role set to"
          : "Direct access removed.",
    );
  });
it("never displays a completion receipt for a different member", async () => {
  const card = accessFixture();
  const other = accessFixture({
    kind: "member",
    before: "viewer",
    after: "editor",
    email: "other@example.com",
  });
  if (!other.accessReview) throw Error();
  other.accessReview.state = "completed";
  vi.spyOn(system, "submitSystemAskAnswer").mockResolvedValue({
    systemAsk: other,
    result: {},
  });
  const view = mount(card);
  fireEvent.click(screen.getByText("Approve once"));
  await waitFor(() => expect(view.container.textContent).toBe(""));
});
it("refuses a second review or no change", () => {
  const mixed = accessFixture();
  mixed.trashReview = trashFixture().trashReview;
  expect(mount(mixed).container.textContent).toBe("");
  expect(
    mount(
      accessFixture({
        kind: "visibility",
        before: "private",
        after: "private",
      }),
    ).container.textContent,
  ).toBe("");
});
const limits = { event: "comment", hours: 24, credits: 12 } as const;
function watchCard(stop = false, pass = false): SystemAsk {
  const { memoryReview: _, ...base } = fixture(pass);
  return {
    ...base,
    id: "watch_Sw2dL8t7Bc3Yv4Nr",
    kind: "assistant_watch",
    ask: {
      ...base.ask,
      options: [
        { id: "approve_once", label: "Approve once", action: "command" },
        { id: "cancel", label: "Cancel" },
      ],
    },
    watchReview: {
      name: stop ? "unfollow" : "follow",
      kind: "page",
      workspace: "acme.open-artifacts.app",
      state: "proposal",
      title: "Release review",
      taskTitle: "Private task title",
      destination: "L4qZ7eN8uS6jH3cP",
      thread: "9Kd3mXc7KpR4tWbZ",
      prompt: "Summarize blockers",
      source: "L4qZ7eN8uS6jH3cP",
      events: stop ? [] : ["comment", "version"],
      watch: stop
        ? {
            id: "Wk9yT7m2Lp5Qb4Ns",
            event: "comment",
            expires: "2026-12-21T21:08:00.000Z",
            cap: 12,
            used: 3,
            reserved: 2,
          }
        : null,
    },
  };
}
function completeWatch(card: SystemAsk): SystemAsk {
  const r = card.watchReview;
  if (!r) throw Error();
  return {
    ...card,
    ask: {
      ...card.ask,
      closed: true,
      answer: {
        by: owner,
        typed: true,
        at: new Date().toISOString(),
        optionId: "approve_once",
        yes: true,
      },
    },
    watchReview: {
      ...r,
      state: "completed",
      ...(r.watch ? {} : { selection: limits }),
      watch: r.watch ?? {
        id: "Wk9yT7m2Lp5Qb4Ns",
        event: "comment",
        expires: "2026-12-21T21:08:00.000Z",
        cap: 12,
        used: 0,
        reserved: 0,
      },
    },
  };
}
function selectLimits() {
  fireEvent.change(screen.getByLabelText("Event"), {
    target: { value: "comment" },
  });
  fireEvent.change(screen.getByLabelText("Expires in"), {
    target: { value: "24" },
  });
  fireEvent.change(screen.getByLabelText("Total credit cap"), {
    target: { value: "12" },
  });
}
it.each([
  "agents.hosted_ai",
  "ai.assistant_watches",
  "ai.workspace_reads",
  "ai.guarded_authoring",
  "ai.tool_search",
  "asks.system",
  "other",
])("hides private watch metadata for %s", (off) => {
  expect(
    mount(watchCard(), off === "other" ? "other" : "owner", off).container
      .textContent,
  ).toBe("");
});
it("requires every watch limit and confirms only an exact receipt", async () => {
  const card = watchCard();
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockResolvedValue({ systemAsk: completeWatch(card), result: {} });
  mount(card);
  const start = screen.getByRole("button", {
    name: "Start watch",
  }) as HTMLButtonElement;
  expect(start.disabled).toBe(true);
  expect(
    screen
      .getAllByRole("combobox")
      .map((el) => (el as HTMLSelectElement).value),
  ).toEqual(["", ""]);
  selectLimits();
  for (const cap of ["0", "-1", "1.5", "9e7", "99999999999999999999999"]) {
    fireEvent.change(screen.getByLabelText("Total credit cap"), {
      target: { value: cap },
    });
    expect(start.disabled).toBe(true);
  }
  selectLimits();
  expect(start.disabled).toBe(false);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(start);
  await screen.findByText("Watching");
  expect(submit).toHaveBeenCalledWith(
    card.id,
    expect.objectContaining({ watch: limits, optionId: "approve_once" }),
  );
  expect(screen.getByText("Wk9yT7m2Lp5Qb4Ns")).toBeTruthy();
});
it("retains limits after a dismissed passkey and passes edits into a fresh challenge", async () => {
  const card = watchCard(false, true);
  const prompt = vi
    .spyOn(system, "obtainSystemAskPasskeyAssertion")
    .mockResolvedValue({
      ok: false,
      reason: "cancelled",
      message: "Cancelled",
    });
  const submit = vi.spyOn(system, "submitSystemAskAnswer");
  mount(card);
  selectLimits();
  fireEvent.click(screen.getByText("Start watch"));
  await screen.findByText("Verification cancelled");
  expect(prompt.mock.calls[0]?.[4]).toEqual(limits);
  fireEvent.change(screen.getByLabelText("Total credit cap"), {
    target: { value: "13" },
  });
  fireEvent.click(screen.getByText("Start watch"));
  await waitFor(() =>
    expect(prompt.mock.calls[1]?.[4]).toEqual({ ...limits, credits: 13 }),
  );
  expect(submit).not.toHaveBeenCalled();
});
it("checks an uncertain stop by ID without another answer and preserves reservations", async () => {
  const card = watchCard(true);
  const submit = vi
    .spyOn(system, "submitSystemAskAnswer")
    .mockRejectedValue(new Error("lost"));
  const read = vi
    .spyOn(system, "fetchSystemAsk")
    .mockResolvedValue(completeWatch(card));
  mount(card);
  fireEvent.click(screen.getByRole("button", { name: "Stop watch" }));
  await screen.findByText("Stop not confirmed");
  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  await screen.findByText("Stopped");
  expect(screen.getByText("3 spent · 2 reserved")).toBeTruthy();
  expect(read.mock.calls[0]?.[0]).toBe(card.id);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]?.[1].watch).toBeUndefined();
});
it("never displays a changed server limit as a successful start", async () => {
  const card = watchCard();
  const wrong = completeWatch(card);
  if (!wrong.watchReview?.selection) throw Error();
  wrong.watchReview.selection = { ...limits, hours: 168 };
  vi.spyOn(system, "submitSystemAskAnswer").mockResolvedValue({
    systemAsk: wrong,
    result: {},
  });
  const view = mount(card);
  selectLimits();
  fireEvent.click(screen.getByText("Start watch"));
  await waitFor(() => expect(view.container.textContent).toBe(""));
});
it.each([true, false])(
  "recovers a lost watch answer after reload by ID only, stop=%s",
  async (stop) => {
    const card = watchCard(stop);
    const submit = vi
      .spyOn(system, "submitSystemAskAnswer")
      .mockRejectedValue(new Error("lost"));
    const read = vi
      .spyOn(system, "fetchSystemAsk")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(completeWatch(card));
    const first = mount(card);
    if (!stop) selectLimits();
    fireEvent.click(
      screen.getByRole("button", { name: stop ? "Stop watch" : "Start watch" }),
    );
    await screen.findByText(
      stop ? "Stop not confirmed" : "Start not confirmed",
    );
    first.unmount();
    const key =
      "oa:watch-check:owner:" + (stop ? "stop" : "start") + ":" + card.id;
    expect(sessionStorage.getItem(key)).toBe(card.id);
    expect(JSON.stringify(sessionStorage)).not.toContain("Summarize blockers");
    mount(card);
    expect(screen.queryByText("Private task title")).toBeNull();
    expect(screen.queryByLabelText("Event")).toBeNull();
    const check = () =>
      fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    check();
    await screen.findByText("Couldn’t check status. Try again in a moment.");
    expect(sessionStorage.getItem(key)).toBe(card.id);
    check();
    await screen.findByText(stop ? "The watch stopped." : "The watch started.");
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(read.mock.calls.map(([id]) => id)).toEqual([card.id, card.id]);
    expect(submit).toHaveBeenCalledTimes(1);
  },
);
it("requires a closed server receipt to confirm expiry after reload", async () => {
  const card = watchCard();
  const key = "oa:watch-check:owner:start:" + card.id;
  sessionStorage.setItem(key, card.id);
  if (!card.watchReview) throw Error();
  vi.spyOn(system, "fetchSystemAsk")
    .mockResolvedValueOnce(card)
    .mockResolvedValue({
      ...card,
      ask: { ...card.ask, closed: true },
      watchReview: { ...card.watchReview, state: "expired" },
    });
  mount(card);
  fireEvent.click(screen.getByText("Check status"));
  await screen.findByText("Status unknown");
  expect(sessionStorage.getItem(key)).toBe(card.id);
  fireEvent.click(screen.getByText("Check status"));
  await screen.findByText("This request expired without starting a watch.");
  expect(sessionStorage.getItem(key)).toBeNull();
});

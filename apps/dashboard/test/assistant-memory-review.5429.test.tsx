import type { SystemAsk } from "@oa/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import * as system from "../src/api/systemAsks";
import { MemoryReview } from "../src/inbox/MemoryReview";
import { installHarness, lastClient, wrapper } from "./harness";

installHarness();
afterEach(() => {
  vi.restoreAllMocks();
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
      [off]: false,
    },
  });
  return render(<MemoryReview systemAsk={card} />, { wrapper });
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

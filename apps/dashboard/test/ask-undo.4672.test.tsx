import {
  type CommentAsk,
  type CommentThread,
  DEFAULT_RUNTIME_FLAGS,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import { useSetThreadStatus } from "../src/api/comments";
import { qk } from "../src/api/queries";
import { makeQueryClient } from "../src/api/queryClient";
import { AskBlock } from "../src/viewer/comments/asks";
import { installClock, settle } from "./clock";
import { installHarness, server } from "./harness";

installHarness();
installClock();

const me = { kind: "user" as const, id: "me", name: "Me", me: true };
const by = { ...me, id: "agent", name: "Planner", me: false };
const id = "Cd5fGhJkLm6nPqRs";
function mount(over: Partial<CommentAsk> = {}, enabled = true) {
  const client = makeQueryClient();
  const account = {
    ...fixtures.me,
    flags: { ...DEFAULT_RUNTIME_FLAGS, "asks.undo_send": enabled },
  };
  client.setQueryData(qk.me, account);
  server.use(http.get("*" + R.me, () => HttpResponse.json(account)));
  const calls: Request[] = [];
  const now = new Date().toISOString();
  const thread: CommentThread = {
    id: "thread",
    status: "open",
    anchor: { kind: "note" },
    version: 1,
    createdAt: now,
    resolvedAt: null,
    resolvedBy: null,
    comments: ["first", "second"].map((key) => ({
      id: key,
      author: by,
      body: "",
      createdAt: now,
      editedAt: null,
      typed: false,
      can: { edit: false, delete: false },
      ask: {
        question: key,
        options: [
          { id: "a", label: "Thursday" },
          { id: "b", label: "Friday" },
        ],
        to: [me],
        role: "decide",
        closed: false,
        ...over,
      },
    })),
  };
  for (const c of thread.comments)
    server.use(
      http.all("*" + R.commentAnswer(id, thread.id, c.id), ({ request }) => {
        calls.push(request);
        return HttpResponse.json(
          { error: { code: "conflict", message: "Try again" } },
          { status: 409 },
        );
      }),
    );
  const view = render(
    <QueryClientProvider client={client}>
      {thread.comments.map((c) => (
        <section key={c.id} aria-label={c.id}>
          <AskBlock artifactId={id} c={c} thread={thread} from={false} />
        </section>
      ))}
    </QueryClientProvider>,
  );
  const first = within(screen.getByRole("region", { name: "first" }));
  const second = within(screen.getByRole("region", { name: "second" }));
  const pick = () => fireEvent.click(first.getByText("Friday"));
  return { first, second, pick, calls, view, client, thread };
}

it("#5014 only Resolve on the same thread flushes and waits for every pick, even after unmount", async () => {
  const { client, thread, first, second, pick, view } = mount();
  const { result } = renderHook(() => useSetThreadStatus(id), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const writes: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  for (const c of thread.comments) {
    server.use(
      http.post(`*${R.commentAnswer(id, thread.id, c.id)}`, async () => {
        writes.push(c.id);
        if (c.id === "first") await held;
        return HttpResponse.json(c);
      }),
    );
  }
  for (const key of ["other", thread.id]) {
    server.use(
      http.patch(`*${R.commentThread(id, key)}`, () => {
        writes.push(`resolve ${key}`);
        return HttpResponse.json({ ...thread, id: key, status: "resolved" });
      }),
    );
  }
  const resolve = (key: string) =>
    act(() => result.current.mutate({ thread: key, status: "resolved" }));
  pick();
  resolve("other");
  await settle();
  expect(writes).toEqual(["resolve other"]);
  expect(first.getByText("Undo send")).toBeEnabled();
  fireEvent.click(second.getByText("Thursday"));
  await settle();
  resolve(thread.id);
  await settle();
  expect(writes).toEqual(["resolve other", "first", "second"]);
  view.unmount();
  release();
  await settle(5000);
  expect(writes).toEqual([
    "resolve other",
    "first",
    "second",
    "resolve thread",
  ]);
});

it("cancels a local pick at 4999ms with no request and restores focus", async () => {
  const { first, calls, pick } = mount();
  pick();
  expect(first.getByRole("status")).toHaveTextContent("Sending in 5s");
  await settle(4999);
  expect(first.getByRole("status")).toHaveTextContent("Sending in 1s");
  fireEvent.click(first.getByText("Undo send"));
  await settle(5000);
  expect(calls).toHaveLength(0);
  expect(first.getByRole("button", { name: /Friday/ })).toHaveFocus();
});

it.each([
  "timeout",
  "Send now",
  "pagehide",
  "popstate",
  "unmount",
  "second",
] as const)("flushes once on %s and rolls back a refusal", async (trigger) => {
  const { first, second, view, calls, pick } = mount();
  pick();
  if (trigger === "Send now") fireEvent.click(first.getByText(trigger));
  if (trigger === "pagehide" || trigger === "popstate")
    fireEvent(window, new Event(trigger));
  if (trigger === "unmount") view.unmount();
  if (trigger === "second") fireEvent.click(second.getByText("Thursday"));
  if (trigger === "timeout") await settle(5000);
  await settle();
  expect(calls).toHaveLength(1);
  expect(calls[0]?.method).toBe("POST");
  expect(calls[0]?.keepalive).toBe(true);
  if (trigger === "second") fireEvent.click(second.getByText("Undo send"));
  await settle(5000);
  expect(calls).toHaveLength(1);
  if (trigger !== "unmount") {
    expect(first.getByRole("alert")).toBeVisible();
    expect(first.getByRole("button", { name: /Friday/ })).toBeEnabled();
  }
});

it("keeps the active weigh-in on a failed Unsend and drops the entire bar at server time + 5m", async () => {
  const at = new Date(Date.now() - 290000).toISOString();
  const { first, calls } = mount({
    role: "weigh",
    decider: by,
    picks: [{ by: me, at, optionId: "a", typed: true }],
  });
  fireEvent.click(first.getByText("Unsend"));
  await settle();
  expect(calls[0]?.method).toBe("DELETE");
  expect(new URL(calls[0]!.url).searchParams.get("at")).toBe(at);
  expect(first.getByRole("alert")).toHaveTextContent("Your vote still stands");
  await settle(10000);
  expect(first.queryByText("Unsend")).toBeNull();
  expect(first.queryByText("Vote sent")).toBeNull();
  expect(first.getByText("Change")).toBeEnabled();
});

it("never marks a risky selection approved or shows the amber banner during grace", () => {
  const { first, pick, calls } = mount({
    options: [{ id: "b", label: "Friday", action: "deploy" }],
  });
  pick();
  expect(first.getByRole("status")).toHaveTextContent("Sending in 5s");
  expect(first.getByRole("button", { name: "Send now" })).toBeVisible();
  expect(first.getByRole("button", { name: "Undo send" })).toBeVisible();
  expect(first.queryByText("Approval hasn’t been sent.")).toBeNull();
  expect(first.queryByText(/Approved|was told/)).toBeNull();
  fireEvent.click(first.getByText("Undo send"));
  expect(calls).toHaveLength(0);
});

it.each([true, false])(
  "sends immediately for one-way cards or flag off (immediate %s)",
  async (immediate) => {
    const { first, pick, calls } = mount(
      {
        options: [
          { id: immediate ? "send_signing_invites_abc" : "b", label: "Friday" },
        ],
      },
      immediate,
    );
    pick();
    expect(first.queryByText("Undo send")).toBeNull();
    await settle();
    expect(calls).toHaveLength(1);
  },
);

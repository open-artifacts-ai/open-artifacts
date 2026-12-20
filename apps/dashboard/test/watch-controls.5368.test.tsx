import { R } from "@oa/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, expect, it } from "vitest";
import { AssistantWatches } from "../src/ai/AssistantWatches";
import type {
  AssistantWatch,
  WatchRequest,
  WatchSettings,
} from "../src/api/assistantWatches";
import { installHarness, mountHosted, server, wrapper } from "./harness";

installHarness();
afterEach(() => sessionStorage.clear());
const task = {
  destination: "dest",
  title: "Release",
  thread: "thread",
  request: "request",
  prompt: "Summarize",
  personal: true,
};
const watch: AssistantWatch = {
  id: "one",
  operation: "op",
  event: "comment",
  source: "dest",
  prompt: task.prompt,
  title: task.title,
  state: "watching",
  cap: 20,
  used: 3,
  reserved: 5,
  created: 1,
  expires: 1000,
};
const data: WatchSettings = {
  tasks: [task],
  pages: [{ id: "extra", title: "Other page" }],
  repos: ["a/repository"],
  watches: [],
};
const show = () =>
  render(<AssistantWatches owner="owner" name="Leo" />, { wrapper });
const click = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name }));
it.each([
  [true, false, true, true],
  [false, true, true, true],
  [true, true, true, true],
  [true, true, false, true],
  [true, true, true, false],
])(
  "settings hosted=%s watches=%s canConnect=%s assistant=%s",
  async (hosted, enabled, canConnect, assistant) => {
    let count = 0;
    mountHosted(
      "/settings/agents",
      hosted ? true : { selfHosted: true },
      (m) => ({
        ...m,
        canConnect,
        busOn: true,
        user: { ...m.user, role: "member" },
        flags: {
          ...m.flags,
          "agents.hosted_ai": assistant,
          "agents.consolidated_view": false,
          "ai.assistant_watches": enabled,
        },
      }),
      [
        http.get("*" + R.aiWatches, () => {
          count++;
          return HttpResponse.json(data);
        }),
      ],
    );
    if (assistant) await screen.findByText("Your built-in assistant");
    else await screen.findByRole("region", { name: "Apps you let in" });
    if (hosted && enabled && canConnect && assistant)
      await screen.findByText("No active watches");
    expect(screen.queryByText("Watches") !== null).toBe(
      hosted && enabled && canConnect && assistant,
    );
    expect(count).toBe(hosted && enabled && canConnect && assistant ? 1 : 0);
  },
);
it("restricts shared tasks, keeps values after rejection and retries with the same id", async () => {
  const requests: WatchRequest[] = [];
  server.use(
    http.get("*" + R.aiWatches, () =>
      HttpResponse.json({ ...data, tasks: [{ ...task, personal: false }] }),
    ),
    http.post("*" + R.aiWatches, async ({ request }) => {
      requests.push((await request.json()) as WatchRequest);
      return HttpResponse.json(
        { error: { code: "bad_request", message: "No" } },
        { status: 400 },
      );
    }),
  );
  show();
  await click("New watch");
  expect(screen.getByText("Shared task · Same page only")).toBeTruthy();
  expect(screen.queryByText("Repository")).toBeNull();
  expect(screen.queryByText("Other page")).toBeNull();
  const cap = screen.getByRole("spinbutton") as HTMLInputElement;
  fireEvent.change(cap, { target: { value: "0" } });
  expect((screen.getByText("Start watch") as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.change(cap, { target: { value: "12" } });
  await click("Start watch");
  await click("Retry save");
  await screen.findByText("Retry save");
  expect(cap.value).toBe("12");
  expect(requests[0]).toMatchObject({
    source: "dest",
    destination: "dest",
    thread: "thread",
    credits: 12,
  });
  expect(requests[1]).toEqual(requests[0]);
});
it("checks an uncertain save by GET across reloads without creating a duplicate", async () => {
  let operation = "",
    count = 0,
    visible = false;
  server.use(
    http.get("*" + R.aiWatches, ({ request }) =>
      HttpResponse.json({
        ...data,
        watches:
          visible &&
          new URL(request.url).searchParams.get("operation") === operation
            ? [{ ...watch, operation }]
            : [],
      }),
    ),
    http.post("*" + R.aiWatches, async ({ request }) => {
      count++;
      operation = ((await request.json()) as WatchRequest).operation;
      return HttpResponse.error();
    }),
  );
  const before = show();
  await click("New watch");
  await click("Start watch");
  await screen.findByText("Check status");
  before.unmount();
  show();
  await screen.findByText("Check status");
  expect(screen.queryByText("Retry save")).toBeNull();
  visible = true;
  await click("Check status");
  await screen.findByText("Watching");
  await waitFor(() =>
    expect(sessionStorage.getItem("oa:watch:pending:owner")).toBeNull(),
  );
  expect(count).toBe(1);
});
it("keeps the first watch stoppable during setup and shows the actual stop receipt", async () => {
  let stopped = false,
    count = 0;
  server.use(
    http.get("*" + R.aiWatches, () =>
      HttpResponse.json({
        ...data,
        watches: [{ ...watch, state: stopped ? "stopped" : "watching" }],
      }),
    ),
    http.post("*" + R.aiWatchStop("one"), () => {
      if (!count++) return HttpResponse.error();
      stopped = true;
      return HttpResponse.json({ id: "one", state: "stopped" });
    }),
  );
  show();
  await screen.findByText("5 reserved");
  await click("New watch");
  await click("Stop watch");
  await click("Retry stop");
  await screen.findByText("Stopped");
  expect(screen.getByText("Start watch")).toBeTruthy();
  await click("Cancel");
  await waitFor(() =>
    expect(document.activeElement?.textContent).toBe("New watch"),
  );
});
it("redacts a revoked task even when a stale label comes back", async () => {
  server.use(
    http.get("*" + R.aiWatches, () =>
      HttpResponse.json({
        ...data,
        tasks: [],
        watches: [{ ...watch, state: "access" }],
      }),
    ),
  );
  show();
  await screen.findByText("Unavailable task");
  expect(document.body.innerHTML).not.toContain("Summarize");
  expect(document.body.innerHTML).not.toContain("Release");
  expect(screen.getByText("Stop watch")).toBeTruthy();
});

it("keeps revoked watches separate from other tasks through setup, stop and cancel", async () => {
  let starts = 0,
    stopped = false;
  server.use(
    http.get("*" + R.aiWatches, () =>
      HttpResponse.json({
        ...data,
        tasks: [
          {
            ...task,
            prompt: "Check release notes",
            title: "Product launch",
            destination: "other",
            request: "next",
          },
        ],
        watches: [
          {
            ...watch,
            state: stopped ? "stopped" : "access",
            source: undefined,
            title: undefined,
            prompt: undefined,
            reserved: 0,
          },
        ],
      }),
    ),
    http.post("*" + R.aiWatches, () => {
      starts++;
      return HttpResponse.error();
    }),
    http.post("*" + R.aiWatchStop("one"), () => {
      stopped = true;
      return HttpResponse.json({ id: "one", state: "stopped" });
    }),
  );
  show();
  await screen.findByText("Other tasks");
  expect(screen.queryByText("Review setup")).toBeNull();
  const row = screen.getByText("Unavailable task").closest(".watch");
  expect(row?.querySelectorAll("button")).toHaveLength(1);
  expect(row?.querySelector("button")?.textContent).toBe("Stop watch");
  await click("New watch");
  const field = await screen.findByRole("combobox", { name: "Task" });
  expect(document.activeElement).toBe(field);
  expect(field.textContent).toBe("Check release notes");
  expect(
    screen.getByText("Choose a task from your open conversations."),
  ).toBeTruthy();
  expect(screen.queryByText(/existing watch continues/)).toBeNull();
  await click("Stop watch");
  await screen.findByText("Stopped");
  await click("Cancel");
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "New watch" }),
    ),
  );
  expect(screen.getByText("Other tasks")).toBeTruthy();
  expect(screen.getByText("Stopped")).toBeTruthy();
  expect(starts).toBe(0);
});

it("keeps per-watch controls distinct in setup and removes the active badge while stopping", async () => {
  let resolveStop = () => {};
  const pending = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  let stopped = false;
  server.use(
    http.get(`*${R.aiWatches}`, () =>
      HttpResponse.json({
        ...data,
        watches: [
          { ...watch, state: stopped ? "stopped" : "watching" },
          { ...watch, id: "two", operation: "other", prompt: "Inspect notes" },
        ],
      }),
    ),
    http.post(`*${R.aiWatchStop("one")}`, async () => {
      await pending;
      stopped = true;
      return HttpResponse.json({ id: "one", state: "stopped" });
    }),
  );
  show();
  await click("New watch");
  const second = screen.getByRole("button", {
    name: "Stop watch for Inspect notes",
  });
  expect(second.closest(".watch")?.classList.contains("rule")).toBe(true);
  await click("Stop watch for Summarize");
  const badge = await screen.findByText("Stopping");
  expect(badge.className).toBe("muted");
  expect(second.hasAttribute("disabled")).toBe(false);
  resolveStop();
  await screen.findByText("Stopped");
});

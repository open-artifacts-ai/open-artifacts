import { MEMORY_MCP_PATH, type Me, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { BUS_POLL_MS, qk } from "../src/api/queries";
import { installHarness, lastClient, mount, server } from "./harness";

installHarness();

const main = { ...fixtures.oauthClients[0], grantId: "main", resource: "/mcp" };
const memory = {
  ...main,
  grantId: "memory",
  resource: fixtures.me.instance.appUrl + MEMORY_MCP_PATH,
};
const connections = "/settings/connections";
const suggestion = () =>
  screen.queryByRole("button", { name: "Dismiss Memory suggestion" });

function serve({ enabled = true, bus = true, consolidated = false } = {}) {
  server.use(
    ...createHandlers({
      bus,
      flags: {
        "memory.enabled": enabled,
        "folders.enabled": true,
        "agents.consolidated_view": consolidated,
      },
    }),
  );
  server.use(
    http.get(`*${R.folders}`, () =>
      HttpResponse.json({ items: [], nextCursor: null }),
    ),
    http.get(`*${R.oauthClients}`, () => HttpResponse.json([main])),
  );
}

it("promotes the starter only once an actual Memory grant arrives, including an absolute resource", async () => {
  serve();
  const write = vi
    .fn()
    .mockRejectedValueOnce(new Error("denied"))
    .mockResolvedValue(undefined);
  const old = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: write },
    configurable: true,
  });
  try {
    mount("/memory");
    await screen.findByText("1. Connect an agent to Memory");
    const prompt = screen.getByText(/^Set up Open Artifacts Memory for me/);
    const value = `Set up Open Artifacts Memory for me. Follow ${location.origin}/llms.txt`;
    expect(prompt).toHaveTextContent(value);
    if (!prompt.parentElement) throw new Error("Missing setup prompt");
    const copy = within(prompt.parentElement).getByRole("button");
    fireEvent.click(copy);
    await screen.findByText("Select the prompt and copy it manually.");
    fireEvent.click(copy);
    await screen.findByText("Copied");
    expect(write).toHaveBeenLastCalledWith(value);
    expect(screen.queryByText("Connect another agent")).toBeNull();

    fireEvent.click(screen.getByText("Set up manually"));
    expect(screen.getByLabelText("Memory MCP URL")).toHaveValue(
      memory.resource,
    );
    expect(screen.getAllByRole("tab")).toHaveLength(9);
    expect(screen.getByText("load_memory")).toBeVisible();
    fireEvent.click(screen.getByText("2. Save your first memory"));
    expect(screen.getByText(/^Remember as a global/)).toBeVisible();
    act(() => lastClient.setQueryData(qk.oauthClients, [main, memory]));
    await screen.findByRole("heading", { name: "Save your first memory" });
    expect(screen.getByText("Connect another agent")).toHaveAttribute(
      "aria-haspopup",
      "dialog",
    );
    expect(screen.queryByText("Set up manually")).toBeNull();
    expect(screen.queryByText("Copied")).toBeNull();
    expect(screen.getByText(/^Remember as a global/)).toBeVisible();
  } finally {
    if (old) Object.defineProperty(navigator, "clipboard", old);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("Connections works with a Main grant and no bus. Its suggestion focuses the existing picker without changing the grant filter", async () => {
  serve({ bus: false });
  mount(connections);
  const setup = await screen.findByRole("button", { name: "Set up Memory" });
  expect(screen.getByRole("radio", { name: "Main (/mcp)" })).toBeChecked();
  const filter = screen.getByRole("button", { name: "Main (1)" });
  fireEvent.click(filter);
  fireEvent.click(setup);
  const toggle = screen.getByRole("radio", { name: "Memory (/memory/mcp)" });
  expect(toggle).toBeChecked();
  expect(toggle).toHaveFocus();
  expect(filter).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("radio", { name: "Token" }));
  fireEvent.click(setup);
  expect(screen.getByRole("radio", { name: "Token" })).toBeChecked();
  act(() => lastClient.setQueryData(qk.oauthClients, [main, memory]));
  await waitFor(() => expect(suggestion()).toBeNull());
  expect(toggle).toBeChecked();
});

it("Connections can suggest setup for a live agent alone, never an empty roster alone", async () => {
  serve();
  server.use(http.get(`*${R.oauthClients}`, () => HttpResponse.json([])));
  mount(connections);
  await screen.findByText("No apps connected yet.");
  await screen.findByText("Set up Memory");
  act(() => lastClient.setQueryData(qk.busAgents, { live: true, agents: [] }));
  await waitFor(() => expect(suggestion()).toBeNull());
});

it("picks up a grant from another window and stops polling after connection", async () => {
  serve();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    let reads = 0;
    server.use(
      http.get(`*${R.oauthClients}`, () =>
        HttpResponse.json(++reads === 1 ? [] : [memory]),
      ),
    );
    mount("/memory");
    await screen.findByText("1. Connect an agent to Memory");
    await act(() => vi.advanceTimersByTimeAsync(BUS_POLL_MS));
    await screen.findByRole("heading", { name: "Save your first memory" });
    await act(() => vi.advanceTimersByTimeAsync(2 * BUS_POLL_MS));
    expect(reads).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a cached Main grant from flashing setup during a refresh", async () => {
  serve();
  const router = mount("/agents");
  await screen.findByText("Open Memory");
  let finish!: () => void;
  server.use(
    http.get(
      `*${R.oauthClients}`,
      () =>
        new Promise<Response>((resolve) => {
          finish = () => resolve(HttpResponse.json([main, memory]));
        }),
    ),
  );
  await act(() => router.navigate({ to: "/memory" }));
  await waitFor(() => expect(finish).toBeDefined());
  expect(screen.queryByText("1. Connect an agent to Memory")).toBeNull();
  finish();
  await screen.findByText("Connect another agent");
});

it.each([false, true])(
  "Agents needs a live session and no Memory grant (consolidated %s)",
  async (consolidated) => {
    serve({ consolidated });
    mount("/agents");
    await screen.findByText("Open Memory");
    act(() =>
      lastClient.setQueryData(
        consolidated ? [...qk.busAgents, "consolidated"] : qk.busAgents,
        {
          live: true,
          agents: fixtures.busAgents.filter((a) => a.state !== "live"),
        },
      ),
    );
    await waitFor(() => expect(suggestion()).toBeNull());
    act(() =>
      lastClient.setQueryData(
        consolidated ? [...qk.busAgents, "consolidated"] : qk.busAgents,
        {
          live: true,
          agents: fixtures.busAgents,
        },
      ),
    );
    await screen.findByText("Open Memory");
    act(() => lastClient.setQueryData(qk.oauthClients, [memory]));
    await waitFor(() => expect(suggestion()).toBeNull());
  },
);

it("one dismissal covers both pages for this account and workspace and leaves the picker available", async () => {
  serve();
  const router = mount("/agents");
  fireEvent.click(
    await screen.findByRole("button", { name: "Dismiss Memory suggestion" }),
  );
  expect(suggestion()).toBeNull();
  await act(() => router.navigate({ to: connections }));
  await screen.findByRole("button", { name: "Main (1)" });
  expect(
    screen.getByRole("radio", { name: "Memory (/memory/mcp)" }),
  ).toBeVisible();
  expect(suggestion()).toBeNull();
  const me = lastClient.getQueryData<Me>(qk.me);
  if (!me) throw new Error("Missing account");
  act(() =>
    lastClient.setQueryData(qk.me, {
      ...me,
      user: { ...me.user, id: "another-user" },
    }),
  );
  await screen.findByText("Set up Memory");
  act(() => lastClient.setQueryData(qk.me, me));
  await waitFor(() => expect(suggestion()).toBeNull());
  act(() =>
    lastClient.setQueryData(qk.me, {
      ...me,
      instance: { ...me.instance, appUrl: "https://other.example" },
    }),
  );
  await screen.findByText("Set up Memory");
});

it.each(["/memory", connections, "/agents"])(
  "does not mistake loading or failed grants for zero Memory connections on %s",
  async (path) => {
    serve();
    let finish!: () => void;
    server.use(
      http.get(
        `*${R.oauthClients}`,
        () =>
          new Promise<Response>((resolve) => {
            finish = () => resolve(new HttpResponse(null, { status: 403 }));
          }),
      ),
    );
    mount(path);
    await waitFor(() => expect(finish).toBeDefined());
    expect(suggestion()).toBeNull();
    expect(screen.queryByText("1. Connect an agent to Memory")).toBeNull();
    finish();
    await waitFor(() =>
      expect(lastClient.getQueryState(qk.oauthClients)?.status).toBe("error"),
    );
    expect(suggestion()).toBeNull();
    expect(screen.queryByText("1. Connect an agent to Memory")).toBeNull();
  },
);

it.each(["disabled", "desktop"])(
  "does not request grants or suggest Memory in Agents when %s",
  async (mode) => {
    serve({ enabled: mode !== "disabled" });
    if (mode === "desktop") vi.stubGlobal("oaDesktop", { isDesktop: true });
    mount("/agents");
    await screen.findByLabelText("Find an agent");
    expect(suggestion()).toBeNull();
    expect(lastClient.getQueryData(qk.oauthClients)).toBeUndefined();
  },
);

it("reverts to the Desktop starter when the bridge attaches after mount", async () => {
  serve();
  const router = mount("/memory");
  await screen.findByText("Set up manually");
  vi.stubGlobal("oaDesktop", { isDesktop: true });
  act(() => {
    window.dispatchEvent(new Event("oa-desktop-ready"));
  });
  expect(screen.queryByText("Set up manually")).toBeNull();
  expect(screen.getByText(/^1\. Save your first memory/)).toBeVisible();
  await act(() => router.navigate({ to: connections }));
  await screen.findByRole("button", { name: "Main (1)" });
  expect(suggestion()).toBeNull();
});

it.each(["guest", "restricted", "missing endpoint"])(
  "%s has no Memory setup prompts or picker",
  async (mode) => {
    serve();
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...fixtures.me.flags,
            "memory.enabled": true,
            "folders.enabled": true,
          },
          ...(mode === "guest" && {
            user: { ...fixtures.me.user, role: "guest" },
          }),
          ...(mode === "restricted" && {
            auth: {
              method: "google",
              readOnly: true,
              cap: "restricted",
              expiresAt: null,
            },
          }),
          ...(mode === "missing endpoint" && {
            instance: { ...fixtures.me.instance, mcpUrl: "" },
          }),
        }),
      ),
    );
    const router = mount("/memory");
    await screen.findByText("Teach your agents how you like to work");
    expect(
      screen.queryByText(/Set up manually|Copy prompt|Save your first memory/i),
    ).toBeNull();
    expect(lastClient.getQueryData(qk.oauthClients)).toBeUndefined();
    if (mode === "restricted") {
      await act(() => router.navigate({ to: connections, hash: "memory-mcp" }));
      await screen.findByRole("heading", { name: "Connected apps" });
      expect(suggestion()).toBeNull();
      expect(screen.queryByRole("radio", { name: /Memory/ })).toBeNull();
      expect(
        screen.queryByLabelText("Filter connections by endpoint"),
      ).toBeNull();
    }
  },
);

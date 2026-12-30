import type { CapReason, Me, Role } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { useCanSetUpAgent } from "../src/settings/AgentSetupCard";
import {
  installHarness,
  lastClient,
  mount,
  mountHosted,
  page,
  server,
  wrapper,
} from "./harness";

installHarness();

const INSTRUCTION = () =>
  `Set up Open Artifacts for me: follow ${location.origin}/llms.txt`;
const none = http.get("*/api/v1/artifacts", () => page([], null));
const empty = () => server.use(none);
const clipboard = () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  return writeText;
};

describe("AgentSetupCard bus", () => {
  const BUS_INTRO =
    "Paste this into Claude Code, Cursor or any AI agent. It logs in through your browser and sets up the bus, so your agent hears your comments and answers.";
  const withBus = (on: boolean) =>
    http.get("*/api/v1/me", () =>
      HttpResponse.json({ ...fixtures.me, busOn: on, canConnect: true }),
    );

  it("bus on: the intro says setup includes the bus; the prompt is unchanged", async () => {
    server.use(withBus(true));
    mount("/settings/connections");
    expect(await screen.findByText(BUS_INTRO)).toBeInTheDocument();
    expect(screen.getByLabelText("Setup prompt")).toHaveValue(INSTRUCTION());
  });

  it("bus off: shows the default coding-agent note without the bus intro", async () => {
    server.use(withBus(false));
    mount("/settings/connections");
    expect(
      await screen.findByText(
        "Also works in Claude Code, Cursor, Codex, OpenCode, and pi.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(BUS_INTRO)).toBeNull();
  });
});

describe("AgentSetupCard", () => {
  it("shows both v3 cards on Settings › Connections with </> callout, /mcp URL, first prompt, and zero Chat Connector jargon", async () => {
    const writeText = clipboard();
    mount("/settings/connections");
    expect(
      await screen.findByRole("heading", {
        name: "Connect Claude Desktop (</> Code) or Coding Agent",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        name: "Connect Claude (Web / Mobile) or ChatGPT",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Live @replies")).toBeInTheDocument();
    expect(screen.getByText("No install")).toBeInTheDocument();
    expect(
      document.querySelector("[data-cd-strip] [data-cd-toggle]"),
    ).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/chat connector/i);

    const field = screen.getByLabelText("Setup prompt");
    expect(field).toHaveValue(INSTRUCTION());
    expect(field).toHaveAttribute("readonly");
    // The URL ends its line: nothing after it can read as part of it.
    expect(INSTRUCTION().split("\n")[0]).toMatch(
      new RegExp(`${location.origin}/llms\\.txt$`),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy setup prompt" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(INSTRUCTION()));
    expect(await screen.findByRole("button", { name: /Copied/ })).toBeTruthy();

    const chatUrlField = screen.getByLabelText(
      "Web and mobile connector address",
    );
    expect(chatUrlField).toHaveValue(fixtures.me.instance.mcpUrl);
    fireEvent.click(
      screen.getByRole("button", { name: "Copy web and mobile connector URL" }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(fixtures.me.instance.mcpUrl),
    );

    const firstPromptField = screen.getByLabelText("First chat prompt");
    expect(firstPromptField).toHaveValue(
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy first prompt" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
      ),
    );
  });

  it("a denied clipboard toasts the failure when execCommand fallback also fails", async () => {
    const prevExec = document.execCommand;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });
    try {
      mount("/settings/connections");
      fireEvent.click(
        await screen.findByRole("button", { name: "Copy setup prompt" }),
      );
      await screen.findByText(/couldn't copy/i);
      expect(screen.queryByRole("button", { name: /^Copied$/ })).toBeNull();
    } finally {
      Object.defineProperty(document, "execCommand", {
        value: prevExec,
        configurable: true,
      });
    }
  });

  it("clears the Copied state when an immediate retry fails after a successful copy", async () => {
    const prevExec = document.execCommand;
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });
    try {
      mount("/settings/connections");
      const copyBtn = await screen.findByRole("button", {
        name: "Copy setup prompt",
      });

      // Freeze setTimeout/clearTimeout after initial mount so the 2000ms reset
      // timer cannot fire and mask a missing clear on immediate failure.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
      try {
        await act(async () => {
          fireEvent.click(copyBtn);
          await Promise.resolve();
        });
        const copiedBtn = screen.getByRole("button", { name: /^Copied$/ });
        const copiedTimerIdx = setTimeoutSpy.mock.calls.findIndex(
          ([, delay]) => delay === 2000,
        );
        expect(copiedTimerIdx).toBeGreaterThanOrEqual(0);
        const copiedTimer = setTimeoutSpy.mock.results[copiedTimerIdx]?.value;

        clearTimeoutSpy.mockClear();
        await act(async () => {
          fireEvent.click(copiedBtn);
          await Promise.resolve();
          // Flush Sonner's 0ms toast delivery without advancing toward the
          // 2000ms Copied reset timer.
          vi.advanceTimersByTime(0);
        });

        // Assert synchronously with 0ms elapsed on the fake clock: Copied must
        // clear immediately on failure and cancel the pending 2000ms timer.
        expect(screen.getByText(/couldn't copy/i)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /^Copied$/ })).toBeNull();
        expect(
          screen.getByRole("button", { name: "Copy setup prompt" }),
        ).toBeInTheDocument();
        expect(clearTimeoutSpy).toHaveBeenCalledWith(copiedTimer);
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
        vi.useRealTimers();
      }
    } finally {
      Object.defineProperty(document, "execCommand", {
        value: prevExec,
        configurable: true,
      });
    }
  });

  it("falls back to textarea + document.execCommand when navigator.clipboard is unavailable or fails", async () => {
    const prevExec = document.execCommand;
    const exec = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: exec,
      configurable: true,
    });
    try {
      mount("/settings/connections");
      fireEvent.click(
        await screen.findByRole("button", { name: "Copy setup prompt" }),
      );
      await waitFor(() => expect(exec).toHaveBeenCalledWith("copy"));
      expect(
        await screen.findByRole("button", { name: /^Copied$/ }),
      ).toBeTruthy();
      expect(screen.queryByText(/couldn't copy/i)).toBeNull();
    } finally {
      Object.defineProperty(document, "execCommand", {
        value: prevExec,
        configurable: true,
      });
    }
  });

  it("shows in the empty Mine library, keeping the Settings link", async () => {
    empty();
    mount("/mine");
    await screen.findByText("Ask your agent to publish something");
    expect(await screen.findByLabelText("Setup prompt")).toHaveValue(
      INSTRUCTION(),
    );
    expect(
      screen.getByRole("link", { name: /Settings → AI Apps & Tokens/ }),
    ).toHaveAttribute("href", "/settings/connections");
  });

  it("not in a filtered empty state", async () => {
    empty();
    mount("/mine?format=markdown");
    await screen.findByText("No artifacts match these filters");
    expect(screen.queryByLabelText("Setup prompt")).toBeNull();
  });

  // The server's canConnect: consent, /mcp and POST /tokens refuse all of these.
  const asRole =
    (role: Role) =>
    (m: Me): Me => ({ ...m, user: { ...m.user, role } });
  const capped =
    (role: Role, cap: CapReason) =>
    (m: Me): Me => ({
      ...asRole(role)(m),
      auth: m.auth && { ...m.auth, readOnly: true, cap },
    });
  /** Fixtures' /me has no auth, as Access-only; give it one to cap. */
  const withAuth =
    (f: (m: Me) => Me) =>
    (m: Me): Me =>
      f({
        ...m,
        auth: { method: "code", readOnly: false, cap: null, expiresAt: null },
      });
  const meLoaded = async () => {
    await waitFor(() => expect(lastClient.getQueryData(qk.me)).toBeTruthy());
    await act(async () => {});
  };

  it.each([
    [
      "hosted",
      () => mountHosted("/mine", true, capped("guest", "guest"), [none]),
    ],
    [
      "Access-only, whose /me has no auth",
      () => {
        server.use(
          none,
          http.get("*/api/v1/me", () =>
            HttpResponse.json(asRole("guest")(fixtures.me)),
          ),
        );
        return mount("/mine");
      },
    ],
  ])("a guest never stays on Mine (%s)", async (_how, go) => {
    const router = go();
    await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
    expect(screen.queryByLabelText("Setup prompt")).toBeNull();
  });

  it.each([
    ["a restricted member", capped("member", "restricted")],
    [
      "a member in a code session outside the domains",
      capped("member", "guest"),
    ],
    [
      "an owner in a code session outside the domains",
      capped("owner", "guest"),
    ],
  ])("not for %s in the empty Mine library", async (_who, me) => {
    mountHosted("/mine", true, me, [none]);
    await screen.findByText("No artifacts yet");
    await meLoaded();
    expect(
      screen.getByText("Artifacts shared with you show up in Shared with me."),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Setup prompt")).toBeNull();
    expect(
      screen.queryByText("Ask your agent to publish something"),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: /connect an agent/i }),
    ).toBeNull();
  });

  it("a member with no MCP URL keeps Mine's agent wording", async () => {
    mountHosted(
      "/mine",
      true,
      (m) => ({
        ...asRole("member")(m),
        instance: { ...m.instance, mcpUrl: "" },
      }),
      [none],
    );
    await meLoaded();
    await screen.findByText("Ask your agent to publish something");
    expect(screen.queryByText("No artifacts yet")).toBeNull();
  });

  // The rule itself, away from the redirects that keep guests off both screens.
  it.each<[string, (m: Me) => Me, boolean]>([
    ["owner", asRole("owner"), true],
    ["admin", asRole("admin"), true],
    ["member", asRole("member"), true],
    ["guest with no Me.auth (an older server)", asRole("guest"), false],
    ["guest", withAuth(capped("guest", "guest")), false],
    ["restricted member", withAuth(capped("member", "restricted")), false],
    [
      "code session outside the domains",
      withAuth(capped("member", "guest")),
      false,
    ],
  ])("useCanSetUpAgent: %s", (_who, me, can) => {
    lastClient.setQueryData(qk.me, me(fixtures.me));
    const { result } = renderHook(useCanSetUpAgent, { wrapper });
    expect(result.current).toBe(can);
  });

  it.each([
    ["a restricted member", capped("member", "restricted")],
    [
      "a member in a code session outside the domains",
      capped("member", "guest"),
    ],
  ])("not for %s on Settings › Connections", async (_who, me) => {
    mountHosted("/settings/connections", true, me);
    await screen.findByRole("heading", { name: "Connected apps" });
    await meLoaded();
    expect(
      screen.queryByRole("heading", {
        name: "Connect Claude Desktop (</> Code) or Coding Agent",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", {
        name: "Connect Claude (Web / Mobile) or ChatGPT",
      }),
    ).toBeNull();
    expect(screen.queryByRole("heading", { name: "MCP server" })).toBeNull();
    expect(screen.queryByLabelText("MCP server URL")).toBeNull();
  });

  it("a guest never reaches Settings › Connections", async () => {
    const router = mountHosted(
      "/settings/connections",
      true,
      capped("guest", "guest"),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
    expect(screen.queryByLabelText("Setup prompt")).toBeNull();
  });

  it.each<[Role]>([["owner"], ["admin"], ["member"]])(
    "shows for an uncapped %s on both screens",
    async (role) => {
      mountHosted("/mine", true, asRole(role), [none]);
      expect(await screen.findByLabelText("Setup prompt")).toBeTruthy();
      cleanup();
      mountHosted("/settings/connections", true, asRole(role));
      expect(await screen.findByLabelText("Setup prompt")).toBeTruthy();
      expect(screen.getByRole("heading", { name: "MCP server" })).toBeTruthy();
    },
  );

  it("hides with the MCP card when the instance has no MCP URL", async () => {
    const none_ = (m: Me): Me => ({
      ...m,
      instance: { ...m.instance, mcpUrl: "" },
    });
    mountHosted("/settings/connections", true, none_);
    await screen.findByRole("heading", { name: "Connected apps" });
    expect(screen.queryByRole("heading", { name: "MCP server" })).toBeNull();
    expect(screen.queryByLabelText("Setup prompt")).toBeNull();
  });

  it("has no em dash", () => {
    expect(INSTRUCTION()).not.toContain("—");
    expect(INSTRUCTION()).not.toContain("–");
  });
});

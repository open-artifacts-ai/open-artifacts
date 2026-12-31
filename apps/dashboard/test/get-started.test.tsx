import type { Me } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { qk, useInviteMember } from "../src/api/queries";
import { installHarness, mount, mountHosted, page, server } from "./harness";

installHarness();

// No artifacts, and the server (which knows the same) has no first one either.
const none = () => {
  const state: Record<string, unknown> = {
    dismissed: false,
    completed: false,
    firstArtifact: null,
  };
  return [
    http.get("*/api/v1/artifacts", () => page([], null)),
    http.get("*/api/v1/onboarding", () => HttpResponse.json(state)),
    http.put("*/api/v1/onboarding", async ({ request }) => {
      Object.assign(state, (await request.json()) as Record<string, unknown>);
      return HttpResponse.json(state);
    }),
  ];
};
const noTokens = () => [
  http.get("*/api/v1/tokens", () => HttpResponse.json([])),
  http.get("*/api/v1/oauth-clients", () => HttpResponse.json([])),
  http.get("*/api/v1/members", () =>
    HttpResponse.json(fixtures.members.filter((m) => m.role === "owner")),
  ),
];
const owner = (m: Me): Me => ({ ...m, user: { ...m.user, role: "owner" } });
const billing = (over: Record<string, unknown>) => (m: Me) => {
  const o = owner(m);
  return {
    ...o,
    instance: {
      ...o.instance,
      billing: {
        tier: "solo",
        status: "active",
        trialEndsAt: null,
        graceUntil: null,
        readOnly: false,
        reason: "solo",
        ...over,
      },
    } as Me["instance"],
  };
};
const trialLine = /30-day Team trial/;
const heading = () => screen.findByRole("heading", { name: "Get started" });

describe("Get started checklist", () => {
  it("shows the steps to the owner with the setup prompt", async () => {
    server.use(...none(), ...noTokens());
    mount("/");
    await heading();
    expect(screen.getByText("0 of 5")).toBeInTheDocument();
    expect(screen.getByText("Connect your agent")).toBeInTheDocument();
    expect(screen.getByLabelText("Setup prompt")).toHaveValue(
      `Set up Open Artifacts for me: follow ${location.origin}/llms.txt`,
    );
    expect(screen.getByText("Waiting for your agent…")).toBeInTheDocument();
    expect(screen.getByText("Publish your first artifact")).toBeInTheDocument();
  });

  it("renders the v3 4-tab picker, realistic Claude Desktop </> callout, copyable first prompt, and zero Chat Connector jargon", async () => {
    server.use(...none(), ...noTokens());
    mount("/");
    await heading();
    const tabs = within(
      screen.getByRole("tablist", { name: "Choose your AI app" }),
    ).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual([
      "Claude Desktop (</> Code)Rec",
      "Claude (Web / Mobile Chat)",
      "ChatGPT",
      "Claude Code / Cursor",
    ]);
    // Tab 1 (default): realistic Claude Desktop </> callout + 2-step visual expanded
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("← Click </> (Code)")).toBeInTheDocument();
    expect(screen.getByText(/not the Chat bubbles icon/)).toBeInTheDocument();
    expect(screen.getByText(/Documents ▾/)).toBeInTheDocument();
    // Collapse & expand the 2-step visual
    fireEvent.click(screen.getByRole("button", { name: "Hide 2-step visual" }));
    expect(screen.queryByText("← Click </> (Code)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 2-step visual" }));
    expect(screen.getByText("← Click </> (Code)")).toBeInTheDocument();

    // Tab 2: Claude (Web / Mobile Chat) with /mcp URL + copyable first prompt + zero Chat Connector jargon
    fireEvent.click(tabs[1] as HTMLElement);
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Connector address")).toHaveValue(
      fixtures.me.instance.mcpUrl,
    );
    expect(screen.getByLabelText("First chat prompt")).toHaveValue(
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
    );
    expect(document.body.textContent).not.toMatch(/chat connector/i);

    // Tab 3: ChatGPT with /mcp URL + copyable first prompt
    fireEvent.click(tabs[2] as HTMLElement);
    expect(tabs[2]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Connector address")).toHaveValue(
      fixtures.me.instance.mcpUrl,
    );
    expect(screen.getByLabelText("First chat prompt")).toHaveValue(
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
    );

    // Tab 4: Claude Code / Cursor
    fireEvent.click(tabs[3] as HTMLElement);
    expect(tabs[3]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Setup prompt")).toHaveValue(
      `Set up Open Artifacts for me: follow ${location.origin}/llms.txt`,
    );
    expect(document.body.textContent).not.toMatch(/chat connector/i);
  });

  it("gives a connected web/mobile chat owner a copyable first prompt in step 2", async () => {
    server.use(
      http.get("*/api/v1/artifacts", () => page([], null)),
      http.get("*/api/v1/members", () =>
        HttpResponse.json(fixtures.members.filter((m) => m.role === "owner")),
      ),
      http.get("*/api/v1/onboarding", () =>
        HttpResponse.json({
          dismissed: false,
          completed: false,
          firstArtifact: null,
          busConnected: false,
        }),
      ),
    );
    mount("/");
    await heading();
    expect(
      screen.getByText("Connected via Claude (web / mobile) or ChatGPT."),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("First chat prompt")).toHaveValue(
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
    );
  });

  it("ticks the connection from a token, then the artifact", async () => {
    server.use(
      ...none(),
      http.get("*/api/v1/members", () =>
        HttpResponse.json(fixtures.members.filter((m) => m.role === "owner")),
      ),
    );
    mount("/");
    await heading();
    expect(screen.getByText("1 of 5")).toBeInTheDocument();
    expect(screen.getByText("Agent connected")).toBeInTheDocument();
    expect(
      screen.getByText("Waiting for the first artifact…"),
    ).toBeInTheDocument();
  });

  it("ticks the artifact from the server when the own one is past the loaded pages (#1832)", async () => {
    // Only someone else's artifact is loaded; the server knows the owner has one.
    const theirs = fixtures.artifacts[0];
    if (!theirs) throw new Error("no fixture");
    server.use(
      http.get("*/api/v1/artifacts", () =>
        page(
          [{ ...theirs, owner: { ...theirs.owner, id: "someone-else" } }],
          "next",
        ),
      ),
      ...noTokens(),
      http.get("*/api/v1/onboarding", () =>
        HttpResponse.json({
          dismissed: false,
          completed: false,
          hasArtifacts: true,
        }),
      ),
    );
    mount("/");
    await heading();
    expect(screen.getByText("1 of 5")).toBeInTheDocument();
    expect(
      screen.getByText("Published: your first artifact"),
    ).toBeInTheDocument();
  });

  it("does not count the seeded Welcome as the first artifact (older server)", async () => {
    const W = "WmCnEfGhJk4mNpQr";
    const mine = {
      ...(fixtures.artifacts[0] as object),
      id: W,
      title: "Welcome",
    };
    server.use(
      http.get("*/api/v1/artifacts", () => page([mine], null)),
      ...noTokens(),
      http.get("*/api/v1/onboarding", () =>
        HttpResponse.json({ dismissed: false, completed: false, welcomeId: W }),
      ),
    );
    mount("/");
    await heading();
    expect(screen.getByText("Publish your first artifact")).toBeInTheDocument();
    expect(screen.getByText("0 of 5")).toBeInTheDocument();
  });

  it("an older server still counts an own artifact that is not the Welcome", async () => {
    const W = "WmCnEfGhJk4mNpQr";
    const welcome = {
      ...(fixtures.artifacts[0] as object),
      id: W,
      title: "Welcome",
    };
    server.use(
      http.get("*/api/v1/artifacts", () =>
        page([welcome, fixtures.artifacts[0]], null),
      ),
      ...noTokens(),
      http.get("*/api/v1/onboarding", () =>
        HttpResponse.json({ dismissed: false, completed: false, welcomeId: W }),
      ),
    );
    mount("/");
    await heading();
    expect(screen.getByText("1 of 5")).toBeInTheDocument();
  });

  it("firstArtifact decides: hasArtifacts counts Welcome, so it does not tick", async () => {
    server.use(
      http.get("*/api/v1/artifacts", () => page([fixtures.artifacts[0]], null)),
      ...noTokens(),
      http.get("*/api/v1/onboarding", () =>
        HttpResponse.json({
          dismissed: false,
          completed: false,
          hasArtifacts: true,
          welcomeId: "WmCnEfGhJk4mNpQr",
          firstArtifact: null,
        }),
      ),
    );
    mount("/");
    await heading();
    expect(screen.getByText("0 of 5")).toBeInTheDocument();
  });

  it("ticks from firstArtifact when the server gives one", async () => {
    server.use(
      http.get("*/api/v1/artifacts", () => page([], null)),
      ...noTokens(),
      http.get("*/api/v1/onboarding", () =>
        HttpResponse.json({
          dismissed: false,
          completed: false,
          hasArtifacts: true,
          welcomeId: "WmCnEfGhJk4mNpQr",
          firstArtifact: { id: "Cd5fGhJkLm6nPqRs", title: "Landing page" },
        }),
      ),
    );
    mount("/");
    await heading();
    expect(screen.getByText("1 of 5")).toBeInTheDocument();
  });

  // #2632: a member gets their own card (MemberGetStarted), never the owner's.
  it("an invited member gets their own card, not the owner's", async () => {
    mountHosted(
      "/",
      true,
      (m) => ({ ...m, user: { ...m.user, role: "member" } }),
      [...none(), ...noTokens()],
    );
    await screen.findByText("No artifacts yet");
    const card = await screen.findByRole("region", { name: "Get started" });
    expect(card).toHaveAttribute("data-member");
    expect(screen.queryByText("Invite your team")).toBeNull();
  });

  describe("the five steps (#2478)", () => {
    const withOnboarding = (o: Record<string, unknown>) =>
      server.use(
        http.get("*/api/v1/artifacts", () => page([], null)),
        ...noTokens(),
        http.get("*/api/v1/onboarding", () =>
          HttpResponse.json({
            dismissed: false,
            completed: false,
            firstArtifact: null,
            ...o,
          }),
        ),
      );

    it("an owner who never connected the bus sees three steps, the invite, '0 of 3' and the bus line (#2890)", async () => {
      withOnboarding({ busConnected: false });
      mount("/");
      await heading();
      expect(screen.getByText("0 of 3")).toBeInTheDocument();
      expect(screen.queryByText("Name your agent")).toBeNull();
      expect(screen.queryByText("Mention your agent")).toBeNull();
      expect(
        screen.getByText("Publish your first artifact"),
      ).toBeInTheDocument();
      expect(screen.getByText("Answer your agent's ask")).toBeInTheDocument();
      expect(document.querySelector("[data-bus-line]")?.textContent).toBe(
        "Want your agent to hear @mentions on its own? Connect the bus from Claude Code or Claude Desktop's Code tab.",
      );
    });

    it("an owner sees 'Comment on a page' with firstComment: six steps, or four without the bus (#2953)", async () => {
      withOnboarding({ busConnected: true, firstComment: null });
      mount("/");
      await heading();
      expect(screen.getByText("0 of 6")).toBeInTheDocument();
      expect(screen.getByText("Comment on a page")).toBeInTheDocument();
      expect(
        screen.getByText(
          "Select some text on any page and leave a comment, or reply in a thread. It's how you, your team and your agents work on the same page.",
        ),
      ).toBeInTheDocument();
      cleanup();
      withOnboarding({ busConnected: false, firstComment: null });
      mount("/");
      await heading();
      expect(screen.getByText("0 of 4")).toBeInTheDocument();
      expect(screen.queryByText("Mention your agent")).toBeNull();
    });

    it("the owner's done comment step names the page (#2953)", async () => {
      withOnboarding({
        busConnected: true,
        firstComment: { artifactId: "a", title: "Roadmap" },
      });
      mount("/");
      await heading();
      expect(screen.getByText("You commented on Roadmap.")).toBeInTheDocument();
    });

    it("with the bus connected the five and no bus line", async () => {
      withOnboarding({ busConnected: true });
      mount("/");
      await heading();
      expect(screen.getByText("0 of 5")).toBeInTheDocument();
      expect(screen.getByText("Name your agent")).toBeInTheDocument();
      expect(document.querySelector("[data-bus-line]")).toBeNull();
    });

    it("lists the five in order, then the optional invite, with Product's strings", async () => {
      withOnboarding({});
      mount("/");
      await heading();
      const titles = [...document.querySelectorAll("ol > li")].map((li) =>
        (li.firstElementChild?.nextElementSibling?.textContent ?? "").replace(
          " (current step)",
          "",
        ),
      );
      expect(titles).toEqual([
        "Connect your agent",
        "Name your agent",
        "Publish your first artifact",
        "Mention your agent",
        "Answer your agent's ask",
        "Invite your team (optional)",
      ]);
      expect(screen.getByText("0 of 5")).toBeInTheDocument();
      expect(
        screen.getByText(
          "Your agent will suggest a name. It's what you'll type after @ in comments.",
        ),
      ).toBeInTheDocument();
      // Before a name exists, {name} reads "your agent".
      expect(
        screen.getByText(
          "Open your first page, type @ in a comment and pick your agent. It replies in the thread.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByText(
          "When your agent asks a question on a page, pick an option to answer.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Leave a comment/)).toBeNull();
      expect(screen.queryByText(/No reply yet/)).toBeNull();
    });

    it("ticks each new step from the server, with the agent's name", async () => {
      withOnboarding({
        agentNamed: true,
        agentName: "Atlas",
        firstArtifact: { id: "Cd5fGhJkLm6nPqRs", title: "Q4 report" },
        hasArtifacts: true,
      });
      mount("/");
      await heading();
      expect(screen.getByText("2 of 5")).toBeInTheDocument();
      expect(screen.getByText("Named: Atlas")).toBeInTheDocument();
      expect(screen.getByText("Published: Q4 report")).toBeInTheDocument();
      expect(
        screen.getByText(
          "Open your first page, type @ in a comment and pick Atlas. It replies in the thread.",
        ),
      ).toBeInTheDocument();
    });

    it("shows 4 done and 5 done", async () => {
      withOnboarding({
        agentNamed: true,
        agentName: "Atlas",
        mentionReplied: true,
        askAnswered: true,
      });
      mount("/");
      await heading();
      expect(screen.getByText("Atlas replied")).toBeInTheDocument();
      expect(screen.getByText("Answered")).toBeInTheDocument();
    });

    it("capitalizes the step 4 done line when there is no name", async () => {
      withOnboarding({ agentNamed: true, mentionReplied: true });
      mount("/");
      await heading();
      expect(screen.getByText("Your agent replied")).toBeInTheDocument();
    });

    it("the optional invite row has no number", async () => {
      withOnboarding({});
      mount("/");
      await heading();
      const li = [...document.querySelectorAll("ol > li")].pop();
      expect(li?.textContent).toContain("Invite your team");
      expect(li?.firstElementChild?.textContent).toBe("");
    });

    it("says the stalled line on step 4 only while it is stalled", async () => {
      withOnboarding({ agentNamed: true, mentionStalled: true });
      mount("/");
      await heading();
      expect(
        screen.getByText(
          'No reply yet. Your agent may not be listening. Ask it: "Check the bus."',
        ),
      ).toBeInTheDocument();
    });
  });

  it("ticks the invite once someone else is a member", async () => {
    server.use(...none(), ...noTokens());
    server.use(
      http.get("*/api/v1/members", () => HttpResponse.json(fixtures.members)),
    );
    mount("/");
    await heading();
    expect(screen.getByText("0 of 5")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Invite people" })).toBeNull();
  });

  it("hides on Hide and stays hidden", async () => {
    server.use(...none(), ...noTokens());
    mount("/");
    await heading();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Get started" })).toBeNull(),
    );
    // The server holds it: a fresh mount (another browser) is still hidden.
    cleanup();
    mount("/");
    await screen.findByText("No artifacts yet");
    expect(screen.queryByRole("heading", { name: "Get started" })).toBeNull();
    expect(
      Object.keys(localStorage).filter((k) => k.includes("getStarted")),
    ).toEqual([]);
  });

  it("leaves on its own once all three steps are done", async () => {
    mount("/");
    await screen.findByRole("link", { name: fixtures.artifacts[0]?.title });
    expect(screen.queryByRole("heading", { name: "Get started" })).toBeNull();
  });

  it("omits the trial line off Solo (self-hosted)", async () => {
    server.use(...none(), ...noTokens());
    mount("/");
    await heading();
    expect(screen.queryByText(trialLine)).toBeNull();
  });

  const hosted = (over: Record<string, unknown>) =>
    mountHosted("/", true, billing(over), [...none(), ...noTokens()]);

  it("says the trial line on Solo and free when a trial can start", async () => {
    hosted({});
    await heading();
    expect(
      screen.getByText(
        "Inviting someone starts a 30-day Team trial. Your Solo plan stays as it is.",
      ),
    ).toBeInTheDocument();
  });

  it("says the trial line on the free tier", async () => {
    hosted({ tier: "free" });
    await heading();
    expect(screen.getByText(trialLine)).toBeInTheDocument();
    expect(screen.queryByText(/Solo plan/)).toBeNull();
  });

  it("marks the current step", async () => {
    server.use(...none(), ...noTokens());
    mount("/");
    await heading();
    const cur = document.querySelector('[aria-current="step"]');
    expect(cur).toHaveTextContent("Connect your agent");
    expect(cur).toHaveTextContent("(current step)");
  });

  it("omits the trial line once a trial was used", async () => {
    hosted({ trialEndsAt: "2026-01-01T00:00:00.000Z" });
    await heading();
    expect(screen.queryByText(trialLine)).toBeNull();
  });

  it("omits the trial line when paused or read-only", async () => {
    hosted({ readOnly: true, status: "lapsed", reason: "solo_unpaid" });
    await heading();
    expect(screen.queryByText(trialLine)).toBeNull();
  });

  it("offers Invite people and Not now only at step 3", async () => {
    server.use(...none(), ...noTokens());
    mount("/");
    await heading();
    expect(screen.queryByRole("link", { name: "Invite people" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
  });

  it("Not now hides the checklist once the first artifact exists", async () => {
    mount("/");
    // Default fixtures: a token and artifacts, but only the owner as member.
    server.use(
      http.get("*/api/v1/members", () =>
        HttpResponse.json(fixtures.members.filter((m) => m.role === "owner")),
      ),
    );
    await heading();
    expect(
      screen.getByRole("link", { name: "Invite people" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Get started" })).toBeNull(),
    );
  });

  it("shows to an owner whose agent connected before their first visit", async () => {
    // A token and an artifact by someone else already exist; the owner never
    // opened the Library. It is open, not decided away by first-visit timing.
    server.use(
      ...none(),
      http.get("*/api/v1/members", () =>
        HttpResponse.json(fixtures.members.filter((m) => m.role === "owner")),
      ),
    );
    mount("/");
    await heading();
    expect(screen.getByText("1 of 5")).toBeInTheDocument();
    expect(screen.getByText("Agent connected")).toBeInTheDocument();
  });

  it("stays gone once finished, even when a step later undoes", async () => {
    let members = fixtures.members;
    server.use(http.get("*/api/v1/members", () => HttpResponse.json(members)));
    mount("/");
    await screen.findByRole("link", { name: fixtures.artifacts[0]?.title });
    // All three done: the completion is saved on the server.
    await waitFor(async () => {
      const r = await fetch("/api/v1/onboarding");
      expect(await r.json()).toMatchObject({ completed: true });
    });
    cleanup();
    members = fixtures.members.filter((m) => m.role === "owner");
    mount("/");
    await screen.findByRole("link", { name: fixtures.artifacts[0]?.title });
    expect(screen.queryByRole("heading", { name: "Get started" })).toBeNull();
  });

  it("does not show once the server says it was hidden", async () => {
    server.use(...none(), ...noTokens());
    server.use(
      http.get("*/api/v1/onboarding", () =>
        HttpResponse.json({ dismissed: true, completed: false }),
      ),
    );
    mount("/");
    await screen.findByText("No artifacts yet");
    expect(screen.queryByRole("heading", { name: "Get started" })).toBeNull();
  });

  it("styles Invite people with the accent", async () => {
    mount("/");
    server.use(
      http.get("*/api/v1/members", () =>
        HttpResponse.json(fixtures.members.filter((m) => m.role === "owner")),
      ),
    );
    await heading();
    expect(
      screen.getByRole("link", { name: "Invite people" }).className,
    ).toMatch(/--oa-accent/);
  });

  it("re-reads Me and the members after an invite (the trial line and invite step)", async () => {
    server.use(
      http.post("*/api/v1/members", () =>
        HttpResponse.json(
          {
            ...fixtures.members.find((m) => m.role !== "owner"),
            emailed: false,
          },
          { status: 201 },
        ),
      ),
    );
    const qc = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const spy = vi.spyOn(qc, "invalidateQueries");
    const wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useInviteMember(), { wrapper: wrap });
    await act(() =>
      result.current.mutateAsync({ email: "new@example.com", role: "member" }),
    );
    const keys = spy.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toContainEqual(qk.me);
    expect(keys).toContainEqual(qk.members);
  });
});

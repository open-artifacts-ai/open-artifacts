import { DEFAULT_RUNTIME_FLAGS, type Me, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import {
  EXAMPLES_BY_ROLE,
  PROMPTS_BY_ROLE,
  QUEST_STORAGE_KEY,
} from "../src/library/inspirationData";
import {
  calls,
  installHarness,
  lastClient,
  mount,
  page,
  server,
} from "./harness";

installHarness();

const flagOn = (extra?: Partial<Me["flags"]>): Me["flags"] => ({
  ...DEFAULT_RUNTIME_FLAGS,
  "onboarding.inspiration_v1": true,
  ...extra,
});

const serveEmpty = (flags: Me["flags"] = DEFAULT_RUNTIME_FLAGS) => {
  server.use(
    http.get("*/api/v1/me", () => HttpResponse.json({ ...fixtures.me, flags })),
    http.get("*/api/v1/artifacts", () => page([], null)),
    http.get("*/api/v1/folders", () => page([], null)),
  );
};

const serveWithArtifacts = (flags: Me["flags"]) => {
  server.use(
    http.get("*/api/v1/me", () => HttpResponse.json({ ...fixtures.me, flags })),
  );
};

describe("InspirationShelf (#4424)", () => {
  describe("fail-closed: flag off", () => {
    it("empty library without flag does NOT render InspirationShelf", async () => {
      serveEmpty();
      mount("/");
      await screen.findByText("No artifacts yet");
      expect(screen.queryByTestId("inspiration-shelf")).toBeNull();
    });

    it("empty library with flag explicitly false does NOT render InspirationShelf", async () => {
      serveEmpty({
        ...DEFAULT_RUNTIME_FLAGS,
        "onboarding.inspiration_v1": false,
      });
      mount("/");
      await screen.findByText("No artifacts yet");
      expect(screen.queryByTestId("inspiration-shelf")).toBeNull();
    });
  });

  describe("flag on + empty library", () => {
    it("renders InspirationShelf when library is empty and flag is on", async () => {
      serveEmpty(flagOn());
      mount("/");
      expect(
        await screen.findByTestId("inspiration-shelf"),
      ).toBeInTheDocument();
    });

    it("renders role pills", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");
      expect(screen.getByRole("button", { name: "All" })).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Founder / Ops" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Engineering" }),
      ).toBeInTheDocument();
    });

    it("renders 4 example cards for the default (all) role", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");
      const cards = screen.getAllByTestId(/^example-card-/);
      expect(cards).toHaveLength(4);
    });

    it("renders 4 prompt cards for the default role", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");
      const cards = screen.getAllByTestId("prompt-card");
      expect(cards).toHaveLength(4);
    });

    it("renders the first-run quest", async () => {
      serveEmpty(flagOn());
      mount("/");
      expect(await screen.findByTestId("first-run-quest")).toBeInTheDocument();
    });

    it("renders the contrast strip", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");
      expect(screen.getByText("Permanent link")).toBeInTheDocument();
      expect(screen.getByText("Works with any AI app")).toBeInTheDocument();
    });
  });

  describe("role pill filtering", () => {
    it("clicking a role pill changes displayed examples", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");

      const engButton = screen.getByRole("button", { name: "Engineering" });
      fireEvent.click(engButton);

      const engExamples = EXAMPLES_BY_ROLE.eng;
      for (const ex of engExamples) {
        expect(screen.getByText(ex.title)).toBeInTheDocument();
      }
    });

    it("clicking a role pill changes displayed prompts", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");

      fireEvent.click(screen.getByRole("button", { name: "Marketing" }));

      const marketingPrompts = PROMPTS_BY_ROLE.marketing;
      for (const p of marketingPrompts) {
        expect(screen.getByText(p.title)).toBeInTheDocument();
      }
    });
  });

  describe("copy prompt", () => {
    it("clicking Copy prompt calls clipboard and toggles button text", async () => {
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");

      const copyButtons = screen.getAllByRole("button", {
        name: "Copy prompt",
      });
      fireEvent.click(copyButtons[0]);

      const firstPromptText = PROMPTS_BY_ROLE.all[0].text;
      expect(writeText).toHaveBeenCalledWith(firstPromptText);
      expect(screen.getByText("Copied!")).toBeInTheDocument();
    });
  });

  describe("quest dismiss", () => {
    it("clicking Dismiss hides the quest", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("first-run-quest");

      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByTestId("first-run-quest")).toBeNull();
    });

    it("dismiss persists to localStorage", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("first-run-quest");

      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

      const raw = localStorage.getItem("oa-inspiration-quest") ?? "{}";
      const stored = JSON.parse(raw);
      expect(stored.dismissed).toBe(true);
    });
  });

  describe("preview modal", () => {
    it("clicking Preview opens the preview modal", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");

      const previewButtons = screen.getAllByRole("button", { name: "Preview" });
      fireEvent.click(previewButtons[0]);

      expect(await screen.findByTestId("preview-modal")).toBeInTheDocument();
      expect(
        screen.getByRole("dialog", { name: /Preview:/ }),
      ).toBeInTheDocument();
    });

    it("clicking close dismisses the preview modal", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");

      fireEvent.click(screen.getAllByRole("button", { name: "Preview" })[0]);
      await screen.findByTestId("preview-modal");

      fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
      expect(screen.queryByTestId("preview-modal")).toBeNull();
    });

    it("Escape closes the preview modal", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");

      fireEvent.click(screen.getAllByRole("button", { name: "Preview" })[0]);
      await screen.findByTestId("preview-modal");

      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByTestId("preview-modal")).toBeNull(),
      );
    });
  });

  describe("non-empty library", () => {
    it("keeps the organized state when the root has only folders", async () => {
      server.use(
        ...createHandlers({
          flags: flagOn({ "folders.enabled": true }),
          seedFolders: true,
        }),
      );
      server.use(http.get(`*${R.artifacts}`, () => page([], null)));
      mount("/");
      await screen.findByRole("heading", {
        name: "Everything is organized in your folders",
      });
      expect(screen.queryByTestId("inspiration-shelf")).toBeNull();
    });

    it("keeps filtered results separate from a first run", async () => {
      serveEmpty(flagOn());
      mount("/?format=html");
      await screen.findByText("No artifacts match these filters");
      expect(screen.queryByTestId("inspiration-shelf")).toBeNull();
    });

    it("keeps the seeded page accessible and skips the Welcome redirect, even before first open", async () => {
      const welcome = { ...fixtures.artifacts[0], title: "Renamed tour" };
      serveEmpty(flagOn());
      server.use(
        http.get(`*${R.artifacts}`, () => page([welcome], null)),
        http.get(`*${R.onboarding}`, () =>
          HttpResponse.json({
            dismissed: true,
            completed: false,
            welcomeId: welcome.id,
            welcomeOpened: false,
            agentConnected: true,
          }),
        ),
      );
      const writes = calls("PUT");
      const router = mount("/");
      expect(await screen.findByTestId("first-run-quest")).toHaveTextContent(
        "1 of 3",
      );
      expect(
        await screen.findByRole("link", { name: welcome.title }),
      ).toBeVisible();
      expect(router.state.location.pathname).toBe("/");
      expect(writes.some((c) => c.path === R.onboarding)).toBe(false);
    });

    it("a member's own Welcome alongside the seeded Welcome hides Quick start", async () => {
      const [seed, mine] = fixtures.artifacts;
      serveEmpty(flagOn());
      server.use(
        http.get(`*${R.artifacts}`, () =>
          page(
            [
              { ...seed, title: "Welcome" },
              { ...mine, title: "Welcome" },
            ],
            null,
          ),
        ),
        http.get(`*${R.onboarding}`, () =>
          HttpResponse.json({
            dismissed: false,
            completed: false,
            welcomeId: seed.id,
            welcomeOpened: true,
          }),
        ),
      );
      mount("/");
      await screen.findByRole("region", { name: "Get started" });
      expect(
        await screen.findAllByRole("link", { name: "Welcome" }),
      ).toHaveLength(2);
      expect(screen.queryByTestId("inspiration-shelf")).toBeNull();
    });

    it("InspirationShelf does NOT render when library has artifacts (flag on)", async () => {
      serveWithArtifacts(flagOn());
      mount("/");
      for (const a of fixtures.artifacts) {
        await screen.findByRole("link", { name: a.title });
      }
      expect(screen.queryByTestId("inspiration-shelf")).toBeNull();
    });
  });

  it.each(["owner", "member"] as const)(
    "keeps both connection steps in sync for a %s, including a change in another tab",
    async (role) => {
      let agentConnected = false;
      localStorage.setItem(
        QUEST_STORAGE_KEY,
        JSON.stringify({ connect: true }),
      );
      serveEmpty(flagOn());
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            user: { ...fixtures.me.user, role },
            flags: flagOn(),
          }),
        ),
        http.get(`*${R.onboarding}`, () =>
          HttpResponse.json({
            dismissed: false,
            completed: false,
            agentConnected,
            firstArtifact: null,
            firstComment: null,
            busConnected: false,
          }),
        ),
      );
      mount("/");
      const checklist = await screen.findByRole("region", {
        name: "Get started",
      });
      const quest = await screen.findByTestId("first-run-quest");
      const setup = () =>
        within(quest).queryByRole("link", { name: "Set up connection" });
      expect(checklist).toHaveTextContent("0 of 4");
      expect(checklist).not.toHaveTextContent("Your first page has a question");
      expect(quest).toHaveTextContent("0 of 3");
      expect(setup()).toHaveAttribute("href", "/settings/connections");
      agentConnected = true;
      await act(async () => {
        await lastClient.invalidateQueries({ queryKey: qk.onboarding });
      });
      await waitFor(() => expect(checklist).toHaveTextContent("1 of 4"));
      expect(quest).toHaveTextContent("1 of 3");
      expect(quest).toHaveTextContent("Your AI app is connected.");
      expect(setup()).toBeNull();
    },
  );

  describe("copy to library", () => {
    it("clicking Copy to Library posts to artifacts", async () => {
      serveEmpty(flagOn());
      const posted = calls("POST");
      server.use(
        http.post("*/api/v1/artifacts", () =>
          HttpResponse.json({ id: "new-123", version: 1, url: "/a/new-123" }),
        ),
      );
      mount("/");
      await screen.findByTestId("inspiration-shelf");

      const copyButtons = screen.getAllByRole("button", {
        name: "Copy to Library",
      });
      fireEvent.click(copyButtons[0]);

      await waitFor(() =>
        expect(posted.some((c) => c.path === "/api/v1/artifacts")).toBe(true),
      );
    });
  });
});

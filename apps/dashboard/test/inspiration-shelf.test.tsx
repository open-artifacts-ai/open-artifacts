import { DEFAULT_RUNTIME_FLAGS, type Me } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import {
  EXAMPLES_BY_ROLE,
  PROMPTS_BY_ROLE,
} from "../src/library/inspirationData";
import { calls, installHarness, mount, page, server } from "./harness";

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
    http.get("*/api/v1/folders", () => HttpResponse.json({ items: [] })),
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
    it("InspirationShelf does NOT render when library has artifacts (flag on)", async () => {
      serveWithArtifacts(flagOn());
      mount("/");
      for (const a of fixtures.artifacts) {
        await screen.findByRole("link", { name: a.title });
      }
      expect(screen.queryByTestId("inspiration-shelf")).toBeNull();
    });
  });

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

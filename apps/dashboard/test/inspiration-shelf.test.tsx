import {
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  PublishInputSchema,
  SLIDES_MANIFEST_PATH,
  SlidesManifestSchema,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import {
  buildExampleHtml,
  examplePublishInput,
} from "../src/library/exampleTemplate";
import {
  EXAMPLES_BY_ROLE,
  exampleLabel,
  PROMPTS_BY_ROLE,
  ROLES,
} from "../src/library/inspirationData";
import { duplicateSlideInDeck } from "../src/viewer/slides/slideDeckHtml";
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
    it.each([
      ["on", "Collaborative Doc", "doc"],
      ["needs_paid", "Markdown", "markdown"],
      [undefined, "Markdown", "markdown"],
    ] as const)(
      "matches the RFC label and copy to docs=%s",
      async (docs, label, format) => {
        serveEmpty(flagOn());
        server.use(
          http.get("*/api/v1/me", () =>
            HttpResponse.json({
              ...fixtures.me,
              flags: flagOn(),
              instance: { ...fixtures.me.instance, docs },
            }),
          ),
        );
        const posts = calls("POST");
        mount("/");
        fireEvent.click(
          await screen.findByRole("button", { name: "Engineering" }),
        );
        const card = within(screen.getByTestId("example-card-proposal"));
        expect(card.getByText(label)).toBeInTheDocument();
        fireEvent.click(card.getByRole("button", { name: "Preview" }));
        const modal = within(screen.getByTestId("preview-modal"));
        expect(modal.getByText(label)).toBeInTheDocument();
        fireEvent.click(
          modal.getByRole("button", { name: "Copy to my Library" }),
        );
        await waitFor(() =>
          expect(
            posts.find((p) => p.path === "/api/v1/artifacts")?.body,
          ).toMatchObject({
            title: "Architecture RFC & Review Doc",
            format,
            content: expect.stringContaining("## Review questions"),
          }),
        );
      },
    );

    it("keeps the deck usable as HTML when native Slides are disabled", async () => {
      serveEmpty(flagOn({ "slides.enabled": false }));
      const posts = calls("POST");
      mount("/");
      fireEvent.click(
        await screen.findByRole("button", { name: "Founder / Ops" }),
      );
      const card = within(screen.getByTestId("example-card-qbr"));
      expect(card.getByText("HTML Slides (6)")).toBeInTheDocument();
      expect(card.getByText("Slide 2 / 6")).toBeInTheDocument();
      fireEvent.click(card.getByRole("button", { name: "Copy to Library" }));
      await waitFor(() =>
        expect(
          posts.find((p) => p.path === "/api/v1/artifacts")?.body,
        ).toMatchObject({
          format: "html",
          files: {
            "index.html": expect.stringContaining('data-slide-id="slide-6"'),
            "example.js": expect.any(String),
          },
        }),
      );
    });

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

describe("example fidelity (#5051)", () => {
  for (const role of ROLES) {
    const examples = EXAMPLES_BY_ROLE[role.id];
    it(`${role.label} has the advertised slide count in the preview and saved deck`, () => {
      const deck = examples.find((ex) => ex.thumb === "slides");
      if (!deck) throw new Error("Missing slide example");
      const count = role.id === "founder" || role.id === "product" ? 6 : 5;
      expect(exampleLabel(deck)).toBe(`Slides (${count})`);
      const input = examplePublishInput(deck);
      expect(input.format).toBe("slides");
      const manifest = SlidesManifestSchema.parse(
        JSON.parse(String(input.files?.[SLIDES_MANIFEST_PATH])),
      );
      expect(manifest.slides).toHaveLength(count);
      const preview = buildExampleHtml(deck, "/assets/sample.js");
      const saved = String(input.files?.["index.html"]);
      for (const html of [preview, saved]) {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const slides = Array.from(doc.querySelectorAll("[data-slide-id]"));
        expect(slides.map((s) => s.getAttribute("data-slide-id"))).toEqual(
          manifest.slides.map((s) => s.id),
        );
        expect(slides.map((s) => s.querySelector("h2")?.textContent)).toEqual(
          manifest.slides.map((s) => s.title),
        );
        expect(doc.querySelector("#idx")?.textContent).toBe(
          `Slide 1 of ${count}`,
        );
      }
      // The copied deck must also stay in sync after a native filmstrip edit.
      const edited = duplicateSlideInDeck(manifest, saved, {}, 0);
      if (!edited) throw new Error("Unrecognized example deck");
      const editedDoc = new DOMParser().parseFromString(
        edited.html,
        "text/html",
      );
      expect(editedDoc.querySelector("#idx")?.textContent).toBe(
        `Slide 1 of ${edited.deck.slides.length}`,
      );
    });
    it(`${role.label} uses external scripts only and publishes self-contained copies`, () => {
      for (const example of examples) {
        const input = PublishInputSchema.parse(examplePublishInput(example));
        const doc = new DOMParser().parseFromString(
          buildExampleHtml(example, "/assets/sample.js"),
          "text/html",
        );
        expect(
          doc.querySelector(
            "script:not([src]), [onclick], [oninput], [onchange]",
          ),
        ).toBeNull();
        if (example.thumb === "doc") {
          expect(input.format).toBe("doc");
          expect(input.content).toContain(example.questions[0]);
          expect(doc.scripts).toHaveLength(0);
        } else {
          expect(doc.scripts).toHaveLength(1);
          expect(doc.scripts[0].getAttribute("src")).toBe("/assets/sample.js");
          expect(input.files?.["index.html"]).toContain(
            '<script src="example.js"></script>',
          );
          expect(input.files?.["example.js"]).toContain("addEventListener");
        }
      }
    });
  }
});

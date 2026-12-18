import { runInNewContext } from "node:vm";
import {
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  PublishInputSchema,
  R,
  SLIDES_MANIFEST_PATH,
  SlidesManifestSchema,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { toast } from "@oa/ui/shadcn";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUS_POLL_MS, qk } from "../src/api/queries";
import {
  buildExampleHtml,
  examplePublishInput,
} from "../src/library/exampleTemplate";
import {
  EXAMPLES_BY_ROLE,
  exampleLabel,
  MIGRATION_PROMPT,
  PROMPTS_BY_ROLE,
  QUEST_STORAGE_KEY,
  ROLES,
} from "../src/library/inspirationData";
import { duplicateSlideInDeck } from "../src/viewer/slides/slideDeckHtml";
import {
  calls,
  findVisibleToast,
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

const serveEmpty = (
  flags: Me["flags"] = DEFAULT_RUNTIME_FLAGS,
  hosted = false,
) => {
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags,
        instance: { ...fixtures.me.instance, hosted },
      }),
    ),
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

  describe.each([false, true])("copy prompt (hosted=%s)", (hosted) => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const setClipboard = (value: unknown) =>
      Object.defineProperty(navigator, "clipboard", {
        value,
        configurable: true,
      });
    afterEach(() => {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    });

    const openGallery = async () => {
      fireEvent(document, new CustomEvent("oa-open-browse-examples"));
      return within(await screen.findByTestId("browse-examples-gallery"));
    };

    it("keeps a shelf success when a closed gallery's earlier write fails", async () => {
      let refuse!: () => void;
      const pending = new Promise<void>((_, reject) => {
        refuse = () => reject(new Error("denied"));
      });
      setClipboard({
        writeText: vi
          .fn()
          .mockReturnValueOnce(pending)
          .mockResolvedValueOnce(undefined),
      });
      serveEmpty(flagOn(), hosted);
      mount("/");
      const shelf = within(await screen.findByTestId("inspiration-shelf"));
      const gallery = await openGallery();
      fireEvent.click(
        gallery.getAllByRole("button", { name: "Copy prompt" })[0],
      );
      fireEvent.click(gallery.getByRole("button", { name: "Close" }));
      const migration = shelf.getByRole("button", {
        name: "Copy migration prompt",
      });
      fireEvent.click(migration);
      await findVisibleToast("Migration prompt copied");
      await act(async () => refuse());
      expect(migration).toHaveTextContent("Copied!");
      // Sonner schedules its DOM update. Check the current notification
      // synchronously after the older promise settles.
      expect(toast.getToasts()).toContainEqual(
        expect.objectContaining({ title: "Migration prompt copied" }),
      );
    });

    it("clears a shelf success when the same prompt is refused in Browse examples", async () => {
      const writeText = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("denied"));
      setClipboard({ writeText });
      serveEmpty(flagOn(), hosted);
      mount("/");
      const shelf = within(await screen.findByTestId("inspiration-shelf"));
      const original = shelf.getAllByRole("button", { name: "Copy prompt" })[0];
      fireEvent.click(original);
      await findVisibleToast("Prompt copied to clipboard");
      expect(original).toHaveTextContent("Copied!");
      const gallery = await openGallery();
      const same = within(gallery.getAllByTestId("prompt-card")[0]).getByRole(
        "button",
        { name: "Copy prompt" },
      );
      fireEvent.click(same);
      await findVisibleToast("Couldn't copy");
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("browse-examples-gallery")).toBeNull();
      expect(writeText.mock.calls).toEqual([
        [PROMPTS_BY_ROLE.all[0].text],
        [PROMPTS_BY_ROLE.all[0].text],
      ]);
      expect(original).toHaveTextContent("Copy prompt");
      expect(original).toBeEnabled();
      expect(shelf.queryByText("Copied!")).toBeNull();
    });

    it("ignores an older write resolving after a newer refusal on another card", async () => {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      setClipboard({
        writeText: vi
          .fn()
          .mockReturnValueOnce(pending)
          .mockRejectedValueOnce(new Error("denied")),
      });
      serveEmpty(flagOn(), hosted);
      mount("/");
      const shelf = within(await screen.findByTestId("inspiration-shelf"));
      fireEvent.click(shelf.getAllByRole("button", { name: "Copy prompt" })[0]);
      fireEvent.click(
        shelf.getByRole("button", { name: "Copy migration prompt" }),
      );
      await findVisibleToast("Couldn't copy");
      await act(async () => finish());
      expect(shelf.queryByText("Copied!")).toBeNull();
      expect(screen.queryByText("Prompt copied to clipboard")).toBeNull();
    });

    it.each([
      ["Copy prompt", PROMPTS_BY_ROLE.all[0].text],
      ["Copy migration prompt", MIGRATION_PROMPT],
    ])(
      "%s reports only successful writes and recovers after failure",
      async (label, text) => {
        serveEmpty(flagOn(), hosted);
        mount("/");
        const shelf = await screen.findByTestId("inspiration-shelf");
        const button = within(shelf).getAllByRole("button", { name: label })[0];
        let finish!: () => void;
        const writeText = vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
        setClipboard({ writeText });
        fireEvent.click(button);
        expect(writeText).toHaveBeenCalledWith(text);
        expect(button).toHaveTextContent(label);
        await act(async () => finish());
        expect(button).toHaveTextContent("Copied!");

        writeText.mockRejectedValueOnce(new Error("denied"));
        fireEvent.click(button);
        expect(button).toHaveTextContent(label);
        await findVisibleToast("Couldn't copy");
        expect(button).toBeEnabled();
        expect(screen.queryByText("Copied!")).toBeNull();
        writeText.mockResolvedValueOnce(undefined);
        fireEvent.click(button);
        await waitFor(() => expect(button).toHaveTextContent("Copied!"));
        await waitFor(() =>
          expect(screen.queryByText("Couldn't copy")).toBeNull(),
        );

        setClipboard(undefined);
        fireEvent.click(button);
        await findVisibleToast("Couldn't copy");
        expect(button).toHaveTextContent(label);
        expect(button).toBeEnabled();
      },
    );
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

    it("Escape in the header returns to the Preview button", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");

      const trigger = screen.getAllByRole("button", { name: "Preview" })[0];
      fireEvent.click(trigger);
      const close = screen.getByRole("button", { name: "Close preview" });
      expect(close).toHaveFocus();
      fireEvent.keyDown(close, { key: "Escape" });
      expect(screen.queryByTestId("preview-modal")).toBeNull();
      expect(trigger).toHaveFocus();
    });

    it("only accepts Escape from the preview frame and keeps the original opener across examples", async () => {
      serveEmpty(flagOn());
      mount("/");
      await screen.findByTestId("inspiration-shelf");
      fireEvent(document, new CustomEvent("oa-open-browse-examples"));
      const gallery = await screen.findByTestId("browse-examples-gallery");
      const trigger = within(gallery).getByRole("button", {
        name: /Preview Q3 Launch/,
      });
      fireEvent.click(trigger);
      const preview = screen.getByTestId("preview-modal");
      fireEvent.click(within(preview).getByRole("tab", { name: /Quarterly/ }));
      const source = preview.querySelector("iframe")?.contentWindow;
      if (!source) throw new Error("Missing preview frame");
      const dismissal = { oa: 1, type: "example-escape" };
      const message = (source: Window | null, data: unknown) =>
        fireEvent(
          window,
          new MessageEvent("message", { source, data, origin: "null" }),
        );
      message(window, dismissal);
      message(null, dismissal);
      message(source, { ...dismissal, oa: 2 });
      message(source, { oa: 1, type: "theme" });
      expect(preview).toBeInTheDocument();

      message(source, dismissal);
      expect(preview).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      expect(gallery).toBeInTheDocument();
      fireEvent.keyDown(trigger, { key: "Escape" });
      expect(gallery).not.toBeInTheDocument();
    });

    it("still closes on document Escape when focus is outside the preview", async () => {
      serveEmpty(flagOn());
      mount("/");
      fireEvent.click(
        await screen.findByRole("button", { name: /Preview Q3 Launch/ }),
      );
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("preview-modal")).toBeNull();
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

  it.each([
    { role: "owner", hosted: false },
    { role: "owner", hosted: true },
    { role: "member", hosted: false },
    { role: "member", hosted: true },
  ])(
    "refreshes pages and folders once when the $role checklist sees the first ordinary page (hosted=$hosted)",
    async ({ role, hosted }) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const first = fixtures.artifacts[0];
        let published = false;
        serveEmpty(flagOn());
        server.use(
          http.get(`*${R.me}`, () =>
            HttpResponse.json({
              ...fixtures.me,
              user: { ...fixtures.me.user, role },
              instance: { ...fixtures.me.instance, hosted },
              flags: flagOn(),
            }),
          ),
          http.get(`*${R.artifacts}`, () =>
            page(published ? [first] : [], null),
          ),
          http.get(`*${R.onboarding}`, ({ request }) => {
            const library =
              new URL(request.url).searchParams.get("excludeMemory") === "true";
            return HttpResponse.json({
              dismissed: false,
              completed: false,
              agentConnected: true,
              firstArtifact: library
                ? published
                  ? first
                  : null
                : { id: "memory", title: "My notes" },
            });
          }),
        );
        mount("/");
        const checklist = await screen.findByRole("region", {
          name: "Get started",
        });
        await screen.findByTestId("inspiration-shelf");
        expect(checklist).not.toHaveTextContent("Published:");
        const gets = calls("GET");
        const reads = (path: string) =>
          gets.filter((c) => c.path === path).length;
        const poll = () => act(() => vi.advanceTimersByTimeAsync(BUS_POLL_MS));
        await poll();
        expect(reads(R.onboarding)).toBe(1);
        expect(reads(R.artifacts)).toBe(0);
        expect(reads(R.folders)).toBe(0);
        published = true;
        await poll();
        await screen.findByRole("link", { name: first.title });
        expect(checklist).toHaveTextContent(`Published: ${first.title}`);
        expect(screen.queryByTestId("inspiration-shelf")).toBeNull();
        await poll();
        expect(reads(R.onboarding)).toBe(3);
        expect(reads(R.artifacts)).toBe(1);
        expect(reads(R.folders)).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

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

describe("example keyboard events (#5108)", () => {
  it.each([
    ["checklist", 'input[type="checkbox"]'],
    ["slides", "#next"],
    ["calc", 'input[type="range"]'],
    ["calc", "summary"],
  ])("forwards Escape from %s %s only in previews", (kind, selector) => {
    const example = EXAMPLES_BY_ROLE.eng.find((ex) => ex.thumb === kind);
    if (!example) throw new Error("Missing interactive example");
    const files = examplePublishInput(example).files;
    const preview = buildExampleHtml(example, "/assets/sample.js", "light");
    const saved = String(files?.["index.html"]);
    for (const html of [preview, saved]) {
      const doc = new DOMParser().parseFromString(html, "text/html");
      const postMessage = vi.fn();
      // Run the shared script against each document with a separate parent.
      runInNewContext(String(files?.["example.js"]), {
        document: doc,
        window: {
          addEventListener: doc.addEventListener.bind(doc),
          parent: { postMessage },
        },
      });
      const control = doc.querySelector(selector);
      if (!control) throw new Error("Missing control");
      for (const key of ["ArrowRight", "Escape"])
        control.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true }),
        );
      expect(postMessage.mock.calls).toEqual(
        html === preview ? [[{ oa: 1, type: "example-escape" }, "*"]] : [],
      );
    }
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
        expect(doc.scripts).toHaveLength(1);
        expect(doc.scripts[0].getAttribute("src")).toBe("/assets/sample.js");
        if (example.thumb === "doc") {
          expect(input.format).toBe("doc");
          expect(input.content).toContain(example.questions[0]);
          expect(input.files).toBeUndefined();
        } else {
          expect(input.files?.["index.html"]).toContain(
            '<script src="example.js"></script>',
          );
          expect(input.files?.["example.js"]).toContain("addEventListener");
        }
      }
    });
  }
});

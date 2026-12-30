import {
  DEFAULT_RUNTIME_FLAGS,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  type Me,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { QUEST_STORAGE_KEY } from "../src/library/inspirationData";
import {
  calls,
  installHarness,
  lastClient,
  mount,
  page,
  server,
} from "./harness";

installHarness();

const nowIso = () => new Date().toISOString();

const emptyThread = (): LibraryThread => ({
  status: "idle",
  entries: [],
  hasEarlier: false,
  summarized: false,
  draft: null,
  steps: [],
  pending: [],
  unread: false,
  empty: true,
});

const makeMe = (opts: {
  hosted: boolean;
  flags: Partial<Me["flags"]>;
}): Me => ({
  ...fixtures.me,
  canConnect: true,
  instance: {
    ...fixtures.me.instance,
    hosted: opts.hosted,
    ...(opts.hosted
      ? {
          billing: {
            tier: "solo" as const,
            status: "active" as const,
            trialEndsAt: null,
            graceUntil: null,
            readOnly: false,
          },
        }
      : {}),
  },
  flags: {
    ...DEFAULT_RUNTIME_FLAGS,
    ...opts.flags,
  },
});

const serveEmptyLibrary = (opts: {
  hosted: boolean;
  flags: Partial<Me["flags"]>;
  agentConnected?: boolean;
}) => {
  server.use(
    http.get(`*${R.me}`, () => HttpResponse.json(makeMe(opts))),
    http.get(`*${R.artifacts}`, () => page([], null)),
    http.get(`*${R.folders}`, () => page([], null)),
    http.get(`*${R.onboarding}`, () =>
      HttpResponse.json({
        dismissed: false,
        completed: false,
        agentConnected: opts.agentConnected ?? false,
        firstArtifact: null,
        firstComment: null,
      }),
    ),
  );
};

describe("empty-library @Assistant starter chips (#6090)", () => {
  describe.each([
    { label: "self-hosted, thread on", hosted: false, threadFlag: true },
    { label: "hosted, thread on", hosted: true, threadFlag: true },
    { label: "self-hosted, thread off", hosted: false, threadFlag: false },
    { label: "hosted, thread off", hosted: true, threadFlag: false },
  ])("$label", ({ hosted, threadFlag }) => {
    const flags: Partial<Me["flags"]> = {
      [HOSTED_AI_FLAG]: true,
      [LIBRARY_THREAD_FLAG]: threadFlag,
      "onboarding.inspiration_v1": false,
    };

    const composerLabel = threadFlag ? "Message @Assistant" : "Prompt";

    it("keeps starter chips visible after click and clears unsent starter text on close", async () => {
      serveEmptyLibrary({ hosted, flags });
      server.use(
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({ available: true, docs: true, slides: true }),
        ),
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(emptyThread()),
        ),
      );

      mount("/");
      const starter = await screen.findByRole("heading", {
        name: "Start with Assistant",
      });
      const starterBox = starter.closest("[data-library-assistant-starter]");
      expect(starterBox).not.toBeNull();

      fireEvent.click(
        within(starterBox as HTMLElement).getByRole("button", {
          name: "Open Assistant",
        }),
      );

      const panel = within(await screen.findByRole("dialog"));
      const firstChip = await panel.findByRole("button", {
        name: "What changed recently?",
      });
      const secondChip = panel.getByRole("button", {
        name: "Create slides about recent changes",
      });

      // Clicking a starter chip fills the composer AND keeps both starter chips visible.
      fireEvent.click(firstChip);
      const input = panel.getByLabelText(composerLabel) as HTMLTextAreaElement;
      expect(input.value).toBe("What changed recently?");
      expect(
        panel.getByRole("button", { name: "What changed recently?" }),
      ).toBeVisible();
      expect(
        panel.getByRole("button", {
          name: "Create slides about recent changes",
        }),
      ).toBeVisible();

      // Clicking the second starter chip switches the prompt while keeping both visible.
      fireEvent.click(secondChip);
      expect(input.value).toBe("Create slides about recent changes");
      expect(
        panel.getByRole("button", { name: "What changed recently?" }),
      ).toBeVisible();
      expect(
        panel.getByRole("button", {
          name: "Create slides about recent changes",
        }),
      ).toBeVisible();

      // Closing without sending clears the unsent starter text and keeps the empty-library starter accessible.
      fireEvent.click(panel.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(
        screen.getByRole("heading", { name: "Start with Assistant" }),
      ).toBeVisible();

      // Reopening shows a clean empty composer and both starter chips.
      fireEvent.click(
        within(
          screen
            .getByRole("heading", { name: "Start with Assistant" })
            .closest("[data-library-assistant-starter]") as HTMLElement,
        ).getByRole("button", { name: "Open Assistant" }),
      );
      const reopened = within(await screen.findByRole("dialog"));
      const reopenedInput = reopened.getByLabelText(
        composerLabel,
      ) as HTMLTextAreaElement;
      expect(reopenedInput.value).toBe("");
      expect(
        await reopened.findByRole("button", { name: "What changed recently?" }),
      ).toBeVisible();
      expect(
        reopened.getByRole("button", {
          name: "Create slides about recent changes",
        }),
      ).toBeVisible();
    });

    it("preserves manually typed custom text across close while keeping starter chips visible until send", async () => {
      serveEmptyLibrary({ hosted, flags });
      server.use(
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({ available: true, docs: true, slides: true }),
        ),
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(emptyThread()),
        ),
      );

      mount("/");
      const starterHeading = await screen.findByRole("heading", {
        name: "Start with Assistant",
      });
      const openBtn = within(
        starterHeading.closest(
          "[data-library-assistant-starter]",
        ) as HTMLElement,
      ).getByRole("button", { name: "Open Assistant" });
      fireEvent.click(openBtn);

      const panel = within(await screen.findByRole("dialog"));
      const input = (await panel.findByLabelText(
        composerLabel,
      )) as HTMLTextAreaElement;
      await panel.findByRole("button", { name: "What changed recently?" });

      fireEvent.change(input, { target: { value: "Summarize launch notes" } });
      expect(
        panel.getByRole("button", { name: "What changed recently?" }),
      ).toBeVisible();

      fireEvent.click(panel.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      fireEvent.click(
        screen.getAllByRole("button", { name: "Open Assistant" })[0],
      );
      const reopened = within(await screen.findByRole("dialog"));
      expect(
        (reopened.getByLabelText(composerLabel) as HTMLTextAreaElement).value,
      ).toBe("Summarize launch notes");
      expect(
        reopened.getByRole("button", { name: "What changed recently?" }),
      ).toBeVisible();
    });

    it("restores a prior manual draft across starter-chip switches on close, without resurrecting it after edit or send", async () => {
      let threadState = emptyThread();
      serveEmptyLibrary({ hosted, flags });
      server.use(
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({ available: true, docs: true, slides: true }),
        ),
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(threadState),
        ),
        http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
          const body = (await request.json()) as { prompt: string };
          threadState = {
            ...emptyThread(),
            empty: false,
            status: "answered",
            entries: [
              {
                id: "entryUserSix4444",
                seq: 1,
                role: "user",
                body: body.prompt,
                status: "answered",
                createdAt: nowIso(),
              },
              {
                id: "entryAsstSix5555",
                seq: 2,
                role: "assistant",
                replyTo: 1,
                body: "Answered.",
                createdAt: nowIso(),
              },
            ],
          };
          return HttpResponse.json(
            { id: "entryUserSix4444", status: "delivered" },
            { status: 202 },
          );
        }),
        http.post("*/api/v1/ai/library", () =>
          HttpResponse.json({ reply: "Answered.", sources: [] }),
        ),
      );

      mount("/");
      const openFromStarter = async () => {
        const heading = await screen.findByRole("heading", {
          name: "Start with Assistant",
        });
        fireEvent.click(
          within(
            heading.closest("[data-library-assistant-starter]") as HTMLElement,
          ).getByRole("button", { name: "Open Assistant" }),
        );
        return within(await screen.findByRole("dialog"));
      };

      // 1. Edit a starter to "custom draft", close & reopen (draft survives).
      let panel = await openFromStarter();
      fireEvent.click(
        await panel.findByRole("button", { name: "What changed recently?" }),
      );
      fireEvent.change(panel.getByLabelText(composerLabel), {
        target: { value: "custom draft" },
      });
      fireEvent.click(panel.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      panel = await openFromStarter();
      expect(
        (panel.getByLabelText(composerLabel) as HTMLTextAreaElement).value,
      ).toBe("custom draft");

      // 2. Tap starter chip 1, switch to starter chip 2, close without sending -> restores "custom draft".
      fireEvent.click(
        panel.getByRole("button", { name: "What changed recently?" }),
      );
      expect(
        (panel.getByLabelText(composerLabel) as HTMLTextAreaElement).value,
      ).toBe("What changed recently?");
      fireEvent.click(
        panel.getByRole("button", {
          name: "Create slides about recent changes",
        }),
      );
      expect(
        (panel.getByLabelText(composerLabel) as HTMLTextAreaElement).value,
      ).toBe("Create slides about recent changes");
      fireEvent.click(panel.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      panel = await openFromStarter();
      expect(
        (panel.getByLabelText(composerLabel) as HTMLTextAreaElement).value,
      ).toBe("custom draft");

      // 3. Tap starter chip, edit the replacement text, close & reopen -> keeps edited text (never resurrects "custom draft").
      fireEvent.click(
        panel.getByRole("button", { name: "What changed recently?" }),
      );
      fireEvent.change(panel.getByLabelText(composerLabel), {
        target: { value: "edited starter text" },
      });
      fireEvent.click(panel.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      panel = await openFromStarter();
      expect(
        (panel.getByLabelText(composerLabel) as HTMLTextAreaElement).value,
      ).toBe("edited starter text");

      // 4. Tap starter chip, SEND it, close & reopen -> composer is empty (never resurrects prior draft).
      fireEvent.click(
        panel.getByRole("button", { name: "What changed recently?" }),
      );
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
      await panel.findByText("Answered.");
      fireEvent.click(panel.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      panel = await openFromStarter();
      expect(
        (panel.getByLabelText(composerLabel) as HTMLTextAreaElement).value,
      ).toBe("");
    });

    it("transitions out of starter chips on send and hides empty-library starter once an artifact is created", async () => {
      let artifacts = [] as typeof fixtures.artifacts;
      let threadState = emptyThread();
      const oneShotDraft = {
        id: "draftSixNine1111",
        format: "doc" as const,
        title: "Recent changes",
        content: "Summary of recent updates.",
        token: "signed-6090",
      };
      const threadDraft = {
        id: "draftSixNine1111",
        revision: 1,
        format: "doc" as const,
        title: "Recent changes",
        content: "Summary of recent updates.",
      };

      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json(makeMe({ hosted, flags })),
        ),
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({ available: true, docs: true, slides: true }),
        ),
        http.get(`*${R.artifacts}`, () => page(artifacts, null)),
        http.get(`*${R.folders}`, () => page([], null)),
        http.get(`*${R.onboarding}`, () =>
          HttpResponse.json({
            dismissed: false,
            completed: false,
            agentConnected: false,
            firstArtifact: artifacts[0]
              ? { id: artifacts[0].id, title: artifacts[0].title }
              : null,
            firstComment: null,
          }),
        ),
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(threadState),
        ),
        http.get("*/api/v1/ai/library/audience", () =>
          HttpResponse.json({ audience: "private" }),
        ),
        http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
          const body = (await request.json()) as { prompt: string };
          threadState = {
            status: "answered",
            entries: [
              {
                id: "entryUserSix1111",
                seq: 1,
                role: "user",
                body: body.prompt,
                status: "answered",
                createdAt: nowIso(),
              },
              {
                id: "entryAsstSix2222",
                seq: 2,
                role: "assistant",
                replyTo: 1,
                body: "Here is a draft.",
                drafted: true,
                createdAt: nowIso(),
              },
            ],
            hasEarlier: false,
            summarized: false,
            draft: threadDraft,
            steps: [],
            pending: [],
            unread: false,
            empty: false,
          };
          return HttpResponse.json(
            { id: "entryUserSix1111", status: "delivered" },
            { status: 202 },
          );
        }),
        http.post("*/api/v1/assistant/thread/promote", () => {
          const created = {
            ...fixtures.artifacts[0],
            id: "artCreatedSix111",
            title: threadDraft.title,
          };
          artifacts = [created];
          threadState = {
            ...threadState,
            draft: null,
            entries: [
              ...threadState.entries,
              {
                id: "entryMadeSix3333",
                seq: 3,
                role: "assistant",
                body: "",
                made: {
                  id: created.id,
                  title: created.title,
                  audience: "private",
                },
                createdAt: nowIso(),
              },
            ],
          };
          return HttpResponse.json({ id: created.id });
        }),
        http.post("*/api/v1/ai/library", () =>
          HttpResponse.json({
            reply: "",
            sources: [],
            draft: oneShotDraft,
          }),
        ),
        http.post("*/api/v1/ai/library/create", () => {
          const created = {
            ...fixtures.artifacts[0],
            id: "artCreatedSix111",
            title: oneShotDraft.title,
          };
          artifacts = [created];
          return HttpResponse.json({ id: created.id });
        }),
      );

      mount("/");
      const starterHeading = await screen.findByRole("heading", {
        name: "Start with Assistant",
      });
      const openBtn = within(
        starterHeading.closest(
          "[data-library-assistant-starter]",
        ) as HTMLElement,
      ).getByRole("button", { name: "Open Assistant" });
      fireEvent.click(openBtn);

      const panel = within(await screen.findByRole("dialog"));
      fireEvent.click(
        await panel.findByRole("button", { name: "What changed recently?" }),
      );
      expect(
        panel.getByRole("button", { name: "What changed recently?" }),
      ).toBeVisible();

      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

      // Starter chips disappear once a message is sent.
      await waitFor(() =>
        expect(
          panel.queryByRole("button", { name: "What changed recently?" }),
        ).toBeNull(),
      );
      expect(
        panel.queryByRole("button", {
          name: "Create slides about recent changes",
        }),
      ).toBeNull();

      // Creating the artifact transitions out of the empty-library starter cleanly.
      const createBtn = await panel.findByRole("button", {
        name: "Create Doc",
      });
      await waitFor(() => expect(createBtn).toBeEnabled());
      fireEvent.click(createBtn);

      await waitFor(() =>
        expect(
          screen.queryByRole("heading", { name: "Start with Assistant" }),
        ).toBeNull(),
      );
    });
  });
});

describe("FirstRunQuest localStorage reconciliation (#6090)", () => {
  const inspirationFlags: Partial<Me["flags"]> = {
    "onboarding.inspiration_v1": true,
  };

  describe.each([
    { label: "self-hosted", hosted: false },
    { label: "hosted", hosted: true },
  ])("$label", ({ hosted }) => {
    it("reconciles stale completion flags on empty library so FirstRunQuest stays visible", async () => {
      localStorage.setItem(
        QUEST_STORAGE_KEY,
        JSON.stringify({
          connect: true,
          create: true,
          share: true,
          dismissed: false,
        }),
      );
      serveEmptyLibrary({
        hosted,
        flags: inspirationFlags,
        agentConnected: true,
      });

      mount("/");
      const quest = await screen.findByTestId("first-run-quest");
      expect(quest).toBeVisible();
      expect(quest).toHaveTextContent("1 of 3");
      expect(
        within(quest).getByRole("button", { name: "Copy an example" }),
      ).toBeVisible();

      await waitFor(() => {
        const stored = JSON.parse(
          localStorage.getItem(QUEST_STORAGE_KEY) ?? "{}",
        );
        expect(stored).toEqual({
          connect: false,
          create: false,
          share: false,
          dismissed: false,
        });
      });
    });

    it("reconciles stale create=true after copying an example, deleting it, and returning to an empty library", async () => {
      let artifacts = [] as typeof fixtures.artifacts;
      const posts = calls("POST");

      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json(makeMe({ hosted, flags: inspirationFlags })),
        ),
        http.get(`*${R.artifacts}`, () => page(artifacts, null)),
        http.get(`*${R.folders}`, () => page([], null)),
        http.get(`*${R.onboarding}`, () =>
          HttpResponse.json({
            dismissed: false,
            completed: false,
            agentConnected: false,
            firstArtifact: artifacts[0]
              ? { id: artifacts[0].id, title: artifacts[0].title }
              : null,
            firstComment: null,
          }),
        ),
        http.post(`*${R.artifacts}`, () => {
          artifacts = [
            {
              ...fixtures.artifacts[0],
              id: "copied6090example",
              title: "Q3 Launch Checklist & Team Poll",
            },
          ];
          return HttpResponse.json({
            id: "copied6090example",
            version: 1,
            url: "https://app.example/a/copied6090example",
          });
        }),
      );

      const router = mount("/");
      const quest = await screen.findByTestId("first-run-quest");
      fireEvent.click(
        within(quest).getByRole("button", { name: "Copy an example" }),
      );

      await waitFor(() =>
        expect(posts.some((c) => c.path === R.artifacts)).toBe(true),
      );
      await waitFor(() =>
        expect(
          JSON.parse(localStorage.getItem(QUEST_STORAGE_KEY) ?? "{}").create,
        ).toBe(true),
      );

      // Simulate deleting the created artifact and returning to an empty Library.
      artifacts = [];
      await act(async () => {
        await lastClient.invalidateQueries({ queryKey: ["artifacts"] });
        await router.navigate({ to: "/" });
      });

      const returnedQuest = await screen.findByTestId("first-run-quest");
      expect(returnedQuest).toHaveTextContent("0 of 3");
      expect(
        within(returnedQuest).getByRole("button", { name: "Copy an example" }),
      ).toBeVisible();
      await waitFor(() => {
        expect(
          JSON.parse(localStorage.getItem(QUEST_STORAGE_KEY) ?? "{}").create,
        ).toBe(false);
      });
    });

    it("keeps FirstRunQuest visible if copying an example fails", async () => {
      serveEmptyLibrary({ hosted, flags: inspirationFlags });
      server.use(
        http.post(`*${R.artifacts}`, () =>
          HttpResponse.json(
            { error: { code: "server_error", message: "boom" } },
            { status: 500 },
          ),
        ),
      );

      mount("/");
      const quest = await screen.findByTestId("first-run-quest");
      fireEvent.click(
        within(quest).getByRole("button", { name: "Copy an example" }),
      );

      await waitFor(() => {
        expect(screen.getByTestId("first-run-quest")).toBeVisible();
      });
      expect(screen.getByTestId("first-run-quest")).toHaveTextContent("0 of 3");
      expect(localStorage.getItem(QUEST_STORAGE_KEY)).toBeNull();
    });

    it("respects explicit user dismissal even when stale step flags existed", async () => {
      localStorage.setItem(
        QUEST_STORAGE_KEY,
        JSON.stringify({
          connect: true,
          create: true,
          share: true,
          dismissed: true,
        }),
      );
      serveEmptyLibrary({
        hosted,
        flags: inspirationFlags,
        agentConnected: false,
      });

      mount("/");
      await screen.findByTestId("inspiration-shelf");
      expect(screen.queryByTestId("first-run-quest")).toBeNull();

      await waitFor(() => {
        const stored = JSON.parse(
          localStorage.getItem(QUEST_STORAGE_KEY) ?? "{}",
        );
        expect(stored).toEqual({
          connect: false,
          create: false,
          share: false,
          dismissed: true,
        });
      });
    });

    it("preserves dismissal clicked while an example copy POST is in flight and stays dismissed on empty-library return", async () => {
      let artifacts = [] as typeof fixtures.artifacts;
      let resolvePost!: () => void;
      const postGate = new Promise<void>((resolve) => {
        resolvePost = resolve;
      });

      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json(makeMe({ hosted, flags: inspirationFlags })),
        ),
        http.get(`*${R.artifacts}`, () => page(artifacts, null)),
        http.get(`*${R.folders}`, () => page([], null)),
        http.get(`*${R.onboarding}`, () =>
          HttpResponse.json({
            dismissed: false,
            completed: false,
            agentConnected: false,
            firstArtifact: artifacts[0]
              ? { id: artifacts[0].id, title: artifacts[0].title }
              : null,
            firstComment: null,
          }),
        ),
        http.post(`*${R.artifacts}`, async () => {
          await postGate;
          artifacts = [
            {
              ...fixtures.artifacts[0],
              id: "copiedRaceSix111",
              title: "Q3 Launch Checklist & Team Poll",
            },
          ];
          return HttpResponse.json({
            id: "copiedRaceSix111",
            version: 1,
            url: "https://app.example/a/copiedRaceSix111",
          });
        }),
      );

      const router = mount("/");
      const quest = await screen.findByTestId("first-run-quest");

      // Start copying an example (POST held in flight), then click Dismiss before POST resolves.
      fireEvent.click(
        within(quest).getByRole("button", { name: "Copy an example" }),
      );
      fireEvent.click(within(quest).getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByTestId("first-run-quest")).toBeNull();
      expect(
        JSON.parse(localStorage.getItem(QUEST_STORAGE_KEY) ?? "{}").dismissed,
      ).toBe(true);

      // Resolve the held POST: completion merges into latest state and preserves dismissed: true.
      await act(async () => {
        resolvePost();
        await postGate;
      });
      await waitFor(() => {
        expect(
          JSON.parse(localStorage.getItem(QUEST_STORAGE_KEY) ?? "{}"),
        ).toEqual({
          connect: false,
          create: true,
          share: false,
          dismissed: true,
        });
      });

      // Delete the created artifact and return to the empty Library: Quick start stays dismissed.
      artifacts = [];
      await act(async () => {
        await lastClient.invalidateQueries({ queryKey: ["artifacts"] });
        await router.navigate({ to: "/" });
      });

      await screen.findByTestId("inspiration-shelf");
      expect(screen.queryByTestId("first-run-quest")).toBeNull();
      await waitFor(() => {
        expect(
          JSON.parse(localStorage.getItem(QUEST_STORAGE_KEY) ?? "{}"),
        ).toEqual({
          connect: false,
          create: false,
          share: false,
          dismissed: true,
        });
      });
    });

    it("recovers cleanly from malformed localStorage without hiding FirstRunQuest", async () => {
      localStorage.setItem(QUEST_STORAGE_KEY, "{not valid json");
      serveEmptyLibrary({ hosted, flags: inspirationFlags });

      mount("/");
      const quest = await screen.findByTestId("first-run-quest");
      expect(quest).toBeVisible();
      expect(quest).toHaveTextContent("0 of 3");
      await waitFor(() => {
        expect(
          JSON.parse(localStorage.getItem(QUEST_STORAGE_KEY) ?? "{}"),
        ).toEqual({
          connect: false,
          create: false,
          share: false,
          dismissed: false,
        });
      });
    });
  });
});

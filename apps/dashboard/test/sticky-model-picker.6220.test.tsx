import {
  AI_BYOK_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  AI_MODEL_CREDIT_WEIGHTS,
  type AiCreditsView,
  type ArtifactAgent,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThreadEntry,
  type Me,
  MICRO_USD_PER_USD,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { createRef, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiQk } from "../src/api/ai";
import { libraryAssistantQk } from "../src/api/libraryAssistant";
import { qk } from "../src/api/queries";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistant";
import { LibraryThreadAssistant } from "../src/library/assistant/LibraryThreadAssistant";
import { AskAgentComposer } from "../src/viewer/doc/DocBottomBar";
import { installHarness, lastClient, server } from "./harness";

installHarness();

function makeCreditsView(): AiCreditsView {
  return {
    hosted: true,
    unmetered: false,
    planTier: "team",
    seatCount: 1,
    periodKey: "2027-01",
    monthlyAllowanceMicroUsd: 2_000_000,
    includedUsedMicroUsd: 0,
    includedRemainingMicroUsd: 2_000_000,
    prepaidBalanceMicroUsd: 0,
    reservedMicroUsd: 0,
    availableMicroUsd: 2_000_000,
    includedCredits: 400,
    includedRemainingCredits: 400,
    prepaidCredits: 0,
    totalRemainingCredits: 400,
    modelCreditWeights: { ...AI_MODEL_CREDIT_WEIGHTS },
    autoReload: {
      enabled: false,
      thresholdMicroUsd: 1 * MICRO_USD_PER_USD,
      packUsd: 10,
      monthlyCapMicroUsd: 24 * MICRO_USD_PER_USD,
      monthlySpentMicroUsd: 0,
      monthlyPeriodKey: "2027-01",
    },
    packs: [],
    recentLedger: [],
  };
}

function mockMe(opts: {
  id?: string;
  hosted?: boolean;
  tier?: "free" | "solo" | "team" | "business";
  frontierFlag?: boolean;
  byokFlag?: boolean;
  threadFlag?: boolean;
}): Me {
  const hosted = opts.hosted ?? true;
  const tier = opts.tier ?? "team";
  return {
    ...fixtures.me,
    user: {
      ...fixtures.me.user,
      id: opts.id ?? `user_6220_${hosted ? "hosted" : "selfhosted"}_${tier}`,
      name: "Leo Urbina",
      role: "owner",
    },
    instance: {
      ...fixtures.me.instance,
      hosted,
      plan: hosted ? "paid" : "free",
      ...(hosted
        ? {
            billing: {
              tier,
              status: "active",
              trialEndsAt: null,
              graceUntil: null,
              readOnly: false,
              locked: false,
            },
          }
        : {}),
    },
    canConnect: true,
    flags: {
      ...fixtures.me.flags,
      [HOSTED_AI_FLAG]: true,
      [AI_FRONTIER_MODELS_FLAG]: opts.frontierFlag ?? true,
      [AI_BYOK_FLAG]: opts.byokFlag ?? false,
      [LIBRARY_THREAD_FLAG]: opts.threadFlag ?? true,
    },
  } as unknown as Me;
}

async function renderWithApp(ui: ReactNode, me: Me) {
  lastClient.setQueryData(qk.me, me);
  const rootRoute = createRootRoute({ component: () => <>{ui}</> });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return render(
    <QueryClientProvider client={lastClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
});

describe("Sticky composer model picker (#6220)", () => {
  describe("Hosted mode (HOSTED=1)", () => {
    it("keeps Luna sticky across consecutive turns in LibraryThreadAssistant and sends gpt-6-luna on both requests", async () => {
      const sentBodies: Array<Record<string, unknown>> = [];
      const entries: LibraryThreadEntry[] = [];

      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({
            model: HOSTED_AI_DEFAULT_MODEL,
            updatedAt: null,
          }),
        ),
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({
            available: true,
            docs: true,
            slides: true,
            defaultModel: HOSTED_AI_DEFAULT_MODEL,
          }),
        ),
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json({
            status: entries.length > 0 ? "answered" : "idle",
            entries,
            hasEarlier: false,
            summarized: false,
            draft: null,
            steps: [],
            pending: [],
            unread: false,
            empty: entries.length === 0,
          }),
        ),
        http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          sentBodies.push(body);
          const turnNum = sentBodies.length;
          const userSeq = entries.length + 1;
          const replySeq = userSeq + 1;
          const executedModel =
            typeof body.model === "string"
              ? body.model
              : HOSTED_AI_DEFAULT_MODEL;
          const userId = `u_${turnNum}`;
          entries.push(
            {
              id: userId,
              seq: userSeq,
              role: "user",
              body: String(body.prompt ?? ""),
              createdAt: `2027-01-02T10:00:0${turnNum}.000Z`,
              status: "answered",
            },
            {
              id: `a_${turnNum}`,
              seq: replySeq,
              role: "assistant",
              body: `Reply ${turnNum} from ${executedModel}`,
              createdAt: `2027-01-02T10:00:1${turnNum}.000Z`,
              replyTo: userSeq,
              model: executedModel,
            },
          );
          return HttpResponse.json(
            { id: userId, status: "delivered" },
            { status: 202 },
          );
        }),
      );

      const me = mockMe({
        id: "user_6220_hosted_sticky",
        hosted: true,
        tier: "team",
        frontierFlag: true,
        threadFlag: true,
      });

      await renderWithApp(
        <LibraryThreadAssistant
          open
          hidden={false}
          onOpenChange={vi.fn()}
          destination={{ label: "Library", readOnly: false }}
          docs
          slides
        />,
        me,
      );

      const pickerBtn = await screen.findByRole("button", {
        name: /choose model/i,
      });
      expect(pickerBtn.textContent).toContain("DeepSeek v4.1 Flash");

      // Pick Luna (non-default)
      fireEvent.click(pickerBtn);
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Luna/i }));
      expect(pickerBtn.textContent).toContain("Luna");

      const input = screen.getByLabelText("Message @Assistant");

      // Send message 1 -> picker stays on Luna, request 1 sends model: "gpt-6-luna", reply badged Hosted · Luna
      fireEvent.change(input, { target: { value: "First Luna turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(1));
      expect(sentBodies[0]).toMatchObject({
        prompt: "First Luna turn",
        model: "gpt-6-luna",
      });
      expect(pickerBtn.textContent).toContain("Luna");
      await waitFor(() =>
        expect(screen.getAllByText("Hosted · Luna")).toHaveLength(1),
      );

      // Send message 2 -> picker still remains on Luna, request 2 ALSO sends model: "gpt-6-luna"
      fireEvent.change(input, { target: { value: "Second Luna turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(2));
      expect(sentBodies[1]).toMatchObject({
        prompt: "Second Luna turn",
        model: "gpt-6-luna",
      });
      expect(pickerBtn.textContent).toContain("Luna");
      await waitFor(() =>
        expect(screen.getAllByText("Hosted · Luna")).toHaveLength(2),
      );
      expect(screen.queryByText("Hosted · DeepSeek v4.1 Flash")).toBeNull();
    });

    it("keeps Luna sticky across consecutive turns in sibling composers (LibraryAssistant and DocBottomBar)", async () => {
      const libBodies: Array<Record<string, unknown>> = [];
      const docBodies: Array<Record<string, unknown>> = [];
      const hostedAgent: ArtifactAgent = {
        key: HOSTED_AI_AGENT_KEY,
        name: "Assistant",
        online: true,
        state: "online",
        hosted: true,
        product: "Hosted · DeepSeek v4.1 Flash",
        model: HOSTED_AI_DEFAULT_MODEL,
        lastActiveAt: null,
        machine: null,
        folder: null,
        startedAt: null,
        owner: null,
        askState: "listening",
      };

      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({
            model: HOSTED_AI_DEFAULT_MODEL,
            updatedAt: null,
          }),
        ),
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({
            available: true,
            docs: true,
            slides: true,
            defaultModel: HOSTED_AI_DEFAULT_MODEL,
          }),
        ),
        http.post(`*${R.aiLibrary}`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          libBodies.push(body);
          return HttpResponse.json({
            reply: `Library reply ${libBodies.length}`,
            sources: [],
            model:
              typeof body.model === "string"
                ? body.model
                : HOSTED_AI_DEFAULT_MODEL,
          });
        }),
        http.get("*/api/v1/artifacts/art_6220/agents", () =>
          HttpResponse.json([hostedAgent]),
        ),
        http.post("*/api/v1/artifacts/art_6220/ai/ask", async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          docBodies.push(body);
          return HttpResponse.json({
            threadId: `th_${docBodies.length}`,
            commentId: `c_${docBodies.length}`,
            reply: `Doc reply ${docBodies.length}`,
            model:
              typeof body.model === "string"
                ? body.model
                : HOSTED_AI_DEFAULT_MODEL,
            attribution: "Hosted · Luna",
            steps: 1,
            stoppedReason: "completed",
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
          });
        }),
      );

      const me = mockMe({
        id: "user_6220_hosted_siblings",
        hosted: true,
        tier: "team",
        frontierFlag: true,
        threadFlag: false,
      });

      const first = await renderWithApp(
        <LibraryAssistant
          open
          hidden={false}
          onOpenChange={vi.fn()}
          destination={{ label: "Library", readOnly: false }}
          docs
          slides
          onCreated={vi.fn()}
        />,
        me,
      );

      const libPicker = await screen.findByRole("button", {
        name: /choose model/i,
      });
      fireEvent.click(libPicker);
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Luna/i }));

      fireEvent.change(screen.getByLabelText("Prompt"), {
        target: { value: "Lib turn 1" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(libBodies).toHaveLength(1));
      expect(libBodies[0]).toMatchObject({
        prompt: "Lib turn 1",
        model: "gpt-6-luna",
      });
      expect(libPicker.textContent).toContain("Luna");

      fireEvent.change(screen.getByLabelText("Prompt"), {
        target: { value: "Lib turn 2" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(libBodies).toHaveLength(2));
      expect(libBodies[1]).toMatchObject({
        prompt: "Lib turn 2",
        model: "gpt-6-luna",
      });
      expect(libPicker.textContent).toContain("Luna");

      first.unmount();

      await renderWithApp(
        <AskAgentComposer
          selection={{
            choice: { kind: "default" },
            setChoice: vi.fn(),
            last: null,
          }}
          artifactId="art_6220"
          title="Doc 6220"
          version={1}
          isEmptyDoc={false}
          canMention
          synced
          guest={false}
          mac={false}
          composerRef={createRef<HTMLElement>()}
          askInputRef={createRef<HTMLInputElement>()}
          capturedAnchor={{ kind: "whole", label: "Whole doc" }}
          onClose={vi.fn()}
        />,
        me,
      );

      const docPicker = await screen.findByRole("button", {
        name: /choose model/i,
      });
      fireEvent.click(docPicker);
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Luna/i }));

      fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
        target: { value: "Doc turn 1" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(docBodies).toHaveLength(1));
      expect(docBodies[0]).toMatchObject({
        prompt: "Doc turn 1",
        model: "gpt-6-luna",
      });
      expect(docPicker.textContent).toContain("Luna");

      fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
        target: { value: "Doc turn 2" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(docBodies).toHaveLength(2));
      expect(docBodies[1]).toMatchObject({
        prompt: "Doc turn 2",
        model: "gpt-6-luna",
      });
      expect(docPicker.textContent).toContain("Luna");
    });

    it("falls back cleanly without sending a disallowed model when frontier flag turns off, plan downgrades, BYOK turns on, or Settings default changes", async () => {
      const sentBodies: Array<Record<string, unknown>> = [];
      let byokActive = false;

      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({
            model: HOSTED_AI_DEFAULT_MODEL,
            updatedAt: null,
          }),
        ),
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({
            available: true,
            docs: true,
            slides: true,
            defaultModel: HOSTED_AI_DEFAULT_MODEL,
            ...(byokActive
              ? {
                  byok: {
                    provider: "anthropic",
                    model: "claude-sonnet-5-6",
                  },
                }
              : {}),
          }),
        ),
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json({
            status: "idle",
            entries: [],
            hasEarlier: false,
            summarized: false,
            draft: null,
            steps: [],
            pending: [],
            unread: false,
            empty: true,
          }),
        ),
        http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          sentBodies.push(body);
          return HttpResponse.json(
            { id: `m_${sentBodies.length}`, status: "delivered" },
            { status: 202 },
          );
        }),
      );

      const userId = "user_6220_hosted_guards";
      const mePaid = mockMe({
        id: userId,
        hosted: true,
        tier: "team",
        frontierFlag: true,
        byokFlag: true,
        threadFlag: true,
      });

      await renderWithApp(
        <LibraryThreadAssistant
          open
          hidden={false}
          onOpenChange={vi.fn()}
          destination={{ label: "Library", readOnly: false }}
          docs
          slides
        />,
        mePaid,
      );

      const pickerBtn = await screen.findByRole("button", {
        name: /choose model/i,
      });
      await waitFor(() =>
        expect(
          lastClient.getQueryData(aiQk.assistantModel(userId)),
        ).toBeTruthy(),
      );
      const input = screen.getByLabelText("Message @Assistant");

      // Pick Luna and confirm turn 1 sends gpt-6-luna
      fireEvent.click(pickerBtn);
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Luna/i }));
      fireEvent.change(input, { target: { value: "Allowed Luna turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(1));
      expect(sentBodies[0]).toMatchObject({ model: "gpt-6-luna" });

      // 1. ai.frontier_models turns OFF -> falls back to DeepSeek, omits model on send
      act(() => {
        lastClient.setQueryData(
          qk.me,
          mockMe({
            id: userId,
            hosted: true,
            tier: "team",
            frontierFlag: false,
            byokFlag: true,
            threadFlag: true,
          }),
        );
      });
      await waitFor(() =>
        expect(pickerBtn.textContent).toContain("DeepSeek v4.1 Flash"),
      );
      fireEvent.change(input, { target: { value: "Flag off turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(2));
      expect(sentBodies[1]).toMatchObject({ prompt: "Flag off turn" });
      expect(sentBodies[1]).not.toHaveProperty("model");

      // Re-enable flag -> stale Luna override was cleared, so picker remains on saved default
      act(() => {
        lastClient.setQueryData(qk.me, mePaid);
      });
      await waitFor(() =>
        expect(pickerBtn.textContent).toContain("DeepSeek v4.1 Flash"),
      );

      // 2. Pick Luna again, then downgrade plan to free -> falls back to DeepSeek, omits model
      fireEvent.click(pickerBtn);
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Luna/i }));
      expect(pickerBtn.textContent).toContain("Luna");

      act(() => {
        lastClient.setQueryData(
          qk.me,
          mockMe({
            id: userId,
            hosted: true,
            tier: "free",
            frontierFlag: true,
            byokFlag: true,
            threadFlag: true,
          }),
        );
      });
      await waitFor(() =>
        expect(pickerBtn.textContent).toContain("DeepSeek v4.1 Flash"),
      );
      fireEvent.change(input, { target: { value: "Downgraded plan turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(3));
      expect(sentBodies[2]).toMatchObject({ prompt: "Downgraded plan turn" });
      expect(sentBodies[2]).not.toHaveProperty("model");

      // Restore paid plan, pick Luna again
      act(() => {
        lastClient.setQueryData(qk.me, { ...mePaid });
      });
      fireEvent.click(pickerBtn);
      await waitFor(() =>
        expect(
          (
            screen.getByRole("menuitemradio", {
              name: /Luna/i,
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false),
      );
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Luna/i }));
      await waitFor(() => expect(pickerBtn.textContent).toContain("Luna"));

      // 3. BYOK turns ON -> picker hides behind BYOK cue and send omits model
      byokActive = true;
      act(() => {
        lastClient.setQueryData(
          [...libraryAssistantQk, "availability", userId],
          {
            available: true,
            docs: true,
            slides: true,
            defaultModel: HOSTED_AI_DEFAULT_MODEL,
            byok: {
              provider: "anthropic",
              model: "claude-sonnet-5-6",
            },
          },
        );
      });
      await waitFor(() =>
        expect(document.querySelector("[data-byok-composer-cue]")).toBeTruthy(),
      );
      fireEvent.change(input, { target: { value: "BYOK active turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(4));
      expect(sentBodies[3]).toMatchObject({ prompt: "BYOK active turn" });
      expect(sentBodies[3]).not.toHaveProperty("model");

      // Turn BYOK back OFF -> picker reappears cleanly on saved default (not stale Luna)
      byokActive = false;
      act(() => {
        lastClient.setQueryData(
          [...libraryAssistantQk, "availability", userId],
          {
            available: true,
            docs: true,
            slides: true,
            defaultModel: HOSTED_AI_DEFAULT_MODEL,
          },
        );
      });
      const restoredPicker = await screen.findByRole("button", {
        name: /choose model/i,
      });
      expect(restoredPicker.textContent).toContain("DeepSeek v4.1 Flash");

      // 4. Pick Luna, then change saved default model in Settings to GPT Terra -> adopts GPT Terra and omits override
      fireEvent.click(restoredPicker);
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Luna/i }));
      expect(restoredPicker.textContent).toContain("Luna");

      act(() => {
        lastClient.setQueryData(aiQk.assistantModel(userId), {
          model: "gpt-6.1-terra",
          updatedAt: "2027-01-02T10:15:00.000Z",
        });
      });
      await waitFor(() =>
        expect(restoredPicker.textContent).toContain("GPT Terra"),
      );
      fireEvent.change(input, {
        target: { value: "New Settings default turn" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(5));
      expect(sentBodies[4]).toMatchObject({
        prompt: "New Settings default turn",
      });
      expect(sentBodies[4]).not.toHaveProperty("model");
    });

    it("strips and revalidates stored model on Retry when ai.frontier_models turns off, plan downgrades, or BYOK turns on", async () => {
      const sentBodies: Array<Record<string, unknown>> = [];
      const postResolvers: Array<(status?: number) => void> = [];

      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({
            model: HOSTED_AI_DEFAULT_MODEL,
            updatedAt: null,
          }),
        ),
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({
            available: true,
            docs: true,
            slides: true,
            defaultModel: HOSTED_AI_DEFAULT_MODEL,
          }),
        ),
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json({
            status: "idle",
            entries: [],
            hasEarlier: false,
            summarized: false,
            draft: null,
            steps: [],
            pending: [],
            unread: false,
            empty: true,
          }),
        ),
        http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          const idx = sentBodies.length;
          sentBodies.push(body);
          const status = await new Promise<number>((resolve) => {
            postResolvers[idx] = (s = 202) => resolve(s);
          });
          if (status >= 400) {
            return HttpResponse.json(
              { error: { code: "internal", message: "Send failed" } },
              { status },
            );
          }
          return HttpResponse.json(
            { id: `retry_ok_${idx}`, status: "delivered" },
            { status: 202 },
          );
        }),
      );

      const userId = "user_6220_retry_revalidate";
      const mePaid = mockMe({
        id: userId,
        hosted: true,
        tier: "team",
        frontierFlag: true,
        byokFlag: true,
        threadFlag: true,
      });

      await renderWithApp(
        <LibraryThreadAssistant
          open
          hidden={false}
          onOpenChange={vi.fn()}
          destination={{ label: "Library", readOnly: false }}
          docs
          slides
        />,
        mePaid,
      );

      const pickerBtn = await screen.findByRole("button", {
        name: /choose model/i,
      });
      const input = screen.getByLabelText("Message @Assistant");

      // 1. Pick Sonnet 5.5, send -> fails 500 after user touches composer so Retry row appears.
      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(input, { target: { value: "Retry after flag off" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(1));
      expect(sentBodies[0]).toMatchObject({
        prompt: "Retry after flag off",
        model: "claude-sonnet-5-5",
      });

      // Disable ai.frontier_models while request is in flight, then fail POST #1 -> Retry row appears.
      act(() => {
        lastClient.setQueryData(
          qk.me,
          mockMe({
            id: userId,
            hosted: true,
            tier: "team",
            frontierFlag: false,
            byokFlag: true,
            threadFlag: true,
          }),
        );
      });
      await waitFor(() =>
        expect(pickerBtn.textContent).toContain("DeepSeek v4.1 Flash"),
      );
      postResolvers[0](500);

      const retryBtn = await screen.findByRole("button", { name: "Retry" });
      fireEvent.click(retryBtn);
      await waitFor(() => expect(sentBodies).toHaveLength(2));
      expect(sentBodies[1]).toMatchObject({
        prompt: "Retry after flag off",
      });
      expect(sentBodies[1]).not.toHaveProperty("model");
      postResolvers[1](202);

      // 2. Re-enable flag, pick Sonnet 5.5, fail while downgrading plan to free -> Retry must omit model.
      act(() => {
        lastClient.setQueryData(qk.me, { ...mePaid });
      });
      fireEvent.click(pickerBtn);
      await waitFor(() =>
        expect(
          (
            screen.getByRole("menuitemradio", {
              name: /Sonnet 5\.5/i,
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false),
      );
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(input, { target: { value: "Retry after downgrade" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(3));
      expect(sentBodies[2]).toMatchObject({
        prompt: "Retry after downgrade",
        model: "claude-sonnet-5-5",
      });

      act(() => {
        lastClient.setQueryData(
          qk.me,
          mockMe({
            id: userId,
            hosted: true,
            tier: "free",
            frontierFlag: true,
            byokFlag: true,
            threadFlag: true,
          }),
        );
      });
      await waitFor(() =>
        expect(pickerBtn.textContent).toContain("DeepSeek v4.1 Flash"),
      );
      postResolvers[2](500);

      const retryBtn2 = await screen.findByRole("button", { name: "Retry" });
      fireEvent.click(retryBtn2);
      await waitFor(() => expect(sentBodies).toHaveLength(4));
      expect(sentBodies[3]).toMatchObject({
        prompt: "Retry after downgrade",
      });
      expect(sentBodies[3]).not.toHaveProperty("model");
      postResolvers[3](202);

      // 3. Restore paid plan, pick Sonnet 5.5, fail while enabling BYOK -> Retry must omit model.
      act(() => {
        lastClient.setQueryData(qk.me, { ...mePaid });
      });
      fireEvent.click(pickerBtn);
      await waitFor(() =>
        expect(
          (
            screen.getByRole("menuitemradio", {
              name: /Sonnet 5\.5/i,
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false),
      );
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(input, { target: { value: "Retry after BYOK" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(5));
      expect(sentBodies[4]).toMatchObject({
        prompt: "Retry after BYOK",
        model: "claude-sonnet-5-5",
      });

      act(() => {
        lastClient.setQueryData(
          [...libraryAssistantQk, "availability", userId],
          {
            available: true,
            docs: true,
            slides: true,
            defaultModel: HOSTED_AI_DEFAULT_MODEL,
            byok: {
              provider: "anthropic",
              model: "claude-sonnet-5-6",
            },
          },
        );
      });
      await waitFor(() =>
        expect(document.querySelector("[data-byok-composer-cue]")).toBeTruthy(),
      );
      postResolvers[4](500);

      const retryBtn3 = await screen.findByRole("button", { name: "Retry" });
      fireEvent.click(retryBtn3);
      await waitFor(() => expect(sentBodies).toHaveLength(6));
      expect(sentBodies[5]).toMatchObject({
        prompt: "Retry after BYOK",
      });
      expect(sentBodies[5]).not.toHaveProperty("model");
      postResolvers[5](202);
    });
  });

  describe("Self-hosted mode (HOSTED=0)", () => {
    it("renders static self-hosted badge without model picker, makes zero /assistant/model requests, and omits model on consecutive sends", async () => {
      const sentBodies: Array<Record<string, unknown>> = [];
      const modelPrefFetch = vi.fn();

      server.use(
        http.get(`*${R.assistantModel}`, () => {
          modelPrefFetch();
          return HttpResponse.json({
            model: HOSTED_AI_DEFAULT_MODEL,
            updatedAt: null,
          });
        }),
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({
            available: true,
            docs: true,
            slides: true,
          }),
        ),
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json({
            status: "idle",
            entries: [],
            hasEarlier: false,
            summarized: false,
            draft: null,
            steps: [],
            pending: [],
            unread: false,
            empty: true,
          }),
        ),
        http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          sentBodies.push(body);
          return HttpResponse.json(
            { id: `sh_${sentBodies.length}`, status: "delivered" },
            { status: 202 },
          );
        }),
      );

      const meSelfHosted = mockMe({
        id: "user_6220_selfhosted",
        hosted: false,
        frontierFlag: true,
        threadFlag: true,
      });

      await renderWithApp(
        <LibraryThreadAssistant
          open
          hidden={false}
          onOpenChange={vi.fn()}
          destination={{ label: "Library", readOnly: false }}
          docs
          slides
        />,
        meSelfHosted,
      );

      expect(
        screen.getByText("Self-hosted · DeepSeek v4.1 Flash"),
      ).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: /choose model/i }),
      ).toBeNull();

      const input = screen.getByLabelText("Message @Assistant");

      fireEvent.change(input, { target: { value: "Self-hosted turn 1" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(1));
      expect(sentBodies[0]).toMatchObject({ prompt: "Self-hosted turn 1" });
      expect(sentBodies[0]).not.toHaveProperty("model");

      fireEvent.change(input, { target: { value: "Self-hosted turn 2" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(2));
      expect(sentBodies[1]).toMatchObject({ prompt: "Self-hosted turn 2" });
      expect(sentBodies[1]).not.toHaveProperty("model");

      expect(modelPrefFetch).not.toHaveBeenCalled();
    });
  });
});

import {
  AI_BYOK_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  AI_MODEL_CREDIT_WEIGHTS,
  type AiCreditsView,
  type ArtifactAgent,
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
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
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { createRef, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostedAiModelPicker } from "../src/ai/HostedAiBits";
import { BlankDocAssistantPrompt } from "../src/ai/HostedAiOnboarding";
import { HostedAssistantSettingsCard } from "../src/ai/HostedAssistantSettingsCard";
import { aiQk } from "../src/api/ai";
import { libraryAssistantQk } from "../src/api/libraryAssistant";
import { qk } from "../src/api/queries";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistant";
import { LibraryThreadAssistant } from "../src/library/assistant/LibraryThreadAssistant";
import { CommentsBody } from "../src/viewer/comments/CommentsBody";
import { CommentsProvider } from "../src/viewer/comments/useComments";
import { AskAgentComposer } from "../src/viewer/doc/DocBottomBar";
import { installHarness, lastClient, server } from "./harness";

installHarness();

const VENDOR_TERMS_RE = /\b(Cloudflare|Workers AI|D1|R2|KV)\b/i;

function assertCleanCopy(el: HTMLElement) {
  const txt = el.textContent ?? "";
  expect(txt).not.toMatch(VENDOR_TERMS_RE);
  expect(txt).not.toContain("—");
}

function makeCreditsView(
  overrides: Partial<AiCreditsView> = {},
): AiCreditsView {
  return {
    hosted: true,
    unmetered: false,
    planTier: "team",
    seatCount: 1,
    periodKey: "2026-12",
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
      monthlyPeriodKey: "2026-12",
    },
    packs: [],
    recentLedger: [],
    ...overrides,
  };
}

function mockMe(opts: {
  hosted?: boolean;
  role?: "owner" | "admin" | "member" | "guest";
  tier?: "free" | "solo" | "team" | "business";
  frontierFlag?: boolean;
  byokFlag?: boolean;
  threadFlag?: boolean;
}): Me {
  const hosted = opts.hosted ?? true;
  const role = opts.role ?? "owner";
  return {
    ...fixtures.me,
    user: {
      ...fixtures.me.user,
      id: `user_6142_${role}_${hosted ? "h" : "sh"}_${opts.tier ?? "team"}`,
      name: "Leo Urbina",
      role,
    },
    instance: {
      ...fixtures.me.instance,
      hosted,
      plan: hosted ? "paid" : "free",
      ...(hosted
        ? {
            billing: {
              tier: opts.tier ?? "team",
              status: "active",
              trialEndsAt: null,
              graceUntil: null,
              readOnly: false,
              locked: false,
            },
          }
        : {}),
    },
    canConnect: role !== "guest",
    flags: {
      ...fixtures.me.flags,
      [HOSTED_AI_FLAG]: true,
      [AI_FRONTIER_MODELS_FLAG]: opts.frontierFlag ?? true,
      [AI_BYOK_FLAG]: opts.byokFlag ?? false,
      [LIBRARY_THREAD_FLAG]: opts.threadFlag ?? false,
    },
  } as unknown as Me;
}

async function renderWithApp(ui: ReactNode, me: Me) {
  lastClient.setQueryData(qk.me, me);
  const rootRoute = createRootRoute({ component: () => <>{ui}</> });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/settings/agents"] }),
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

describe("Hosted Assistant frontier models UI (#6142)", () => {
  describe("HostedAiModelPicker", () => {
    it("keeps DeepSeek-only Coming soon UI when ai.frontier_models is OFF", async () => {
      const onChange = vi.fn();
      const { container } = await renderWithApp(
        <HostedAiModelPicker
          model="sonnet"
          onChange={onChange}
          isPaidPlan
          canManageBilling
          creditsRemaining={80}
        />,
        mockMe({ hosted: true, tier: "team", frontierFlag: false }),
      );
      const btn = screen.getByRole("button", { name: /choose model/i });
      expect(btn.textContent).toContain("DeepSeek v4.1 Flash");
      fireEvent.click(btn);
      expect(screen.getAllByText("Coming soon")).toHaveLength(3);
      expect(
        (
          screen.getByRole("menuitemradio", {
            name: /Sonnet 5\.5/i,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      assertCleanCopy(container);
    });

    it("unlocks all 4 models with dynamic 1/1/4/8 credit weights and turns remaining when ON (paid plan)", async () => {
      const onChange = vi.fn();
      const { container } = await renderWithApp(
        <HostedAiModelPicker
          model="sonnet"
          onChange={onChange}
          isPaidPlan
          canManageBilling
          creditsRemaining={80}
        />,
        mockMe({ hosted: true, tier: "team", frontierFlag: true }),
      );
      const btn = screen.getByRole("button", { name: /choose model/i });
      expect(btn.textContent).toContain("Sonnet 5.5");
      fireEvent.click(btn);
      expect(screen.queryByText("Coming soon")).toBeNull();
      expect(screen.getByText(/80 left \(10 replies\)/)).toBeTruthy();

      for (const [label, weight] of [
        [/DeepSeek v4\.1 Flash/i, "1 cr"],
        [/Luna/i, "1 cr"],
        [/GPT Terra/i, "4 cr"],
        [/Sonnet 5\.5/i, "8 cr"],
      ] as const) {
        const opt = screen.getByRole("menuitemradio", {
          name: label,
        }) as HTMLButtonElement;
        expect(opt.disabled).toBe(false);
        expect(opt.textContent).toContain(weight);
      }

      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /GPT Terra/i }),
      );
      expect(onChange).toHaveBeenCalledWith("terra");
      assertCleanCopy(container);
    });

    it("preserves paidOnly gating on free tier when ai.frontier_models is ON", async () => {
      const onChange = vi.fn();
      await renderWithApp(
        <HostedAiModelPicker
          model="terra"
          onChange={onChange}
          isPaidPlan={false}
          canManageBilling
          creditsRemaining={10}
        />,
        mockMe({ hosted: true, tier: "free", frontierFlag: true }),
      );
      const btn = screen.getByRole("button", { name: /choose model/i });
      expect(btn.textContent).toContain("DeepSeek v4.1 Flash");
      fireEvent.click(btn);
      expect(screen.queryByText("Coming soon")).toBeNull();
      expect(
        (
          screen.getByRole("menuitemradio", {
            name: /DeepSeek v4\.1 Flash/i,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
      expect(
        (
          screen.getByRole("menuitemradio", {
            name: /GPT Terra/i,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      expect(screen.getByRole("link", { name: "Upgrade →" })).toBeTruthy();
    });
  });

  describe("HostedAssistantSettingsCard (Settings -> Agents)", () => {
    it("optimistically saves default model, reconciles, and rolls back cleanly with inline error on refusal", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      let savedModel: string = HOSTED_AI_DEFAULT_MODEL;
      let rejectNext = false;
      let releasePatch!: () => void;

      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({ model: savedModel, updatedAt: null }),
        ),
        http.patch(`*${R.assistantModel}`, async ({ request }) => {
          const body = (await request.json()) as { model: string };
          await new Promise<void>((resolve) => {
            releasePatch = resolve;
          });
          if (rejectNext) {
            return HttpResponse.json(
              {
                error: {
                  code: "plan_required",
                  message: "Couldn't save your default model right now.",
                },
              },
              { status: 403 },
            );
          }
          savedModel = body.model;
          return HttpResponse.json({
            model: savedModel,
            updatedAt: "2026-12-30T23:55:00.000Z",
          });
        }),
      );

      const { container } = await renderWithApp(
        <HostedAssistantSettingsCard />,
        me,
      );
      await waitFor(
        () => expect(screen.queryByText("Coming soon")).toBeTruthy(), // Connectors strip still says Coming soon
      );
      const grid = screen.getByRole("radiogroup", { name: "Assistant model" });
      expect(within(grid).queryByText("Coming soon")).toBeNull();

      const deepseekRadio = within(grid).getByRole("radio", {
        name: /DeepSeek v4\.1 Flash/i,
      }) as HTMLInputElement;
      const terraRadio = within(grid).getByRole("radio", {
        name: /GPT Terra/i,
      }) as HTMLInputElement;
      const sonnetRadio = within(grid).getByRole("radio", {
        name: /Sonnet 5\.5/i,
      }) as HTMLInputElement;
      expect(deepseekRadio.checked).toBe(true);
      expect(terraRadio.disabled).toBe(false);

      // Click GPT Terra -> immediately optimistic BEFORE server resolves.
      fireEvent.click(terraRadio);
      await waitFor(() => expect(terraRadio.checked).toBe(true));
      expect(screen.getByText("Paid tier · GPT Terra active")).toBeTruthy();

      // Server confirms save.
      releasePatch();
      await waitFor(() => expect(savedModel).toBe("gpt-6.1-terra"));
      expect(terraRadio.checked).toBe(true);

      // Now simulate server failure when switching to Sonnet 5.5 -> optimistic then clean rollback + inline alert.
      rejectNext = true;
      fireEvent.click(sonnetRadio);
      await waitFor(() => expect(sonnetRadio.checked).toBe(true));
      releasePatch();
      await waitFor(() => expect(terraRadio.checked).toBe(true));
      expect(sonnetRadio.checked).toBe(false);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Couldn't save your default model");
      assertCleanCopy(container);
    });

    it("ignores stale out-of-order failures and preserves unrelated LibraryAvailability fields on overlapping saves", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      const libKey = [...libraryAssistantQk, "availability", me.user.id];
      lastClient.setQueryData(libKey, {
        available: true,
        docs: true,
        slides: true,
        defaultModel: HOSTED_AI_DEFAULT_MODEL,
      });

      const resolvers: Array<() => void> = [];
      let callCount = 0;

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
        http.patch(`*${R.assistantModel}`, async ({ request }) => {
          const idx = ++callCount;
          const body = (await request.json()) as { model: string };
          await new Promise<void>((resolve) => {
            resolvers[idx - 1] = resolve;
          });
          if (idx === 1) {
            return HttpResponse.json(
              {
                error: {
                  code: "bad_request",
                  message: "Stale request failed",
                },
              },
              { status: 500 },
            );
          }
          return HttpResponse.json({
            model: body.model,
            updatedAt: "2026-12-31T00:00:00.000Z",
          });
        }),
      );

      await renderWithApp(<HostedAssistantSettingsCard />, me);
      const grid = await screen.findByRole("radiogroup", {
        name: "Assistant model",
      });
      const terraRadio = within(grid).getByRole("radio", {
        name: /GPT Terra/i,
      }) as HTMLInputElement;
      const sonnetRadio = within(grid).getByRole("radio", {
        name: /Sonnet 5\.5/i,
      }) as HTMLInputElement;

      // Overlapping clicks: req #1 (Terra), then req #2 (Sonnet).
      fireEvent.click(terraRadio);
      await waitFor(() => expect(resolvers[0]).toBeTypeOf("function"));
      fireEvent.click(sonnetRadio);
      await waitFor(() => expect(resolvers[1]).toBeTypeOf("function"));

      // Resolve #2 (Sonnet) FIRST, then fail #1 (Terra) late.
      resolvers[1]();
      await waitFor(() => expect(sonnetRadio.checked).toBe(true));
      resolvers[0]();

      // Sonnet stays selected, no stale error alert appears, and unrelated LibraryAvailability fields stay intact.
      await waitFor(() =>
        expect(lastClient.getQueryData(libKey)).toEqual({
          available: true,
          docs: true,
          slides: true,
          defaultModel: "claude-sonnet-5-5",
        }),
      );
      expect(sonnetRadio.checked).toBe(true);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("rolls back to the last confirmed model when two overlapping saves both fail", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      const libKey = [...libraryAssistantQk, "availability", me.user.id];
      lastClient.setQueryData(libKey, {
        available: true,
        docs: true,
        slides: true,
        defaultModel: HOSTED_AI_DEFAULT_MODEL,
      });

      const resolvers: Array<() => void> = [];
      let callCount = 0;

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
        http.patch(`*${R.assistantModel}`, async () => {
          const idx = ++callCount;
          await new Promise<void>((resolve) => {
            resolvers[idx - 1] = resolve;
          });
          return HttpResponse.json(
            {
              error: {
                code: "plan_required",
                message: "Upgrade required for frontier models.",
              },
            },
            { status: 403 },
          );
        }),
      );

      await renderWithApp(<HostedAssistantSettingsCard />, me);
      const grid = await screen.findByRole("radiogroup", {
        name: "Assistant model",
      });
      const deepseekRadio = within(grid).getByRole("radio", {
        name: /DeepSeek v4\.1 Flash/i,
      }) as HTMLInputElement;
      const terraRadio = within(grid).getByRole("radio", {
        name: /GPT Terra/i,
      }) as HTMLInputElement;
      const sonnetRadio = within(grid).getByRole("radio", {
        name: /Sonnet 5\.5/i,
      }) as HTMLInputElement;

      fireEvent.click(terraRadio);
      await waitFor(() => expect(resolvers[0]).toBeTypeOf("function"));
      fireEvent.click(sonnetRadio);
      await waitFor(() => expect(resolvers[1]).toBeTypeOf("function"));

      // Reject #1 (Terra), then reject #2 (Sonnet) -> must roll back to DeepSeek (NOT Terra!).
      resolvers[0]();
      resolvers[1]();

      await waitFor(() => expect(deepseekRadio.checked).toBe(true));
      expect(terraRadio.checked).toBe(false);
      expect(sonnetRadio.checked).toBe(false);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Upgrade required");
      expect(lastClient.getQueryData(libKey)).toEqual({
        available: true,
        docs: true,
        slides: true,
        defaultModel: HOSTED_AI_DEFAULT_MODEL,
      });
    });

    it("keeps self-hosted info card unchanged and makes zero /assistant/model calls when hosted=false", async () => {
      const modelFetch = vi.fn();
      server.use(
        http.get(`*${R.assistantModel}`, () => {
          modelFetch();
          return HttpResponse.json({
            model: HOSTED_AI_DEFAULT_MODEL,
            updatedAt: null,
          });
        }),
      );
      const { container } = await renderWithApp(
        <HostedAssistantSettingsCard />,
        mockMe({ hosted: false, frontierFlag: true }),
      );
      expect(container.querySelector("[data-selfhosted-ai-info]")).toBeTruthy();
      expect(
        screen.queryByRole("radiogroup", { name: "Assistant model" }),
      ).toBeNull();
      expect(modelFetch).not.toHaveBeenCalled();
    });

    it("preserves BYOK precedence over frontier model grid when workspace BYOK is active", async () => {
      server.use(
        http.get("*/api/v1/ai/byok", () =>
          HttpResponse.json({
            configured: true,
            revision: 1,
            provider: "anthropic",
            endpoint: null,
            model: "claude-sonnet-5-6",
            keyLast4: "1234",
            fallbackToOaCredits: false,
            updatedAt: "2026-12-30T00:00:00.000Z",
            storageReady: true,
            eligibility: { eligible: true, reason: "paid_plan", tier: "team" },
            providers: [
              {
                id: "anthropic",
                label: "Anthropic",
                endpoint: "https://api.anthropic.com/v1",
                models: [
                  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
                ],
              },
            ],
          }),
        ),
      );
      await renderWithApp(
        <HostedAssistantSettingsCard />,
        mockMe({
          hosted: true,
          tier: "team",
          frontierFlag: true,
          byokFlag: true,
        }),
      );
      await screen.findByText(/Workspace Anthropic key active/i);
      expect(
        screen.queryByRole("radiogroup", { name: "Assistant model" }),
      ).toBeNull();
    });
  });

  describe("Per-turn model pickers & attribution across Assistant surfaces", () => {
    it("wires saved default + per-turn override and attribution badge in LibraryAssistant", async () => {
      const sentBodies: unknown[] = [];
      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({ model: "gpt-6.1-terra", updatedAt: null }),
        ),
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({
            available: true,
            docs: true,
            slides: true,
            defaultModel: "gpt-6.1-terra",
          }),
        ),
        http.post(`*${R.aiLibrary}`, async ({ request }) => {
          const body = (await request.json()) as { model?: string };
          sentBodies.push(body);
          return HttpResponse.json({
            reply: "Here is the synthesis.",
            sources: [],
            model: body.model ?? "gpt-6.1-terra",
          });
        }),
      );

      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      await renderWithApp(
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

      const pickerBtn = await screen.findByRole("button", {
        name: /choose model/i,
      });
      await waitFor(() => expect(pickerBtn.textContent).toContain("GPT Terra"));

      // Override per turn to Sonnet 5.5 and send.
      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      expect(pickerBtn.textContent).toContain("Sonnet 5.5");

      fireEvent.change(screen.getByLabelText("Prompt"), {
        target: { value: "Summarize Q4 notes" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(1));
      expect(sentBodies[0]).toMatchObject({
        prompt: "Summarize Q4 notes",
        model: "claude-sonnet-5-5",
      });
      await screen.findByText("Hosted · Sonnet 5.5");

      // Per-turn override resets back to saved default (GPT Terra) after send, and next turn omits `model`.
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /choose model/i }).textContent,
        ).toContain("GPT Terra"),
      );
      fireEvent.change(screen.getByLabelText("Prompt"), {
        target: { value: "Follow up on action items" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(2));
      expect(sentBodies[1]).toMatchObject({
        prompt: "Follow up on action items",
      });
      expect(sentBodies[1]).not.toHaveProperty("model");
    });

    it("wires per-turn model picker and reply attribution badge in LibraryThreadAssistant", async () => {
      const sentBodies: unknown[] = [];
      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({ model: "gpt-6-luna", updatedAt: null }),
        ),
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({
            available: true,
            docs: true,
            slides: true,
            defaultModel: "gpt-6-luna",
          }),
        ),
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json({
            status: "answered",
            entries: [
              {
                id: "e1",
                seq: 1,
                role: "user",
                body: "First question",
                createdAt: "2026-12-30T23:00:00.000Z",
                status: "answered",
              },
              {
                id: "e2",
                seq: 2,
                role: "assistant",
                body: "Answered with Terra.",
                createdAt: "2026-12-30T23:00:01.000Z",
                replyTo: 1,
                model: "gpt-6.1-terra",
              },
            ],
            hasEarlier: false,
            summarized: false,
            draft: null,
            steps: [],
            pending: [],
            unread: false,
            empty: false,
          }),
        ),
        http.post(`*${R.assistantThreadMessages}`, async ({ request }) => {
          sentBodies.push(await request.json());
          return HttpResponse.json(
            { id: "e3", status: "delivered" },
            { status: 202 },
          );
        }),
      );

      const me = mockMe({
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

      await screen.findByText("Hosted · GPT Terra");
      const pickerBtn = await screen.findByRole("button", {
        name: /choose model/i,
      });
      await waitFor(() => expect(pickerBtn.textContent).toContain("Luna"));

      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /GPT Terra/i }),
      );

      fireEvent.change(screen.getByLabelText("Message @Assistant"), {
        target: { value: "Plan next sprint" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(1));
      expect(sentBodies[0]).toMatchObject({
        prompt: "Plan next sprint",
        model: "gpt-6.1-terra",
      });

      // Override resets back to saved default (Luna) after send, and next send omits `model`.
      await waitFor(() => expect(pickerBtn.textContent).toContain("Luna"));
      fireEvent.change(screen.getByLabelText("Message @Assistant"), {
        target: { value: "Check open blockers" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(2));
      expect(sentBodies[1]).toMatchObject({ prompt: "Check open blockers" });
      expect(sentBodies[1]).not.toHaveProperty("model");
    });

    it("wires per-turn model picker in DocBottomBar AskAgentComposer and BlankDocAssistantPrompt", async () => {
      const askBodies: unknown[] = [];
      const hostedAgent: ArtifactAgent = {
        key: HOSTED_AI_AGENT_KEY,
        name: "Assistant",
        online: true,
        state: "online",
        hosted: true,
        product: "Hosted · GPT Terra",
        model: "gpt-6.1-terra",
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
          HttpResponse.json({ model: "gpt-6.1-terra", updatedAt: null }),
        ),
        http.get("*/api/v1/artifacts/art_6142/agents", () =>
          HttpResponse.json([hostedAgent]),
        ),
        http.post("*/api/v1/artifacts/art_6142/ai/ask", async ({ request }) => {
          const body = (await request.json()) as { model?: string };
          askBodies.push(body);
          return HttpResponse.json({
            threadId: "th_1",
            commentId: "c_1",
            reply: "Drafted.",
            model: body.model ?? "gpt-6.1-terra",
            attribution: "Hosted · Sonnet 5.5",
            steps: 1,
            stoppedReason: "completed",
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
          });
        }),
      );

      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      await renderWithApp(
        <>
          <AskAgentComposer
            selection={{
              choice: { kind: "default" },
              setChoice: vi.fn(),
              last: null,
            }}
            artifactId="art_6142"
            title="Test Doc"
            version={1}
            isEmptyDoc
            canMention
            synced
            guest={false}
            mac={false}
            composerRef={createRef<HTMLElement>()}
            askInputRef={createRef<HTMLInputElement>()}
            capturedAnchor={{ kind: "whole", label: "Whole doc" }}
            onClose={vi.fn()}
          />
          <BlankDocAssistantPrompt artifactId="art_6142" visible />
        </>,
        me,
      );

      await waitFor(() =>
        expect(
          screen.getAllByRole("button", { name: /choose model/i }),
        ).toHaveLength(2),
      );
      const pickers = screen.getAllByRole("button", {
        name: /choose model/i,
      });
      await waitFor(() =>
        expect(pickers[0].textContent).toContain("GPT Terra"),
      );

      // Select Sonnet 5.5 in DocBottomBar and submit -> sends explicit override, then resets back to GPT Terra.
      fireEvent.click(pickers[0]);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
        target: { value: "Tighten intro" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(askBodies).toHaveLength(1));
      expect(askBodies[0]).toMatchObject({
        prompt: "Tighten intro",
        model: "claude-sonnet-5-5",
      });
      await waitFor(() =>
        expect(pickers[0].textContent).toContain("GPT Terra"),
      );

      // Second send in DocBottomBar without re-selecting omits `model` so the server uses saved default.
      fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
        target: { value: "Check conclusion" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(askBodies).toHaveLength(2));
      expect(askBodies[1]).toMatchObject({ prompt: "Check conclusion" });
      expect(askBodies[1]).not.toHaveProperty("model");

      // Submit BlankDocAssistantPrompt without picking -> omits `model` so the server uses saved default.
      fireEvent.change(
        screen.getByLabelText("Ask assistant to draft this page"),
        { target: { value: "Outline architecture" } },
      );
      fireEvent.click(screen.getByRole("button", { name: "Draft" }));
      await waitFor(() => expect(askBodies).toHaveLength(3));
      expect(askBodies[2]).toMatchObject({
        prompt: "Outline architecture",
      });
      expect(askBodies[2]).not.toHaveProperty("model");

      // Override BlankDocAssistantPrompt to Sonnet 5.5 -> sends explicit model and resets back to GPT Terra.
      fireEvent.click(pickers[1]);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(
        screen.getByLabelText("Ask assistant to draft this page"),
        { target: { value: "Write detailed spec" } },
      );
      fireEvent.click(screen.getByRole("button", { name: "Draft" }));
      await waitFor(() => expect(askBodies).toHaveLength(4));
      expect(askBodies[3]).toMatchObject({
        prompt: "Write detailed spec",
        model: "claude-sonnet-5-5",
      });
      await waitFor(() =>
        expect(pickers[1].textContent).toContain("GPT Terra"),
      );
    });

    it("hides HostedAiModelPicker, renders BYOK cue, and omits model in BlankDocAssistantPrompt when BYOK is active", async () => {
      const askBodies: unknown[] = [];
      server.use(
        http.get(`*${R.aiLibrary}`, () =>
          HttpResponse.json({
            available: true,
            docs: true,
            slides: true,
            byok: {
              provider: "anthropic",
              model: "claude-sonnet-5-6",
            },
          }),
        ),
        http.post("*/api/v1/artifacts/art_byok/ai/ask", async ({ request }) => {
          askBodies.push(await request.json());
          return HttpResponse.json({
            threadId: "th_byok",
            commentId: "c_byok",
            reply: "Drafted with BYOK.",
            model: "claude-sonnet-5-6",
            attribution: "BYOK · Anthropic",
            payer: "byok",
            steps: 1,
            stoppedReason: "completed",
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
          });
        }),
      );

      const me = mockMe({
        hosted: true,
        tier: "team",
        frontierFlag: true,
        byokFlag: true,
      });
      const { container } = await renderWithApp(
        <BlankDocAssistantPrompt artifactId="art_byok" visible />,
        me,
      );

      const cue = await waitFor(() => {
        const el = container.querySelector("[data-byok-composer-cue]");
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      expect(cue.textContent).toContain("Anthropic");
      expect(
        screen.queryByRole("button", { name: /choose model/i }),
      ).toBeNull();

      fireEvent.change(
        screen.getByLabelText("Ask assistant to draft this page"),
        { target: { value: "Draft with workspace key" } },
      );
      fireEvent.click(screen.getByRole("button", { name: "Draft" }));

      await waitFor(() => expect(askBodies).toHaveLength(1));
      expect(askBodies[0]).toMatchObject({
        prompt: "Draft with workspace key",
      });
      expect(askBodies[0]).not.toHaveProperty("model");
    });

    it("reflects active default model name and credit weight in Comments MentionMenu", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      lastClient.setQueryData(aiQk.assistantModel(me.user.id), {
        model: "claude-sonnet-5-5",
        updatedAt: "2026-12-30T23:55:00.000Z",
      });
      const hostedAgent: ArtifactAgent = {
        key: HOSTED_AI_AGENT_KEY,
        name: "Assistant",
        online: true,
        state: "online",
        hosted: true,
        product: "Hosted · Sonnet 5.5",
        model: "claude-sonnet-5-5",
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
            model: "claude-sonnet-5-5",
            updatedAt: "2026-12-30T23:55:00.000Z",
          }),
        ),
        http.get("*/api/v1/artifacts/art_mention/agents", () =>
          HttpResponse.json([hostedAgent]),
        ),
      );

      const fakeComments = {
        artifactId: "art_mention",
        viewerId: me.user.id,
        guest: false,
        outsider: false,
        capped: false,
        canComment: true,
        canMention: true,
        presence: true,
        shown: true,
        showResolved: false,
        setShowResolved: vi.fn(),
        threads: [] as CommentThread[],
        ordered: [] as CommentThread[],
        orphans: [],
        active: null,
        select: vi.fn(),
        revealed: { id: null, commentId: null, tick: 0 },
        revealDone: { current: 0 },
        loading: false,
        error: null,
        retry: vi.fn(),
        live: {
          arrived: [],
          seen: vi.fn(),
          announce: { text: "", n: 0 },
          say: vi.fn(),
          counts: { total: 0, open: 0, resolved: 0 },
          tint: new Set(),
          kept: new Set(),
        },
        query: { isPending: false, isError: false, isSuccess: true },
        reveal: vi.fn(),
        hasNewer: false,
        positions: new Map(),
        version: 1,
        currentVersion: 1,
        canResolve: false,
        canDelete: false,
      };

      await renderWithApp(
        <CommentsProvider value={fakeComments as never}>
          <CommentsBody />
        </CommentsProvider>,
        me,
      );

      const box = await screen.findByPlaceholderText(/comment/i);
      fireEvent.change(box, {
        target: { value: "@Ass", selectionStart: 4, selectionEnd: 4 },
      });

      const option = await screen.findByRole("option", {
        name: /@Assistant/i,
      });
      expect(option.textContent).toContain("Hosted · Sonnet 5.5");
      expect(option.textContent).toContain("8 credits / response");
    });
  });
});

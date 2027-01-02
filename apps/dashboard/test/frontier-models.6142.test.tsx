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
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { createRef, type ReactNode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostedAiModelPicker } from "../src/ai/HostedAiBits";
import { BlankDocAssistantPrompt } from "../src/ai/HostedAiOnboarding";
import { HostedAssistantSettingsCard } from "../src/ai/HostedAssistantSettingsCard";
import { aiQk } from "../src/api/ai";
import {
  libraryAssistantQk,
  useLibraryAvailabilityQuery,
} from "../src/api/libraryAssistant";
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

    it("serializes and coalesces overlapping saves, ignores stale failure, and preserves unrelated LibraryAvailability fields", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      const libKey = [...libraryAssistantQk, "availability", me.user.id];
      lastClient.setQueryData(libKey, {
        available: true,
        docs: true,
        slides: true,
        defaultModel: HOSTED_AI_DEFAULT_MODEL,
      });

      const patchModels: string[] = [];
      const resolvers: Array<() => void> = [];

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
          const body = (await request.json()) as { model: string };
          const idx = patchModels.length;
          patchModels.push(body.model);
          await new Promise<void>((resolve) => {
            resolvers[idx] = resolve;
          });
          if (idx === 0) {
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
      const lunaRadio = within(grid).getByRole("radio", {
        name: /Luna/i,
      }) as HTMLInputElement;
      const terraRadio = within(grid).getByRole("radio", {
        name: /GPT Terra/i,
      }) as HTMLInputElement;
      const sonnetRadio = within(grid).getByRole("radio", {
        name: /Sonnet 5\.5/i,
      }) as HTMLInputElement;

      // Click Terra (dispatches PATCH #1), then rapidly click Luna & Sonnet while #1 is in flight.
      fireEvent.click(terraRadio);
      await waitFor(() => expect(resolvers[0]).toBeTypeOf("function"));
      fireEvent.click(lunaRadio);
      fireEvent.click(sonnetRadio);

      // Only PATCH #1 has hit the server; Luna is coalesced into Sonnet and UI optimistically shows Sonnet.
      expect(patchModels).toEqual(["gpt-6.1-terra"]);
      await waitFor(() => expect(sonnetRadio.checked).toBe(true));

      // Fail PATCH #1 (Terra) -> stale failure does NOT roll back or alert; PATCH #2 (Sonnet) dispatches immediately.
      resolvers[0]();
      await waitFor(() => expect(resolvers[1]).toBeTypeOf("function"));
      expect(patchModels).toEqual(["gpt-6.1-terra", "claude-sonnet-5-5"]);
      expect(sonnetRadio.checked).toBe(true);
      expect(screen.queryByRole("alert")).toBeNull();

      // Resolve PATCH #2 (Sonnet) -> both caches reconcile to Sonnet and unrelated LibraryAvailability fields stay intact.
      resolvers[1]();
      await waitFor(() =>
        expect(
          lastClient.getQueryData(aiQk.assistantModel(me.user.id)),
        ).toEqual({
          model: "claude-sonnet-5-5",
          updatedAt: "2026-12-31T00:00:00.000Z",
        }),
      );
      expect(lastClient.getQueryData(libKey)).toEqual({
        available: true,
        docs: true,
        slides: true,
        defaultModel: "claude-sonnet-5-5",
      });
      expect(sonnetRadio.checked).toBe(true);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("serializes server commit order so an earlier Terra write can never commit after Sonnet", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      const libKey = [...libraryAssistantQk, "availability", me.user.id];
      lastClient.setQueryData(libKey, {
        available: true,
        docs: true,
        slides: true,
        defaultModel: HOSTED_AI_DEFAULT_MODEL,
      });

      let serverPersisted: string = HOSTED_AI_DEFAULT_MODEL;
      const commitOrder: string[] = [];
      const resolvers: Array<() => void> = [];

      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({
            model: serverPersisted,
            updatedAt: null,
          }),
        ),
        http.patch(`*${R.assistantModel}`, async ({ request }) => {
          const body = (await request.json()) as { model: string };
          const idx = resolvers.length;
          await new Promise<void>((resolve) => {
            resolvers[idx] = resolve;
          });
          serverPersisted = body.model;
          commitOrder.push(body.model);
          return HttpResponse.json({
            model: serverPersisted,
            updatedAt: `2026-12-31T00:00:0${idx}.000Z`,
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

      fireEvent.click(terraRadio);
      await waitFor(() => expect(resolvers[0]).toBeTypeOf("function"));
      fireEvent.click(sonnetRadio);

      // Sonnet MUST wait behind Terra so Terra can never commit second on the server.
      expect(resolvers).toHaveLength(1);
      resolvers[0]();

      await waitFor(() => expect(resolvers[1]).toBeTypeOf("function"));
      expect(commitOrder).toEqual(["gpt-6.1-terra"]);
      resolvers[1]();

      await waitFor(() =>
        expect(commitOrder).toEqual(["gpt-6.1-terra", "claude-sonnet-5-5"]),
      );
      expect(serverPersisted).toBe("claude-sonnet-5-5");
      await waitFor(() =>
        expect(
          lastClient.getQueryData(aiQk.assistantModel(me.user.id)),
        ).toMatchObject({ model: "claude-sonnet-5-5" }),
      );
      expect(lastClient.getQueryData(libKey)).toEqual({
        available: true,
        docs: true,
        slides: true,
        defaultModel: "claude-sonnet-5-5",
      });
      expect(sonnetRadio.checked).toBe(true);
    });

    it("survives Settings remount between clicks without rolling Library back to DeepSeek", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      const libKey = [...libraryAssistantQk, "availability", me.user.id];
      lastClient.setQueryData(libKey, {
        available: true,
        docs: true,
        slides: true,
        defaultModel: HOSTED_AI_DEFAULT_MODEL,
      });

      const patchModels: string[] = [];
      const resolvers: Array<() => void> = [];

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
          const body = (await request.json()) as { model: string };
          const idx = patchModels.length;
          patchModels.push(body.model);
          await new Promise<void>((resolve) => {
            resolvers[idx] = resolve;
          });
          if (idx === 0) {
            return HttpResponse.json(
              {
                error: {
                  code: "bad_request",
                  message: "Old mount request failed",
                },
              },
              { status: 500 },
            );
          }
          return HttpResponse.json({
            model: body.model,
            updatedAt: "2026-12-31T00:01:00.000Z",
          });
        }),
      );

      // Mount #1: click Terra while PATCH #1 stays in flight, then unmount Settings.
      const mount1 = await renderWithApp(<HostedAssistantSettingsCard />, me);
      const grid1 = await screen.findByRole("radiogroup", {
        name: "Assistant model",
      });
      fireEvent.click(within(grid1).getByRole("radio", { name: /GPT Terra/i }));
      await waitFor(() => expect(resolvers[0]).toBeTypeOf("function"));
      mount1.unmount();

      // Mount #2 on the same QueryClient: click Sonnet before PATCH #1 finishes.
      await renderWithApp(<HostedAssistantSettingsCard />, me);
      const grid2 = await screen.findByRole("radiogroup", {
        name: "Assistant model",
      });
      const sonnetRadio2 = within(grid2).getByRole("radio", {
        name: /Sonnet 5\.5/i,
      }) as HTMLInputElement;
      fireEvent.click(sonnetRadio2);
      await waitFor(() => expect(sonnetRadio2.checked).toBe(true));
      expect(patchModels).toEqual(["gpt-6.1-terra"]);

      // Fail Mount #1's Terra PATCH -> MUST NOT roll Library back to DeepSeek, and MUST dispatch Sonnet.
      resolvers[0]();
      await waitFor(() => expect(resolvers[1]).toBeTypeOf("function"));
      expect(patchModels).toEqual(["gpt-6.1-terra", "claude-sonnet-5-5"]);
      expect(lastClient.getQueryData(libKey)).toEqual({
        available: true,
        docs: true,
        slides: true,
        defaultModel: "claude-sonnet-5-5",
      });
      expect(screen.queryByRole("alert")).toBeNull();

      // Resolve Sonnet PATCH -> both caches stay on Sonnet with no error alert.
      resolvers[1]();
      await waitFor(() =>
        expect(
          lastClient.getQueryData(aiQk.assistantModel(me.user.id)),
        ).toEqual({
          model: "claude-sonnet-5-5",
          updatedAt: "2026-12-31T00:01:00.000Z",
        }),
      );
      expect(lastClient.getQueryData(libKey)).toEqual({
        available: true,
        docs: true,
        slides: true,
        defaultModel: "claude-sonnet-5-5",
      });
      expect(sonnetRadio2.checked).toBe(true);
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
          const idx = resolvers.length;
          await new Promise<void>((resolve) => {
            resolvers[idx] = resolve;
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

      // Fail #1 (Terra) -> dispatches #2 (Sonnet); fail #2 (Sonnet) -> rolls back BOTH caches to DeepSeek (NOT Terra!).
      resolvers[0]();
      await waitFor(() => expect(resolvers[1]).toBeTypeOf("function"));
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

    it("guards overlapping deferred Library availability GETs so late stale reads never split caches", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      const libKey = [...libraryAssistantQk, "availability", me.user.id];

      let resolveLibGet!: () => void;
      let libGetStarted = false;

      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({
            model: "gpt-6.1-terra",
            updatedAt: "2026-12-30T23:00:00.000Z",
          }),
        ),
        http.get(`*${R.aiLibrary}`, async () => {
          libGetStarted = true;
          await new Promise<void>((resolve) => {
            resolveLibGet = resolve;
          });
          return HttpResponse.json({
            available: true,
            docs: true,
            slides: false,
            defaultModel: "gpt-6.1-terra",
          });
        }),
        http.patch(`*${R.assistantModel}`, async ({ request }) => {
          const body = (await request.json()) as { model: string };
          return HttpResponse.json({
            model: body.model,
            updatedAt: "2026-12-31T00:05:00.000Z",
          });
        }),
      );

      function LibraryAvailabilityObserver() {
        useLibraryAvailabilityQuery(true);
        return null;
      }

      await renderWithApp(
        <>
          <LibraryAvailabilityObserver />
          <HostedAssistantSettingsCard />
        </>,
        me,
      );

      // Wait for the Library availability GET at Terra to start, and Settings to show Terra.
      await waitFor(() => expect(libGetStarted).toBe(true));
      const grid = await screen.findByRole("radiogroup", {
        name: "Assistant model",
      });
      const terraRadio = within(grid).getByRole("radio", {
        name: /GPT Terra/i,
      }) as HTMLInputElement;
      const sonnetRadio = within(grid).getByRole("radio", {
        name: /Sonnet 5\.5/i,
      }) as HTMLInputElement;
      await waitFor(() => expect(terraRadio.checked).toBe(true));

      // Save Sonnet while the Library availability GET (which will return Terra) is still in flight.
      fireEvent.click(sonnetRadio);
      await waitFor(() =>
        expect(
          lastClient.getQueryData(aiQk.assistantModel(me.user.id)),
        ).toEqual({
          model: "claude-sonnet-5-5",
          updatedAt: "2026-12-31T00:05:00.000Z",
        }),
      );

      // Now settle the stale Library availability GET with Terra -> MUST reconcile to Sonnet while keeping unrelated fields.
      resolveLibGet();
      await waitFor(() =>
        expect(lastClient.getQueryData(libKey)).toEqual({
          available: true,
          docs: true,
          slides: false,
          defaultModel: "claude-sonnet-5-5",
        }),
      );
      expect(lastClient.getQueryData(aiQk.assistantModel(me.user.id))).toEqual({
        model: "claude-sonnet-5-5",
        updatedAt: "2026-12-31T00:05:00.000Z",
      });

      // Also verify direct raw fetchQuery overlap: start a raw GET returning Terra, save Luna, then settle the raw GET.
      let resolveRawGet!: () => void;
      const rawFetch = lastClient.fetchQuery({
        queryKey: libKey,
        queryFn: async () => {
          await new Promise<void>((resolve) => {
            resolveRawGet = resolve;
          });
          return {
            available: true,
            docs: false,
            slides: true,
            defaultModel: "gpt-6.1-terra",
          };
        },
      });
      await waitFor(() => expect(resolveRawGet).toBeTypeOf("function"));

      const lunaRadio = within(grid).getByRole("radio", {
        name: /Luna/i,
      }) as HTMLInputElement;
      fireEvent.click(lunaRadio);
      await waitFor(() =>
        expect(
          lastClient.getQueryData(aiQk.assistantModel(me.user.id)),
        ).toEqual({
          model: "gpt-6-luna",
          updatedAt: "2026-12-31T00:05:00.000Z",
        }),
      );

      resolveRawGet();
      await rawFetch;
      await waitFor(() =>
        expect(lastClient.getQueryData(libKey)).toEqual({
          available: true,
          docs: false,
          slides: true,
          defaultModel: "gpt-6-luna",
        }),
      );
      expect(lastClient.getQueryData(aiQk.assistantModel(me.user.id))).toEqual({
        model: "gpt-6-luna",
        updatedAt: "2026-12-31T00:05:00.000Z",
      });
    });

    it("guards a Library availability GET started mid-PATCH and accepts a fresh GET started after confirmation", async () => {
      const me = mockMe({ hosted: true, tier: "team", frontierFlag: true });
      const libKey = [...libraryAssistantQk, "availability", me.user.id];

      let resolveSonnetPatch!: () => void;
      let resolveMidPatchLibGet!: () => void;
      let libGetCount = 0;

      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeCreditsView()),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({
            model: "gpt-6.1-terra",
            updatedAt: "2026-12-30T23:00:00.000Z",
          }),
        ),
        http.get(`*${R.aiLibrary}`, async () => {
          libGetCount += 1;
          if (libGetCount === 1) {
            await new Promise<void>((resolve) => {
              resolveMidPatchLibGet = resolve;
            });
            return HttpResponse.json({
              available: true,
              docs: true,
              slides: true,
              defaultModel: "gpt-6.1-terra",
            });
          }
          return HttpResponse.json({
            available: true,
            docs: true,
            slides: false,
            defaultModel: "gpt-6-luna",
          });
        }),
        http.patch(`*${R.assistantModel}`, async ({ request }) => {
          const body = (await request.json()) as { model: string };
          await new Promise<void>((resolve) => {
            resolveSonnetPatch = resolve;
          });
          return HttpResponse.json({
            model: body.model,
            updatedAt: "2026-12-31T00:06:00.000Z",
          });
        }),
      );

      let enableLibObserver!: () => void;
      function ControlledLibObserver() {
        const [active, setActive] = useState(false);
        enableLibObserver = () => setActive(true);
        useLibraryAvailabilityQuery(active);
        return null;
      }

      await renderWithApp(
        <>
          <ControlledLibObserver />
          <HostedAssistantSettingsCard />
        </>,
        me,
      );

      const grid = await screen.findByRole("radiogroup", {
        name: "Assistant model",
      });
      const terraRadio = within(grid).getByRole("radio", {
        name: /GPT Terra/i,
      }) as HTMLInputElement;
      const sonnetRadio = within(grid).getByRole("radio", {
        name: /Sonnet 5\.5/i,
      }) as HTMLInputElement;
      await waitFor(() => expect(terraRadio.checked).toBe(true));

      // 1. Start Sonnet PATCH (held in flight).
      fireEvent.click(sonnetRadio);
      await waitFor(() => expect(resolveSonnetPatch).toBeTypeOf("function"));

      // 2. Start Library availability GET *during* the in-flight Sonnet PATCH.
      act(() => enableLibObserver());
      await waitFor(() => expect(resolveMidPatchLibGet).toBeTypeOf("function"));

      // 3. Confirm Sonnet PATCH while the mid-PATCH Library GET is still in flight.
      resolveSonnetPatch();
      await waitFor(() =>
        expect(
          lastClient.getQueryData(aiQk.assistantModel(me.user.id)),
        ).toEqual({
          model: "claude-sonnet-5-5",
          updatedAt: "2026-12-31T00:06:00.000Z",
        }),
      );

      // 4. Settle the mid-PATCH Library GET with stale Terra -> MUST stay Sonnet while keeping unrelated fields.
      resolveMidPatchLibGet();
      await waitFor(() =>
        expect(lastClient.getQueryData(libKey)).toEqual({
          available: true,
          docs: true,
          slides: true,
          defaultModel: "claude-sonnet-5-5",
        }),
      );

      // 5. Follow with a fresh Library GET started *after* confirmation returning Luna -> MUST update cleanly to Luna.
      await lastClient.refetchQueries({ queryKey: libKey, exact: true });
      await waitFor(() =>
        expect(lastClient.getQueryData(libKey)).toEqual({
          available: true,
          docs: true,
          slides: false,
          defaultModel: "gpt-6-luna",
        }),
      );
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

      // Selected model stays sticky across turns (#6220) and next turn also sends `model`.
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /choose model/i }).textContent,
        ).toContain("Sonnet 5.5"),
      );
      fireEvent.change(screen.getByLabelText("Prompt"), {
        target: { value: "Follow up on action items" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(2));
      expect(sentBodies[1]).toMatchObject({
        prompt: "Follow up on action items",
        model: "claude-sonnet-5-5",
      });
      expect(
        screen.getByRole("button", { name: /choose model/i }).textContent,
      ).toContain("Sonnet 5.5");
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

      // Selected model stays sticky after send (#6220), and next send also sends `model`.
      await waitFor(() => expect(pickerBtn.textContent).toContain("GPT Terra"));
      fireEvent.change(screen.getByLabelText("Message @Assistant"), {
        target: { value: "Check open blockers" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(2));
      expect(sentBodies[1]).toMatchObject({
        prompt: "Check open blockers",
        model: "gpt-6.1-terra",
      });
      expect(pickerBtn.textContent).toContain("GPT Terra");
    });

    it("keeps sticky model selection across rapid double-submit, mid-flight pick, failure restore/retry, and Redraft in LibraryThreadAssistant", async () => {
      const sentBodies: Array<Record<string, unknown>> = [];
      const postResolvers: Array<(status?: number) => void> = [];
      const acceptedEntries: Array<{
        id: string;
        seq: number;
        role: "user";
        body: string;
        createdAt: string;
        status: "answered";
      }> = [];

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
                body: "Draft a roadmap",
                createdAt: "2026-12-30T23:00:00.000Z",
                status: "answered",
              },
              {
                id: "e2",
                seq: 2,
                role: "assistant",
                body: "Here is a doc draft.",
                createdAt: "2026-12-30T23:00:01.000Z",
                replyTo: 1,
                model: "gpt-6-luna",
              },
              ...acceptedEntries,
            ],
            hasEarlier: false,
            summarized: false,
            draft: {
              id: "draft6142roadmap",
              format: "doc",
              title: "Q1 Roadmap",
              content: "# Q1 Roadmap\n\nGoals and milestones.",
              revision: 1,
            },
            steps: [],
            pending: [],
            unread: false,
            empty: false,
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
          const id = `e_sent_${idx}`;
          acceptedEntries.push({
            id,
            seq: 3 + acceptedEntries.length,
            role: "user",
            body: String(body.prompt ?? ""),
            createdAt: "2026-12-30T23:05:00.000Z",
            status: "answered",
          });
          return HttpResponse.json(
            { id, status: "delivered" },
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

      const pickerBtn = await screen.findByRole("button", {
        name: /choose model/i,
      });
      await waitFor(() => expect(pickerBtn.textContent).toContain("Luna"));
      const input = screen.getByLabelText("Message @Assistant");

      // 1. Rapid double-submit: pick Sonnet, send Turn 1, then send Turn 2 while Turn 1 is still in flight.
      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(input, { target: { value: "First rapid turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => expect(sentBodies).toHaveLength(1));
      // Picker stays on Sonnet 5.5 across turns (#6220).
      expect(pickerBtn.textContent).toContain("Sonnet 5.5");

      // Submit Turn 2 BEFORE Turn 1 resolves -> stays on Sonnet 5.5.
      fireEvent.change(input, { target: { value: "Second rapid turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(2));

      expect(sentBodies[0]).toMatchObject({
        prompt: "First rapid turn",
        model: "claude-sonnet-5-5",
      });
      expect(sentBodies[1]).toMatchObject({
        prompt: "Second rapid turn",
        model: "claude-sonnet-5-5",
      });
      expect(pickerBtn.textContent).toContain("Sonnet 5.5");

      // Resolve Turn 1 & Turn 2.
      postResolvers[0](202);
      postResolvers[1](202);

      // 2. Pick Terra for next draft while a Sonnet send is in flight -> first resolution MUST NOT erase Terra.
      fireEvent.change(input, { target: { value: "Wait for Sonnet" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(3));
      expect(sentBodies[2]).toMatchObject({
        prompt: "Wait for Sonnet",
        model: "claude-sonnet-5-5",
      });

      // Pick Terra while POST #3 is still pending, then resolve POST #3.
      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /GPT Terra/i }),
      );
      expect(pickerBtn.textContent).toContain("GPT Terra");
      postResolvers[2](202);

      // Terra remains selected after POST #3 resolves; sending Turn 4 uses Terra and keeps Terra selected.
      await waitFor(() => expect(pickerBtn.textContent).toContain("GPT Terra"));
      fireEvent.change(input, { target: { value: "Follow-up on Terra" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(4));
      expect(sentBodies[3]).toMatchObject({
        prompt: "Follow-up on Terra",
        model: "gpt-6.1-terra",
      });
      expect(pickerBtn.textContent).toContain("GPT Terra");
      postResolvers[3](202);

      // 3a. Send failure while composer is untouched restores prompt AND Sonnet override.
      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(input, { target: { value: "Fail untouched" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(5));
      postResolvers[4](500);

      await waitFor(() =>
        expect((input as HTMLTextAreaElement).value).toBe("Fail untouched"),
      );
      expect(pickerBtn.textContent).toContain("Sonnet 5.5");

      // Re-submit restored draft -> sends Sonnet again, then clear composer for next case.
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(6));
      expect(sentBodies[5]).toMatchObject({
        prompt: "Fail untouched",
        model: "claude-sonnet-5-5",
      });
      postResolvers[5](202);

      // 3b. Send failure after user picked Terra for next draft keeps Terra AND lets Try again retry Sonnet.
      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(input, { target: { value: "Fail touched" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(7));

      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /GPT Terra/i }),
      );
      postResolvers[6](500);

      const retryBtn = await screen.findByRole("button", {
        name: "Retry",
      });
      expect(pickerBtn.textContent).toContain("GPT Terra");
      fireEvent.click(retryBtn);
      await waitFor(() => expect(sentBodies).toHaveLength(8));
      expect(sentBodies[7]).toMatchObject({
        prompt: "Fail touched",
        model: "claude-sonnet-5-5",
      });
      expect(pickerBtn.textContent).toContain("GPT Terra");
      postResolvers[7](202);

      // 4. Redraft uses active sticky selection (GPT Terra) and keeps it selected for subsequent turns (#6220).
      const formatSelect = screen.getByLabelText("Format") as HTMLSelectElement;
      await waitFor(() => expect(formatSelect.disabled).toBe(false));
      fireEvent.change(formatSelect, {
        target: { value: "slides" },
      });
      fireEvent.click(
        await screen.findByRole("button", { name: "Redraft as Slides" }),
      );
      await waitFor(() => expect(sentBodies).toHaveLength(9));
      expect(sentBodies[8]).toMatchObject({
        format: "slides",
        model: "gpt-6.1-terra",
      });
      expect(pickerBtn.textContent).toContain("GPT Terra");
      postResolvers[8](202);

      // Subsequent normal composer send stays on GPT Terra.
      fireEvent.change(input, { target: { value: "After redraft" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(10));
      expect(sentBodies[9]).toMatchObject({
        prompt: "After redraft",
        model: "gpt-6.1-terra",
      });
      postResolvers[9](202);
    });

    it("does not reintroduce a denied Sonnet override after 403 when a newer Terra pick was chosen", async () => {
      const sentBodies: Array<Record<string, unknown>> = [];
      let resolvePost!: () => void;
      const onOpenChange = vi.fn();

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
          sentBodies.push((await request.json()) as Record<string, unknown>);
          await new Promise<void>((resolve) => {
            resolvePost = resolve;
          });
          return HttpResponse.json(
            {
              error: {
                code: "plan_required",
                message: "Upgrade to use Sonnet 5.5.",
              },
            },
            { status: 403 },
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
          onOpenChange={onOpenChange}
          destination={{ label: "Library", readOnly: false }}
          docs
          slides
        />,
        me,
      );

      const pickerBtn = await screen.findByRole("button", {
        name: /choose model/i,
      });
      await waitFor(() => expect(pickerBtn.textContent).toContain("Luna"));
      const input = screen.getByLabelText("Message @Assistant");

      // Send Sonnet, pick Terra while waiting, then return 403.
      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }),
      );
      fireEvent.change(input, { target: { value: "Denied paid turn" } });
      fireEvent.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(sentBodies).toHaveLength(1));
      expect(sentBodies[0]).toMatchObject({
        prompt: "Denied paid turn",
        model: "claude-sonnet-5-5",
      });

      fireEvent.click(pickerBtn);
      fireEvent.click(
        screen.getByRole("menuitemradio", { name: /GPT Terra/i }),
      );
      expect(pickerBtn.textContent).toContain("GPT Terra");

      resolvePost();
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      // Denied Sonnet override must NEVER be reintroduced after 403 reset.
      expect(pickerBtn.textContent).toContain("Luna");
      expect(pickerBtn.textContent).not.toContain("Sonnet 5.5");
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

      // Select Sonnet 5.5 in DocBottomBar and submit -> sends explicit model and stays sticky (#6220).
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
        expect(pickers[0].textContent).toContain("Sonnet 5.5"),
      );

      // Second send in DocBottomBar keeps Sonnet 5.5 selected and sends `model: "claude-sonnet-5-5"`.
      fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
        target: { value: "Check conclusion" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(askBodies).toHaveLength(2));
      expect(askBodies[1]).toMatchObject({
        prompt: "Check conclusion",
        model: "claude-sonnet-5-5",
      });
      expect(pickers[0].textContent).toContain("Sonnet 5.5");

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

      // Override BlankDocAssistantPrompt to Sonnet 5.5 -> sends explicit model and stays sticky (#6220).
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
        expect(pickers[1].textContent).toContain("Sonnet 5.5"),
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

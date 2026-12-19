import {
  AI_MODEL_CREDIT_WEIGHTS,
  type AiCreditsView,
  type ArtifactAgent,
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_FLAG,
  MICRO_USD_PER_USD,
} from "@oa/shared";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiCreditsCard } from "../src/ai/AiCreditsCard";
import {
  HostedAiCreditsExhaustedCard,
  HostedAiModelPicker,
} from "../src/ai/HostedAiBits";
import {
  BlankDocAssistantPrompt,
  HostedAiEmptyLibraryCard,
} from "../src/ai/HostedAiOnboarding";
import {
  type AiStatusFrame,
  isCreditsExhaustedMessage,
  resetAssistantPrefs,
} from "../src/api/ai";
import { MentionMenu } from "../src/viewer/comments/asks";
import {
  CommentsBody,
  HostedAiStatusesContext,
} from "../src/viewer/comments/CommentsBody";
import { CommentsProvider } from "../src/viewer/comments/useComments";
import { pickDefaultAgent } from "../src/viewer/doc/DocBottomBar";
import {
  arts,
  installHarness,
  lastRedirect,
  mountHosted,
  server,
  wrapper,
} from "./harness";

installHarness();

const VENDOR_TERMS_RE = /\b(Cloudflare|Workers AI|D1|R2|KV)\b/i;

function assertNoVendorTerms(el: HTMLElement) {
  expect(el.textContent ?? "").not.toMatch(VENDOR_TERMS_RE);
}

const HOSTED_AGENT: ArtifactAgent = {
  key: HOSTED_AI_AGENT_KEY,
  name: "Assistant",
  online: true,
  state: "online",
  hosted: true,
  product: "Hosted · DeepSeek v4.1 Flash",
  model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  lastActiveAt: null,
  machine: null,
  folder: null,
  startedAt: null,
  owner: null,
  askState: "listening",
};

const LOCAL_AGENT: ArtifactAgent = {
  key: "bus:design",
  name: "Design",
  online: true,
  state: "online",
  product: "Antigravity",
  machine: "Leo-Workstation",
  owner: null,
  askState: "listening",
};

const PERSON_ENTRY: ArtifactAgent = {
  key: "user:u_leo",
  name: "leo",
  online: true,
  personName: "Leo",
  askState: "listening",
} as ArtifactAgent;

function makeAiCreditsView(
  overrides: Partial<AiCreditsView> = {},
): AiCreditsView {
  return {
    hosted: true,
    unmetered: false,
    planTier: "solo",
    seatCount: 1,
    periodKey: "2026-12",
    monthlyAllowanceMicroUsd: 200_000,
    includedUsedMicroUsd: 60_000,
    includedRemainingMicroUsd: 140_000,
    prepaidBalanceMicroUsd: 5 * MICRO_USD_PER_USD,
    reservedMicroUsd: 0,
    availableMicroUsd: 5 * MICRO_USD_PER_USD + 140_000,
    includedCredits: 40,
    includedRemainingCredits: 28,
    prepaidCredits: 1000,
    totalRemainingCredits: 1028,
    modelCreditWeights: { ...AI_MODEL_CREDIT_WEIGHTS },
    autoReload: {
      enabled: false,
      thresholdMicroUsd: 1 * MICRO_USD_PER_USD,
      packUsd: 5,
      monthlyCapMicroUsd: 20 * MICRO_USD_PER_USD,
      monthlySpentMicroUsd: 0,
      monthlyPeriodKey: "2026-12",
    },
    packs: [
      {
        packUsd: 5,
        amountCents: 500,
        creditMicroUsd: 5 * MICRO_USD_PER_USD,
        packCredits: 1000,
        label: "1,000 Hosted AI Credits ($5)",
      },
      {
        packUsd: 20,
        amountCents: 2000,
        creditMicroUsd: 20 * MICRO_USD_PER_USD,
        packCredits: 4000,
        label: "4,000 Hosted AI Credits ($20)",
      },
    ],
    recentLedger: [
      {
        id: "led_1",
        kind: "turn_usage",
        periodKey: "2026-12",
        userId: "u_1",
        model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
        tariffVersion: "2026-12-19-v1",
        inputTokens: 1200,
        cachedInputTokens: 200,
        outputTokens: 350,
        amountMicroUsd: -5000,
        includedDeltaMicroUsd: -5000,
        prepaidDeltaMicroUsd: 0,
        createdAt: "2026-12-19T17:14:00.000Z",
      },
    ],
    ...overrides,
  };
}

const PAID_BILLING = {
  tier: "solo" as const,
  status: "active" as const,
  trialEndsAt: null,
  soloTrialEndsAt: null,
  graceUntil: null,
  creatorsThisMonth: 1,
  readOnly: false,
  hasCustomer: true,
};

const SAMPLE_THREAD: CommentThread = {
  id: "th_1",
  version: 1,
  status: "open",
  anchor: { kind: "note" },
  resolvedBy: null,
  resolvedAt: null,
  createdAt: "2026-12-19T17:00:00.000Z",
  comments: [
    {
      id: "c_1",
      author: { kind: "user", name: "Leo", me: true },
      body: "@Assistant tighten this",
      createdAt: "2026-12-19T17:00:00.000Z",
      editedAt: null,
      typed: true,
      reactions: [],
      can: { edit: false, delete: false },
    },
    {
      id: "c_2",
      author: {
        kind: "agent",
        name: "Assistant",
        hosted: true,
        model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
        me: false,
      },
      body: "You're out of AI credits for this month.",
      createdAt: "2026-12-19T17:01:00.000Z",
      editedAt: null,
      typed: false,
      reactions: [],
      can: { edit: false, delete: false },
    },
  ],
};

afterEach(() => {
  cleanup();
  resetAssistantPrefs();
  window.history.replaceState(null, "", "/");
});

describe("Hosted Built-in Agent UX (#5213)", () => {
  describe("pickDefaultAgent", () => {
    it("prefers local harness over built-in assistant when both are live", () => {
      expect(pickDefaultAgent([HOSTED_AGENT, LOCAL_AGENT])).toEqual(
        LOCAL_AGENT,
      );
    });

    it("pre-selects built-in assistant automatically when zero local harnesses are online", () => {
      expect(pickDefaultAgent([HOSTED_AGENT])).toEqual(HOSTED_AGENT);
    });
  });

  describe("Flag OFF (agents.hosted_ai = false)", () => {
    it("keeps MentionMenu identical with zero built-in assistant section or footer", () => {
      const { container } = render(
        <MentionMenu
          id="m"
          matches={[LOCAL_AGENT]}
          active={0}
          onPick={vi.fn()}
          hostedAi={false}
        />,
      );
      expect(screen.queryByText("Your built-in assistant")).toBeNull();
      expect(
        container.querySelector("[data-hosted-ai-menu-footer]"),
      ).toBeNull();
    });

    it("hides AI credits card on Plan & Billing when flag is off", async () => {
      mountHosted("/settings/plan", { billing: PAID_BILLING }, (m) => ({
        ...m,
        user: { ...m.user, role: "owner" },
        flags: { ...m.flags, [HOSTED_AI_FLAG]: false },
      }));
      await screen.findByRole("link", { name: "Plan and billing" });
      expect(document.querySelector("#plan-card")).toBeTruthy();
      expect(document.querySelector("[data-ai-credits-card]")).toBeNull();
    });

    it("never renders HostedAiStreamLine or exhausted recovery card when flag is OFF even with active ai_status frame", async () => {
      const activeStatus: AiStatusFrame = {
        agentKey: HOSTED_AI_AGENT_KEY,
        threadId: "th_1",
        phase: "editing_page",
        label: "Updating page to v2…",
        active: true,
      };
      const statuses = new Map<string, AiStatusFrame>([["th_1", activeStatus]]);
      const fakeCmt = {
        artifactId: "art_1",
        viewerId: "u_1",
        guest: false,
        outsider: false,
        capped: false,
        canComment: true,
        canMention: true,
        presence: true,
        shown: true,
        showResolved: false,
        setShowResolved: vi.fn(),
        threads: [SAMPLE_THREAD],
        ordered: [SAMPLE_THREAD],
        orphans: [],
        active: null,
        select: vi.fn(),
        revealed: { id: null, commentId: null, tick: 0 },
        revealDone: { current: 0 },
        loading: false,
        error: null,
        retry: vi.fn(),
        reactionCards: false,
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
      render(
        <CommentsProvider value={fakeCmt as never}>
          <HostedAiStatusesContext.Provider value={statuses}>
            <CommentsBody />
          </HostedAiStatusesContext.Provider>
        </CommentsProvider>,
        { wrapper },
      );
      expect(document.querySelector("[data-thread-ai-status]")).toBeNull();
      expect(document.querySelector("[data-thread-ai-exhausted]")).toBeNull();
    });
  });

  describe("MentionMenu index order & keyboard parity when flag is ON", () => {
    it("renders built-in assistant at index 0 followed by people and connected local agents in exact array order", () => {
      const onConfigure = vi.fn();
      const ordered = [HOSTED_AGENT, PERSON_ENTRY, LOCAL_AGENT];
      const { container } = render(
        <MentionMenu
          id="m"
          matches={ordered}
          active={0}
          onPick={vi.fn()}
          hostedAi
          hosted
          assistantHandle="Assistant"
          assistantCreditsRemaining={28}
          assistantCreditWeight={1}
          assistantModel="deepseek"
          onConfigureAssistant={onConfigure}
        />,
      );
      const options = screen.getAllByRole("option");
      expect(options).toHaveLength(3);
      expect(options[0].getAttribute("id")).toBe("m-0");
      expect(options[0].getAttribute("aria-selected")).toBe("true");
      expect(options[0].textContent).toContain("@Assistant");
      expect(options[1].getAttribute("id")).toBe("m-1");
      expect(options[1].textContent).toContain("@leo");
      expect(options[2].getAttribute("id")).toBe("m-2");
      expect(options[2].textContent).toContain("@Design");

      expect(screen.getByText("Hosted · DeepSeek v4.1 Flash")).toBeTruthy();
      expect(screen.getByText("AI credits: 28 left")).toBeTruthy();
      const cfgLink = screen.getByRole("link", {
        name: "Configure assistant →",
      });
      fireEvent.click(cfgLink);
      expect(onConfigure).toHaveBeenCalledTimes(1);
      assertNoVendorTerms(container);
    });

    it("renders self-hosted badge and footer when hosted=false", () => {
      const { container } = render(
        <MentionMenu
          id="m"
          matches={[HOSTED_AGENT]}
          active={0}
          onPick={vi.fn()}
          hostedAi
          hosted={false}
        />,
      );
      expect(
        screen.getByText("Self-hosted · DeepSeek v4.1 Flash"),
      ).toBeTruthy();
      expect(screen.getByText("Using your self-hosted AI")).toBeTruthy();
      assertNoVendorTerms(container);
    });
  });

  describe("HostedAiModelPicker (honest Phase 1 rate ladder + non-admin guard)", () => {
    it("keeps DeepSeek active, marks frontier models Coming soon with locked weights (1/1/4/8), and hides billing link for non-admins", () => {
      const { container, rerender } = render(
        <HostedAiModelPicker
          model="deepseek"
          onChange={vi.fn()}
          isPaidPlan
          canManageBilling={false}
          creditsRemaining={28}
        />,
        { wrapper },
      );
      fireEvent.click(screen.getByRole("button", { name: /choose model/i }));
      expect(
        (
          screen.getByRole("menuitemradio", {
            name: /DeepSeek v4\.1 Flash/i,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
      for (const [label, weight] of [
        [/Luna/i, "1 cr"],
        [/GPT Terra/i, "4 cr"],
        [/Sonnet 5\.5/i, "8 cr"],
      ] as const) {
        const opt = screen.getByRole("menuitemradio", {
          name: label,
        }) as HTMLButtonElement;
        expect(opt.disabled).toBe(true);
        expect(opt.textContent).toContain("Coming soon");
        expect(opt.textContent).toContain(weight);
      }
      expect(screen.getByText("Admin billing")).toBeTruthy();
      expect(screen.queryByRole("link", { name: "Billing →" })).toBeNull();
      assertNoVendorTerms(container);

      rerender(
        <HostedAiModelPicker
          model="deepseek"
          onChange={vi.fn()}
          isPaidPlan
          canManageBilling
          creditsRemaining={28}
        />,
      );
      expect(screen.getByRole("link", { name: "Billing →" })).toBeTruthy();
    });
  });

  describe("Empty Library onboarding & Blank doc prompt", () => {
    it("drafts via POST /api/v1/ai/draft with starter chips and honest @Assistant handle (no broken rename)", async () => {
      let sentBody: unknown = null;
      server.use(
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeAiCreditsView()),
        ),
        http.post("*/api/v1/ai/draft", async ({ request }) => {
          sentBody = await request.json();
          return HttpResponse.json(
            {
              artifact: {
                ...arts[0],
                id: "art_new1",
                title: "Q1 launch plan",
                format: "doc",
                currentVersion: 1,
                visibility: "private",
              },
              version: 1,
              url: "/a/art_new1",
              reply: "Created v1.",
              model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
              attribution: "Hosted · DeepSeek v4.1 Flash",
              steps: 1,
              stoppedReason: "completed",
              toolCalls: ["publish_artifact"],
              usage: {
                inputTokens: 100,
                cachedInputTokens: 0,
                outputTokens: 200,
              },
            },
            { status: 201 },
          );
        }),
      );

      const onDraftCreated = vi.fn();
      const { container } = render(
        <HostedAiEmptyLibraryCard onDraftCreated={onDraftCreated} />,
        { wrapper },
      );

      expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
      expect(
        screen.getByText("Start your first page with @Assistant"),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Q1 launch plan" }));
      fireEvent.click(screen.getByRole("button", { name: "Ask @Assistant" }));
      await waitFor(() => {
        expect(onDraftCreated).toHaveBeenCalledWith("art_new1");
      });
      expect(sentBody).toMatchObject({ format: "doc", visibility: "private" });
      assertNoVendorTerms(container);
    });

    it("renders inline recovery card on 402 hosted_ai_credits_exhausted", async () => {
      mountHosted(
        "/",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          user: { ...m.user, role: "owner" },
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [
          http.get("*/api/v1/billing/ai-credits", () =>
            HttpResponse.json(makeAiCreditsView({ totalRemainingCredits: 10 })),
          ),
          http.get("*/api/v1/artifacts", () =>
            HttpResponse.json({ items: [], nextCursor: null }),
          ),
          http.post("*/api/v1/ai/draft", () =>
            HttpResponse.json(
              {
                error: {
                  code: "hosted_ai_credits_exhausted",
                  message: "Out of AI credits",
                  details: {
                    remainingMicroUsd: 0,
                    includedRemainingMicroUsd: 0,
                    prepaidBalanceMicroUsd: 0,
                    reservedMicroUsd: 0,
                    includedRemainingCredits: 0,
                    prepaidCredits: 0,
                    totalRemainingCredits: 0,
                    planTier: "solo",
                    periodKey: "2026-12",
                    canTopUp: true,
                    canUpgrade: true,
                    byoHarnessHint: "Connect your local harness for free.",
                  },
                },
              },
              { status: 402 },
            ),
          ),
        ],
      );

      const input = await screen.findByLabelText(
        "Describe a doc, plan, or brief to draft",
      );
      fireEvent.change(input, { target: { value: "Draft a brief" } });
      fireEvent.click(screen.getByRole("button", { name: /Ask @Assistant/i }));
      await screen.findByText("You’re out of AI credits");
      const alert = screen.getByRole("alert");
      expect(within(alert).getByText("Buy 1,000 credits ($5)")).toBeTruthy();
      expect(
        within(alert).getByText("Connect your own harness for free →"),
      ).toBeTruthy();
      assertNoVendorTerms(alert);
    });

    it("auto-dismisses BlankDocAssistantPrompt when doc stops being blank", () => {
      const { rerender, container } = render(
        <BlankDocAssistantPrompt artifactId="art_1" visible />,
        { wrapper },
      );
      expect(
        container.querySelector("[data-blank-doc-ai-prompt]"),
      ).toBeTruthy();
      rerender(<BlankDocAssistantPrompt artifactId="art_1" visible={false} />);
      expect(container.querySelector("[data-blank-doc-ai-prompt]")).toBeNull();
    });
  });

  describe("HostedAiCreditsExhaustedCard", () => {
    it("renders calm self-hosted limit recovery when hosted=false", () => {
      const onRetry = vi.fn();
      const { container } = render(
        <HostedAiCreditsExhaustedCard hosted={false} onRetry={onRetry} />,
        { wrapper },
      );
      expect(screen.getByText("Self-hosted AI limit reached")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(onRetry).toHaveBeenCalledTimes(1);
      assertNoVendorTerms(container);
    });

    it("shows ask-an-admin copy instead of billing links when canTopUp=false", () => {
      const { container } = render(
        <HostedAiCreditsExhaustedCard
          hosted
          canTopUp={false}
          canUpgrade={false}
        />,
        { wrapper },
      );
      expect(
        screen.getByText("Ask a workspace admin to add credits or upgrade."),
      ).toBeTruthy();
      expect(screen.queryByRole("link", { name: /Upgrade/i })).toBeNull();
      assertNoVendorTerms(container);
    });

    it("detects credits exhausted comment bodies reliably", () => {
      expect(
        isCreditsExhaustedMessage("You're out of AI credits for this month."),
      ).toBe(true);
      expect(isCreditsExhaustedMessage("Updated v2 cleanly.")).toBe(false);
    });
  });

  describe("Settings -> Agents / Assistant route & card (hosted & self-hosted)", () => {
    it("mounts HostedAssistantSettingsCard at /settings/agents even when agents.consolidated_view is ON, with honest Phase 1 states and zero oauth-clients misuse", async () => {
      let oauthCalled = false;
      mountHosted(
        "/settings/agents",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          user: { ...m.user, role: "owner" },
          flags: {
            ...m.flags,
            [HOSTED_AI_FLAG]: true,
            "agents.consolidated_view": true,
          },
        }),
        [
          http.get("*/api/v1/billing/ai-credits", () =>
            HttpResponse.json(makeAiCreditsView({ planTier: "team" })),
          ),
          http.get("*/api/v1/oauth-clients", () => {
            oauthCalled = true;
            return HttpResponse.json([]);
          }),
        ],
      );

      await screen.findByText("Your built-in assistant");
      const card = document.querySelector(
        "[data-hosted-ai-settings]",
      ) as HTMLElement;
      expect(card).toBeTruthy();
      expect(screen.getByText("Custom handles coming soon")).toBeTruthy();
      expect(
        (screen.getByLabelText("Handle") as HTMLInputElement).readOnly,
      ).toBe(true);
      expect(screen.getAllByText("1 credit / reply")).toHaveLength(2);
      expect(screen.getByText("4 credits / reply")).toBeTruthy();
      expect(screen.getByText("8 credits / reply")).toBeTruthy();
      expect(
        (screen.getByLabelText("Instructions (optional)") as HTMLInputElement)
          .disabled,
      ).toBe(true);
      expect(oauthCalled).toBe(false);
      expect(
        within(
          document.querySelector("[data-hosted-ai-connectors]") as HTMLElement,
        ).getByText("Coming soon"),
      ).toBeTruthy();
      assertNoVendorTerms(document.body);
    });

    it("mounts HostedAssistantSettingsCard at /settings/agents for self-hosted users without bus access", async () => {
      mountHosted(
        "/settings/agents",
        { selfHosted: true },
        (m) => ({
          ...m,
          user: { ...m.user, role: "member" },
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [],
      );
      await screen.findByText("Self-hosted AI active");
      expect(document.querySelector("[data-hosted-ai-settings]")).toBeTruthy();
      assertNoVendorTerms(document.body);
    });
  });

  describe("Settings -> Plan & Billing -> AI credits", () => {
    it("displays integer credit meters, plan tiles, top-up checkout, usage ledger, optimistic auto-reload rollback, and Stripe return sync", async () => {
      let patchResolve: ((res: Response) => void) | null = null;
      let syncCalls = 0;
      mountHosted(
        "/settings/plan?ai_topup=success",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          user: { ...m.user, role: "owner" },
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [
          http.get("*/api/v1/billing/ai-credits", () =>
            HttpResponse.json(makeAiCreditsView()),
          ),
          http.post("*/api/v1/billing/ai-credits/sync", () => {
            syncCalls += 1;
            return HttpResponse.json({
              synced: true,
              appliedCount: 1,
              duplicateCount: 0,
              creditedMicroUsd: 5 * MICRO_USD_PER_USD,
              prepaidBalanceMicroUsd: 10 * MICRO_USD_PER_USD,
            });
          }),
          http.post("*/api/v1/billing/ai-credits/checkout", () =>
            HttpResponse.json({
              url: "https://checkout.stripe.com/c/pay/cs_test_5",
              packUsd: 5,
              creditMicroUsd: 5 * MICRO_USD_PER_USD,
              packCredits: 1000,
            }),
          ),
          http.patch("*/api/v1/billing/ai-credits/auto-reload", () => {
            return new Promise<Response>((resolve) => {
              patchResolve = resolve;
            });
          }),
        ],
      );

      await screen.findByText("28 / 40 credits");
      await waitFor(() => {
        expect(syncCalls).toBe(1);
      });
      const card = document.querySelector(
        "[data-ai-credits-card='hosted']",
      ) as HTMLElement;
      expect(card).toBeTruthy();
      expect(within(card).getByText("1,000 credits")).toBeTruthy();
      expect(within(card).getByText("400 credits / mo")).toBeTruthy();
      expect(within(card).getByText("1,000 credits / mo")).toBeTruthy();

      const table = within(card).getByRole("table");
      expect(within(table).getByText("-1")).toBeTruthy();
      assertNoVendorTerms(card);

      // Optimistic auto-reload switch flips ON immediately, then rolls back on server refusal!
      const sw = within(card).getByRole("switch", {
        name: "Enable auto-reload",
      });
      expect(sw.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(sw);
      await waitFor(() => {
        expect(sw.getAttribute("aria-checked")).toBe("true");
      });
      if (patchResolve) {
        (patchResolve as (res: Response) => void)(
          HttpResponse.json(
            {
              error: {
                code: "internal",
                message: "Billing service unavailable",
              },
            },
            { status: 500 },
          ),
        );
      }
      await waitFor(() => {
        expect(sw.getAttribute("aria-checked")).toBe("false");
      });

      // Top-up checkout redirects without spoofing prepaid balance.
      fireEvent.click(
        within(card).getByRole("button", { name: "Buy 1,000 credits ($5)" }),
      );
      await waitFor(() => {
        expect(lastRedirect).toHaveBeenCalledWith(
          "https://checkout.stripe.com/c/pay/cs_test_5",
        );
      });
      expect(within(card).getByText("1,000 credits")).toBeTruthy();
    });

    it("never flashes self-hosted copy while /api/v1/me is loading", () => {
      // Mount inside a real router shell via mountHosted so useRouterState has context while /api/v1/me is pending.
      mountHosted(
        "/settings/plan",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          user: { ...m.user, role: "owner" },
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [http.get("*/api/v1/me", () => new Promise(() => {}))],
      );
      expect(document.body.textContent ?? "").not.toContain(
        "Self-hosted AI active",
      );
      void AiCreditsCard;
    });
  });
});

import {
  AI_MODEL_CREDIT_WEIGHTS,
  type AiCreditsView,
  type ArtifactAgent,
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
import { HostedAssistantSettingsCard } from "../src/ai/HostedAssistantSettingsCard";
import { resetAssistantPrefs, writeAssistantPrefs } from "../src/api/ai";
import { MentionMenu } from "../src/viewer/comments/asks";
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

afterEach(() => {
  cleanup();
  resetAssistantPrefs();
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
  });

  describe("MentionMenu when flag is ON", () => {
    it("renders built-in assistant group, hosted badge, credits footer, and zero vendor terms", () => {
      const { container } = render(
        <MentionMenu
          id="m"
          matches={[HOSTED_AGENT, LOCAL_AGENT]}
          active={0}
          onPick={vi.fn()}
          hostedAi
          hosted
          assistantHandle="Scout"
          assistantCreditsRemaining={28}
          assistantCreditWeight={1}
          assistantModel="deepseek"
        />,
      );
      const group = screen.getByRole("group", {
        name: "Your built-in assistant",
      });
      expect(group).toBeTruthy();
      expect(screen.getByText("@Scout")).toBeTruthy();
      expect(screen.getByText("Hosted · DeepSeek v4.1 Flash")).toBeTruthy();
      expect(screen.getByText("AI credits: 28 left")).toBeTruthy();
      expect(screen.getByText("Configure assistant →")).toBeTruthy();
      expect(
        screen.getByRole("group", { name: "Connected local agents" }),
      ).toBeTruthy();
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

  describe("HostedAiModelPicker & exact integer credit weights", () => {
    it("displays locked weights (1 / 1 / 4 / 8) and gates paid models on Free tier", () => {
      const onChange = vi.fn();
      const { container, rerender } = render(
        <HostedAiModelPicker
          model="deepseek"
          onChange={onChange}
          isPaidPlan={false}
          creditsRemaining={10}
        />,
        { wrapper },
      );
      fireEvent.click(screen.getByRole("button", { name: /choose model/i }));
      const items = screen.getAllByRole("menuitemradio");
      expect(items).toHaveLength(4);
      expect(
        screen.getByRole("menuitemradio", { name: /DeepSeek v4\.1 Flash/i })
          .textContent,
      ).toContain("1 cr");
      expect(
        screen.getByRole("menuitemradio", { name: /Luna/i }).textContent,
      ).toContain("1 cr");
      expect(
        screen.getByRole("menuitemradio", { name: /GPT Terra/i }).textContent,
      ).toContain("4 cr");
      expect(
        screen.getByRole("menuitemradio", { name: /Sonnet 5\.5/i }).textContent,
      ).toContain("8 cr");
      expect(
        (
          screen.getByRole("menuitemradio", {
            name: /Sonnet 5\.5/i,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      assertNoVendorTerms(container);

      rerender(
        <HostedAiModelPicker
          model="deepseek"
          onChange={onChange}
          isPaidPlan
          creditsRemaining={28}
        />,
      );
      const sonnet = screen.getByRole("menuitemradio", {
        name: /Sonnet 5\.5/i,
      }) as HTMLButtonElement;
      expect(sonnet.disabled).toBe(false);
      fireEvent.click(sonnet);
      expect(onChange).toHaveBeenCalledWith("sonnet");
    });
  });

  describe("Empty Library onboarding & Blank doc prompt", () => {
    it("supports inline rename, starter chips, drafting via POST /api/v1/ai/draft", async () => {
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

      // Inline rename updates live.
      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      const nameInput = screen.getByLabelText("Your assistant name");
      fireEvent.change(nameInput, { target: { value: "Nova" } });
      fireEvent.click(screen.getByRole("button", { name: "Save name" }));
      expect(screen.getByText("Start your first page with @Nova")).toBeTruthy();

      // Starter chip + submit.
      fireEvent.click(screen.getByRole("button", { name: "Q1 launch plan" }));
      fireEvent.click(screen.getByRole("button", { name: "Ask @Nova" }));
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
  });

  describe("Settings -> Agents / Assistant card", () => {
    it("lets user rename handle, pick models with exact weights, and toggle connectors", async () => {
      writeAssistantPrefs({ name: "Assistant", model: "deepseek" });
      server.use(
        http.get("/api/v1/billing/ai-credits", () =>
          HttpResponse.json(makeAiCreditsView({ planTier: "team" })),
        ),
        http.get("*/api/v1/oauth-clients", () =>
          HttpResponse.json([
            {
              grantId: "g_lin",
              clientName: "Linear",
              resource: "https://app.example/mcp",
              createdAt: "2026-12-01T00:00:00.000Z",
            },
          ]),
        ),
      );
      const { container } = render(<HostedAssistantSettingsCard />, {
        wrapper,
      });
      const handleInput = screen.getByLabelText("Handle");
      fireEvent.change(handleInput, { target: { value: "Muse" } });
      expect(screen.getByText("@Muse")).toBeTruthy();
      expect(screen.getByText("Connectors")).toBeTruthy();
      const chip = await screen.findByRole("button", { name: /Linear/i });
      expect(chip.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(chip);
      expect(chip.getAttribute("aria-pressed")).toBe("true");
      assertNoVendorTerms(container);
    });
  });

  describe("Settings -> Plan & Billing -> AI credits", () => {
    it("displays integer credit meters, plan tiles, top-up checkout, usage ledger, and optimistic auto-reload with rollback on error", async () => {
      let patchResolve: ((res: Response) => void) | null = null;
      mountHosted(
        "/settings/plan",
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
      const card = document.querySelector(
        "[data-ai-credits-card='hosted']",
      ) as HTMLElement;
      expect(card).toBeTruthy();
      expect(within(card).getByText("1,000 credits")).toBeTruthy();
      expect(within(card).getByText("400 credits / mo")).toBeTruthy();
      expect(within(card).getByText("1,000 credits / mo")).toBeTruthy();

      // Usage ledger row shows integer credits.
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

    it("renders calm unmetered card when self-hosted", () => {
      const { container } = render(<AiCreditsCard />, { wrapper });
      expect(screen.getByText("Built-in AI (Self-hosted)")).toBeTruthy();
      expect(screen.getByText("Self-hosted AI active")).toBeTruthy();
      assertNoVendorTerms(container);
    });
  });
});

import {
  AI_MODEL_CREDIT_WEIGHTS,
  type AiCreditsView,
  type ArtifactAgent,
  AssistantCreditDenialSchema,
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_FLAG,
  type Me,
  MICRO_USD_PER_USD,
  newId,
} from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommentDenials,
  useCommentDenials,
} from "../src/ai/CommentCreditNotice";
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
  aiQk,
  isCreditsExhaustedMessage,
} from "../src/api/ai";
import { qk } from "../src/api/queries";
import { MentionMenu } from "../src/viewer/comments/asks";
import {
  CommentsBody,
  HostedAiStatusesContext,
} from "../src/viewer/comments/CommentsBody";
import { CommentsProvider } from "../src/viewer/comments/useComments";
import {
  AskAgentComposer,
  pickDefaultAgent,
} from "../src/viewer/doc/DocBottomBar";
import * as sockets from "../src/viewer/liveEvents";
import { useLiveVersions } from "../src/viewer/useLiveVersions";
import {
  arts,
  installHarness,
  lastClient,
  lastRedirect,
  mountHosted,
  server,
  wrapper,
} from "./harness";

installHarness();

const VENDOR_TERMS_RE = /\b(Cloudflare|Workers AI|D1|R2|KV)\b/i;
const EXACT_SERVER_EXHAUSTED_MSG =
  "Hosted AI credits are exhausted. Add prepaid credits, upgrade your plan, or connect your own local harness for free.";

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
  linked: true,
  animal: { id: "fox", color: 0 },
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
    monthlyAllowanceMicroUsd: 1_000_000,
    includedUsedMicroUsd: 60_000,
    includedRemainingMicroUsd: 940_000,
    prepaidBalanceMicroUsd: 7_500_000,
    reservedMicroUsd: 0,
    availableMicroUsd: 7_500_000 + 940_000,
    includedCredits: 200,
    includedRemainingCredits: 188,
    prepaidCredits: 1500,
    totalRemainingCredits: 1688,
    modelCreditWeights: { ...AI_MODEL_CREDIT_WEIGHTS },
    autoReload: {
      enabled: false,
      thresholdMicroUsd: 1 * MICRO_USD_PER_USD,
      packUsd: 10,
      monthlyCapMicroUsd: 24 * MICRO_USD_PER_USD,
      monthlySpentMicroUsd: 0,
      monthlyPeriodKey: "2026-12",
    },
    packs: [
      {
        packUsd: 10,
        amountCents: 1000,
        creditMicroUsd: 7_500_000,
        packCredits: 1500,
        label: "1,500 Hosted AI Credits ($10)",
      },
      {
        packUsd: 24,
        amountCents: 2400,
        creditMicroUsd: 20_000_000,
        packCredits: 4000,
        label: "4,000 Hosted AI Credits ($24)",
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

function makeExhaustedThread(body = EXACT_SERVER_EXHAUSTED_MSG): CommentThread {
  return {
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
        body,
        createdAt: "2026-12-19T17:01:00.000Z",
        editedAt: null,
        typed: false,
        reactions: [],
        can: { edit: false, delete: false },
      },
    ],
  };
}

function makeFakeCommentsApi(
  threads: CommentThread[] = [makeExhaustedThread()],
  overrides: Record<string, unknown> = {},
) {
  return {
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
    threads,
    ordered: threads,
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
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe("Hosted Built-in Agent UX (#5213)", () => {
  describe("pickDefaultAgent", () => {
    it("prefers Assistant even when a local agent comes first", () => {
      expect(pickDefaultAgent([LOCAL_AGENT, HOSTED_AGENT])).toEqual(
        HOSTED_AGENT,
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

    it("never renders HostedAiStreamLine or exhausted recovery card when flag is OFF even with active ai_status frame", () => {
      const activeStatus: AiStatusFrame = {
        agentKey: HOSTED_AI_AGENT_KEY,
        threadId: "th_1",
        phase: "editing_page",
        label: "Updating page to v2…",
        active: true,
      };
      const statuses = new Map<string, AiStatusFrame>([["th_1", activeStatus]]);
      render(
        <CommentsProvider value={makeFakeCommentsApi() as never}>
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

  describe("CommentsBody & MentionMenu integration (flag ON + viewer_presence ON)", () => {
    it.each(["active", "muted", "removed", "resolved"])(
      "respects %s Assistant participation and removes persistently when unticked (#5360, #5415)",
      async (state) => {
        const sent = vi.fn();
        const deleted = vi.fn();
        const restored = vi.fn();
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => {
          finish = resolve;
        });
        mountHosted(
          "/",
          { billing: PAID_BILLING },
          (m) => ({
            ...m,
            flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
          }),
          [
            http.post(
              "*/api/v1/artifacts/art_1/comments/th_1/replies",
              async ({ request }) => {
                sent(await request.json());
                await pending;
                return HttpResponse.json(makeExhaustedThread().comments[0], {
                  status: 201,
                });
              },
            ),
            http.delete(
              `*/api/v1/artifacts/art_1/comments/th_1/agents/${encodeURIComponent(HOSTED_AI_AGENT_KEY)}`,
              () => {
                deleted();
                return new HttpResponse(null, { status: 204 });
              },
            ),
            http.put(
              `*/api/v1/artifacts/art_1/comments/th_1/agents/${encodeURIComponent(HOSTED_AI_AGENT_KEY)}`,
              () => {
                restored();
                return new HttpResponse(null, { status: 204 });
              },
            ),
            http.get("*/api/v1/artifacts/art_1/agents", () =>
              HttpResponse.json([HOSTED_AGENT, LOCAL_AGENT]),
            ),
            http.post("*/api/v1/artifacts/art_1/mention-candidates", () =>
              HttpResponse.json({ people: [] }),
            ),
          ],
        );
        await screen.findByRole("heading", { name: "Library" });
        const thread = makeExhaustedThread("Review complete");
        if (state === "resolved") thread.status = "resolved";
        thread.agents = [
          {
            key: HOSTED_AI_AGENT_KEY,
            name: "Assistant",
            hosted: true,
            ...(state === "muted" ? { muted: true } : {}),
            ...(state === "removed" ? { removed: true } : {}),
            canRemove: true,
          },
          { key: LOCAL_AGENT.key, name: LOCAL_AGENT.name, canRemove: true },
        ];
        render(
          <CommentsProvider
            value={
              makeFakeCommentsApi([thread], {
                active: thread.id,
                showResolved: state === "resolved",
              }) as never
            }
          >
            <CommentsBody />
          </CommentsProvider>,
          { wrapper },
        );
        const box = screen.getByRole("textbox", { name: "Reply" });
        fireEvent.focus(box);
        const openMenu = async () => {
          const trigger = box
            .closest("[data-oa-composer]")
            ?.querySelector("[data-notify-trigger]");
          if (!trigger) throw new Error("Missing reply notification trigger");
          fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
          return within(await screen.findByRole("menu"));
        };
        fireEvent.change(box, { target: { value: "@Assistant follow up" } });
        await waitFor(() =>
          expect(
            box
              .closest("[data-oa-composer]")
              ?.querySelector("[data-notify-trigger] [data-hosted-ai-mark]"),
          ).toBeTruthy(),
        );
        const menu = await openMenu();
        const item = menu.getByRole("menuitemcheckbox", {
          name: /Assistant.*mentioned/,
        });
        expect(item.querySelector("[data-hosted-ai-mark]")).toBeTruthy();
        // Unticking a fresh explicit @Assistant mention stays ephemeral (never DELETEs the follower).
        fireEvent.click(item);
        expect(item.getAttribute("aria-checked")).toBe("false");
        expect(deleted).not.toHaveBeenCalled();
        fireEvent.click(item);
        expect(item.getAttribute("aria-checked")).toBe("true");
        fireEvent.keyDown(item, { key: "Escape" });
        fireEvent.change(box, { target: { value: "Thanks" } });
        const plain = await openMenu();
        expect(plain.getByText("Design")).toBeTruthy();
        if (state !== "active") {
          expect(plain.queryByText("Assistant")).toBeNull();
          return;
        }
        const follower = plain.getByRole("menuitemcheckbox", {
          name: /Assistant.*gets replies/,
        });
        expect(follower.querySelector("[data-hosted-ai-mark]")).toBeTruthy();
        expect(follower.getAttribute("aria-checked")).toBe("true");
        // Unticking @Assistant as a thread follower removes it persistently (#5415).
        fireEvent.click(follower);
        expect(follower.getAttribute("aria-checked")).toBe("false");
        await waitFor(() => expect(deleted).toHaveBeenCalledTimes(1));
        expect(restored).not.toHaveBeenCalled();
        fireEvent.keyDown(follower, { key: "Escape" });
        fireEvent.click(screen.getByRole("button", { name: "Reply" }));
        await waitFor(() =>
          expect(sent).toHaveBeenCalledWith({
            body: "Thanks",
            notify: [{ key: LOCAL_AGENT.key }],
          }),
        );
        // After removal + submit, @Assistant does NOT bounce back on the next draft.
        fireEvent.change(box, { target: { value: "Second reply" } });
        const next = (await openMenu()).getByRole("menuitemcheckbox", {
          name: /Assistant.*gets replies/,
        });
        expect(next.getAttribute("aria-checked")).toBe("false");
        // Re-ticking restores it persistently.
        fireEvent.click(next);
        await waitFor(() => expect(restored).toHaveBeenCalledTimes(1));
        finish();
        await waitFor(() => expect(lastClient.isMutating()).toBe(0));
        expect(
          screen
            .getByRole("menuitemcheckbox", { name: /Assistant.*gets replies/ })
            .getAttribute("aria-checked"),
        ).toBe("true");
      },
    );

    it("keeps unticking @Assistant per-reply when canRemove is false (multi-user non-owner, #5415)", async () => {
      const sent = vi.fn();
      const deleted = vi.fn();
      mountHosted(
        "/",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [
          http.post(
            "*/api/v1/artifacts/art_1/comments/th_1/replies",
            async ({ request }) => {
              sent(await request.json());
              return HttpResponse.json(makeExhaustedThread().comments[0], {
                status: 201,
              });
            },
          ),
          http.delete(
            `*/api/v1/artifacts/art_1/comments/th_1/agents/${encodeURIComponent(HOSTED_AI_AGENT_KEY)}`,
            () => {
              deleted();
              return new HttpResponse(null, { status: 403 });
            },
          ),
          http.get("*/api/v1/artifacts/art_1/agents", () =>
            HttpResponse.json([HOSTED_AGENT, LOCAL_AGENT]),
          ),
          http.post("*/api/v1/artifacts/art_1/mention-candidates", () =>
            HttpResponse.json({ people: [] }),
          ),
        ],
      );
      await screen.findByRole("heading", { name: "Library" });
      const thread = makeExhaustedThread("Shared thread");
      thread.agents = [
        {
          key: HOSTED_AI_AGENT_KEY,
          name: "Assistant",
          hosted: true,
          canRemove: false,
        },
        { key: LOCAL_AGENT.key, name: LOCAL_AGENT.name, canRemove: true },
      ];
      render(
        <CommentsProvider
          value={
            makeFakeCommentsApi([thread], {
              active: thread.id,
            }) as never
          }
        >
          <CommentsBody />
        </CommentsProvider>,
        { wrapper },
      );
      const box = screen.getByRole("textbox", { name: "Reply" });
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: "Just checking in" } });
      const trigger = box
        .closest("[data-oa-composer]")
        ?.querySelector("[data-notify-trigger]");
      if (!trigger) throw new Error("Missing reply notification trigger");
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
      const menu = within(await screen.findByRole("menu"));
      const follower = menu.getByRole("menuitemcheckbox", {
        name: /Assistant.*gets replies/,
      });
      fireEvent.click(follower);
      expect(follower.getAttribute("aria-checked")).toBe("false");
      expect(deleted).not.toHaveBeenCalled();
      fireEvent.keyDown(follower, { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: "Reply" }));
      await waitFor(() =>
        expect(sent).toHaveBeenCalledWith({
          body: "Just checking in",
          notify: [{ key: LOCAL_AGENT.key }],
        }),
      );
      expect(deleted).not.toHaveBeenCalled();
    });

    it("clears stale mentionExcluded when re-checking follower after deleting @Assistant without issuing DELETE (#5415)", async () => {
      const deleted = vi.fn();
      const restored = vi.fn();
      mountHosted(
        "/",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [
          http.delete(
            `*/api/v1/artifacts/art_1/comments/th_1/agents/${encodeURIComponent(HOSTED_AI_AGENT_KEY)}`,
            () => {
              deleted();
              return new HttpResponse(null, { status: 204 });
            },
          ),
          http.put(
            `*/api/v1/artifacts/art_1/comments/th_1/agents/${encodeURIComponent(HOSTED_AI_AGENT_KEY)}`,
            () => {
              restored();
              return new HttpResponse(null, { status: 204 });
            },
          ),
          http.get("*/api/v1/artifacts/art_1/agents", () =>
            HttpResponse.json([HOSTED_AGENT, LOCAL_AGENT]),
          ),
          http.post("*/api/v1/artifacts/art_1/mention-candidates", () =>
            HttpResponse.json({ people: [] }),
          ),
        ],
      );
      await screen.findByRole("heading", { name: "Library" });
      const thread = makeExhaustedThread("Stale exclusion");
      thread.agents = [
        {
          key: HOSTED_AI_AGENT_KEY,
          name: "Assistant",
          hosted: true,
          canRemove: true,
        },
        { key: LOCAL_AGENT.key, name: LOCAL_AGENT.name, canRemove: true },
      ];
      render(
        <CommentsProvider
          value={
            makeFakeCommentsApi([thread], {
              active: thread.id,
            }) as never
          }
        >
          <CommentsBody />
        </CommentsProvider>,
        { wrapper },
      );
      const box = screen.getByRole("textbox", { name: "Reply" });
      fireEvent.focus(box);
      const openMenu = async () => {
        const trigger = box
          .closest("[data-oa-composer]")
          ?.querySelector("[data-notify-trigger]");
        if (!trigger) throw new Error("Missing reply notification trigger");
        fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
        return within(await screen.findByRole("menu"));
      };
      // Type @Assistant, untick ephemerally (mentionExcluded), then remove @Assistant from text.
      fireEvent.change(box, { target: { value: "@Assistant check" } });
      await waitFor(() =>
        expect(
          box
            .closest("[data-oa-composer]")
            ?.querySelector("[data-notify-trigger] [data-hosted-ai-mark]"),
        ).toBeTruthy(),
      );
      const mentionedMenu = await openMenu();
      const mentionedItem = mentionedMenu.getByRole("menuitemcheckbox", {
        name: /Assistant.*mentioned/,
      });
      fireEvent.click(mentionedItem);
      expect(mentionedItem.getAttribute("aria-checked")).toBe("false");
      fireEvent.keyDown(mentionedItem, { key: "Escape" });
      expect(deleted).not.toHaveBeenCalled();

      // Deleting @Assistant from text exposes the follower row, still unchecked from mentionExcluded.
      fireEvent.change(box, { target: { value: "Plain follow up" } });
      const followerMenu = await openMenu();
      const followerItem = followerMenu.getByRole("menuitemcheckbox", {
        name: /Assistant.*gets replies/,
      });
      expect(followerItem.getAttribute("aria-checked")).toBe("false");
      // Re-checking must clear mentionExcluded without issuing DELETE or PUT.
      fireEvent.click(followerItem);
      expect(followerItem.getAttribute("aria-checked")).toBe("true");
      expect(deleted).not.toHaveBeenCalled();
      expect(restored).not.toHaveBeenCalled();
    });

    it.each(["typed", "picked"] as const)(
      "keeps explicit @Assistant mention (%s) active after unticking follower before submitting (#5415)",
      async (how) => {
        const sent = vi.fn();
        const deleted = vi.fn();
        const restored = vi.fn();
        mountHosted(
          "/",
          { billing: PAID_BILLING },
          (m) => ({
            ...m,
            flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
          }),
          [
            http.post(
              "*/api/v1/artifacts/art_1/comments/th_1/replies",
              async ({ request }) => {
                sent(await request.json());
                return HttpResponse.json(makeExhaustedThread().comments[0], {
                  status: 201,
                });
              },
            ),
            http.delete(
              `*/api/v1/artifacts/art_1/comments/th_1/agents/${encodeURIComponent(HOSTED_AI_AGENT_KEY)}`,
              () => {
                deleted();
                return new HttpResponse(null, { status: 204 });
              },
            ),
            http.put(
              `*/api/v1/artifacts/art_1/comments/th_1/agents/${encodeURIComponent(HOSTED_AI_AGENT_KEY)}`,
              () => {
                restored();
                return new HttpResponse(null, { status: 204 });
              },
            ),
            http.get("*/api/v1/artifacts/art_1/agents", () =>
              HttpResponse.json([HOSTED_AGENT, LOCAL_AGENT]),
            ),
            http.post("*/api/v1/artifacts/art_1/mention-candidates", () =>
              HttpResponse.json({ people: [] }),
            ),
          ],
        );
        await screen.findByRole("heading", { name: "Library" });
        const thread = makeExhaustedThread("Explicit override");
        thread.agents = [
          {
            key: HOSTED_AI_AGENT_KEY,
            name: "Assistant",
            hosted: true,
            canRemove: true,
          },
          { key: LOCAL_AGENT.key, name: LOCAL_AGENT.name, canRemove: true },
        ];
        render(
          <CommentsProvider
            value={
              makeFakeCommentsApi([thread], {
                active: thread.id,
              }) as never
            }
          >
            <CommentsBody />
          </CommentsProvider>,
          { wrapper },
        );
        const box = screen.getByRole("textbox", { name: "Reply" });
        fireEvent.focus(box);
        const openMenu = async () => {
          const trigger = box
            .closest("[data-oa-composer]")
            ?.querySelector("[data-notify-trigger]");
          if (!trigger) throw new Error("Missing reply notification trigger");
          fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
          return within(await screen.findByRole("menu"));
        };
        // First untick the follower (persistent DELETE -> notifyBase.excluded has HOSTED_AI_AGENT_KEY).
        fireEvent.change(box, { target: { value: "Draft" } });
        const plain = await openMenu();
        const follower = plain.getByRole("menuitemcheckbox", {
          name: /Assistant.*gets replies/,
        });
        fireEvent.click(follower);
        expect(follower.getAttribute("aria-checked")).toBe("false");
        await waitFor(() => expect(deleted).toHaveBeenCalledTimes(1));
        fireEvent.keyDown(follower, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

        // Now explicitly add @Assistant via typing or picker before submitting.
        if (how === "typed") {
          fireEvent.change(box, { target: { value: "@Assistant come back" } });
          await waitFor(() =>
            expect(
              box
                .closest("[data-oa-composer]")
                ?.querySelector("[data-notify-trigger] [data-hosted-ai-mark]"),
            ).toBeTruthy(),
          );
        } else {
          fireEvent.change(box, {
            target: { value: "@", selectionStart: 1, selectionEnd: 1 },
          });
          const opt = await screen.findByRole("option", { name: /Assistant/ });
          fireEvent.mouseDown(opt);
          await waitFor(() =>
            expect((box as HTMLTextAreaElement).value).toContain("@Assistant"),
          );
        }
        const mentionedMenu = await openMenu();
        const mentioned = mentionedMenu.getByRole("menuitemcheckbox", {
          name: /Assistant.*mentioned/,
        });
        expect(mentioned.getAttribute("aria-checked")).toBe("true");
        // Toggling a fresh @Assistant · mentioned row is strictly ephemeral (never fires PUT/DELETE).
        fireEvent.click(mentioned);
        expect(mentioned.getAttribute("aria-checked")).toBe("false");
        fireEvent.click(mentioned);
        expect(mentioned.getAttribute("aria-checked")).toBe("true");
        expect(deleted).toHaveBeenCalledTimes(1);
        expect(restored).not.toHaveBeenCalled();
        fireEvent.keyDown(mentioned, { key: "Escape" });

        fireEvent.click(screen.getByRole("button", { name: "Reply" }));
        await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
        expect(sent.mock.calls[0]?.[0]).toMatchObject({
          mentions: [{ key: HOSTED_AI_AGENT_KEY }],
          notify: expect.arrayContaining([
            { key: HOSTED_AI_AGENT_KEY },
            { key: LOCAL_AGENT.key },
          ]),
        });
      },
    );

    it("persists notifyPageAgent: false after typing, unticking, and deleting @Assistant in a new-thread composer (#5424)", async () => {
      const sent = vi.fn();
      const hostedPageAgent = {
        key: HOSTED_AI_AGENT_KEY,
        name: "Assistant",
        for: "Leo",
        me: true,
        hosted: true as const,
        linked: true,
      };
      server.use(
        http.get("*/api/v1/artifacts/art_1", () =>
          HttpResponse.json({
            id: "art_1",
            title: "Doc",
            pageAgent: hostedPageAgent,
          }),
        ),
        http.get("*/api/v1/artifacts/art_1/agents", () =>
          HttpResponse.json([HOSTED_AGENT]),
        ),
        http.post("*/api/v1/artifacts/art_1/comments", async ({ request }) => {
          const body = await request.json();
          sent(body);
          return HttpResponse.json(
            {
              id: "th_new",
              anchor: { kind: "note" },
              resolved: false,
              comments: [],
            },
            { status: 201 },
          );
        }),
      );
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      qc.setQueryData(qk.me, {
        user: {
          id: "u_leo",
          email: "leo@example.com",
          name: "Leo Urbina",
          role: "owner",
        },
        displayName: "Leo Urbina",
        handle: "leo",
        suggestedName: null,
        needsDisplayName: false,
        commentEmail: true,
        nameHiddenAs: null,
        flags: { [HOSTED_AI_FLAG]: true },
        inbox: { needsYou: 0, unreadUpdates: 0, openDecisions: 0 },
        auth: {
          method: "access",
          readOnly: false,
          cap: null,
          expiresAt: null,
        },
        instance: { hosted: true },
        canConnect: true,
        busOn: false,
      });
      qc.setQueryData(qk.artifact("art_1"), {
        id: "art_1",
        title: "Doc",
        pageAgent: hostedPageAgent,
      });
      const fakeApi = makeFakeCommentsApi([], {
        onCreate: (b: unknown) => {
          sent(b);
          return Promise.resolve({
            id: "th_new",
            anchor: { kind: "note" },
            resolved: false,
            comments: [],
          });
        },
      });
      render(
        <QueryClientProvider client={qc}>
          <CommentsProvider value={fakeApi as never}>
            <CommentsBody />
          </CommentsProvider>
        </QueryClientProvider>,
      );

      const box = screen.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: "@Assistant check this" } });
      await waitFor(() =>
        expect(
          box
            .closest("[data-oa-composer]")
            ?.querySelector("[data-notify-trigger] [data-hosted-ai-mark]"),
        ).toBeTruthy(),
      );

      // Untick @Assistant while mentioned, then delete @Assistant from the text.
      const trigger = box
        .closest("[data-oa-composer]")
        ?.querySelector("[data-notify-trigger]");
      if (!trigger) throw new Error("Missing notify trigger");
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
      const menu = within(await screen.findByRole("menu"));
      const item = menu.getByRole("menuitemcheckbox", {
        name: /Assistant.*mentioned/,
      });
      expect(item.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(item);
      expect(item.getAttribute("aria-checked")).toBe("false");
      fireEvent.keyDown(item, { key: "Escape" });

      fireEvent.change(box, { target: { value: "Just a human note" } });
      fireEvent.click(screen.getByRole("button", { name: "Comment" }));
      await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
      const payload = sent.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(payload.notifyPageAgent).toBe(false);
      expect(payload.mentions).toBeUndefined();
      expect(payload.pageAgent).toBeUndefined();
    });

    it("keeps @Assistant visible at index 0 with presence ON, selects matching option on ArrowDown/ArrowUp/Enter, and renders exhausted recovery on exact server message", async () => {
      mountHosted(
        "/",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          user: { ...m.user, role: "owner" },
          flags: {
            ...m.flags,
            [HOSTED_AI_FLAG]: true,
            "artifacts.viewer_presence": true,
          },
        }),
        [
          http.get("*/api/v1/artifacts/art_1/agents", () =>
            HttpResponse.json([HOSTED_AGENT, LOCAL_AGENT]),
          ),
          http.post("*/api/v1/artifacts/art_1/mention-candidates", () =>
            HttpResponse.json({
              people: [
                {
                  id: "u_leo",
                  name: "Leo",
                  handle: "leo",
                  email: "leo@x.com",
                  canRead: true,
                },
              ],
            }),
          ),
          http.get("*/api/v1/billing/ai-credits", () =>
            HttpResponse.json(makeAiCreditsView()),
          ),
          http.get("*/api/v1/bus/agents", () =>
            HttpResponse.json({ agents: [] }),
          ),
        ],
      );

      await screen.findByRole("heading", { name: "Library" });
      render(
        <CommentsProvider
          value={
            makeFakeCommentsApi([makeExhaustedThread()], {
              presence: true,
            }) as never
          }
        >
          <CommentsBody />
        </CommentsProvider>,
        { wrapper },
      );

      // (d) ThreadCard renders compact exhausted recovery on the exact server string from credits.ts:776.
      await screen.findByText("Out of AI credits (0 left)");
      expect(document.querySelector("[data-thread-ai-exhausted]")).toBeTruthy();

      // (a) & (b) Focus the comment composer, type "@", verify @Assistant stays visible at index 0 under presence: true,
      // and ArrowDown -> ArrowUp -> Enter picks the exact visual option.
      const composer = document.querySelector<HTMLTextAreaElement>("textarea");
      expect(composer).toBeTruthy();
      if (composer) {
        fireEvent.focus(composer);
        fireEvent.change(composer, {
          target: { value: "@", selectionStart: 1, selectionEnd: 1 },
        });
        const options = await screen.findAllByRole("option");
        expect(options[0].textContent).toContain("@Assistant");
        expect(options[0].getAttribute("aria-selected")).toBe("true");
        fireEvent.keyDown(composer, { key: "ArrowDown" });
        await waitFor(() => {
          expect(options[1]?.getAttribute("aria-selected")).toBe("true");
        });
        fireEvent.keyDown(composer, { key: "ArrowUp" });
        await waitFor(() => {
          expect(options[0]?.getAttribute("aria-selected")).toBe("true");
        });
        fireEvent.keyDown(composer, { key: "Enter" });
        await waitFor(() => {
          expect(composer.value).toContain("@Assistant ");
        });
        // #5253: WhoIsNotified trigger for mentionRecipients renders HostedAiMark (zero animal/robot).
        await waitFor(() => {
          const notifyTrigger = document.querySelector("[data-notify-trigger]");
          expect(notifyTrigger).not.toBeNull();
          expect(
            notifyTrigger?.querySelectorAll("[data-hosted-ai-mark]"),
          ).toHaveLength(1);
          expect(notifyTrigger?.querySelectorAll("[data-animal]")).toHaveLength(
            0,
          );
          expect(
            notifyTrigger?.querySelectorAll('[data-avatar="agent"]'),
          ).toHaveLength(0);
        });
      }
    });

    it.each([
      ["member", 1875, 0, "Your credits · 0.375 available"],
      ["owner", 1, 0, "Your credits · 0.0002 available"],
      ["owner", 0, 0, "Your credits · 0 available"],
      ["member", 0, 1875, "Your credits · 0 available · Reserved"],
      ["owner", -1, 0, "Credits unavailable"],
    ] as const)(
      "shows private mention credits for %s (%i available, %i held)",
      async (role, available, reserved, label) => {
        let release = () => {};
        const pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        const reads = vi.fn();
        const ledger = vi.fn(() => HttpResponse.error());
        mountHosted(
          "/",
          { billing: { ...PAID_BILLING, tier: "team" } },
          (m) => ({
            ...m,
            canConnect: true,
            user: { ...m.user, role },
            flags: {
              ...m.flags,
              [HOSTED_AI_FLAG]: true,
              "ai.member_credits": true,
            },
          }),
          [
            http.get("*/api/v1/billing/ai-credits", ledger),
            http.get("*/api/v1/artifacts/art_1/agents", () =>
              HttpResponse.json([HOSTED_AGENT]),
            ),
            http.post("*/api/v1/artifacts/art_1/mention-candidates", () =>
              HttpResponse.json({ people: [] }),
            ),
            http.get("*/api/v1/me/ai-credits", async () => {
              reads();
              await pending;
              if (available < 0) return new HttpResponse(null, { status: 503 });
              return HttpResponse.json({
                periodKey: "2026-12",
                resetsAt: Date.UTC(2027, 0, 1),
                monthlyAllowanceMicroUsd: 2000000,
                includedRemainingMicroUsd: available,
                assignedMicroUsd: 0,
                reservedMicroUsd: reserved,
                availableMicroUsd: available,
                workspaceLimited: false,
              });
            }),
          ],
        );
        await screen.findByRole("heading", { name: "Library" });
        const thread = makeExhaustedThread();
        const { container } = render(
          <CommentsProvider
            value={
              makeFakeCommentsApi([thread], { active: thread.id }) as never
            }
          >
            <CommentsBody />
          </CommentsProvider>,
          { wrapper },
        );
        expect(
          container.querySelector("[data-thread-ai-exhausted]"),
        ).toBeNull();
        expect(reads).not.toHaveBeenCalled();
        const box = screen.getByRole("textbox", { name: "Reply" });
        fireEvent.focus(box);
        fireEvent.change(box, {
          target: { value: "@Ass", selectionStart: 4, selectionEnd: 4 },
        });
        await screen.findByText("Checking your credits…");
        release();
        await screen.findByText(label);
        expect(
          screen
            .getByRole("link", { name: "Configure assistant →" })
            .getAttribute("href"),
        ).toBe("/settings/agents");
        expect(screen.queryByText("Shared AI credits")).toBeNull();
        expect(ledger).not.toHaveBeenCalled();
        expect(reads).toHaveBeenCalledTimes(1);
        expect(box).toBeEnabled();
      },
    );
    it("requires a live personal denial for this exact comment and clears it on disconnect or identity change", async () => {
      const ledger = vi.fn(() => HttpResponse.error());
      mountHosted(
        "/",
        { billing: { ...PAID_BILLING, tier: "team" } },
        (m) => ({
          ...m,
          canConnect: true,
          flags: {
            ...m.flags,
            [HOSTED_AI_FLAG]: true,
            "ai.member_credits": true,
          },
        }),
        [
          http.get("*/api/v1/billing/ai-credits", ledger),
          http.get("*/api/v1/me/ai-credits", ledger),
        ],
      );
      await screen.findByRole("heading", { name: "Library" });
      const me = lastClient.getQueryData<Me>(qk.me);
      if (!me) throw new Error("Missing member");
      const owner = { ...me, user: { ...me.user, id: newId() } };
      const thread = makeExhaustedThread(
        "Assistant couldn’t complete this request.",
      );
      thread.id = newId();
      const [trigger, reply] = thread.comments;
      trigger.id = newId();
      reply.id = newId();
      const event = AssistantCreditDenialSchema.parse({
        type: "assistant_credit_denial",
        recipientId: owner.user.id,
        threadId: thread.id,
        triggerId: trigger.id,
        replyId: reply.id,
      });
      const spy = vi
        .spyOn(sockets, "connectArtifactEvents")
        .mockReturnValue({ resume: vi.fn(), retry: vi.fn(), close: vi.fn() });
      function View({ viewer, loading }: { viewer: Me; loading?: boolean }) {
        const denials = useCommentDenials(loading ? undefined : viewer);
        useLiveVersions({
          id: "art_1",
          embed: false,
          chromeless: false,
          explicit: undefined,
          data: undefined,
          frame: () => ({ hello: true, dirty: false, engaged: false }),
          chromeOpen: () => false,
          onCreditDenial: denials.receive,
        });
        return (
          <CommentDenials.Provider value={denials.events}>
            <CommentsProvider
              value={
                makeFakeCommentsApi([thread], {
                  viewerId: viewer.user.id,
                  active: null,
                }) as never
              }
            >
              <CommentsBody />
            </CommentsProvider>
          </CommentDenials.Provider>
        );
      }
      try {
        const { rerender } = render(<View viewer={owner} loading />, {
          wrapper,
        });
        rerender(<View viewer={owner} />);
        expect(spy).toHaveBeenCalledTimes(1);
        const emit = (patch: Partial<typeof event> = {}) =>
          act(() => spy.mock.calls.at(-1)?.[0].onEvent({ ...event, ...patch }));
        expect(
          screen.getByText("Assistant couldn’t complete this request."),
        ).toBeTruthy();
        expect(screen.queryByText("Only you")).toBeNull();
        for (const patch of [
          { recipientId: newId() },
          { threadId: newId() },
          { replyId: newId() },
          { triggerId: newId() },
        ]) {
          emit(patch);
          expect(screen.queryByText("Only you")).toBeNull();
        }
        emit();
        expect(screen.getByText("Only you")).toBeTruthy();
        expect(
          screen
            .getByRole("link", { name: "Configure assistant →" })
            .getAttribute("href"),
        ).toBe("/settings/agents");
        reply.editedAt = reply.createdAt;
        rerender(<View viewer={owner} />);
        expect(screen.queryByText("Only you")).toBeNull();
        reply.editedAt = null;
        trigger.typed = false;
        rerender(<View viewer={owner} />);
        expect(screen.queryByText("Only you")).toBeNull();
        trigger.typed = true;
        thread.comments.unshift(
          { ...trigger, id: newId(), body: "Root" },
          { ...trigger, id: newId(), body: "Previous reply" },
        );
        rerender(<View viewer={owner} />);
        expect(screen.queryByText("Only you")).toBeNull();
        thread.comments.splice(0, 2);
        trigger.author.me = false;
        rerender(<View viewer={owner} />);
        expect(screen.queryByText("Only you")).toBeNull();
        trigger.author.me = true;
        rerender(<View viewer={owner} />);
        expect(screen.getByText("Only you")).toBeTruthy();
        act(() => spy.mock.calls.at(-1)?.[0].onDown());
        expect(screen.queryByText("Only you")).toBeNull();
        emit();
        expect(screen.getByText("Only you")).toBeTruthy();
        rerender(<View viewer={me} />);
        expect(screen.queryByText("Only you")).toBeNull();
        rerender(<View viewer={owner} />);
        expect(screen.queryByText("Only you")).toBeNull();
        thread.comments.pop();
        emit();
        expect(screen.queryByText("Only you")).toBeNull();
        thread.comments.push(reply);
        rerender(<View viewer={owner} />);
        expect(screen.getByText("Only you")).toBeTruthy();
        for (let i = 0; i < 31; i++) emit({ replyId: newId() });
        expect(screen.getByText("Only you")).toBeTruthy();
        emit({ replyId: newId() });
        expect(screen.queryByText("Only you")).toBeNull();
        emit();
        act(() =>
          spy.mock.calls.at(-1)?.[0].onEvent({ type: "hello", version: 1 }),
        );
        expect(screen.queryByText("Only you")).toBeNull();
        for (const viewer of [
          { ...owner, canConnect: false },
          { ...owner, user: { ...owner.user, role: "guest" as const } },
          {
            ...owner,
            auth: {
              method: "test" as const,
              cap: null,
              expiresAt: null,
              readOnly: true,
            },
          },
          { ...owner, instance: { ...owner.instance, hosted: false } },
          ...(["solo", "free", "trial"] as const).map((tier) => ({
            ...owner,
            instance: { ...owner.instance, billing: { ...PAID_BILLING, tier } },
          })),
          {
            ...owner,
            instance: {
              ...owner.instance,
              billing: {
                ...PAID_BILLING,
                tier: "team" as const,
                status: "suspended" as const,
              },
            },
          },
        ]) {
          rerender(<View viewer={viewer} />);
          emit();
          expect(screen.queryByText("Only you")).toBeNull();
        }
        rerender(<View viewer={owner} />);
        for (const flag of [HOSTED_AI_FLAG, "ai.member_credits"]) {
          const toggle = (value: boolean) =>
            lastClient.setQueryData(qk.me, {
              ...me,
              flags: { ...me.flags, [flag]: value },
            });
          emit();
          expect(screen.getByText("Only you")).toBeTruthy();
          toggle(false);
          await waitFor(() =>
            expect(screen.queryByText("Only you")).toBeNull(),
          );
          emit();
          expect(screen.queryByText("Only you")).toBeNull();
          toggle(true);
          await waitFor(() => {
            emit();
            expect(screen.getByText("Only you")).toBeTruthy();
          });
        }
        expect(spy).toHaveBeenCalledTimes(1);
        act(() => spy.mock.calls.at(-1)?.[0].onGone("deleted"));
        expect(screen.queryByText("Only you")).toBeNull();
        expect(ledger).not.toHaveBeenCalled();
        expect(JSON.stringify(thread)).not.toContain("Only you");
      } finally {
        spy.mockRestore();
      }
    });
    it.each([
      401,
      403,
      404,
      "suspended",
      "off",
      "solo",
      "free",
      "trial",
      "local",
    ] as const)("keeps mention credit hints scoped after %s", async (mode) => {
      const refused = typeof mode === "number";
      const suppressed = refused || mode === "suspended";
      const tier =
        mode === "solo" || mode === "free" || mode === "trial" ? mode : "team";
      const read = vi.fn(
        () => new HttpResponse(null, { status: refused ? mode : 403 }),
      );
      const ledger = vi.fn(() => HttpResponse.error());
      mountHosted(
        "/",
        { selfHosted: mode === "local", billing: { ...PAID_BILLING, tier } },
        (m) => ({
          ...m,
          canConnect: mode !== "suspended",
          user: { ...m.user, role: suppressed ? "owner" : "member" },
          flags: {
            ...m.flags,
            [HOSTED_AI_FLAG]: true,
            "ai.member_credits": mode !== "off",
          },
        }),
        [
          http.get("*/api/v1/billing/ai-credits", ledger),
          http.get("*/api/v1/artifacts/art_1/agents", () =>
            HttpResponse.json([HOSTED_AGENT]),
          ),
          http.post("*/api/v1/artifacts/art_1/mention-candidates", () =>
            HttpResponse.json({ people: [] }),
          ),
          http.get("*/api/v1/me/ai-credits", read),
        ],
      );
      await screen.findByRole("heading", { name: "Library" });
      lastClient.setQueryData(aiQk.credits, makeAiCreditsView());
      const thread = makeExhaustedThread();
      const { container } = render(
        <CommentsProvider
          value={makeFakeCommentsApi([thread], { active: thread.id }) as never}
        >
          <CommentsBody />
        </CommentsProvider>,
        { wrapper },
      );
      expect(!!container.querySelector("[data-thread-ai-exhausted]")).toBe(
        !suppressed,
      );
      const box = screen.getByRole("textbox", { name: "Reply" });
      fireEvent.focus(box);
      fireEvent.change(box, {
        target: { value: "@Ass", selectionStart: 4, selectionEnd: 4 },
      });
      if (refused) await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      if (mode !== 401)
        await screen.findByRole("link", { name: "Configure assistant →" });
      await waitFor(() =>
        expect(screen.queryByText("Checking your credits…")).toBeNull(),
      );
      const footer = document.querySelector("[data-hosted-ai-menu-footer]");
      if (suppressed) {
        if (mode !== 401)
          expect(footer?.textContent).toBe("Configure assistant →");
        expect(footer?.textContent ?? "").not.toMatch(
          /credits|available|1,688/i,
        );
      } else
        expect(footer?.textContent).toContain(
          mode === "local" ? "Using your self-hosted AI" : "Shared AI credits",
        );
      expect(ledger).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(refused ? 1 : 0);
    });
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

  describe("Live Docs AskAgentComposer (live threadId ai_status + real AbortController Cancel)", () => {
    it("displays live threadId-keyed ai_status label and aborts in-flight request on Cancel", async () => {
      let capturedSignal: AbortSignal | undefined;
      let rejectAsk: ((err: unknown) => void) | null = null;
      const onAskPosted = vi.fn();
      const activeStatuses = new Map<string, AiStatusFrame>([
        [
          "th_live_9",
          {
            agentKey: HOSTED_AI_AGENT_KEY,
            threadId: "th_live_9",
            phase: "editing_page",
            label: "Updating page to v2…",
            active: true,
          },
        ],
      ]);

      mountHosted(
        "/",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          user: { ...m.user, role: "owner" },
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [
          http.get("*/api/v1/artifacts/art_doc1/agents", () =>
            HttpResponse.json([HOSTED_AGENT]),
          ),
          http.get("*/api/v1/billing/ai-credits", () =>
            HttpResponse.json(makeAiCreditsView()),
          ),
          http.post("*/api/v1/artifacts/art_doc1/ai/ask", ({ request }) => {
            capturedSignal = request.signal;
            return new Promise<Response>((_resolve, reject) => {
              rejectAsk = reject;
              request.signal.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              });
            });
          }),
        ],
      );
      await screen.findByRole("heading", { name: "Library" });
      render(
        <HostedAiStatusesContext.Provider value={activeStatuses}>
          <AskAgentComposer
            selection={{
              choice: { kind: "default" },
              setChoice: vi.fn(),
              last: null,
            }}
            artifactId="art_doc1"
            title="Q1 Plan"
            version={1}
            isEmptyDoc={false}
            capturedAnchor={{ kind: "whole", label: "Whole doc" }}
            canMention
            synced
            guest={false}
            mac
            composerRef={createRef()}
            askInputRef={createRef()}
            onClose={vi.fn()}
            onAskPosted={onAskPosted}
          />
        </HostedAiStatusesContext.Provider>,
        { wrapper },
      );

      await screen.findByText("@Assistant");
      const input = screen.getByLabelText("Ask Agent prompt");
      fireEvent.change(input, { target: { value: "Tighten section 1" } });
      fireEvent.click(screen.getByRole("button", { name: /Send/i }));

      // Live status label comes from threadId-keyed ai_status entry (NOT hardcoded Thinking…).
      await screen.findByText("Assistant · Updating page to v2…");
      // No nested role="status" inside role="status".
      const streamingBox = document.querySelector(
        "[data-hosted-ask-streaming]",
      ) as HTMLElement;
      expect(streamingBox.getAttribute("role")).toBeNull();
      expect(within(streamingBox).getAllByRole("status")).toHaveLength(1);

      // Click Cancel -> aborts real AbortController, re-enables Send, suppresses onAskPosted/notice.
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => {
        expect(capturedSignal?.aborted).toBe(true);
      });
      expect(onAskPosted).not.toHaveBeenCalled();
      expect(screen.queryByText("Assistant replied.")).toBeNull();
      expect(
        (screen.getByRole("button", { name: /Send/i }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      void rejectAsk;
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

    it("hides Buy/Upgrade buttons for regular members even when server 402 sends workspace canTopUp=true", async () => {
      mountHosted(
        "/",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          user: { ...m.user, role: "member" },
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [
          http.get("*/api/v1/artifacts", () =>
            HttpResponse.json({ items: [], nextCursor: null }),
          ),
          http.post("*/api/v1/ai/draft", () =>
            HttpResponse.json(
              {
                error: {
                  code: "hosted_ai_credits_exhausted",
                  message: EXACT_SERVER_EXHAUSTED_MSG,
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
      expect(alert.textContent ?? "").toContain(
        "You’ve used all 200 AI credits included this month",
      );
      expect(alert.textContent ?? "").not.toContain(
        "credits monthly AI credits",
      );
      expect(
        within(alert).getByText(
          "Ask a workspace admin to add credits or upgrade.",
        ),
      ).toBeTruthy();
      expect(
        within(alert).queryByRole("button", { name: /Buy 1,500/i }),
      ).toBeNull();
      expect(
        within(alert).queryByRole("link", { name: /Upgrade/i }),
      ).toBeNull();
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

    it("matches the exact server hosted_ai_credits_exhausted message from credits.ts:776", () => {
      expect(isCreditsExhaustedMessage(EXACT_SERVER_EXHAUSTED_MSG)).toBe(true);
      expect(
        isCreditsExhaustedMessage("You're out of AI credits for this month."),
      ).toBe(true);
      expect(isCreditsExhaustedMessage("Updated v2 cleanly.")).toBe(false);
    });
  });

  describe("Settings -> Agents / Assistant route & card (hosted, self-hosted & guest)", () => {
    it("blocks guests from /settings/agents and never renders HostedAssistantSettingsCard", async () => {
      mountHosted(
        "/settings/agents",
        { billing: PAID_BILLING },
        (m) => ({
          ...m,
          user: { ...m.user, role: "guest" },
          flags: { ...m.flags, [HOSTED_AI_FLAG]: true },
        }),
        [],
      );
      await waitFor(() => {
        expect(document.querySelector("[data-hosted-ai-settings]")).toBeNull();
      });
    });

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
      const asstId = document.querySelector(".oa-ai-asst-id");
      expect(asstId).toBeTruthy();
      expect(asstId?.querySelector("[data-hosted-ai-mark]")).toBeTruthy();
      expect(asstId?.textContent?.trim()).toBe("Summon with @Assistant");
      expect(screen.getAllByText("@Assistant")).toHaveLength(1);
      expect(screen.queryByLabelText("Handle")).toBeNull();
      expect(document.querySelector("#oa-assistant-handle")).toBeNull();
      expect(document.querySelector("#oa-assistant-handle-note")).toBeNull();
      expect(screen.queryByText("Default")).toBeNull();
      expect(screen.queryByText("Custom handles coming soon")).toBeNull();
      expect(screen.getAllByText("1 credit / reply")).toHaveLength(2);
      expect(screen.getByText("4 credits / reply")).toBeTruthy();
      expect(screen.getByText("8 credits / reply")).toBeTruthy();
      expect(
        (screen.getByLabelText("Instructions (optional)") as HTMLInputElement)
          .disabled,
      ).toBe(true);
      expect(oauthCalled).toBe(false);
      assertNoVendorTerms(document.body);
    });

    it("mounts self-hosted Built-in AI info inside HostedAssistantSettingsCard for self-hosted users without bus access", async () => {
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
      const asstId = document.querySelector(".oa-ai-asst-id");
      expect(asstId?.querySelector("[data-hosted-ai-mark]")).toBeTruthy();
      expect(asstId?.textContent?.trim()).toBe("Summon with @Assistant");
      expect(screen.queryByLabelText("Handle")).toBeNull();
      expect(screen.queryByText("Default")).toBeNull();
      expect(screen.queryByText("Custom handles coming soon")).toBeNull();
      expect(document.querySelector("[data-selfhosted-ai-info]")).toBeTruthy();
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
              creditedMicroUsd: 7_500_000,
              prepaidBalanceMicroUsd: 15_000_000,
            });
          }),
          http.post("*/api/v1/billing/ai-credits/checkout", () =>
            HttpResponse.json({
              url: "https://checkout.stripe.com/c/pay/cs_test_10",
              packUsd: 10,
              creditMicroUsd: 7_500_000,
              packCredits: 1500,
            }),
          ),
          http.patch("*/api/v1/billing/ai-credits/auto-reload", () => {
            return new Promise<Response>((resolve) => {
              patchResolve = resolve;
            });
          }),
        ],
      );

      await screen.findByText("188 / 200 credits");
      await waitFor(() => {
        expect(syncCalls).toBe(1);
      });
      const card = document.querySelector(
        "[data-ai-credits-card='hosted']",
      ) as HTMLElement;
      expect(card).toBeTruthy();
      expect(within(card).getByText("1,500 credits")).toBeTruthy();
      expect(within(card).getByText("200 credits / mo")).toBeTruthy();
      expect(within(card).getByText("400 credits / creator / mo")).toBeTruthy();
      expect(
        within(card).getByText("1,000 credits / creator / mo"),
      ).toBeTruthy();
      expect(
        within(card).getAllByText("GDPR DPA · $0 overage cap"),
      ).toHaveLength(3);
      expect(card.textContent ?? "").toContain("Standard GDPR DPA");
      expect(card.textContent ?? "").toContain("$24/mo");
      expect(card.textContent ?? "").not.toContain("4,000 credits ($20/mo)");
      expect(card.textContent ?? "").not.toContain("—");

      const table = within(card).getByRole("table");
      expect(within(table).getByText("-1")).toBeTruthy();
      assertNoVendorTerms(card);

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

      fireEvent.click(
        within(card).getByRole("button", { name: "Buy 1,500 credits ($10)" }),
      );
      await waitFor(() => {
        expect(lastRedirect).toHaveBeenCalledWith(
          "https://checkout.stripe.com/c/pay/cs_test_10",
        );
      });
      expect(within(card).getByText("1,500 credits")).toBeTruthy();
    });

    it.each([
      {
        legacyPack: 5 as const,
        label: "$5",
        monthlyCapMicroUsd: 5 * MICRO_USD_PER_USD,
        expectedCapLabel: "$5/mo",
      },
      {
        legacyPack: 20 as const,
        label: "$20",
        monthlyCapMicroUsd: 24 * MICRO_USD_PER_USD,
        expectedCapLabel: "$24/mo",
      },
    ])(
      "renders retired $label auto-reload rows as disabled and paused with zero PATCH on activation (#5420)",
      async ({ legacyPack, monthlyCapMicroUsd, expectedCapLabel }) => {
        let patchCalls = 0;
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
              HttpResponse.json(
                makeAiCreditsView({
                  autoReload: {
                    enabled: false,
                    thresholdMicroUsd: 1 * MICRO_USD_PER_USD,
                    packUsd: legacyPack,
                    monthlyCapMicroUsd,
                    monthlySpentMicroUsd: 0,
                    monthlyPeriodKey: "2026-12",
                    requiresPackSelection: true,
                  },
                }),
              ),
            ),
            http.patch("*/api/v1/billing/ai-credits/auto-reload", () => {
              patchCalls += 1;
              return HttpResponse.json({}, { status: 400 });
            }),
            http.post("*/api/v1/billing/ai-credits/checkout", () =>
              HttpResponse.json({
                url: "https://checkout.stripe.com/c/pay/cs_test_10",
                packUsd: 10,
                creditMicroUsd: 7_500_000,
                packCredits: 1500,
              }),
            ),
          ],
        );

        const labelText = `Auto-reload paused (previous $${legacyPack} pack retired)`;
        const label = await screen.findByText(labelText);
        const card = document.querySelector(
          "[data-ai-credits-card='hosted']",
        ) as HTMLElement;
        expect(card).toBeTruthy();
        expect(
          within(card).getByText(
            "A new pack selection is required. Auto-reload is unavailable here. One-time purchases won’t restart it.",
          ),
        ).toBeTruthy();

        const sw = within(card).getByRole("switch", {
          name: "Enable auto-reload",
        }) as HTMLButtonElement;
        expect(sw.disabled).toBe(true);
        expect(sw.getAttribute("aria-checked")).toBe("false");
        expect(label.className).toContain("cursor-default");
        expect(label.className).not.toContain("cursor-pointer");

        const capSelect = within(card).getByRole("combobox", {
          name: "Monthly auto-reload cap",
        }) as HTMLSelectElement;
        expect(capSelect.disabled).toBe(true);
        expect(
          within(capSelect).getByRole("option", { name: expectedCapLabel }),
        ).toBeTruthy();

        // Clicking the switch, clicking its label, or keyboard activation sends zero PATCH requests.
        fireEvent.click(sw);
        fireEvent.click(label);
        fireEvent.keyDown(sw, { key: "Enter" });
        fireEvent.keyDown(sw, { key: " " });
        expect(patchCalls).toBe(0);
        expect(sw.getAttribute("aria-checked")).toBe("false");

        // One-time Buy buttons stay unchanged.
        fireEvent.click(
          within(card).getByRole("button", { name: "Buy 1,500 credits ($10)" }),
        );
        await waitFor(() => {
          expect(lastRedirect).toHaveBeenCalledWith(
            "https://checkout.stripe.com/c/pay/cs_test_10",
          );
        });
      },
    );

    it("never flashes self-hosted copy while /api/v1/me is loading", () => {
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
    });
  });

  describe("CommentsBody Who byline badge wrapping & attribution parity (#5246)", () => {
    it.each([
      {
        hosted: true,
        expected: "Hosted · DeepSeek v4.1 Flash",
        wrong: "Self-hosted",
      },
      {
        hosted: false,
        expected: "Self-hosted · DeepSeek v4.1 Flash",
        wrong: "Hosted ·",
      },
    ])(
      "renders consistent badge with flex-wrap and omits duplicated model in AuthorSub when hosted=$hosted",
      ({ hosted, expected, wrong }) => {
        const thread = makeExhaustedThread("Looks good.");
        const reply = thread.comments[1];
        if (reply && reply.author.kind === "agent") {
          reply.author = {
            ...reply.author,
            linked: true,
            for: "Leo Urbina",
            product: expected,
          };
        }
        const qc = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        qc.setQueryData(qk.me, {
          user: {
            id: "u_1",
            email: "leo@example.com",
            name: "Leo Urbina",
            role: "owner",
            lastSeenAt: null,
          },
          instance: {
            name: "Open Artifacts",
            defaultVisibility: "private",
            appUrl: "http://localhost",
            mcpUrl: "http://localhost/mcp",
            emailEnabled: false,
            plan: "paid",
            docs: "on",
            update: null,
            features: [],
            hosted,
            tier: hosted ? "team" : null,
            signIn: { mode: "access", providers: ["access"] },
          },
          displayName: "Leo Urbina",
          handle: "leo",
          suggestedName: null,
          needsDisplayName: false,
          commentEmail: true,
          nameHiddenAs: null,
          flags: { [HOSTED_AI_FLAG]: true },
          inbox: { needsYou: 0, unreadUpdates: 0, openDecisions: 0 },
          auth: {
            method: "access",
            readOnly: false,
            cap: null,
            expiresAt: null,
          },
          canConnect: true,
          busOn: false,
        });

        const { container } = render(
          <QueryClientProvider client={qc}>
            <CommentsProvider value={makeFakeCommentsApi([thread]) as never}>
              <CommentsBody />
            </CommentsProvider>
          </QueryClientProvider>,
        );

        const badge = container.querySelector("[data-hosted-ai-badge]");
        expect(badge).toBeTruthy();
        expect(badge?.textContent).toBe(expected);
        expect(badge?.closest("p")?.className).toContain("flex-wrap");

        const sub = badge?.closest("div")?.querySelector("[data-for]");
        expect(sub?.textContent).toContain("for Leo Urbina");
        expect(sub?.textContent).not.toContain("DeepSeek v4.1 Flash");
        expect(container.textContent).not.toContain(wrong);
      },
    );
  });
});

describe("Owner assignments (#5579)", () => {
  const path = "*/api/v1/billing/ai-credits/allocations";
  const person = {
    id: "RdH6v9F5e2aX4nmP",
    name: "Maya Chen",
    email: "maya@example.com",
    remainingMicroUsd: 1000000,
    revision: "a".repeat(64),
  };
  const envelope = {
    unassignedMicroUsd: 3000000,
    prepaidBalanceMicroUsd: 7500000,
    next: null,
    members: [person],
  };
  const storage = "oa:credit-assignment:QdH6v9F5e2aX4nmP";
  afterEach(() => {
    sessionStorage.removeItem(storage);
  });
  function open(
    handlers: Parameters<typeof mountHosted>[3],
    role: "owner" | "admin" = "owner",
    on = true,
    readOnly = false,
  ) {
    mountHosted(
      "/settings/plan",
      { billing: { ...PAID_BILLING, tier: "team", readOnly } },
      (m) => ({
        ...m,
        user: { ...m.user, role, id: "QdH6v9F5e2aX4nmP" },
        flags: { ...m.flags, [HOSTED_AI_FLAG]: true, "ai.member_credits": on },
      }),
      [
        http.get("*/api/v1/billing/ai-credits", () =>
          HttpResponse.json(
            makeAiCreditsView({
              planTier: "team",
              seatCount: 3,
              monthlyAllowanceMicroUsd: 6000000,
              includedRemainingMicroUsd: 3125000,
            }),
          ),
        ),
        ...(handlers ?? []),
      ],
    );
  }
  async function review() {
    fireEvent.click(
      await screen.findByRole("button", { name: "Assign to Maya Chen" }),
    );
    fireEvent.change(screen.getByLabelText("Credits to assign"), {
      target: { value: "100" },
    });
    fireEvent.click(screen.getByText("Review"));
    expect(screen.getByText("Unassigned · 600 → 500 credits")).toBeTruthy();
    expect(screen.getByText("Member balance · 200 → 300 credits")).toBeTruthy();
    return screen.getByRole("button", { name: "Assign credits" });
  }
  it.each([
    ["admin", true, false],
    ["owner", false, false],
    ["owner", true, true],
  ] as const)(
    "does not request a private roster for %s with rollout %s and readOnly %s",
    async (role, on, readOnly) => {
      const read = vi.fn(() => HttpResponse.json(envelope));
      open([http.get(path, read)], role, on, readOnly);
      expect(await screen.findByText("Prepaid credit balance")).toBeTruthy();
      expect(screen.queryByText("Prepaid assignments")).toBeNull();
      expect(read).not.toHaveBeenCalled();
    },
  );
  it("validates whole credits locally and never writes when review is cancelled", async () => {
    const write = vi.fn(() => HttpResponse.json({}));
    open([
      http.get(path, () => HttpResponse.json(envelope)),
      http.post(path, write),
    ]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Assign to Maya Chen" }),
    );
    for (const value of ["", "0", "0.1", "601"]) {
      fireEvent.change(screen.getByLabelText("Credits to assign"), {
        target: { value },
      });
      fireEvent.click(screen.getByText("Review"));
      expect(
        screen.getByText("Enter a whole number from 1 to 600."),
      ).toBeTruthy();
    }
    fireEvent.click(screen.getByText("Cancel"));
    await review();
    fireEvent.click(screen.getByText("Cancel"));
    expect(write).not.toHaveBeenCalled();
  });
  it("requires a matching receipt, saves only an id and reconciles a lost response by GET", async () => {
    let posts = 0,
      checks = 0,
      id = "";
    const receipt = {
      credits: 100,
      memberId: person.id,
      revision: person.revision,
    };
    open([
      http.get(path, ({ request }) => {
        const rid = new URL(request.url).searchParams.get("requestId");
        if (!rid) return HttpResponse.json(envelope);
        expect(rid).toBe(id);
        return HttpResponse.json({ receipt: ++checks === 1 ? null : receipt });
      }),
      http.post(path, async ({ request }) => {
        posts++;
        const body = (await request.json()) as { requestId: string };
        id = body.requestId;
        expect(body).toEqual({ requestId: id, ...receipt });
        return HttpResponse.error();
      }),
    ]);
    const commit = await review();
    fireEvent.click(commit);
    fireEvent.click(commit);
    await screen.findByText("Assignment status unknown");
    expect(sessionStorage.getItem(storage)).toBe(id);
    expect(checks).toBe(0);
    fireEvent.click(screen.getByText("Check status"));
    await screen.findByText("Still waiting for confirmation.");
    expect(screen.queryByText("Assign")).toBeNull();
    fireEvent.click(screen.getByText("Check status"));
    await screen.findByText(
      "Status confirmed. Maya Chen received 100 credits.",
    );
    expect(sessionStorage.getItem(storage)).toBeNull();
    expect(posts).toBe(1);
  });
  it("recovers a pending id on reload and preserves a fractional balance without rounding up", async () => {
    sessionStorage.setItem(storage, "AdH6v9F5e2aX4nmP");
    let checks = 0;
    open([
      http.get(path, ({ request }) =>
        new URL(request.url).searchParams.has("requestId")
          ? HttpResponse.json({
              receipt:
                ++checks === 1
                  ? null
                  : {
                      memberId: person.id,
                      credits: 100,
                      revision: person.revision,
                    },
            })
          : HttpResponse.json({ ...envelope, unassignedMicroUsd: 4999 }),
      ),
    ]);
    await screen.findByText("Assignment pending confirmation");
    await screen.findByText("Still waiting for confirmation.");
    expect(screen.getByText(/0.9998 unassigned/)).toBeTruthy();
    expect(screen.queryByText("Assign")).toBeNull();
    fireEvent.click(screen.getByText("Check status"));
    await screen.findByText(
      "Status confirmed. Maya Chen received 100 credits.",
    );
  });
  it.each([400, 422, 429])(
    "clears a refused request without replaying on %i",
    async (status) => {
      const write = vi.fn(() =>
        HttpResponse.json(
          { error: { code: "bad_request", message: "rejected" } },
          { status, headers: { "retry-after": "120" } },
        ),
      );
      open([
        http.get(path, () => HttpResponse.json(envelope)),
        http.post(path, write),
      ]);
      fireEvent.click(await review());
      await screen.findByText("Assignment declined");
      expect(sessionStorage.getItem(storage)).toBeNull();
      expect(screen.queryByText("Assign")).toBeNull();
      const refresh = screen.getByText("Refresh balances") as HTMLButtonElement;
      expect(refresh.disabled).toBe(status === 429);
      if (status !== 429) {
        fireEvent.click(refresh);
        await waitFor(() =>
          expect(
            (screen.getByText("Assign") as HTMLButtonElement).disabled,
          ).toBe(false),
        );
      }
      expect(write).toHaveBeenCalledTimes(1);
    },
  );
  it("preserves the original request after a failed status check and reconciles by GET alone", async () => {
    sessionStorage.setItem(storage, person.id);
    let attempts = 0;
    const write = vi.fn(() => HttpResponse.error());
    open([
      http.get(path, ({ request }) => {
        const id = new URL(request.url).searchParams.get("requestId");
        if (!id) return HttpResponse.json(envelope);
        expect(id).toBe(person.id);
        if (++attempts === 1) return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({
          receipt:
            attempts === 2
              ? null
              : {
                  memberId: person.id,
                  credits: 100,
                  revision: person.revision,
                },
        });
      }),
      http.post(path, write),
    ]);
    await screen.findByText("Couldn’t check assignment status");
    expect(screen.queryByText("Still waiting for confirmation.")).toBeNull();
    expect(sessionStorage.getItem(storage)).toBe(person.id);
    expect(screen.queryByText("Assign")).toBeNull();
    fireEvent.click(screen.getByText("Check status"));
    await screen.findByText("Still waiting for confirmation.");
    fireEvent.click(screen.getByText("Check status"));
    await screen.findByText(
      "Status confirmed. Maya Chen received 100 credits.",
    );
    expect(sessionStorage.getItem(storage)).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });
  it("keeps typed input during a background workspace balance refresh", async () => {
    let resume!: () => void;
    let calls = 0;
    open([
      http.get(path, async () => {
        if (++calls === 2)
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
        return HttpResponse.json(envelope);
      }),
    ]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Assign to Maya Chen" }),
    );
    fireEvent.change(screen.getByLabelText("Credits to assign"), {
      target: { value: "42" },
    });
    lastClient.setQueryData(
      ["billing", "ai-credits"],
      makeAiCreditsView({ planTier: "team", prepaidBalanceMicroUsd: 9600000 }),
    );
    await waitFor(() => expect(calls).toBe(2));
    expect(screen.getByDisplayValue("42")).toBeTruthy();
    resume();
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    expect(screen.getByDisplayValue("42")).toBeTruthy();
  });
  it("shows a reviewed conflict without asserting success and requires refresh", async () => {
    open([
      http.get(path, () => HttpResponse.json(envelope)),
      http.post(path, () =>
        HttpResponse.json(
          { error: { code: "conflict", message: "stale" } },
          { status: 409 },
        ),
      ),
    ]);
    fireEvent.click(await review());
    await screen.findByText("The balance changed");
    expect(screen.queryByText("Assign")).toBeNull();
    expect(sessionStorage.getItem(storage)).toBeNull();
    fireEvent.click(screen.getByText("Refresh"));
    await waitFor(() =>
      expect((screen.getByText("Assign") as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
  });
  it("keeps the visible range and controls in sync with rows in both directions", async () => {
    let calls = 0;
    let resume!: () => void;
    open([
      http.get(path, async ({ request }) => {
        const after = new URL(request.url).searchParams.get("after");
        if (++calls > 1)
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
        return HttpResponse.json(
          after
            ? { ...envelope, members: [{ ...person, name: "Last recipient" }] }
            : { ...envelope, next: person.id },
        );
      }),
    ]);
    for (const [index, button, range, recipient] of [
      [2, "Next", "Recipients 1–1", "Maya Chen"],
      [3, "Previous", "Recipients 51–51", "Last recipient"],
    ] as const) {
      fireEvent.click(await screen.findByText(button));
      await waitFor(() => expect(calls).toBe(index));
      expect(screen.getByText(range)).toBeTruthy();
      expect(screen.getByText(recipient)).toBeTruthy();
      expect((screen.getByText(button) as HTMLButtonElement).disabled).toBe(
        true,
      );
      resume();
    }
    await screen.findByText("Maya Chen");
  });
  it("keeps the previous page when a cursor fails and retries the same cursor", async () => {
    let calls = 0;
    open([
      http.get(path, ({ request }) => {
        const after = new URL(request.url).searchParams.get("after");
        if (!after) return HttpResponse.json({ ...envelope, next: person.id });
        expect(after).toBe(person.id);
        return ++calls === 1
          ? HttpResponse.error()
          : HttpResponse.json({
              ...envelope,
              members: [{ ...person, name: "Last recipient" }],
            });
      }),
    ]);
    await screen.findByText("Maya Chen");
    fireEvent.click(screen.getByText("Next"));
    await screen.findByText(/Couldn’t load the next recipients/);
    expect(screen.getByText("Maya Chen")).toBeTruthy();
    fireEvent.click(screen.getByText("Retry"));
    await screen.findByText("Last recipient");
    fireEvent.click(screen.getByText("Previous"));
    await screen.findByText("Maya Chen");
  });
  it("uses the refreshed server balance and unlocks after one matching receipt", async () => {
    let assigned = false;
    open([
      http.get(path, () =>
        HttpResponse.json(
          assigned
            ? {
                ...envelope,
                unassignedMicroUsd: 2500000,
                members: [{ ...person, remainingMicroUsd: 1500000 }],
              }
            : envelope,
        ),
      ),
      http.post(path, () => {
        assigned = true;
        return HttpResponse.json({
          receipt: {
            memberId: person.id,
            credits: 100,
            revision: person.revision,
          },
        });
      }),
    ]);
    fireEvent.click(await review());
    await screen.findByText("100 credits assigned to Maya Chen.");
    await screen.findByText("500 unassigned · 1,000 assigned");
    expect(screen.getByText("300 cr")).toBeTruthy();
    expect(sessionStorage.getItem(storage)).toBeNull();
  });
  it("cannot confirm a receipt for a different amount or expose the roster after access loss", async () => {
    open([
      http.get(path, ({ request }) =>
        new URL(request.url).searchParams.has("requestId")
          ? HttpResponse.json(
              { error: { code: "not_found", message: "Not found" } },
              { status: 404 },
            )
          : HttpResponse.json(envelope),
      ),
      http.post(path, () =>
        HttpResponse.json({
          receipt: {
            memberId: person.id,
            credits: 500,
            revision: person.revision,
          },
        }),
      ),
    ]);
    fireEvent.click(await review());
    fireEvent.click(await screen.findByText("Check status"));
    await screen.findByText("Couldn’t load credits");
    expect(screen.queryByText("Maya Chen")).toBeNull();
    expect(screen.queryByText("Assign")).toBeNull();
    expect(sessionStorage.getItem(storage)).toBeTruthy();
  });
});

describe("Personal allowance in Assistant settings (#5579)", () => {
  const summary = {
    periodKey: "2026-12",
    resetsAt: Date.UTC(2027, 0, 1),
    monthlyAllowanceMicroUsd: 2000000,
    includedRemainingMicroUsd: 625000,
    assignedMicroUsd: 250000,
    reservedMicroUsd: 0,
    availableMicroUsd: 875000,
    workspaceLimited: false,
  };
  const path = "*/api/v1/me/ai-credits";
  function setup(
    handler: ReturnType<typeof http.get>,
    {
      role = "member",
      flag = true,
      canConnect = true,
      readOnly = false,
      reason,
      tier = "team",
    }: {
      role?: "member" | "owner" | "admin";
      flag?: boolean;
      canConnect?: boolean;
      readOnly?: boolean;
      reason?: "suspended" | "payment_failed" | "lapsed";
      tier?: "team" | "business" | "solo";
    } = {},
  ) {
    const ledger = vi.fn(() =>
      HttpResponse.json(makeAiCreditsView({ planTier: tier })),
    );
    mountHosted(
      "/settings/agents",
      { billing: { ...PAID_BILLING, tier, readOnly, reason } },
      (m) => ({
        ...m,
        user: { ...m.user, role },
        canConnect,
        flags: {
          ...m.flags,
          [HOSTED_AI_FLAG]: true,
          "ai.member_credits": flag,
          "agents.consolidated_view": true,
        },
      }),
      [handler, http.get("*/api/v1/billing/ai-credits", ledger)],
    );
    return ledger;
  }
  it.each([401, 403, 404])(
    "suppresses the private panel and cached balance on %i",
    async (status) => {
      let denied = false;
      const ledger = setup(
        http.get(path, () =>
          denied
            ? new HttpResponse(null, { status })
            : HttpResponse.json(summary),
        ),
        { role: "owner" },
      );
      await screen.findByText("175 available");
      denied = true;
      await lastClient.invalidateQueries({
        queryKey: ["ai", "personal-credits"],
      });
      await waitFor(() =>
        expect(screen.queryByText("175 available")).toBeNull(),
      );
      expect(screen.queryByText("Couldn’t load credits")).toBeNull();
      expect(screen.queryByText(/shared credit pool/)).toBeNull();
      expect(ledger).not.toHaveBeenCalled();
    },
  );
  it.each(["payment_failed", "lapsed"] as const)(
    "shows prepaid without a monthly reset promise on %s",
    async (reason) => {
      const funds = reason === "lapsed" ? 1875 : 0;
      const ledger = setup(
        http.get(path, () =>
          HttpResponse.json({
            ...summary,
            monthlyAllowanceMicroUsd: 0,
            includedRemainingMicroUsd: 0,
            assignedMicroUsd: funds,
            availableMicroUsd: funds,
          }),
        ),
        { role: "owner", readOnly: true, reason },
      );
      await screen.findByText("No monthly credits included right now.");
      expect(
        screen.getByText(
          funds ? "0.375 available" : "No prepaid credits available",
        ),
      ).toBeTruthy();
      expect(screen.queryByText(/Jan 1, 2027|monthly reset|0 \/ 0/)).toBeNull();
      expect(ledger).not.toHaveBeenCalled();
    },
  );
  it.each(["member", "admin", "owner"] as const)(
    "reads only the %s's allowance without fetching the billing ledger",
    async (role) => {
      const ledger = setup(
        http.get(path, () => HttpResponse.json(summary)),
        { role },
      );
      await screen.findByText("175 available");
      expect(screen.getByText("125 / 400 credits")).toBeTruthy();
      expect(screen.getByText("Resets Jan 1, 2027 UTC")).toBeTruthy();
      expect(screen.getAllByText("@Assistant")).toHaveLength(1);
      expect(screen.queryByText(/shared credit pool/)).toBeNull();
      expect(ledger).not.toHaveBeenCalled();
    },
  );
  it("distinguishes a partial workspace limit from exhaustion", async () => {
    setup(
      http.get(path, () =>
        HttpResponse.json({
          ...summary,
          availableMicroUsd: 6250,
          workspaceLimited: true,
        }),
      ),
    );
    await screen.findByText("1.25 available");
    expect(
      screen.getByText(
        "The workspace spending limit reduces what you can use right now.",
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText("The workspace has reached its spending limit"),
    ).toBeNull();
  });
  it("separates a fully reserved fraction from an exhausted allowance", async () => {
    setup(
      http.get(path, () =>
        HttpResponse.json({
          ...summary,
          includedRemainingMicroUsd: 0,
          assignedMicroUsd: 1875,
          reservedMicroUsd: 1875,
          availableMicroUsd: 0,
        }),
      ),
    );
    await screen.findByText("0.375 credit reserved for work in progress.");
    expect(
      screen.getByText("Check again when the work finishes."),
    ).toBeTruthy();
    expect(screen.queryByText(/used all your Assistant credits/)).toBeNull();
  });
  it("shows a private workspace limit and no purchase action", async () => {
    setup(
      http.get(path, () =>
        HttpResponse.json({
          ...summary,
          availableMicroUsd: 0,
          workspaceLimited: true,
        }),
      ),
    );
    await screen.findByText("The workspace has reached its spending limit");
    expect(screen.getByText("Only you can see this notice.")).toBeTruthy();
    expect(screen.queryByText(/Buy .*credits/)).toBeNull();
  });
  it("distinguishes reservations from exhaustion", async () => {
    setup(
      http.get(path, () =>
        HttpResponse.json({
          ...summary,
          availableMicroUsd: 0,
          reservedMicroUsd: 875000,
        }),
      ),
    );
    await screen.findByText("175 credits reserved for work in progress.");
    expect(
      screen.queryByText("You’ve used all your Assistant credits"),
    ).toBeNull();
  });
  it("preserves fractional values and recovers from a read failure without fetching owner totals", async () => {
    let calls = 0;
    const ledger = setup(
      http.get(path, () =>
        ++calls === 1
          ? HttpResponse.error()
          : HttpResponse.json({
              ...summary,
              includedRemainingMicroUsd: 1,
              assignedMicroUsd: 61875,
              availableMicroUsd: 61876,
            }),
      ),
      { role: "owner", tier: "business" },
    );
    await screen.findByText("Couldn’t load credits");
    fireEvent.click(screen.getByText("Retry"));
    await screen.findByText("12.3752 available");
    expect(screen.getByText("0.0002 / 400 credits")).toBeTruthy();
    expect(ledger).not.toHaveBeenCalled();
  });
  it.each([
    { flag: false },
    { tier: "solo" as const },
    { canConnect: false },
    { readOnly: true, reason: "suspended" as const },
  ])("skips the member endpoint when unavailable %o", async (opts) => {
    const read = vi.fn(() => HttpResponse.json(summary));
    setup(http.get(path, read), opts);
    await screen.findByText("Your built-in assistant");
    expect(read).not.toHaveBeenCalled();
  });
});

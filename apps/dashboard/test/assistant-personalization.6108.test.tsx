import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  type ArtifactAgent,
  type AssistantIdentity,
  type CommentAuthor,
  type CommentThread,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_FLAG,
  type Me,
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
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostedAiMark } from "../src/ai/HostedAiBits";
import { HostedAssistantSettingsCard } from "../src/ai/HostedAssistantSettingsCard";
import {
  ASSISTANT_IDENTITY_SYNC_STORAGE_KEY,
  assistantIdentityQk,
  installAssistantIdentitySync,
  useUploadAssistantAvatar,
} from "../src/api/assistantIdentity";
import { ApiClientError } from "../src/api/client";
import { libraryAssistantQk } from "../src/api/libraryAssistant";
import { qk } from "../src/api/queries";
import { reportApiError } from "../src/api/queryClient";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistant";
import {
  buildLibraryMentionPool,
  libraryMentionSpans,
  resolveComposerRecipients,
} from "../src/library/assistant/libraryRecipients";
import { AuthorFace, PartyFace } from "../src/viewer/comments/AuthorFace";
import {
  AskHeader,
  MentionedText,
  MentionMenu,
  matchAgents,
  mentionSpans,
  unmatchedMentionSpans,
  unmatchedMentions,
} from "../src/viewer/comments/asks";
import { CommentsBody } from "../src/viewer/comments/CommentsBody";
import { mentionsWithPeople } from "../src/viewer/comments/people";
import { CommentsProvider } from "../src/viewer/comments/useComments";
import { installHarness, lastClient, server } from "./harness";

installHarness();

const VENDOR_TERMS_RE = /\b(Cloudflare|Workers AI|D1|R2|KV)\b/i;

function assertCleanCopy(el: HTMLElement) {
  const txt = el.textContent ?? "";
  expect(txt).not.toMatch(VENDOR_TERMS_RE);
  expect(txt).not.toContain("—");
}

function mockMe(opts: {
  hosted?: boolean;
  role?: "owner" | "admin" | "member" | "guest";
  hostedAiFlag?: boolean;
  personalizationFlag?: boolean;
  tier?: "free" | "solo" | "team" | "business";
}): Me {
  const hosted = opts.hosted ?? true;
  const role = opts.role ?? "owner";
  return {
    ...fixtures.me,
    user: {
      ...fixtures.me.user,
      id: `user_${role}_${hosted ? "h" : "sh"}`,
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
      [HOSTED_AI_FLAG]: opts.hostedAiFlag ?? true,
      [AI_ASSISTANT_PERSONALIZATION_FLAG]: opts.personalizationFlag ?? true,
    },
  } as unknown as Me;
}

async function renderWithApp(ui: ReactNode, me?: Me) {
  if (me) lastClient.setQueryData(qk.me, me);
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

const JARVIS_IDENTITY: AssistantIdentity = {
  handle: "Jarvis",
  displayHandle: "@Jarvis",
  fallbackHandle: HOSTED_AI_AGENT_HANDLE,
  avatar: { kind: "animal", animal: "fox", color: 8 },
  updatedAt: "2026-12-30T10:00:00.000Z",
};

const DEFAULT_ID: AssistantIdentity = {
  handle: null,
  displayHandle: HOSTED_AI_AGENT_HANDLE,
  fallbackHandle: HOSTED_AI_AGENT_HANDLE,
  avatar: { kind: "default" },
  updatedAt: null,
};

afterEach(() => {
  cleanup();
});

describe("Per-member Assistant personalization UI (#6108)", () => {
  it("flag OFF renders exact existing Settings UI and makes zero personalization API calls in hosted and self-hosted", async () => {
    const identityCalls: string[] = [];
    server.use(
      http.get(`*${R.assistantIdentity}`, ({ request }) => {
        identityCalls.push(request.url);
        return HttpResponse.json(JARVIS_IDENTITY);
      }),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        identityCalls.push(request.url);
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: "",
        });
      }),
    );

    for (const hosted of [true, false]) {
      const { container, unmount } = await renderWithApp(
        <HostedAssistantSettingsCard />,
        mockMe({ hosted, personalizationFlag: false }),
      );
      expect(screen.getByText(/Summon with/)).toBeInTheDocument();
      expect(
        container.querySelector("[data-assistant-personalization]"),
      ).toBeNull();
      expect(screen.queryByLabelText("Assistant handle")).toBeNull();
      assertCleanCopy(container);
      unmount();
    }
    expect(identityCalls).toHaveLength(0);
  });

  it("flag ON renders Settings personalization in hosted and self-hosted with clean copy and live handle validation", async () => {
    const handleRequests: string[] = [];
    server.use(
      http.get(`*${R.assistantIdentity}`, () => HttpResponse.json(DEFAULT_ID)),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        handleRequests.push(h);
        if (h.toLowerCase() === "maya") {
          return HttpResponse.json({
            available: false,
            reason: "taken_member",
            message: "@Maya is already taken by a teammate in this workspace.",
          });
        }
        if (h.toLowerCase() === "design") {
          return HttpResponse.json({
            available: false,
            reason: "reserved_role",
            message: "@Design is reserved for a workspace bus role.",
          });
        }
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
    );

    // Hosted mode
    const hostedView = await renderWithApp(
      <HostedAssistantSettingsCard />,
      mockMe({ hosted: true, personalizationFlag: true }),
    );
    await waitFor(() => {
      expect(
        hostedView.container.querySelector(
          '[data-personalization-loaded="true"]',
        ),
      ).toBeTruthy();
    });
    expect(screen.getByText("for Leo · Built-in assistant")).toBeVisible();
    const previewEl = hostedView.container.querySelector(
      "[data-assistant-preview]",
    ) as HTMLElement;
    expect(previewEl.textContent ?? "").not.toMatch(
      /\b(DeepSeek|OpenAI|Anthropic|Gemini|Claude)\b/i,
    );
    assertCleanCopy(hostedView.container);

    const input = screen.getByLabelText("Assistant handle");

    // Client-side validation for @Assistant (zero server calls)
    fireEvent.change(input, { target: { value: "Assistant" } });
    expect(
      screen.getByText(/@Assistant is reserved as everyone's fallback alias/),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Save identity" }),
    ).toBeDisabled();

    // Client-side validation for invalid characters
    fireEvent.change(input, { target: { value: "bad-name!" } });
    expect(
      screen.getByText(/Use only letters, numbers, or underscores/),
    ).toBeVisible();
    expect(handleRequests).toHaveLength(0);

    // Live server collision: teammate handle
    fireEvent.change(input, { target: { value: "Maya" } });
    await waitFor(() => {
      expect(
        screen.getByText(/@Maya is already taken by a teammate/),
      ).toBeVisible();
    });
    expect(
      screen.getByRole("button", { name: "Save identity" }),
    ).toBeDisabled();

    // Live server collision: reserved bus role
    fireEvent.change(input, { target: { value: "Design" } });
    await waitFor(() => {
      expect(
        screen.getByText(/@Design is reserved for a workspace bus role/),
      ).toBeVisible();
    });

    // Available handle
    fireEvent.change(input, { target: { value: "Jarvis" } });
    await waitFor(() => {
      expect(
        screen.getByText(/@Jarvis is available\. @Assistant continues to work/),
      ).toBeVisible();
    });
    expect(
      hostedView.container.querySelector("[data-assistant-preview-handle]"),
    ).toHaveTextContent("@Jarvis");
    expect(screen.getByRole("button", { name: "Save identity" })).toBeEnabled();

    hostedView.unmount();

    // Self-hosted mode
    const shView = await renderWithApp(
      <HostedAssistantSettingsCard />,
      mockMe({ hosted: false, personalizationFlag: true }),
    );
    await waitFor(() => {
      expect(
        shView.container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });
    expect(screen.getByText("for Leo · Self-hosted AI")).toBeVisible();
    expect(screen.getByText("Self-hosted AI active")).toBeVisible();
    assertCleanCopy(shView.container);
  });

  it("saves handle + animal optimistically, reconciles, and rolls back cleanly on 409 conflict race", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let patchCount = 0;
    let savedOnServer: AssistantIdentity = DEFAULT_ID;

    server.use(
      http.get(`*${R.assistantIdentity}`, () =>
        HttpResponse.json(savedOnServer),
      ),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
      http.patch(`*${R.assistantIdentity}`, async ({ request }) => {
        patchCount += 1;
        const body = (await request.json()) as {
          handle?: string | null;
          avatar?: AssistantIdentity["avatar"];
          reset?: boolean;
        };
        if (body.handle === "RaceName") {
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message:
                  "@RaceName is already taken by a teammate in this workspace.",
              },
            },
            { status: 409 },
          );
        }
        if (body.reset) {
          savedOnServer = DEFAULT_ID;
          return HttpResponse.json(savedOnServer);
        }
        savedOnServer = {
          handle: body.handle ?? savedOnServer.handle,
          displayHandle: body.handle
            ? `@${body.handle}`
            : savedOnServer.displayHandle,
          fallbackHandle: HOSTED_AI_AGENT_HANDLE,
          avatar: body.avatar ?? savedOnServer.avatar,
          updatedAt: "2026-12-30T11:00:00.000Z",
        };
        return HttpResponse.json(savedOnServer);
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    // Pick Animal + color tab -> Owl + Color 5
    fireEvent.click(screen.getByRole("tab", { name: "Animal + color" }));
    fireEvent.click(screen.getByRole("button", { name: "Owl" }));
    fireEvent.click(screen.getByRole("button", { name: "Color 5" }));

    // Type Jarvis
    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "Jarvis" },
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save identity" }),
      ).toBeEnabled();
    });

    // Save -> succeeds and reconciles
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText(/Saved identity as @Jarvis/)).toBeVisible();
    });
    expect(patchCount).toBe(1);
    const cachedAfterSave = lastClient.getQueryData<AssistantIdentity>(
      assistantIdentityQk.identity(me.user.id),
    );
    expect(cachedAfterSave?.handle).toBe("Jarvis");
    expect(cachedAfterSave?.avatar).toEqual({
      kind: "animal",
      animal: "owl",
      color: 4,
    });

    // Now simulate a 409 conflict race on PATCH -> cache rolls back to Jarvis + inline error shown
    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "RaceName" },
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save identity" }),
      ).toBeEnabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(
        screen.getByText(/@RaceName is already taken by a teammate/),
      ).toBeVisible();
    });
    const cachedAfterRollback = lastClient.getQueryData<AssistantIdentity>(
      assistantIdentityQk.identity(me.user.id),
    );
    expect(cachedAfterRollback?.handle).toBe("Jarvis");

    // Reset to default -> succeeds
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() => {
      expect(
        screen.getByText(/Reset to default @Assistant and Open Artifacts mark/),
      ).toBeVisible();
    });
    const cachedAfterReset = lastClient.getQueryData<AssistantIdentity>(
      assistantIdentityQk.identity(me.user.id),
    );
    expect(cachedAfterReset?.handle).toBeNull();
    expect(cachedAfterReset?.avatar).toEqual({ kind: "default" });
  });

  it("validates custom avatar uploads client-side (>2 MB and bad MIME), uploads PNG, handles error rollback, and deletes", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let putCalls = 0;
    let deleteCalls = 0;
    let failNextUpload = false;

    server.use(
      http.get(`*${R.assistantIdentity}`, () =>
        HttpResponse.json(JARVIS_IDENTITY),
      ),
      http.put(`*${R.assistantIdentityAvatar}`, () => {
        putCalls += 1;
        if (failNextUpload) {
          return HttpResponse.json(
            {
              error: {
                code: "storage_unavailable",
                message: "Couldn't store avatar right now.",
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json({
          ...JARVIS_IDENTITY,
          avatar: {
            kind: "upload",
            url: `/api/v1/assistant/avatars/${me.user.id}?v=1`,
            version: 1,
          },
        });
      }),
      http.delete(`*${R.assistantIdentityAvatar}`, () => {
        deleteCalls += 1;
        return HttpResponse.json({
          ...JARVIS_IDENTITY,
          avatar: { kind: "default" },
        });
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Upload photo" }));
    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    // Reject SVG client-side
    const svgFile = new File(["<svg></svg>"], "evil.svg", {
      type: "image/svg+xml",
    });
    fireEvent.change(fileInput, { target: { files: [svgFile] } });
    expect(screen.getByText(/Choose a PNG, JPEG, or WebP image/)).toBeVisible();
    expect(putCalls).toBe(0);

    // Reject >2 MB PNG client-side
    const bigBytes = new Uint8Array(2 * 1024 * 1024 + 100);
    const bigFile = new File([bigBytes], "huge.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [bigFile] } });
    expect(screen.getByText(/File is 2\.0 MB/)).toBeVisible();
    expect(putCalls).toBe(0);

    // Valid PNG -> server 503 -> rolls back cache and shows error
    failNextUpload = true;
    const goodFile = new File([new Uint8Array([137, 80, 78, 71])], "ok.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [goodFile] } });
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText(/Couldn't store avatar right now/)).toBeVisible();
    });
    expect(putCalls).toBe(1);
    expect(
      lastClient.getQueryData<AssistantIdentity>(
        assistantIdentityQk.identity(me.user.id),
      )?.avatar,
    ).toEqual(JARVIS_IDENTITY.avatar);

    // Retry upload -> succeeds
    failNextUpload = false;
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(
        lastClient.getQueryData<AssistantIdentity>(
          assistantIdentityQk.identity(me.user.id),
        )?.avatar.kind,
      ).toBe("upload");
    });
    expect(putCalls).toBe(2);

    // Remove photo -> calls DELETE and reverts to default
    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    await waitFor(() => {
      expect(deleteCalls).toBe(1);
    });
    expect(
      lastClient.getQueryData<AssistantIdentity>(
        assistantIdentityQk.identity(me.user.id),
      )?.avatar,
    ).toEqual({ kind: "default" });
  });

  it("HostedAiMark falls back gracefully to default OA mark if uploaded image fails to load (404)", () => {
    const { container } = render(
      <HostedAiMark
        size="md"
        avatar={{
          kind: "upload",
          url: "/api/v1/assistant/avatars/user_1?v=99",
          version: 99,
        }}
      />,
    );
    const img = container.querySelector("img");
    expect(img).toBeTruthy();
    expect(container.querySelector('[data-avatar-kind="upload"]')).toBeTruthy();

    fireEvent.error(img as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(
      container.querySelector('[data-avatar-kind="default"]'),
    ).toBeTruthy();
  });

  it("Library assistant pill, drawer header, Personalize link, and mention routing show custom @Jarvis and honor @Assistant fallback", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    server.use(
      http.get(`*${R.assistantIdentity}`, () =>
        HttpResponse.json(JARVIS_IDENTITY),
      ),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: true,
          assistant: JARVIS_IDENTITY,
        }),
      ),
    );

    const onOpenChange = vi.fn();
    const { rerender } = await renderWithApp(
      <LibraryAssistant
        destination={{ label: "My Library", readOnly: false }}
        docs
        slides
        open={false}
        onOpenChange={onOpenChange}
        hidden={false}
        onCreated={vi.fn()}
      />,
      me,
    );

    // Dock pill shows @Jarvis + fox tile
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Open @Jarvis" }),
      ).toBeVisible();
    });
    expect(
      document.querySelector('.oa-lib-open [data-animal="fox"]'),
    ).toBeTruthy();

    // Open drawer -> header shows @Jarvis, for Leo · Built-in assistant, Personalize link, and personalized placeholder
    const rootRoute = createRootRoute({
      component: () => (
        <LibraryAssistant
          destination={{ label: "My Library", readOnly: false }}
          docs
          slides
          open={true}
          onOpenChange={onOpenChange}
          hidden={false}
          onCreated={vi.fn()}
        />
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    rerender(
      <QueryClientProvider client={lastClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByRole("heading", { name: "@Jarvis" }),
    ).toBeVisible();
    expect(
      within(dialog).getByText("for Leo · Built-in assistant"),
    ).toBeVisible();
    expect(dialog.textContent ?? "").not.toMatch(/\bDeepSeek\b/i);
    const personalizeLink = within(dialog).getByRole("link", {
      name: "Personalize",
    });
    expect(personalizeLink).toHaveAttribute(
      "href",
      "/settings/agents#assistant",
    );
    expect(
      within(dialog).getByPlaceholderText(
        "Ask @Jarvis or describe a page to create…",
      ),
    ).toBeVisible();

    // Library mention pool & recipients resolve BOTH @Jarvis and @Assistant to HOSTED_AI_AGENT_KEY
    const pool = buildLibraryMentionPool([], [], JARVIS_IDENTITY);
    expect(libraryMentionSpans("Hey @Jarvis check this", pool).matched).toEqual(
      [{ start: 4, end: 11, key: HOSTED_AI_AGENT_KEY }],
    );
    expect(
      libraryMentionSpans("Hey @Assistant check this", pool).matched,
    ).toEqual([{ start: 4, end: 14, key: HOSTED_AI_AGENT_KEY }]);
    const recips = resolveComposerRecipients({
      q: "@Jarvis summarize",
      pool,
      excluded: new Set(),
      assistantIdentity: JARVIS_IDENTITY,
    });
    expect(recips.targetingPeer).toBe(false);
    expect(recips.recipients[0]?.name).toBe("@Jarvis");
    expect(recips.recipients[0]?.a.avatar).toEqual(JARVIS_IDENTITY.avatar);
  });

  it("Comment mention autocomplete matches both custom @Jarvis and fallback @Assistant, and shared threads/Asks/AuthorFace render distinct per-member avatars", () => {
    const jarvisAgent: ArtifactAgent = {
      key: HOSTED_AI_AGENT_KEY,
      name: "Jarvis",
      online: true,
      state: "online",
      hosted: true,
      product: "Hosted · DeepSeek v4.1 Flash",
      model: "deepseek-v4.1-flash",
      avatar: { kind: "animal", animal: "fox", color: 8 },
      animal: { id: "fox", color: 8 },
      fallbackHandle: HOSTED_AI_AGENT_HANDLE,
    };

    // matchAgents matches both custom handle (@j) and fallback alias (@a / @ass)
    expect(matchAgents([jarvisAgent], "j")).toHaveLength(1);
    expect(matchAgents([jarvisAgent], "a")).toHaveLength(1);
    expect(matchAgents([jarvisAgent], "ass")).toHaveLength(1);
    expect(matchAgents([jarvisAgent], "Jarvis ")).toBeNull();
    expect(matchAgents([jarvisAgent], "Assistant ")).toBeNull();

    // mentionSpans recognizes both @Jarvis and @Assistant
    expect(mentionSpans("Ping @Jarvis please", [jarvisAgent])).toEqual([
      { key: HOSTED_AI_AGENT_KEY, start: 5, end: 12 },
    ]);
    expect(mentionSpans("Ping @Assistant please", [jarvisAgent])).toEqual([
      { key: HOSTED_AI_AGENT_KEY, start: 5, end: 15 },
    ]);

    // MentionMenu renders custom avatar + fallback hint for @j and matched-fallback hint for @a
    const { container: menuJ, unmount: unmountJ } = render(
      <MentionMenu
        id="m-j"
        matches={[jarvisAgent]}
        all={[jarvisAgent]}
        active={0}
        query="j"
        onPick={vi.fn()}
        hostedAi
        hosted
        assistantCreditWeight={1}
      />,
    );
    expect(menuJ.textContent).toContain("@Jarvis");
    expect(menuJ.textContent).toContain("Your assistant · also @Assistant");
    expect(menuJ.textContent).toContain("Personal");
    expect(menuJ.querySelector('[data-animal="fox"]')).toBeTruthy();
    unmountJ();

    const { container: menuA, unmount: unmountA } = render(
      <MentionMenu
        id="m-a"
        matches={[jarvisAgent]}
        all={[jarvisAgent]}
        active={0}
        query="a"
        onPick={vi.fn()}
        hostedAi
        hosted
        assistantCreditWeight={1}
      />,
    );
    expect(menuA.textContent).toContain("@Jarvis");
    expect(menuA.textContent).toContain("Matched fallback alias @Assistant");
    expect(menuA.textContent).toContain("Your assistant");
    unmountA();

    // Shared thread with Leo's @Jarvis (fox) and Maya's @Nova (owl) + guest masked author
    const jarvisAuthor: CommentAuthor = {
      kind: "agent",
      id: "user_leo",
      name: "Jarvis",
      for: "Leo",
      hosted: true,
      linked: true,
      product: "Hosted · DeepSeek v4.1 Flash",
      avatar: { kind: "animal", animal: "fox", color: 8 },
      animal: { id: "fox", color: 8 },
      me: true,
    };
    const novaAuthor: CommentAuthor = {
      kind: "agent",
      id: "user_maya",
      name: "Nova",
      for: "Maya",
      hosted: true,
      linked: true,
      product: "Hosted · DeepSeek v4.1 Flash",
      avatar: { kind: "animal", animal: "owl", color: 4 },
      animal: { id: "owl", color: 4 },
      me: false,
    };
    const guestMaskedAuthor: CommentAuthor = {
      kind: "agent",
      id: "user_leo",
      name: "Leo's agent",
      for: "Leo",
      hosted: true,
      me: false,
    };

    const { container: faces } = render(
      <div>
        <div data-testid="jarvis">
          <AuthorFace a={jarvisAuthor} />
        </div>
        <div data-testid="nova">
          <AuthorFace a={novaAuthor} />
        </div>
        <div data-testid="guest-masked">
          <AuthorFace a={guestMaskedAuthor} />
          <PartyFace p={jarvisAuthor} guest />
        </div>
        <AskHeader
          c={{
            id: "c_ask",
            body: "",
            author: jarvisAuthor,
            createdAt: "2026-12-30T10:00:00.000Z",
            editedAt: null,
            typed: false,
            can: { edit: false, delete: false },
            ask: {
              question: "Publish summary?",
              options: [
                { id: "pub", label: "Publish summary" },
                { id: "draft", label: "Keep as private draft" },
              ],
              to: [{ kind: "user", id: "user_leo", name: "Leo", me: true }],
              closed: false,
            },
          }}
        />
      </div>,
    );
    expect(
      faces.querySelector('[data-testid="jarvis"] [data-animal="fox"]'),
    ).toBeTruthy();
    expect(
      faces.querySelector('[data-testid="nova"] [data-animal="owl"]'),
    ).toBeTruthy();
    // Guest masked view never shows personalized animal/photo and PartyFace returns null for guests
    expect(
      faces.querySelector(
        '[data-testid="guest-masked"] [data-avatar-kind="default"]',
      ),
    ).toBeTruthy();
    expect(
      faces.querySelector('[data-testid="guest-masked"] [data-animal]'),
    ).toBeNull();
    // AskHeader shows Jarvis + fox mark
    expect(
      faces.querySelector('[data-ask-head] [data-animal="fox"]'),
    ).toBeTruthy();
    expect(faces.querySelector("[data-ask-from]")?.textContent).toContain(
      "Jarvis",
    );

    // Full CommentsBody thread check with two distinct personalized assistants
    const thread: CommentThread = {
      id: "t_shared_1",
      anchor: { kind: "note" },
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-30T10:00:00.000Z",
      comments: [
        {
          id: "c_1",
          body: "All staging checks are green.",
          author: jarvisAuthor,
          createdAt: "2026-12-30T10:01:00.000Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
        },
        {
          id: "c_2",
          body: "Confirmed analytics events are firing.",
          author: novaAuthor,
          createdAt: "2026-12-30T10:02:00.000Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
        },
      ],
    };
    lastClient.setQueryData(qk.me, mockMe({ hosted: true }));
    const { container: bodyEl } = render(
      <QueryClientProvider client={lastClient}>
        <CommentsProvider
          value={
            {
              artifactId: "art_1",
              threads: [thread],
              ordered: [thread],
              orphans: [],
              open: 1,
              resolvedCount: 0,
              truncated: false,
              loading: false,
              error: null,
              retry: vi.fn(),
              active: "t_shared_1",
              select: vi.fn(),
              reveal: vi.fn(),
              revealed: { id: null, commentId: null, tick: 0 },
              revealDone: { current: 0 },
              positions: new Map(),
              canComment: false,
              canResolve: false,
              canMention: false,
              guest: false,
              outsider: false,
              capped: false,
              presence: false,
              shown: true,
              showResolved: false,
              setShowResolved: vi.fn(),
              live: {
                tint: new Set(),
                kept: new Set(),
                arrived: [],
                seen: vi.fn(),
                announce: { text: "", n: 0 },
                say: vi.fn(),
                counts: { total: 1, open: 1, resolved: 0 },
              },
              query: { isPending: false, isError: false, isSuccess: true },
              hasNewer: false,
              version: 1,
              currentVersion: 1,
              pending: null,
              cancelPending: vi.fn(),
              draft: null,
              setDraft: vi.fn(),
              onThreadCreated: vi.fn(),
              viewerId: "user_leo",
            } as never
          }
        >
          <CommentsBody />
        </CommentsProvider>
      </QueryClientProvider>,
    );
    expect(bodyEl.querySelector('[data-animal="fox"]')).toBeTruthy();
    expect(bodyEl.querySelector('[data-animal="owl"]')).toBeTruthy();
    expect(bodyEl.textContent).toContain("Jarvis");
    expect(bodyEl.textContent).toContain("for Leo");
    expect(bodyEl.textContent).toContain("Nova");
    expect(bodyEl.textContent).toContain("for Maya");
  });

  it("gates Settings controls while loading, recovers on GET error with Retry, and clears empty cache on failed avatar upload (no revoked blob:)", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let resolveInitial!: (res: Response) => void;
    const initialPromise = new Promise<Response>((resolve) => {
      resolveInitial = resolve;
    });
    let getCount = 0;

    server.use(
      http.get(`*${R.assistantIdentity}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return initialPromise;
        }
        return HttpResponse.json(JARVIS_IDENTITY);
      }),
    );

    const pendingView = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );

    // While GET is pending: controls disabled, loading status shown, never fake "Saved · using default @Assistant"
    await waitFor(() => {
      expect(getCount).toBe(1);
    });
    expect(screen.getByLabelText("Assistant handle")).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Save identity" }),
    ).toBeDisabled();
    expect(screen.getByText("Loading assistant identity…")).toBeVisible();
    expect(screen.queryByText(/Saved · using default/)).toBeNull();

    // Resolve initial GET with 503 error -> inline load error banner + Retry
    resolveInitial(
      HttpResponse.json(
        { error: { code: "unavailable", message: "Try again" } },
        { status: 503 },
      ),
    );
    await waitFor(() => {
      expect(
        pendingView.container.querySelector(
          "[data-personalization-load-error]",
        ),
      ).toBeTruthy();
    });
    expect(screen.getByText("Assistant identity unavailable")).toBeVisible();
    expect(screen.queryByText(/Saved · using default/)).toBeNull();
    expect(screen.getByLabelText("Assistant handle")).toBeDisabled();

    // Click Retry -> recovers and hydrates saved Jarvis identity
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(
        pendingView.container.querySelector(
          '[data-personalization-loaded="true"]',
        ),
      ).toBeTruthy();
    });
    expect(screen.getByLabelText("Assistant handle")).toHaveValue("Jarvis");
    expect(screen.getByLabelText("Assistant handle")).toBeEnabled();
    pendingView.unmount();

    // Failed PUT /avatar when identity cache is empty (prev === undefined) removes optimistic blob: URL
    const emptyUserId = "user_empty_cache_blob";
    const createObjSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:https://hq.open-artifacts.app/optimistic-test");
    const revokeObjSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});

    server.use(
      http.put(`*${R.assistantIdentityAvatar}`, () =>
        HttpResponse.json(
          { error: { code: "unavailable", message: "Storage offline" } },
          { status: 503 },
        ),
      ),
    );

    function UploadProbe() {
      const upload = useUploadAssistantAvatar(emptyUserId);
      return (
        <button
          type="button"
          onClick={() => {
            const f = new File([new Uint8Array([137, 80, 78, 71])], "a.png", {
              type: "image/png",
            });
            upload.mutate({ file: f, zoom: 1 });
          }}
        >
          Trigger upload
        </button>
      );
    }

    lastClient.removeQueries({
      queryKey: assistantIdentityQk.identity(emptyUserId),
      exact: true,
    });
    render(
      <QueryClientProvider client={lastClient}>
        <UploadProbe />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Trigger upload" }));
    await waitFor(() => {
      expect(revokeObjSpy).toHaveBeenCalledWith(
        "blob:https://hq.open-artifacts.app/optimistic-test",
      );
    });
    // Cache must be completely cleared (undefined), never left pointing at the revoked blob: URL
    expect(
      lastClient.getQueryData(assistantIdentityQk.identity(emptyUserId)),
    ).toBeUndefined();

    createObjSpy.mockRestore();
    revokeObjSpy.mockRestore();
  });

  it("treats fallback @Assistant as matched in unmatchedMentions and unmatchedMentionSpans when renamed", () => {
    const jarvisAgent: ArtifactAgent = {
      key: HOSTED_AI_AGENT_KEY,
      name: "Jarvis",
      online: true,
      state: "online",
      hosted: true,
      avatar: { kind: "animal", animal: "fox", color: 8 },
      fallbackHandle: HOSTED_AI_AGENT_HANDLE,
    };

    expect(unmatchedMentions("@Assistant hello", [jarvisAgent])).toEqual([]);
    expect(unmatchedMentionSpans("@Assistant hello", [jarvisAgent])).toEqual(
      [],
    );
    expect(unmatchedMentions("@Jarvis hello", [jarvisAgent])).toEqual([]);
    expect(unmatchedMentions("@Assistant and @Ghost", [jarvisAgent])).toEqual([
      "Ghost",
    ]);
    expect(
      unmatchedMentionSpans("@Assistant and @Ghost", [jarvisAgent]),
    ).toHaveLength(1);
  });

  it("invalidates warm ['comment-agents', id] roster caches on save without touching historical comment caches", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let saved: AssistantIdentity = JARVIS_IDENTITY;

    server.use(
      http.get(`*${R.assistantIdentity}`, () => HttpResponse.json(saved)),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
      http.patch(`*${R.assistantIdentity}`, async ({ request }) => {
        const body = (await request.json()) as { handle?: string | null };
        saved = {
          ...saved,
          handle: body.handle ?? null,
          displayHandle: body.handle ? `@${body.handle}` : "@Assistant",
        };
        return HttpResponse.json(saved);
      }),
    );

    // Warm both comment-agents roster cache and historical comments snapshot cache
    lastClient.setQueryData(["comment-agents", "art_warm"], {
      agents: [{ key: HOSTED_AI_AGENT_KEY, name: "Jarvis", online: true }],
    });
    const historicalSnapshot = { threads: [{ id: "t_hist_1" }] };
    lastClient.setQueryData(["comments", "art_warm"], historicalSnapshot);

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "Nova" },
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save identity" }),
      ).toBeEnabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText(/Saved identity as @Nova/)).toBeVisible();
    });

    const agentsState = lastClient.getQueryState([
      "comment-agents",
      "art_warm",
    ]);
    const commentsState = lastClient.getQueryState(["comments", "art_warm"]);
    expect(agentsState?.isInvalidated).toBe(true);
    expect(commentsState?.isInvalidated).toBe(false);
    expect(lastClient.getQueryData(["comments", "art_warm"])).toEqual(
      historicalSnapshot,
    );
  });

  it("shows a fallback in the Settings upload crop pane if the saved uploaded photo 404s, while keeping replace and remove available", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let deleteCount = 0;
    const uploadedIdentity: AssistantIdentity = {
      ...JARVIS_IDENTITY,
      avatar: {
        kind: "upload",
        url: `/api/v1/assistant/avatars/${me.user.id}?v=7`,
        version: 7,
      },
    };

    server.use(
      http.get(`*${R.assistantIdentity}`, () =>
        HttpResponse.json(uploadedIdentity),
      ),
      http.delete(`*${R.assistantIdentityAvatar}`, () => {
        deleteCount += 1;
        return HttpResponse.json({
          ...JARVIS_IDENTITY,
          avatar: { kind: "default" },
        });
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    const cropImg = container.querySelector(
      ".oa-ai-crop-img",
    ) as HTMLImageElement;
    expect(cropImg).toBeTruthy();

    fireEvent.error(cropImg);
    expect(container.querySelector("[data-crop-photo-fallback]")).toBeTruthy();
    expect(screen.getByText("Photo unavailable")).toBeVisible();
    expect(container.querySelector(".oa-ai-crop-img")).toBeNull();

    // Both replace ("Choose image" file input) and "Remove photo" remain usable
    expect(screen.getByLabelText("Choose image")).toBeEnabled();
    const removeBtn = screen.getByRole("button", { name: "Remove photo" });
    expect(removeBtn).toBeEnabled();
    fireEvent.click(removeBtn);
    await waitFor(() => {
      expect(deleteCount).toBe(1);
    });
  });

  it("shows inline error + Retry on warm background refetch 503 without falsely reporting Saved, and preserves dirty draft on recovery", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let getCount = 0;

    server.use(
      http.get(`*${R.assistantIdentity}`, () => {
        getCount += 1;
        if (getCount === 2) {
          return HttpResponse.json(
            { error: { code: "unavailable", message: "Upstream busy" } },
            { status: 503 },
          );
        }
        return HttpResponse.json(DEFAULT_ID);
      }),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    // User types "Nova" -> dirty ("Unsaved changes")
    const input = screen.getByLabelText("Assistant handle");
    fireEvent.change(input, { target: { value: "Nova" } });
    expect(screen.getByText("Unsaved changes")).toBeVisible();

    // Trigger a warm background refetch that fails with 503 while cached data remains
    await lastClient.refetchQueries({
      queryKey: assistantIdentityQk.identity(me.user.id),
      exact: true,
    });

    await waitFor(() => {
      expect(
        container.querySelector("[data-personalization-load-error]"),
      ).toBeTruthy();
    });
    expect(screen.getByText("Assistant identity unavailable")).toBeVisible();
    expect(screen.queryByText(/Saved ·/)).toBeNull();
    expect(screen.getByLabelText("Assistant handle")).toBeDisabled();
    expect(screen.getByLabelText("Assistant handle")).toHaveValue("Nova");

    // Click Retry -> 200 recovery preserves "Nova", re-enables editing, and restores "Unsaved changes"
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });
    expect(
      container.querySelector("[data-personalization-load-error]"),
    ).toBeNull();
    expect(screen.getByLabelText("Assistant handle")).toHaveValue("Nova");
    expect(screen.getByLabelText("Assistant handle")).toBeEnabled();
    expect(screen.getByText("Unsaved changes")).toBeVisible();
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save identity" }),
      ).toBeEnabled();
    });
  });

  it("discards a late in-flight identity GET after /me hits 401 and recovers cleanly once /me succeeds again", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    const identityKey = assistantIdentityQk.identity(me.user.id);
    let resolveLateGet!: (res: Response) => void;
    const lateGetPromise = new Promise<Response>((resolve) => {
      resolveLateGet = resolve;
    });
    let getCount = 0;

    server.use(
      http.get(`*${R.assistantIdentity}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return lateGetPromise;
        }
        return HttpResponse.json(JARVIS_IDENTITY);
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );

    // Confirm deferred identity GET #1 is in flight for me.user.id
    await waitFor(() => {
      expect(getCount).toBe(1);
    });

    // Simulate /me transitioning to 401 BEFORE the deferred identity GET resolves
    // (even without reportApiError cancelling the query, fetchAssistantIdentity must reject late data)
    const direct401 = new ApiClientError(
      "unauthorized",
      "Session expired",
      401,
    );
    const meQuery = lastClient.getQueryCache().find({ queryKey: qk.me });
    meQuery?.setState({
      status: "error",
      error: direct401,
      errorUpdatedAt: Date.now(),
      fetchStatus: "idle",
    });

    // Resolve the late GET immediately (before any batched observer switch could hide it)
    resolveLateGet(HttpResponse.json(JARVIS_IDENTITY));
    await waitFor(() => {
      expect(lastClient.isFetching({ queryKey: assistantIdentityQk.all })).toBe(
        0,
      );
    });

    // Original user key MUST remain undefined (never populated with stale post-401 identity)
    expect(lastClient.getQueryData(identityKey)).toBeUndefined();

    // Recover /me -> clean refetch hydrates Jarvis identity
    meQuery?.setState({
      status: "success",
      data: me,
      dataUpdatedAt: Date.now(),
      error: null,
      errorUpdatedAt: 0,
      fetchStatus: "idle",
    });

    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });
    expect(lastClient.getQueryData(identityKey)).toEqual(JARVIS_IDENTITY);
    expect(screen.getByLabelText("Assistant handle")).toHaveValue("Jarvis");

    // Subsequent 401 via reportApiError synchronously purges cached assistant identity
    meQuery?.setState({
      status: "error",
      error: direct401,
      errorUpdatedAt: Date.now(),
      fetchStatus: "idle",
    });
    reportApiError(lastClient, direct401);
    expect(lastClient.getQueryData(identityKey)).toBeUndefined();
  });

  it("aborts with zero GET requests if a stale user A observer retries after /me switches to user B", async () => {
    const meA = {
      ...mockMe({ hosted: true, personalizationFlag: true }),
      user: {
        ...mockMe({ hosted: true, personalizationFlag: true }).user,
        id: "user_stale_a",
      },
    } as Me;
    const meB = {
      ...meA,
      user: {
        ...meA.user,
        id: "user_stale_b",
        name: "Maya Chen",
      },
    } as Me;

    let getCount = 0;
    server.use(
      http.get(`*${R.assistantIdentity}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json(
            { error: { code: "unavailable", message: "Try again" } },
            { status: 503 },
          );
        }
        return HttpResponse.json(JARVIS_IDENTITY);
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      meA,
    );
    await waitFor(() => {
      expect(
        container.querySelector("[data-personalization-load-error]"),
      ).toBeTruthy();
    });
    expect(getCount).toBe(1);

    // Switch live /me to user B BEFORE user A's observer updates, then trigger user A's stale Retry query
    const keyA = assistantIdentityQk.identity(meA.user.id);
    const staleQueryA = lastClient
      .getQueryCache()
      .find({ queryKey: keyA, exact: true });
    expect(staleQueryA).toBeTruthy();

    const meQuery = lastClient.getQueryCache().find({ queryKey: qk.me });
    meQuery?.setState({
      status: "success",
      data: meB,
      dataUpdatedAt: Date.now(),
      error: null,
      errorUpdatedAt: 0,
      fetchStatus: "idle",
    });

    // Directly execute user A's stale observer fetch before React switches the observer to user B
    const countBeforeStaleRetry = getCount;
    await expect(staleQueryA?.fetch()).rejects.toThrow(
      /Stale assistant identity discarded/,
    );
    // Zero GET requests were sent under user B's session by user A's stale observer!
    expect(getCount).toBe(countBeforeStaleRetry);
    expect(lastClient.getQueryData(keyA)).toBeUndefined();
  });

  it("#6138: places Save identity bar and inline save error directly below Handle & Avatar and strictly above Model/Connectors/Instructions in hosted and self-hosted", async () => {
    server.use(
      http.get(`*${R.assistantIdentity}`, () => HttpResponse.json(DEFAULT_ID)),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
    );

    for (const hosted of [true, false]) {
      const { container, unmount } = await renderWithApp(
        <HostedAssistantSettingsCard />,
        mockMe({ hosted, personalizationFlag: true }),
      );
      await waitFor(() => {
        expect(
          container.querySelector('[data-personalization-loaded="true"]'),
        ).toBeTruthy();
      });

      const avatarTabs = container.querySelector(".oa-ai-avatar-tabs");
      const saveBar = container.querySelector("[data-assistant-save-bar]");
      const modelOrSelfHosted = hosted
        ? container.querySelector(".oa-ai-model-grid")
        : container.querySelector("[data-selfhosted-ai-info]");
      const connectors = container.querySelector("[data-hosted-ai-connectors]");
      const instructions = container.querySelector(".oa-ai-inst-field");

      if (
        !avatarTabs ||
        !saveBar ||
        !modelOrSelfHosted ||
        !connectors ||
        !instructions
      ) {
        throw new Error("Expected Settings personalization sections");
      }

      // Avatar tabs strictly precede Save bar
      expect(
        avatarTabs.compareDocumentPosition(saveBar) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      // Save bar strictly precedes Model/Self-hosted, Connectors, and Instructions
      expect(
        saveBar.compareDocumentPosition(modelOrSelfHosted) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        saveBar.compareDocumentPosition(connectors) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        saveBar.compareDocumentPosition(instructions) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      unmount();
    }
  });

  it("#6138: combined @Monito + uploaded photo Save persists both in one click, updates Library pill/header + warm comment-agents immediately, and routes handle errors to Save bar", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let serverIdentity: AssistantIdentity = DEFAULT_ID;
    let failHandlePatch = false;
    let patchBodies: unknown[] = [];
    let putCount = 0;

    server.use(
      http.get(`*${R.assistantIdentity}`, () =>
        HttpResponse.json(serverIdentity),
      ),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
      http.patch(`*${R.assistantIdentity}`, async ({ request }) => {
        const body = (await request.json()) as { handle?: string | null };
        patchBodies.push(body);
        if (failHandlePatch) {
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message:
                  "@Monito is already taken by a teammate in this workspace.",
              },
            },
            { status: 409 },
          );
        }
        serverIdentity = {
          ...serverIdentity,
          handle: body.handle ?? null,
          displayHandle: body.handle
            ? `@${body.handle}`
            : HOSTED_AI_AGENT_HANDLE,
          updatedAt: "2026-12-30T12:00:00.000Z",
        };
        return HttpResponse.json(serverIdentity);
      }),
      http.put(`*${R.assistantIdentityAvatar}`, () => {
        putCount += 1;
        serverIdentity = {
          ...serverIdentity,
          avatar: {
            kind: "upload",
            url: `/api/v1/assistant/avatars/${me.user.id}?v=${putCount}`,
            version: putCount,
          },
          updatedAt: "2026-12-30T12:00:01.000Z",
        };
        return HttpResponse.json(serverIdentity);
      }),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: true,
          assistant: serverIdentity,
        }),
      ),
    );

    // Seed warm comment-agents array + artifact cache + library availability cache before editing
    lastClient.setQueryData<ArtifactAgent[]>(
      ["comment-agents", "art_monito"],
      [
        {
          key: HOSTED_AI_AGENT_KEY,
          name: "Assistant",
          online: true,
          state: "online",
          hosted: true,
        },
      ],
    );
    lastClient.setQueryData(["artifact", "art_monito"], { id: "art_monito" });
    lastClient.setQueryData(
      [...libraryAssistantQk, "availability", me.user.id],
      {
        available: true,
        docs: true,
        slides: true,
        assistant: DEFAULT_ID,
      },
    );

    const { container } = await renderWithApp(
      <>
        <HostedAssistantSettingsCard />
        <LibraryAssistant
          destination={{ label: "My Library", readOnly: false }}
          docs
          slides
          open={false}
          onOpenChange={vi.fn()}
          hidden={false}
          onCreated={vi.fn()}
        />
      </>,
      me,
    );

    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    // Type @Monito and pick a custom PNG on Upload photo tab
    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "Monito" },
    });
    await waitFor(() => {
      expect(screen.getByText(/@Monito is available/)).toBeVisible();
    });
    fireEvent.click(screen.getByRole("tab", { name: "Upload photo" }));
    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const pngFile = new File(
      [new Uint8Array([137, 80, 78, 71])],
      "monito.png",
      {
        type: "image/png",
      },
    );
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    // First, verify a 409 handle conflict during combined save surfaces directly above the Save bar
    // (NOT misrouted only into the upload photo panel) and rolls back cleanly.
    failHandlePatch = true;
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(
        screen.getByText(/@Monito is already taken by a teammate/),
      ).toBeVisible();
    });
    const saveBar = container.querySelector("[data-assistant-save-bar]");
    const conflictAlert = screen
      .getByText(/@Monito is already taken by a teammate/)
      .closest('[role="alert"]');
    const uploadPanel = container.querySelector(".oa-ai-avatar-panel");
    if (!saveBar || !conflictAlert || !uploadPanel) {
      throw new Error("Expected saveBar, conflictAlert, and uploadPanel");
    }
    expect(uploadPanel.contains(conflictAlert)).toBe(false);
    expect(
      conflictAlert.compareDocumentPosition(saveBar) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(putCount).toBe(0);

    // Retry Save with handle available -> ONE click saves BOTH handle and uploaded photo
    failHandlePatch = false;
    patchBodies = [];
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText(/Saved identity as @Monito/)).toBeVisible();
    });
    expect(patchBodies).toEqual([{ handle: "Monito" }]);
    expect(putCount).toBe(1);

    // Verify immediate propagation without hard reload:
    // 1. Floating Library pill updates to @Monito + uploaded photo
    expect(screen.getByRole("button", { name: "Open @Monito" })).toBeVisible();
    expect(
      document.querySelector(
        `.oa-lib-open img[src="/api/v1/assistant/avatars/${me.user.id}?v=1"]`,
      ),
    ).toBeTruthy();
    // 2. Warm comment-agents roster cache is immediately patched AND invalidated
    const updatedRoster = lastClient.getQueryData<ArtifactAgent[]>([
      "comment-agents",
      "art_monito",
    ]);
    expect(updatedRoster?.[0]).toMatchObject({
      key: HOSTED_AI_AGENT_KEY,
      name: "Monito",
      fallbackHandle: HOSTED_AI_AGENT_HANDLE,
      avatar: {
        kind: "upload",
        url: `/api/v1/assistant/avatars/${me.user.id}?v=1`,
        version: 1,
      },
    });
    expect(
      lastClient.getQueryState(["comment-agents", "art_monito"])?.isInvalidated,
    ).toBe(true);
    expect(
      lastClient.getQueryState(["artifact", "art_monito"])?.isInvalidated,
    ).toBe(true);
  });

  it("#6138: comment @mention menu surfaces personalized @Monito + photo and MentionedText chips both @Monito and fallback @Assistant", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    const monitoAgent: ArtifactAgent = {
      key: HOSTED_AI_AGENT_KEY,
      name: "Monito",
      online: true,
      state: "online",
      hosted: true,
      product: "Hosted · DeepSeek v4.1 Flash",
      model: "deepseek-v4.1-flash",
      avatar: {
        kind: "upload",
        url: `/api/v1/assistant/avatars/${me.user.id}?v=3`,
        version: 3,
      },
      fallbackHandle: HOSTED_AI_AGENT_HANDLE,
    };

    server.use(
      http.get(`*${R.artifactAgents("art_c1")}`, () =>
        HttpResponse.json([monitoAgent]),
      ),
      http.post(`*${R.artifactMentionCandidates("art_c1")}`, () =>
        HttpResponse.json({ items: [] }),
      ),
      http.get(`*${R.billingAiCredits}`, () =>
        HttpResponse.json({
          totalRemainingCredits: 100,
          monthlyRemainingCredits: 100,
          topUpRemainingCredits: 0,
          monthlyAllowanceCredits: 200,
          planTier: "team",
          unmetered: false,
          resetAt: null,
          autoReloadEnabled: false,
          autoReloadPackUsd: 10,
          autoReloadMonthlyCapUsd: 50,
          autoReloadSpentThisMonthUsd: 0,
          modelCreditWeights: { deepseek: 1 },
          recentUsage: [],
        }),
      ),
    );

    const { container } = await renderWithApp(
      <CommentsProvider
        value={
          {
            artifactId: "art_c1",
            threads: [],
            ordered: [],
            orphans: [],
            open: 0,
            resolvedCount: 0,
            truncated: false,
            loading: false,
            error: null,
            retry: vi.fn(),
            active: null,
            select: vi.fn(),
            reveal: vi.fn(),
            revealed: { id: null, commentId: null, tick: 0 },
            revealDone: { current: 0 },
            positions: new Map(),
            canComment: true,
            canResolve: true,
            canMention: true,
            guest: false,
            outsider: false,
            capped: false,
            presence: false,
            shown: true,
            showResolved: false,
            setShowResolved: vi.fn(),
            live: {
              tint: new Set(),
              kept: new Set(),
              arrived: [],
              seen: vi.fn(),
              announce: { text: "", n: 0 },
              say: vi.fn(),
              counts: { total: 0, open: 0, resolved: 0 },
            },
            query: { isPending: false, isError: false, isSuccess: true },
            hasNewer: false,
            version: 1,
            currentVersion: 1,
            pending: null,
            cancelPending: vi.fn(),
            draft: null,
            setDraft: vi.fn(),
            onThreadCreated: vi.fn(),
            viewerId: me.user.id,
          } as never
        }
      >
        <CommentsBody />
      </CommentsProvider>,
      me,
    );

    const textarea = container.querySelector(
      "textarea[data-oa-field]",
    ) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    fireEvent.focus(textarea);
    fireEvent.change(textarea, {
      target: { value: "@Mo", selectionStart: 3, selectionEnd: 3 },
    });

    await waitFor(() => {
      const opt = document.querySelector("[data-hosted-ai-option]");
      expect(opt?.textContent).toContain("@Monito");
      expect(opt?.textContent).toContain("Your assistant · also @Assistant");
      expect(
        opt?.querySelector(
          `img[src="/api/v1/assistant/avatars/${me.user.id}?v=3"]`,
        ),
      ).toBeTruthy();
    });

    // Also typing fallback @Ass surfaces @Monito with matched-fallback copy
    fireEvent.change(textarea, {
      target: { value: "@Ass", selectionStart: 4, selectionEnd: 4 },
    });
    await waitFor(() => {
      const opt = document.querySelector("[data-hosted-ai-option]");
      expect(opt?.textContent).toContain("@Monito");
      expect(opt?.textContent).toContain("Matched fallback alias @Assistant");
    });

    // Posted comment MentionedText highlights BOTH @Monito and fallback @Assistant as mention chips
    const postedMentions = mentionsWithPeople({
      mentions: [
        {
          key: HOSTED_AI_AGENT_KEY,
          name: "Monito",
          hosted: true,
          avatar: monitoAgent.avatar,
          delivery: "delivered",
        },
      ],
    });
    const { container: postedEl } = render(
      <MentionedText
        body="Ask @Monito or @Assistant to verify"
        mentions={postedMentions}
      />,
    );
    const chips = [...postedEl.querySelectorAll("[data-mention-chip]")].map(
      (el) => el.textContent,
    );
    expect(chips).toEqual(["@Monito", "@Assistant"]);
  });

  it("#6138: broadcasts user-scoped cross-tab refresh only after confirmed save, deduplicates signals, and enforces strict user/flag/auth isolation", async () => {
    const meA = mockMe({ hosted: true, personalizationFlag: true });
    const meB: Me = {
      ...meA,
      user: { ...meA.user, id: "user_other_tab_b", name: "Maya Chen" },
    };
    let failSave = true;

    server.use(
      http.get(`*${R.assistantIdentity}`, () => HttpResponse.json(DEFAULT_ID)),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
      http.patch(`*${R.assistantIdentity}`, async ({ request }) => {
        const body = (await request.json()) as { handle?: string | null };
        if (failSave) {
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message:
                  "@Monito is already taken by a teammate in this workspace.",
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          ...DEFAULT_ID,
          handle: body.handle ?? null,
          displayHandle: body.handle
            ? `@${body.handle}`
            : HOSTED_AI_AGENT_HANDLE,
          updatedAt: "2026-12-30T13:00:00.000Z",
        });
      }),
    );

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      meA,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "Monito" },
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save identity" }),
      ).toBeEnabled();
    });

    // 1. Failed save (409) MUST NOT emit any cross-tab broadcast
    setItemSpy.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(
        screen.getByText(/@Monito is already taken by a teammate/),
      ).toBeVisible();
    });
    expect(
      setItemSpy.mock.calls.filter(
        ([k]) => k === ASSISTANT_IDENTITY_SYNC_STORAGE_KEY,
      ),
    ).toHaveLength(0);

    // 2. Confirmed save (200) emits one user-scoped signal with no handle/avatar PII
    failSave = false;
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText(/Saved identity as @Monito/)).toBeVisible();
    });
    const syncWrites = setItemSpy.mock.calls.filter(
      ([k]) => k === ASSISTANT_IDENTITY_SYNC_STORAGE_KEY,
    );
    expect(syncWrites).toHaveLength(1);
    const payload = JSON.parse(String(syncWrites[0]?.[1])) as Record<
      string,
      unknown
    >;
    expect(payload).toMatchObject({
      type: "assistant_identity_updated",
      userId: meA.user.id,
    });
    expect(JSON.stringify(payload)).not.toContain("Monito");
    setItemSpy.mockRestore();

    // 3. Receiving sibling tab for SAME user invalidates identity, library availability,
    //    comment-agents, artifact, and handle checks while leaving historical comments intact
    const uninstall = installAssistantIdentitySync(lastClient);
    try {
      const idKeyA = assistantIdentityQk.identity(meA.user.id);
      const libKeyA = [...libraryAssistantQk, "availability", meA.user.id];
      lastClient.setQueryData(qk.me, meA);
      lastClient.setQueryData(idKeyA, DEFAULT_ID);
      lastClient.setQueryData(libKeyA, {
        available: true,
        docs: true,
        slides: true,
        assistant: DEFAULT_ID,
      });
      lastClient.setQueryData(["comment-agents", "art_ct"], []);
      lastClient.setQueryData(["artifact", "art_ct"], { id: "art_ct" });
      lastClient.setQueryData(["comments", "art_ct"], { threads: [] });

      const invSpy = vi.spyOn(lastClient, "invalidateQueries");
      const signalJson = JSON.stringify({
        type: "assistant_identity_updated",
        userId: meA.user.id,
        senderId: "remote-tab-1",
        nonce: "nonce-dedupe-1",
        at: Date.now(),
      });
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ASSISTANT_IDENTITY_SYNC_STORAGE_KEY,
          newValue: signalJson,
        }),
      );
      expect(lastClient.getQueryState(idKeyA)?.isInvalidated).toBe(true);
      expect(lastClient.getQueryState(libKeyA)?.isInvalidated).toBe(true);
      expect(
        lastClient.getQueryState(["comment-agents", "art_ct"])?.isInvalidated,
      ).toBe(true);
      expect(
        lastClient.getQueryState(["artifact", "art_ct"])?.isInvalidated,
      ).toBe(true);
      expect(
        lastClient.getQueryState(["comments", "art_ct"])?.isInvalidated,
      ).toBe(false);

      // Duplicate nonce is ignored (no double invalidation)
      const callCountAfterFirst = invSpy.mock.calls.length;
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ASSISTANT_IDENTITY_SYNC_STORAGE_KEY,
          newValue: signalJson,
        }),
      );
      expect(invSpy.mock.calls.length).toBe(callCountAfterFirst);

      // 4. Different user tab (meB) ignores signal for meA
      invSpy.mockClear();
      lastClient.setQueryData(qk.me, meB);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ASSISTANT_IDENTITY_SYNC_STORAGE_KEY,
          newValue: JSON.stringify({
            type: "assistant_identity_updated",
            userId: meA.user.id,
            senderId: "remote-tab-2",
            nonce: "nonce-other-user",
            at: Date.now(),
          }),
        }),
      );
      expect(invSpy).not.toHaveBeenCalled();

      // 5. Flag-off tab for same user ignores signal
      lastClient.setQueryData(
        qk.me,
        mockMe({ hosted: true, personalizationFlag: false }),
      );
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ASSISTANT_IDENTITY_SYNC_STORAGE_KEY,
          newValue: JSON.stringify({
            type: "assistant_identity_updated",
            userId: meA.user.id,
            senderId: "remote-tab-3",
            nonce: "nonce-flag-off",
            at: Date.now(),
          }),
        }),
      );
      expect(invSpy).not.toHaveBeenCalled();

      invSpy.mockRestore();
    } finally {
      uninstall();
    }
  });

  it("#6138: combined handle + photo Save reports partial save on upload failure, retries upload cleanly, and Cancel discards only pending photo", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let saved: AssistantIdentity = DEFAULT_ID;
    let patchCount = 0;
    let uploadCount = 0;
    let failUpload = true;
    let uploadVersion = 0;

    server.use(
      http.get(`*${R.assistantIdentity}`, () => HttpResponse.json(saved)),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
      http.patch(`*${R.assistantIdentity}`, async ({ request }) => {
        patchCount += 1;
        const body = (await request.json()) as { handle?: string | null };
        saved = {
          ...saved,
          handle: body.handle ?? null,
          displayHandle: body.handle
            ? `@${body.handle}`
            : HOSTED_AI_AGENT_HANDLE,
          updatedAt: "2026-12-30T14:00:00.000Z",
        };
        return HttpResponse.json(saved);
      }),
      http.put(`*${R.assistantIdentityAvatar}`, () => {
        uploadCount += 1;
        if (failUpload) {
          return HttpResponse.json(
            {
              error: {
                code: "storage_unavailable",
                message: "Storage temporarily unavailable",
              },
            },
            { status: 503 },
          );
        }
        uploadVersion += 1;
        saved = {
          ...saved,
          avatar: {
            kind: "upload",
            url: `/api/v1/assistant/avatars/${me.user.id}?v=${uploadVersion}`,
            version: uploadVersion,
          },
          updatedAt: "2026-12-30T14:01:00.000Z",
        };
        return HttpResponse.json(saved);
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    // 1. Change handle to Monito + choose PNG; PATCH succeeds, PUT /avatar fails 503
    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "Monito" },
    });
    await waitFor(() => {
      expect(screen.getByText(/@Monito is available/)).toBeVisible();
    });
    fireEvent.click(screen.getByRole("tab", { name: "Upload photo" }));
    const fileInput = screen.getByLabelText("Choose image") as HTMLInputElement;
    const png1 = new File([new Uint8Array([137, 80, 78, 71])], "monito.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [png1] } });

    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText("Storage temporarily unavailable")).toBeVisible();
    });
    expect(patchCount).toBe(1);
    expect(uploadCount).toBe(1);
    const saveStatus = container.querySelector("[data-assistant-save-status]");
    expect(saveStatus?.textContent).toBe(
      "Handle saved as @Monito. Photo not uploaded yet.",
    );
    expect(saveStatus?.textContent).not.toContain("Unsaved changes");
    expect(screen.getByRole("button", { name: "Save identity" })).toBeEnabled();

    // 2. Retry Save identity -> sends ONLY PUT /avatar (no redundant PATCH) and succeeds
    failUpload = false;
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText(/Saved identity as @Monito/)).toBeVisible();
    });
    expect(patchCount).toBe(1);
    expect(uploadCount).toBe(2);
    expect(
      container.querySelector(
        `[data-assistant-preview] img[src="/api/v1/assistant/avatars/${me.user.id}?v=1"]`,
      ),
    ).toBeTruthy();

    // 3. Second partial failure (Koda + new PNG fails 503): Cancel discards ONLY pending photo and keeps @Koda
    failUpload = true;
    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "Koda" },
    });
    await waitFor(() => {
      expect(screen.getByText(/@Koda is available/)).toBeVisible();
    });
    const png2 = new File([new Uint8Array([137, 80, 78, 71])], "koda.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [png2] } });
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(
        container.querySelector("[data-assistant-save-status]")?.textContent,
      ).toBe("Handle saved as @Koda. Photo not uploaded yet.");
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Assistant handle")).toHaveValue("Koda");
    expect(screen.queryByText("Storage temporarily unavailable")).toBeNull();
    expect(
      container.querySelector("[data-assistant-save-status]")?.textContent,
    ).toContain("Saved · visible as @Koda (fallback @Assistant)");
  });

  it("#6138: rollback on failed identity save preserves concurrent roster poll updates to other agents and invalidates comment-agents", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let resolvePatch!: (res: Response) => void;
    const patchPromise = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });

    server.use(
      http.get(`*${R.assistantIdentity}`, () =>
        HttpResponse.json(JARVIS_IDENTITY),
      ),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
      http.patch(`*${R.assistantIdentity}`, () => patchPromise),
    );

    const initialRoster: ArtifactAgent[] = [
      {
        key: HOSTED_AI_AGENT_KEY,
        name: "Jarvis",
        online: true,
        state: "online",
        hosted: true,
        avatar: JARVIS_IDENTITY.avatar,
        animal: { id: "fox", color: 8 },
        fallbackHandle: HOSTED_AI_AGENT_HANDLE,
      },
      {
        key: "role:design",
        name: "Design",
        online: false,
        state: "away",
        product: "Claude Code",
      },
    ];
    lastClient.setQueryData(["comment-agents", "art_poll"], initialRoster);

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "Nova" },
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save identity" }),
      ).toBeEnabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));

    // Wait for optimistic update to patch hosted entry to Nova
    await waitFor(() => {
      const roster = lastClient.getQueryData<ArtifactAgent[]>([
        "comment-agents",
        "art_poll",
      ]);
      expect(roster?.find((a) => a.key === HOSTED_AI_AGENT_KEY)?.name).toBe(
        "Nova",
      );
    });

    // Simulate a concurrent roster poll updating Design online and adding Security while PATCH is in flight
    lastClient.setQueryData<ArtifactAgent[]>(
      ["comment-agents", "art_poll"],
      (cur = []) => [
        ...cur.map((a) =>
          a.key === "role:design"
            ? { ...a, online: true, state: "online" as const }
            : a,
        ),
        {
          key: "role:security",
          name: "Security",
          online: true,
          state: "online",
          product: "Codex",
        },
      ],
    );

    // Reject the in-flight PATCH with 409 conflict
    resolvePatch(
      HttpResponse.json(
        {
          error: {
            code: "conflict",
            message: "@Nova is already taken by a teammate in this workspace.",
          },
        },
        { status: 409 },
      ),
    );

    await waitFor(() => {
      expect(
        screen.getByText(/@Nova is already taken by a teammate/),
      ).toBeVisible();
    });

    // Hosted entry rolls back to Jarvis, while polled Design/Security updates are preserved
    const afterRoster = lastClient.getQueryData<ArtifactAgent[]>([
      "comment-agents",
      "art_poll",
    ]);
    expect(
      afterRoster?.find((a) => a.key === HOSTED_AI_AGENT_KEY),
    ).toMatchObject({
      name: "Jarvis",
      avatar: JARVIS_IDENTITY.avatar,
    });
    expect(afterRoster?.find((a) => a.key === "role:design")).toMatchObject({
      online: true,
      state: "online",
    });
    expect(afterRoster?.find((a) => a.key === "role:security")).toMatchObject({
      name: "Security",
      online: true,
    });
    expect(
      lastClient.getQueryState(["comment-agents", "art_poll"])?.isInvalidated,
    ).toBe(true);
  });

  it("#6138: syncs untouched handle from sibling-tab refetch while a pending photo exists, so retry sends PUT-only and Cancel preserves the remote handle", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let saved: AssistantIdentity = DEFAULT_ID;
    let patchBodies: Array<Record<string, unknown>> = [];
    let uploadCount = 0;
    let failUpload = true;
    let uploadVersion = 0;

    server.use(
      http.get(`*${R.assistantIdentity}`, () => HttpResponse.json(saved)),
      http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
        const h = new URL(request.url).searchParams.get("handle") ?? "";
        return HttpResponse.json({
          available: true,
          reason: "ok",
          message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
        });
      }),
      http.patch(`*${R.assistantIdentity}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchBodies.push(body);
        const nextHandle = typeof body.handle === "string" ? body.handle : null;
        saved = {
          ...saved,
          handle: nextHandle,
          displayHandle: nextHandle ? `@${nextHandle}` : HOSTED_AI_AGENT_HANDLE,
          updatedAt: "2026-12-30T15:00:00.000Z",
        };
        return HttpResponse.json(saved);
      }),
      http.put(`*${R.assistantIdentityAvatar}`, () => {
        uploadCount += 1;
        if (failUpload) {
          return HttpResponse.json(
            {
              error: {
                code: "storage_unavailable",
                message: "Storage temporarily unavailable",
              },
            },
            { status: 503 },
          );
        }
        uploadVersion += 1;
        saved = {
          ...saved,
          avatar: {
            kind: "upload",
            url: `/api/v1/assistant/avatars/${me.user.id}?v=${uploadVersion}`,
            version: uploadVersion,
          },
          updatedAt: "2026-12-30T15:02:00.000Z",
        };
        return HttpResponse.json(saved);
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    // 1. Tab A saves @Monito + PNG -> PATCH succeeds, PUT /avatar fails 503
    fireEvent.change(screen.getByLabelText("Assistant handle"), {
      target: { value: "Monito" },
    });
    await waitFor(() => {
      expect(screen.getByText(/@Monito is available/)).toBeVisible();
    });
    fireEvent.click(screen.getByRole("tab", { name: "Upload photo" }));
    const fileInput = screen.getByLabelText("Choose image") as HTMLInputElement;
    const png1 = new File([new Uint8Array([137, 80, 78, 71])], "monito.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [png1] } });
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(
        container.querySelector("[data-assistant-save-status]")?.textContent,
      ).toBe("Handle saved as @Monito. Photo not uploaded yet.");
    });
    expect(patchBodies).toEqual([{ handle: "Monito" }]);
    expect(uploadCount).toBe(1);

    // 2. Sibling Tab B renames handle to @Koda and Tab A refetches while pending photo is still staged
    saved = {
      ...saved,
      handle: "Koda",
      displayHandle: "@Koda",
      updatedAt: "2026-12-30T15:01:00.000Z",
    };
    await lastClient.invalidateQueries({
      queryKey: assistantIdentityQk.identity(me.user.id),
    });

    // Untouched handle syncs to Koda, stale "@Monito" partial-save note clears, and pending photo stays ready
    await waitFor(() => {
      expect(screen.getByLabelText("Assistant handle")).toHaveValue("Koda");
    });
    expect(
      container.querySelector("[data-assistant-save-status]")?.textContent,
    ).toBe("Unsaved changes");
    expect(screen.getByRole("button", { name: "Save identity" })).toBeEnabled();

    // 3. Retrying Save identity sends PUT /avatar ONLY (zero PATCH calls!) and preserves @Koda
    failUpload = false;
    patchBodies = [];
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText(/Saved identity as @Koda/)).toBeVisible();
    });
    expect(patchBodies).toEqual([]);
    expect(uploadCount).toBe(2);
    expect(saved.handle).toBe("Koda");

    // 4. Repeat with Cancel path: stage another failing photo while Tab B renames Koda -> Luna
    failUpload = true;
    const png2 = new File([new Uint8Array([137, 80, 78, 71])], "luna.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [png2] } });
    fireEvent.click(screen.getByRole("button", { name: "Save identity" }));
    await waitFor(() => {
      expect(screen.getByText("Storage temporarily unavailable")).toBeVisible();
    });

    saved = {
      ...saved,
      handle: "Luna",
      displayHandle: "@Luna",
      updatedAt: "2026-12-30T15:03:00.000Z",
    };
    await lastClient.invalidateQueries({
      queryKey: assistantIdentityQk.identity(me.user.id),
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Assistant handle")).toHaveValue("Luna");
    });

    // Clicking Cancel discards only the pending photo and preserves @Luna cleanly
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Assistant handle")).toHaveValue("Luna");
    expect(screen.queryByText("Storage temporarily unavailable")).toBeNull();
    expect(
      container.querySelector("[data-assistant-save-status]")?.textContent,
    ).toContain("Saved · visible as @Luna (fallback @Assistant)");
  });

  it("#6138: mid-PUT remote rename refetch is preserved when PUT /avatar fails (503) and Cancel keeps the newer handle", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    let saved: AssistantIdentity = DEFAULT_ID;
    let putStarted = false;
    let resolvePut!: (res: Response) => void;
    const putPromise = new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });

    const createObjSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:https://hq.open-artifacts.app/mid-put-preview");
    const revokeObjSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});

    try {
      server.use(
        http.get(`*${R.assistantIdentity}`, () => HttpResponse.json(saved)),
        http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
          const h = new URL(request.url).searchParams.get("handle") ?? "";
          return HttpResponse.json({
            available: true,
            reason: "ok",
            message: `@${h} is available. @Assistant continues to work as your fallback alias.`,
          });
        }),
        http.patch(`*${R.assistantIdentity}`, async ({ request }) => {
          const body = (await request.json()) as { handle?: string | null };
          saved = {
            ...saved,
            handle: body.handle ?? null,
            displayHandle: body.handle
              ? `@${body.handle}`
              : HOSTED_AI_AGENT_HANDLE,
            updatedAt: "2026-12-30T16:00:00.000Z",
          };
          return HttpResponse.json(saved);
        }),
        http.put(`*${R.assistantIdentityAvatar}`, () => {
          putStarted = true;
          return putPromise;
        }),
      );

      lastClient.setQueryData<ArtifactAgent[]>(
        ["comment-agents", "art_mid_put"],
        [
          {
            key: HOSTED_AI_AGENT_KEY,
            name: "Assistant",
            online: true,
            state: "online",
            hosted: true,
          },
        ],
      );

      const { container } = await renderWithApp(
        <HostedAssistantSettingsCard />,
        me,
      );
      await waitFor(() => {
        expect(
          container.querySelector('[data-personalization-loaded="true"]'),
        ).toBeTruthy();
      });

      // 1. Save @Monito + PNG -> PATCH resolves with Monito, PUT /avatar is held in flight
      fireEvent.change(screen.getByLabelText("Assistant handle"), {
        target: { value: "Monito" },
      });
      await waitFor(() => {
        expect(screen.getByText(/@Monito is available/)).toBeVisible();
      });
      fireEvent.click(screen.getByRole("tab", { name: "Upload photo" }));
      const fileInput = screen.getByLabelText(
        "Choose image",
      ) as HTMLInputElement;
      const png = new File([new Uint8Array([137, 80, 78, 71])], "monito.png", {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [png] } });
      fireEvent.click(screen.getByRole("button", { name: "Save identity" }));

      await waitFor(() => {
        expect(putStarted).toBe(true);
      });

      // 2. While PUT /avatar is still in flight, remote tab renames Monito -> Koda and this tab + roster refetch
      saved = {
        ...saved,
        handle: "Koda",
        displayHandle: "@Koda",
        updatedAt: "2026-12-30T16:01:00.000Z",
      };
      lastClient.setQueryData<ArtifactAgent[]>(
        ["comment-agents", "art_mid_put"],
        [
          {
            key: HOSTED_AI_AGENT_KEY,
            name: "Koda",
            online: true,
            state: "online",
            hosted: true,
          },
        ],
      );
      await lastClient.invalidateQueries({
        queryKey: assistantIdentityQk.identity(me.user.id),
      });
      await waitFor(() => {
        expect(
          lastClient.getQueryData<AssistantIdentity>(
            assistantIdentityQk.identity(me.user.id),
          )?.handle,
        ).toBe("Koda");
        expect(screen.getByLabelText("Assistant handle")).toHaveValue("Koda");
      });

      // 3. Held PUT /avatar rejects with 503 -> MUST NOT revert cache, draftHandle, or roster back to Monito
      resolvePut(
        HttpResponse.json(
          {
            error: {
              code: "storage_unavailable",
              message: "Storage temporarily unavailable",
            },
          },
          { status: 503 },
        ),
      );
      await waitFor(() => {
        expect(
          screen.getByText("Storage temporarily unavailable"),
        ).toBeVisible();
      });

      expect(
        lastClient.getQueryData<AssistantIdentity>(
          assistantIdentityQk.identity(me.user.id),
        )?.handle,
      ).toBe("Koda");
      expect(screen.getByLabelText("Assistant handle")).toHaveValue("Koda");
      expect(
        container.querySelector("[data-assistant-save-status]")?.textContent,
      ).toBe("Unsaved changes");
      expect(
        lastClient
          .getQueryData<ArtifactAgent[]>(["comment-agents", "art_mid_put"])
          ?.find((a) => a.key === HOSTED_AI_AGENT_KEY)?.name,
      ).toBe("Koda");

      // 4. Clicking Cancel discards only the pending photo and keeps @Koda
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.getByLabelText("Assistant handle")).toHaveValue("Koda");
      expect(
        lastClient.getQueryData<AssistantIdentity>(
          assistantIdentityQk.identity(me.user.id),
        )?.handle,
      ).toBe("Koda");
      expect(screen.queryByText("Storage temporarily unavailable")).toBeNull();
      expect(
        container.querySelector("[data-assistant-save-status]")?.textContent,
      ).toContain("Saved · visible as @Koda (fallback @Assistant)");
    } finally {
      createObjSpy.mockRestore();
      revokeObjSpy.mockRestore();
    }
  });

  it("#6138: failed DELETE /avatar (503) rolls back identity, Library, and comment-agents caches to the uploaded avatar even when refetch is offline", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    const uploadedAvatar: AssistantIdentity["avatar"] = {
      kind: "upload",
      url: `/api/v1/assistant/avatars/${me.user.id}?v=7`,
      version: 7,
    };
    const uploadedIdentity: AssistantIdentity = {
      ...JARVIS_IDENTITY,
      avatar: uploadedAvatar,
      updatedAt: "2026-12-30T17:00:00.000Z",
    };
    let refetchOffline = false;

    server.use(
      http.get(`*${R.assistantIdentity}`, () => {
        if (refetchOffline) {
          return HttpResponse.json(
            {
              error: {
                code: "storage_unavailable",
                message: "Offline during refetch",
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json(uploadedIdentity);
      }),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "storage_unavailable",
              message: "Offline during refetch",
            },
          },
          { status: 503 },
        ),
      ),
      http.get(`*${R.artifactAgents("art_del_503")}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "storage_unavailable",
              message: "Offline during refetch",
            },
          },
          { status: 503 },
        ),
      ),
      http.delete(`*${R.assistantIdentityAvatar}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "storage_unavailable",
              message: "Storage temporarily unavailable",
            },
          },
          { status: 503 },
        ),
      ),
    );

    const libKey = [...libraryAssistantQk, "availability", me.user.id];
    lastClient.setQueryData(libKey, {
      available: true,
      docs: true,
      slides: true,
      assistant: uploadedIdentity,
    });
    lastClient.setQueryData<ArtifactAgent[]>(
      ["comment-agents", "art_del_503"],
      [
        {
          key: HOSTED_AI_AGENT_KEY,
          name: "Jarvis",
          online: true,
          state: "online",
          hosted: true,
          avatar: uploadedAvatar,
          fallbackHandle: HOSTED_AI_AGENT_HANDLE,
        },
      ],
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    // Cut off all GET refetches so rollback MUST happen synchronously from onError
    refetchOffline = true;
    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    await waitFor(() => {
      expect(screen.getByText("Storage temporarily unavailable")).toBeVisible();
    });

    // Identity, Library, and comment-agents caches all retain the uploaded avatar
    expect(
      lastClient.getQueryData<AssistantIdentity>(
        assistantIdentityQk.identity(me.user.id),
      )?.avatar,
    ).toEqual(uploadedAvatar);
    expect(
      lastClient.getQueryData<{ assistant?: AssistantIdentity }>(libKey)
        ?.assistant?.avatar,
    ).toEqual(uploadedAvatar);
    expect(
      lastClient
        .getQueryData<ArtifactAgent[]>(["comment-agents", "art_del_503"])
        ?.find((a) => a.key === HOSTED_AI_AGENT_KEY)?.avatar,
    ).toEqual(uploadedAvatar);
  });

  it("#6138: mid-DELETE comment-agents refetch (Koda + v8) is preserved on DELETE 503 while un-refetched caches still roll back", async () => {
    const me = mockMe({ hosted: true, personalizationFlag: true });
    const v7Avatar: AssistantIdentity["avatar"] = {
      kind: "upload",
      url: `/api/v1/assistant/avatars/${me.user.id}?v=7`,
      version: 7,
    };
    const v8Avatar: AssistantIdentity["avatar"] = {
      kind: "upload",
      url: `/api/v1/assistant/avatars/${me.user.id}?v=8`,
      version: 8,
    };
    const jarvisV7: AssistantIdentity = {
      ...JARVIS_IDENTITY,
      avatar: v7Avatar,
      updatedAt: "2026-12-30T18:00:00.000Z",
    };

    let refetchOffline = false;
    let deleteStarted = false;
    let resolveDelete!: (res: Response) => void;
    const deletePromise = new Promise<Response>((resolve) => {
      resolveDelete = resolve;
    });

    server.use(
      http.get(`*${R.assistantIdentity}`, () => {
        if (refetchOffline) {
          return HttpResponse.json(
            {
              error: {
                code: "storage_unavailable",
                message: "Offline during refetch",
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json(jarvisV7);
      }),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "storage_unavailable",
              message: "Offline during refetch",
            },
          },
          { status: 503 },
        ),
      ),
      http.delete(`*${R.assistantIdentityAvatar}`, () => {
        deleteStarted = true;
        return deletePromise;
      }),
    );

    const libKey = [...libraryAssistantQk, "availability", me.user.id];
    lastClient.setQueryData(libKey, {
      available: true,
      docs: true,
      slides: true,
      assistant: jarvisV7,
    });
    const baseRoster: ArtifactAgent[] = [
      {
        key: HOSTED_AI_AGENT_KEY,
        name: "Jarvis",
        online: true,
        state: "online",
        hosted: true,
        avatar: v7Avatar,
        fallbackHandle: HOSTED_AI_AGENT_HANDLE,
      },
    ];
    lastClient.setQueryData<ArtifactAgent[]>(
      ["comment-agents", "art_refetched"],
      baseRoster,
    );
    lastClient.setQueryData<ArtifactAgent[]>(
      ["comment-agents", "art_stale"],
      baseRoster,
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-personalization-loaded="true"]'),
      ).toBeTruthy();
    });

    // Cut off GET refetches and start DELETE /avatar (held in flight)
    refetchOffline = true;
    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    await waitFor(() => {
      expect(deleteStarted).toBe(true);
    });

    // Intervening roster refetch updates art_refetched to Koda + v8 while art_stale remains at optimistic default
    lastClient.setQueryData<ArtifactAgent[]>(
      ["comment-agents", "art_refetched"],
      [
        {
          key: HOSTED_AI_AGENT_KEY,
          name: "Koda",
          online: true,
          state: "online",
          hosted: true,
          avatar: v8Avatar,
          fallbackHandle: HOSTED_AI_AGENT_HANDLE,
        },
      ],
    );

    // Held DELETE /avatar fails with 503 while GETs remain offline
    resolveDelete(
      HttpResponse.json(
        {
          error: {
            code: "storage_unavailable",
            message: "Storage temporarily unavailable",
          },
        },
        { status: 503 },
      ),
    );
    await waitFor(() => {
      expect(screen.getByText("Storage temporarily unavailable")).toBeVisible();
    });

    // Refetched roster retains Koda + v8 (never clobbered back to Jarvis + v7)
    expect(
      lastClient
        .getQueryData<ArtifactAgent[]>(["comment-agents", "art_refetched"])
        ?.find((a) => a.key === HOSTED_AI_AGENT_KEY),
    ).toMatchObject({
      name: "Koda",
      avatar: v8Avatar,
    });

    // Un-refetched roster, identity, and Library caches all roll back cleanly to Jarvis + v7
    expect(
      lastClient
        .getQueryData<ArtifactAgent[]>(["comment-agents", "art_stale"])
        ?.find((a) => a.key === HOSTED_AI_AGENT_KEY),
    ).toMatchObject({
      name: "Jarvis",
      avatar: v7Avatar,
    });
    expect(
      lastClient.getQueryData<AssistantIdentity>(
        assistantIdentityQk.identity(me.user.id),
      )?.avatar,
    ).toEqual(v7Avatar);
    expect(
      lastClient.getQueryData<{ assistant?: AssistantIdentity }>(libKey)
        ?.assistant?.avatar,
    ).toEqual(v7Avatar);
  });
});

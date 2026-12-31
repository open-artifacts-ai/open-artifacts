import {
  getOnboardingStartersForRole,
  type Me,
  ONBOARDING_STARTER_CATALOG,
  type OnboardingWizardPatch,
  type OnboardingWizardState,
  onboardingHandleSuggestionsForRole,
  toStarterSummary,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setEmbedForTests } from "../src/embed";
import { resetBootSlugTarget } from "../src/viewer/SlugRoute";
import { installHarness, mount, mountHosted, page, server } from "./harness";

installHarness();

const ALL_STARTERS = ONBOARDING_STARTER_CATALOG.map(toStarterSummary);

function makeWizardState(
  over: Partial<OnboardingWizardState> = {},
): OnboardingWizardState {
  const role = over.role ?? null;
  return {
    status: "not_started",
    shouldShow: true,
    isOwner: true,
    currentStep: 1,
    completedSteps: [],
    orgName: "Acme Studio",
    displayName: "Leo Urbina",
    role,
    useCase: null,
    companySize: null,
    starterArtifactId: null,
    bgMemoryOptIn: false,
    completedAt: null,
    dismissedAt: null,
    updatedAt: null,
    handleSuggestions: [...onboardingHandleSuggestionsForRole(role)],
    recommendedStarters:
      getOnboardingStartersForRole(role).map(toStarterSummary),
    allStarters: ALL_STARTERS,
    finishSetup: [
      { id: "personalize_assistant", done: false },
      { id: "connect_ai_apps", done: false },
      { id: "import_memory", done: false },
      { id: "publish_starter", done: false },
    ],
    ...over,
  };
}

function applyPatch(
  cur: OnboardingWizardState,
  patch: OnboardingWizardPatch,
): OnboardingWizardState {
  const nextRole = patch.role !== undefined ? patch.role : cur.role;
  const nextUseCase = patch.useCase !== undefined ? patch.useCase : cur.useCase;
  const nextCompanySize =
    nextUseCase !== "team_docs"
      ? null
      : patch.companySize !== undefined
        ? patch.companySize
        : cur.companySize;
  const completedAt =
    patch.completed === true
      ? new Date().toISOString()
      : patch.completed === false
        ? null
        : cur.completedAt;
  const dismissedAt =
    patch.dismissed === true
      ? new Date().toISOString()
      : patch.dismissed === false
        ? null
        : cur.dismissedAt;
  const status = completedAt
    ? "completed"
    : dismissedAt
      ? "dismissed"
      : "in_progress";
  return {
    ...cur,
    status,
    shouldShow: status === "in_progress",
    orgName: patch.orgName ?? cur.orgName,
    displayName: patch.displayName ?? cur.displayName,
    role: nextRole,
    useCase: nextUseCase,
    companySize: nextCompanySize,
    currentStep: patch.currentStep ?? cur.currentStep,
    completedSteps: patch.completedSteps ?? cur.completedSteps,
    bgMemoryOptIn: patch.bgMemoryOptIn ?? cur.bgMemoryOptIn,
    completedAt,
    dismissedAt,
    updatedAt: new Date().toISOString(),
    handleSuggestions: [...onboardingHandleSuggestionsForRole(nextRole)],
    recommendedStarters:
      getOnboardingStartersForRole(nextRole).map(toStarterSummary),
  };
}

function mountSelfHosted(
  meMod: (m: Me) => Me,
  extraHandlers: Parameters<typeof server.use> = [],
  initialPath = "/",
) {
  const base = createHandlers();
  server.use(
    http.get("*/api/v1/me", async ({ request }) => {
      const res = await getResponse(base, request);
      if (!res?.ok) return res;
      return HttpResponse.json(meMod((await res.json()) as Me));
    }),
    ...extraHandlers,
  );
  return mount(initialPath);
}

afterEach(() => {
  delete (window as { oaDesktop?: unknown }).oaDesktop;
  setEmbedForTests(false);
  resetBootSlugTarget();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("5-Screen New-User Onboarding Wizard (#6109)", () => {
  it("flag OFF: preserves existing onboarding flow and makes zero wizard requests", async () => {
    const wizardHits = vi.fn();
    mountSelfHosted(
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner" },
        flags: { ...m.flags, "onboarding.wizard_v1": false },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", () => {
          wizardHits();
          return HttpResponse.json({ error: "not_found" }, { status: 404 });
        }),
        http.get("*/api/v1/artifacts", () => page([], null)),
        http.get("*/api/v1/tokens", () => HttpResponse.json([])),
        http.get("*/api/v1/oauth-clients", () => HttpResponse.json([])),
        http.get("*/api/v1/members", () =>
          HttpResponse.json(fixtures.members.filter((m) => m.role === "owner")),
        ),
        http.get("*/api/v1/onboarding", () =>
          HttpResponse.json({
            dismissed: false,
            completed: false,
            firstArtifact: null,
            agentConnected: false,
            busConnected: true,
          }),
        ),
      ],
    );

    await waitFor(() => {
      expect(screen.getByText(/Get started/i)).toBeInTheDocument();
    });
    expect(document.querySelector("[data-onboarding-wizard]")).toBeNull();
    expect(wizardHits).not.toHaveBeenCalled();
  });

  it("flag ON (Hosted Owner): completes full 5-screen flow, Screen 2->3->5 wiring, 409/503 recovery, and navigates to starter artifact", async () => {
    let wizard = makeWizardState({ currentStep: 1 });
    const patches: OnboardingWizardPatch[] = [];
    let failHandleConflict = true;
    let starterFailCount = 2; // 1st call -> 409, 2nd call -> 503, 3rd -> 201
    let asstIdentity = {
      handle: null as string | null,
      displayHandle: "@Assistant",
      fallbackHandle: "@Assistant",
      avatar: { kind: "default" } as const,
      updatedAt: null as string | null,
    };

    const router = mountHosted(
      "/",
      true,
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner", name: "Leo Urbina" },
        instance: {
          ...m.instance,
          name: "Acme Studio",
          hosted: true,
          mcpUrl: "https://acme-studio.open-artifacts.app/mcp",
        },
        flags: {
          ...m.flags,
          "onboarding.wizard_v1": true,
          "agents.hosted_ai": true,
          "ai.assistant_personalization": true,
        },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", () => HttpResponse.json(wizard)),
        http.patch("*/api/v1/onboarding", async ({ request }) => {
          const body = (await request.json()) as OnboardingWizardPatch;
          patches.push(body);
          wizard = applyPatch(wizard, body);
          return HttpResponse.json(wizard);
        }),
        http.get("*/api/v1/assistant/identity", () =>
          HttpResponse.json(asstIdentity),
        ),
        http.get("*/api/v1/assistant/identity/handle", ({ request }) => {
          const url = new URL(request.url);
          const h = url.searchParams.get("handle") ?? "";
          return HttpResponse.json({
            handle: h,
            available: true,
            reason: "available",
            message: `@${h} is available. @Assistant always works as a fallback alias.`,
          });
        }),
        http.patch("*/api/v1/assistant/identity", async ({ request }) => {
          const body = (await request.json()) as {
            handle?: string | null;
            avatar?: { kind: "animal"; animal: string; color: number };
          };
          if (failHandleConflict) {
            failHandleConflict = false;
            return HttpResponse.json(
              {
                error: {
                  code: "conflict",
                  message: "That handle is already taken in this workspace.",
                },
              },
              { status: 409 },
            );
          }
          asstIdentity = {
            ...asstIdentity,
            handle: body.handle ?? asstIdentity.handle,
            displayHandle: body.handle ? `@${body.handle}` : "@Assistant",
            updatedAt: new Date().toISOString(),
          };
          return HttpResponse.json(asstIdentity);
        }),
        http.post("*/api/v1/onboarding/starter", async ({ request }) => {
          const body = (await request.json()) as { templateId: string };
          if (starterFailCount === 2) {
            starterFailCount--;
            return HttpResponse.json(
              {
                error: {
                  code: "conflict",
                  message:
                    "Starter artifact creation is already in progress. Try again in a moment.",
                },
              },
              { status: 409 },
            );
          }
          if (starterFailCount === 1) {
            starterFailCount--;
            return HttpResponse.json(
              {
                error: {
                  code: "storage_unavailable",
                  message: "Temporary storage error. Try again.",
                },
              },
              { status: 503 },
            );
          }
          wizard = {
            ...wizard,
            status: "completed",
            shouldShow: false,
            starterArtifactId: `starter_${body.templateId}`,
            completedAt: new Date().toISOString(),
          };
          return HttpResponse.json(
            {
              artifactId: `starter_${body.templateId}`,
              url: `/a/starter_${body.templateId}`,
              threadId: "thr_starter_1",
              commentId: "cmt_starter_1",
              created: true,
              onboarding: wizard,
            },
            { status: 201 },
          );
        }),
        http.get("*/api/v1/artifacts/starter_dor", () =>
          HttpResponse.json({
            ...fixtures.artifacts[0],
            id: "starter_dor",
            title: "Design of Record",
          }),
        ),
      ],
    );

    // SCREEN 1: Owner sees Workspace + Your name + hosted suffix
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Set up your workspace" }),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Hosted")).toBeInTheDocument();
    expect(
      screen.getByText("acme-studio.open-artifacts.app"),
    ).toBeInTheDocument();
    // Zero em dashes or vendor names
    expect(document.body.textContent).not.toContain("—");
    expect(document.body.textContent).not.toMatch(/cloudflare/i);

    const orgInput = screen.getByLabelText("Workspace / Organization name");
    const nameInput = screen.getByLabelText("Your name");
    fireEvent.change(orgInput, { target: { value: "Studio Nova" } });
    fireEvent.change(nameInput, { target: { value: "Leo Tester" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));

    // SCREEN 2: Canonical chips + Team company size inline reveal
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Tell us what brings you here" }),
      ).toBeInTheDocument();
    });
    expect(patches[0]).toMatchObject({
      orgName: "Studio Nova",
      displayName: "Leo Tester",
      currentStep: 2,
      completedSteps: [1],
    });

    // Pick Team docs -> reveals Company size
    fireEvent.click(
      screen.getByRole("button", { name: "Team docs & decisions" }),
    );
    expect(document.querySelector("[data-team-size-reveal]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "11-50" }));
    // Pick Design role (drives Screen 3 suggestions & Screen 5 starters)
    fireEvent.click(screen.getByRole("button", { name: "Design" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));

    // SCREEN 3: Role-based @handle suggestions for Design
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Personalize your Assistant" }),
      ).toBeInTheDocument();
    });
    expect(patches[1]).toMatchObject({
      useCase: "team_docs",
      role: "design",
      companySize: "11_50",
      currentStep: 3,
    });

    const suggestions = document.querySelector<HTMLElement>(
      "[data-wizard-handle-suggestions]",
    );
    expect(suggestions).not.toBeNull();
    if (suggestions) {
      expect(within(suggestions).getByText("@Pixel")).toBeInTheDocument();
      expect(within(suggestions).getByText("@Studio")).toBeInTheDocument();
      fireEvent.click(within(suggestions).getByText("@Pixel"));
    }
    expect(screen.getByText("Pixel · for Leo")).toBeInTheDocument();

    // First save hits 409 handle conflict -> stays on Screen 3 with inline alert
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    await waitFor(() => {
      expect(
        screen.getByText("That handle is already taken in this workspace."),
      ).toBeInTheDocument();
    });
    expect(document.querySelector('[data-wizard-screen="3"]')).not.toBeNull();

    // Second save succeeds -> advances to Screen 4
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: "Connect your AI apps from Desktop",
        }),
      ).toBeInTheDocument();
    });

    // SCREEN 4 (Web): Desktop download + MCP copy URL + zero fake local detection
    expect(
      screen.getByText("https://acme-studio.open-artifacts.app/mcp"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Skip straight to your built-in @Pixel",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/apps detected on this computer/i)).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Skip straight to your built-in @Pixel",
      }),
    );

    // SCREEN 5: 4 Design starters, ZERO "Includes live Ask" pill
    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: "Publish your first starter artifact",
        }),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Design of Record")).toBeInTheDocument();
    expect(screen.getByText("Design Critique Brief")).toBeInTheDocument();
    expect(screen.getByText("User Research Synthesis")).toBeInTheDocument();
    expect(screen.getByText("UI Spec Checklist")).toBeInTheDocument();
    expect(screen.queryByText(/Includes live Ask/i)).toBeNull();

    // Test 409 error recovery -> 503 error recovery -> 201 success + navigation
    fireEvent.click(screen.getByRole("button", { name: "Publish & open" }));
    await waitFor(() => {
      expect(
        screen.getByText(/Starter artifact creation is already in progress/i),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(screen.getByText(/Temporary storage error/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/a/starter_dor");
      expect(router.state.location.searchStr).toContain("thread=thr_starter_1");
      expect(router.state.location.searchStr).toContain(
        "comment=cmt_starter_1",
      );
    });
  });

  it("flag ON (Self-Hosted Invited Teammate): hides org/useCase fields, avoids 403, and skips to Library", async () => {
    let wizard = makeWizardState({
      isOwner: false,
      currentStep: 1,
      orgName: "Acme Corp",
      displayName: "Sam Member",
    });
    const patches: OnboardingWizardPatch[] = [];

    mountSelfHosted(
      (m) => ({
        ...m,
        user: { ...m.user, role: "member", name: "Sam Member" },
        instance: { ...m.instance, name: "Acme Corp", hosted: false },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", () => HttpResponse.json(wizard)),
        http.patch("*/api/v1/onboarding", async ({ request }) => {
          const body = (await request.json()) as OnboardingWizardPatch;
          if (
            body.orgName !== undefined ||
            body.useCase !== undefined ||
            body.companySize !== undefined
          ) {
            return HttpResponse.json(
              { error: "owner_only", message: "Owner only" },
              { status: 403 },
            );
          }
          patches.push(body);
          wizard = applyPatch(wizard, body);
          return HttpResponse.json(wizard);
        }),
        http.get("*/api/v1/artifacts", () => page([], null)),
      ],
    );

    // Screen 1: non-owner sees Confirm your name, invite context, NO org input
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Confirm your name" }),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Self-hosted")).toBeInTheDocument();
    expect(screen.queryByLabelText("Workspace / Organization name")).toBeNull();
    expect(document.querySelector("[data-invite-context]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));

    // Screen 2: non-owner sees Primary role only (no Use case, no Company size)
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Tell us what brings you here" }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Use case")).toBeNull();
    expect(screen.queryByText("Company size")).toBeNull();
    expect(patches[0]).not.toHaveProperty("orgName");

    // Jump straight to Step 5 and click "Skip straight to team Library"
    fireEvent.click(
      screen.getByRole("button", { name: "Go to step 5: First Artifact" }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Skip straight to team Library" }),
      ).toBeInTheDocument();
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Skip straight to team Library" }),
    );

    await waitFor(() => {
      expect(document.querySelector("[data-onboarding-wizard]")).toBeNull();
      expect(document.querySelector("[data-finish-setup-card]")).not.toBeNull();
    });
    expect(patches.at(-1)).toMatchObject({ dismissed: true });
  });

  it("resumes at persisted Step 4 on reload and handles Desktop bridge + Finish setup dismissal", async () => {
    const openOnboardingConnect = vi.fn().mockResolvedValue(undefined);
    (window as { oaDesktop?: unknown }).oaDesktop = {
      isDesktop: true,
      openOnboardingConnect,
      openAgentsPanel: vi.fn().mockResolvedValue(undefined),
    };

    const wizard = makeWizardState({
      status: "in_progress",
      shouldShow: true,
      currentStep: 4,
      completedSteps: [1, 2, 3],
      role: "engineering",
    });

    mountSelfHosted(
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner" },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      }),
      [http.get("*/api/v1/onboarding/wizard", () => HttpResponse.json(wizard))],
    );

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="4"]')).not.toBeNull();
      expect(openOnboardingConnect).toHaveBeenCalledTimes(1);
    });
  });

  it("renders Post-Onboarding Finish setup checklist & memory proposals banner when completed", async () => {
    const wizard = makeWizardState({
      status: "completed",
      shouldShow: false,
      completedAt: new Date().toISOString(),
      finishSetup: [
        { id: "personalize_assistant", done: true },
        { id: "connect_ai_apps", done: false },
        { id: "import_memory", done: false },
        { id: "publish_starter", done: true },
      ],
    });

    mountHosted(
      "/",
      true,
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner" },
        flags: {
          ...m.flags,
          "onboarding.wizard_v1": true,
          "memory.enabled": true,
          "onboarding.context_bootstrap": true,
        },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", () => HttpResponse.json(wizard)),
        http.get("*/api/v1/artifacts", () => page([], null)),
        http.get("*/api/v1/memory/proposals", () =>
          HttpResponse.json({
            batches: [
              {
                id: "batch_1",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                proposals: [
                  {
                    id: "prop_1",
                    batchId: "batch_1",
                    source: "distill",
                    title: "Prefers concise specs",
                    summary: "Keep PR specs concise.",
                    body: "Keep PR specs concise.",
                    scope: "global",
                    project: null,
                    cadence: "alwaysOn",
                    provenance: {
                      harnesses: ["claude-code"],
                      occurrences: 2,
                    },
                    redactionCount: 0,
                    status: "pending",
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  },
                ],
              },
            ],
          }),
        ),
      ],
    );

    await waitFor(() => {
      expect(document.querySelector("[data-finish-setup-card]")).not.toBeNull();
      expect(
        screen.getByText("1 memory proposal ready to review"),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Finish setup")).toBeInTheDocument();
    expect(screen.getByText("2 of 4 done")).toBeInTheDocument();

    // Dismissing checklist hides it cleanly
    fireEvent.click(screen.getByRole("button", { name: "Dismiss checklist" }));
    expect(document.querySelector("[data-finish-setup-card]")).toBeNull();
  });

  it("reverts skipped edits on Step 2 and Step 3, never marks Step 3 complete when personalization is off, and sends real team invites", async () => {
    let wizard = makeWizardState({ currentStep: 2, role: "engineering" });
    const patches: OnboardingWizardPatch[] = [];
    const invites: unknown[] = [];
    const wizardUrls: string[] = [];

    mountHosted(
      "/",
      true,
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner", name: "Leo Urbina" },
        flags: {
          ...m.flags,
          "onboarding.wizard_v1": true,
          "agents.hosted_ai": true,
          "ai.assistant_personalization": true,
        },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", ({ request }) => {
          wizardUrls.push(request.url);
          return HttpResponse.json(wizard);
        }),
        http.patch("*/api/v1/onboarding", async ({ request }) => {
          const body = (await request.json()) as OnboardingWizardPatch;
          patches.push(body);
          wizard = applyPatch(wizard, body);
          return HttpResponse.json(wizard);
        }),
        http.post("*/api/v1/members", async ({ request }) => {
          const body = (await request.json()) as {
            email: string;
            role: string;
          };
          invites.push(body);
          return HttpResponse.json({
            ...fixtures.members[0],
            id: "usr_invited_1",
            email: body.email,
            role: body.role,
            emailed: true,
          });
        }),
        http.get("*/api/v1/assistant/identity", () =>
          HttpResponse.json({
            handle: null,
            displayHandle: "@Assistant",
            fallbackHandle: "@Assistant",
            avatar: { kind: "default" },
            updatedAt: null,
          }),
        ),
        http.get("*/api/v1/assistant/identity/handle", ({ request }) => {
          const h = new URL(request.url).searchParams.get("handle") ?? "";
          return HttpResponse.json({
            handle: h,
            available: true,
            reason: "available",
            message: `@${h} is available.`,
          });
        }),
      ],
    );

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="2"]')).not.toBeNull();
    });
    // Never blindly sends excludeMemory=true so manual memory imports count
    expect(wizardUrls[0]).not.toContain("excludeMemory=true");

    // Step 2 real team invite shortcut
    fireEvent.click(
      screen.getByRole("button", { name: "Team docs & decisions" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "+ Invite teammates later or send a quick invite",
      }),
    );
    const emailInput = screen.getByLabelText("Teammate email");
    fireEvent.change(emailInput, { target: { value: "not-an-email" } });
    fireEvent.click(screen.getByRole("button", { name: "Send invite" }));
    expect(
      screen.getByText("Enter a valid teammate email address."),
    ).toBeInTheDocument();

    fireEvent.change(emailInput, { target: { value: "alex@acme.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send invite" }));
    await waitFor(() => {
      expect(screen.getByText("Invited alex@acme.com")).toBeInTheDocument();
    });
    expect(invites).toEqual([{ email: "alex@acme.com", role: "member" }]);

    // Pick Design role locally, then Skip -> must revert to saved Engineering!
    fireEvent.click(screen.getByRole("button", { name: "Design" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="3"]')).not.toBeNull();
    });
    const suggestions = document.querySelector<HTMLElement>(
      "[data-wizard-handle-suggestions]",
    );
    expect(suggestions).not.toBeNull();
    if (suggestions) {
      // Saved role is engineering -> @Forge present, NOT leaked @Pixel from skipped Design
      expect(within(suggestions).getByText("@Forge")).toBeInTheDocument();
      expect(within(suggestions).queryByText("@Pixel")).toBeNull();
      // Select @Forge locally, then Skip Step 3 -> must NOT leak @Forge into Step 4/5!
      fireEvent.click(within(suggestions).getByText("@Forge"));
    }
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="4"]')).not.toBeNull();
    });
    expect(
      screen.getByRole("button", {
        name: "Skip straight to your built-in @Assistant",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/@Forge/)).toBeNull();
  });

  it("shows visible rollback alert when Step 5 Skip PATCH fails 503 after optimistic unmount", async () => {
    const wizard = makeWizardState({ currentStep: 5, role: "engineering" });
    let rejectDismiss!: () => void;

    mountSelfHosted(
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner" },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", () => HttpResponse.json(wizard)),
        http.get("*/api/v1/artifacts", () => page([], null)),
        http.patch("*/api/v1/onboarding", async () => {
          await new Promise<void>((resolve) => {
            rejectDismiss = resolve;
          });
          return HttpResponse.json(
            {
              error: {
                code: "storage_unavailable",
                message: "Service unavailable during dismiss.",
              },
            },
            { status: 503 },
          );
        }),
      ],
    );

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="5"]')).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    // Optimistically unmounts wizard
    await waitFor(() => {
      expect(document.querySelector("[data-onboarding-wizard]")).toBeNull();
    });

    // Server returns 503 -> wizard re-mounts AND preserves visible alert banner
    rejectDismiss();
    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="5"]')).not.toBeNull();
      expect(
        screen.getByText("Service unavailable during dismiss."),
      ).toBeInTheDocument();
    });
  });

  it("does not mark Step 3 complete when personalization flag is off", async () => {
    let wizard = makeWizardState({ currentStep: 3, role: "engineering" });
    const patches: OnboardingWizardPatch[] = [];

    mountSelfHosted(
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner" },
        flags: {
          ...m.flags,
          "onboarding.wizard_v1": true,
          "agents.hosted_ai": false,
          "ai.assistant_personalization": false,
        },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", () => HttpResponse.json(wizard)),
        http.patch("*/api/v1/onboarding", async ({ request }) => {
          const body = (await request.json()) as OnboardingWizardPatch;
          patches.push(body);
          wizard = applyPatch(wizard, body);
          return HttpResponse.json(wizard);
        }),
      ],
    );

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="3"]')).not.toBeNull();
    });
    expect(screen.getByLabelText("Handle")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="4"]')).not.toBeNull();
    });
    expect(patches[0]).toEqual({ currentStep: 4 });
  });

  it("suppresses auto-open of native Step 4 on Desktop return (/?wizardStep=5&bgMemory=1) when PATCH succeeds", async () => {
    const openOnboardingConnect = vi.fn().mockResolvedValue(undefined);
    (window as { oaDesktop?: unknown }).oaDesktop = {
      isDesktop: true,
      openOnboardingConnect,
      openAgentsPanel: vi.fn().mockResolvedValue(undefined),
    };

    let wizardSuccess = makeWizardState({
      status: "in_progress",
      shouldShow: true,
      currentStep: 4,
      completedSteps: [1, 2, 3],
      role: "engineering",
    });
    let resolvePatch!: () => void;
    const patches: OnboardingWizardPatch[] = [];

    window.history.replaceState(null, "", "/?wizardStep=5&bgMemory=1");
    mountHosted(
      "/?wizardStep=5&bgMemory=1",
      true,
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner" },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", () =>
          HttpResponse.json(wizardSuccess),
        ),
        http.patch("*/api/v1/onboarding", async ({ request }) => {
          const body = (await request.json()) as OnboardingWizardPatch;
          patches.push(body);
          await new Promise<void>((resolve) => {
            resolvePatch = resolve;
          });
          wizardSuccess = applyPatch(wizardSuccess, body);
          return HttpResponse.json(wizardSuccess);
        }),
      ],
    );

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="5"]')).not.toBeNull();
      expect(patches.length).toBe(1);
    });
    // Zero auto-open calls before PATCH resolves
    expect(openOnboardingConnect).toHaveBeenCalledTimes(0);

    resolvePatch();
    await waitFor(() => {
      expect(window.location.search).toBe("");
      expect(document.querySelector('[data-wizard-screen="5"]')).not.toBeNull();
    });
    expect(openOnboardingConnect).toHaveBeenCalledTimes(0);
    expect(patches[0]).toMatchObject({
      currentStep: 5,
      bgMemoryOptIn: true,
      completedSteps: [1, 2, 3, 4],
    });
  });

  it("suppresses auto-open of native Step 4 on Desktop return 503 rollback while preserving explicit retry", async () => {
    const openOnboardingConnect = vi.fn().mockResolvedValue(undefined);
    (window as { oaDesktop?: unknown }).oaDesktop = {
      isDesktop: true,
      openOnboardingConnect,
      openAgentsPanel: vi.fn().mockResolvedValue(undefined),
    };

    const wizardRollback = makeWizardState({
      status: "in_progress",
      shouldShow: true,
      currentStep: 4,
      completedSteps: [1, 2, 3],
      role: "engineering",
    });
    let rejectPatch!: () => void;

    window.history.replaceState(null, "", "/?wizardStep=5&bgMemory=1");
    mountHosted(
      "/?wizardStep=5&bgMemory=1",
      true,
      (m) => ({
        ...m,
        user: { ...m.user, role: "owner" },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      }),
      [
        http.get("*/api/v1/onboarding/wizard", () =>
          HttpResponse.json(wizardRollback),
        ),
        http.patch("*/api/v1/onboarding", async () => {
          await new Promise<void>((resolve) => {
            rejectPatch = resolve;
          });
          return HttpResponse.json(
            {
              error: {
                code: "storage_unavailable",
                message: "Temporary wizard sync error.",
              },
            },
            { status: 503 },
          );
        }),
      ],
    );

    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="5"]')).not.toBeNull();
      expect(rejectPatch).toBeTypeOf("function");
    });
    expect(openOnboardingConnect).toHaveBeenCalledTimes(0);

    rejectPatch();
    await waitFor(() => {
      expect(document.querySelector('[data-wizard-screen="4"]')).not.toBeNull();
      expect(
        screen.getByText("Temporary wizard sync error."),
      ).toBeInTheDocument();
    });
    // Still zero automatic opens after rollback back to Step 4
    expect(openOnboardingConnect).toHaveBeenCalledTimes(0);

    // Explicit retry button on Step 4 still invokes native Desktop app setup
    fireEvent.click(
      screen.getByRole("button", { name: "Open Desktop app setup" }),
    );
    expect(openOnboardingConnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "guest on /shared receives DisplayNamePrompt without calling wizard endpoint (hosted=%s, wizardFlag=%s, #6165)",
    async (hosted, wizardFlag) => {
      const wizardHits = vi.fn();
      let savedName: string | null = null;
      const meMod = (m: Me): Me => ({
        ...m,
        user: { ...m.user, id: "u_guest_1", role: "guest", name: savedName },
        displayName: savedName,
        suggestedName: "Guest Ada",
        needsDisplayName: savedName === null,
        instance: { ...m.instance, hosted },
        flags: { ...m.flags, "onboarding.wizard_v1": wizardFlag },
      });
      const handlers = [
        http.get("*/api/v1/onboarding/wizard", () => {
          wizardHits();
          return HttpResponse.json(makeWizardState());
        }),
        http.patch("*/api/v1/me", async ({ request }) => {
          const body = (await request.json()) as { displayName?: string };
          savedName = body.displayName ?? "Guest Ada";
          return HttpResponse.json(meMod(fixtures.me));
        }),
        http.get("*/api/v1/me/handle", () =>
          HttpResponse.json({ available: true, suggestion: null }),
        ),
        http.get("*/api/v1/artifacts", () => page([], null)),
      ];

      if (hosted) {
        mountHosted("/shared", true, meMod, handlers);
      } else {
        mountSelfHosted(meMod, handlers, "/shared");
      }

      const dlg = await screen.findByRole("dialog", {
        name: "What do you like to be called?",
      });
      expect(dlg).toBeInTheDocument();
      expect(document.querySelector("[data-onboarding-wizard]")).toBeNull();
      expect(
        document.querySelector("[data-onboarding-wizard-loading]"),
      ).toBeNull();
      expect(wizardHits).not.toHaveBeenCalled();

      const input = within(dlg).getByLabelText("Your name");
      fireEvent.change(input, { target: { value: "Guest Ada" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", {
            name: "What do you like to be called?",
          }),
        ).toBeNull();
      });
      expect(savedName).toBe("Guest Ada");
      expect(wizardHits).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "member on / with onboarding.wizard_v1 ON holds ShellWithCreate while wizard query is pending and shows no duplicate DisplayNamePrompt (hosted=%s, #6165)",
    async (hosted) => {
      let resolveWizard!: () => void;
      const pendingWizard = new Promise<void>((resolve) => {
        resolveWizard = resolve;
      });
      const wizard = makeWizardState({
        isOwner: false,
        shouldShow: true,
        currentStep: 1,
        displayName: "",
      });
      const meMod = (m: Me): Me => ({
        ...m,
        user: { ...m.user, id: "u_member_1", role: "member", name: null },
        displayName: null,
        suggestedName: "Sam Member",
        needsDisplayName: true,
        instance: { ...m.instance, hosted },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      });
      const handlers = [
        http.get("*/api/v1/onboarding/wizard", async () => {
          await pendingWizard;
          return HttpResponse.json(wizard);
        }),
        http.get("*/api/v1/artifacts", () => page([], null)),
      ];

      if (hosted) {
        mountHosted("/", true, meMod, handlers);
      } else {
        mountSelfHosted(meMod, handlers, "/");
      }

      // While wizard query is in flight: loading gate is shown, ShellWithCreate
      // and DisplayNamePrompt must NOT flash-mount.
      await waitFor(() => {
        expect(
          document.querySelector("[data-onboarding-wizard-loading]"),
        ).not.toBeNull();
      });
      expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
      expect(
        screen.queryByRole("dialog", {
          name: "What do you like to be called?",
        }),
      ).toBeNull();
      expect(screen.queryByTestId("upload-files")).toBeNull();
      expect(screen.queryByTestId("sidebar-create-upload-files")).toBeNull();

      // Once wizard query resolves with shouldShow: true, wizard mounts cleanly
      // with zero duplicate DisplayNamePrompt.
      resolveWizard();
      await waitFor(() => {
        expect(
          screen.getByRole("heading", { name: "Confirm your name" }),
        ).toBeInTheDocument();
      });
      expect(
        document.querySelector("[data-onboarding-wizard-loading]"),
      ).toBeNull();
      expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
      expect(
        screen.queryByRole("dialog", {
          name: "What do you like to be called?",
        }),
      ).toBeNull();
    },
  );

  it.each([false, true])(
    "member on /?space=sp_123 with onboarding.wizard_v1 ON is not hijacked by wizard and mounts ShellWithCreate directly (hosted=%s, #6165)",
    async (hosted) => {
      let resolveWizard!: () => void;
      const pendingWizard = new Promise<void>((resolve) => {
        resolveWizard = resolve;
      });
      let wizardResolved = false;
      const wizard = makeWizardState({
        isOwner: false,
        shouldShow: true,
        currentStep: 1,
      });
      const meMod = (m: Me): Me => ({
        ...m,
        user: { ...m.user, id: "u_space_1", role: "member", name: "Ada" },
        displayName: "Ada",
        needsDisplayName: false,
        instance: { ...m.instance, hosted },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
        spaces: [
          ...(m.spaces ?? []),
          {
            id: "sp_123",
            name: "Engineering",
            kind: "shared",
            myRole: "editor",
            publicLinks: true,
          },
        ],
      });
      const handlers = [
        http.get("*/api/v1/onboarding/wizard", async () => {
          await pendingWizard;
          wizardResolved = true;
          return HttpResponse.json(wizard);
        }),
        http.get("*/api/v1/artifacts", () => page([], null)),
      ];

      if (hosted) {
        mountHosted("/?space=sp_123", true, meMod, handlers);
      } else {
        mountSelfHosted(meMod, handlers, "/?space=sp_123");
      }

      // Shell mounts directly even while wizard query is still pending.
      await screen.findByRole("navigation", { name: "Primary" });
      expect(
        document.querySelector("[data-onboarding-wizard-loading]"),
      ).toBeNull();
      expect(document.querySelector("[data-onboarding-wizard]")).toBeNull();

      // Even after wizard query settles with shouldShow: true, explicit space
      // deep-link is NEVER hijacked or unmounted.
      resolveWizard();
      await waitFor(() => {
        expect(wizardResolved).toBe(true);
      });
      expect(
        screen.getByRole("navigation", { name: "Primary" }),
      ).toBeInTheDocument();
      expect(document.querySelector("[data-onboarding-wizard]")).toBeNull();
      expect(
        document.querySelector("[data-onboarding-wizard-loading]"),
      ).toBeNull();
    },
  );

  it.each([false, true])(
    "member on / with onboarding.wizard_v1 ON fails open to ShellWithCreate when wizard query errors (hosted=%s, #6165)",
    async (hosted) => {
      let rejectWizard!: () => void;
      const pendingWizard = new Promise<void>((resolve) => {
        rejectWizard = resolve;
      });
      const wizardHits = vi.fn();
      const meMod = (m: Me): Me => ({
        ...m,
        user: { ...m.user, id: "u_err_1", role: "member", name: null },
        displayName: null,
        suggestedName: "Alex Fallback",
        needsDisplayName: true,
        instance: { ...m.instance, hosted },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      });
      const handlers = [
        http.get("*/api/v1/onboarding/wizard", async () => {
          wizardHits();
          await pendingWizard;
          return HttpResponse.json(
            { error: { code: "internal", message: "Wizard unavailable" } },
            { status: 500 },
          );
        }),
        http.get("*/api/v1/me/handle", () =>
          HttpResponse.json({ available: true, suggestion: null }),
        ),
        http.get("*/api/v1/artifacts", () => page([], null)),
      ];

      if (hosted) {
        mountHosted("/", true, meMod, handlers);
      } else {
        mountSelfHosted(meMod, handlers, "/");
      }

      await waitFor(() => {
        expect(
          document.querySelector("[data-onboarding-wizard-loading]"),
        ).not.toBeNull();
        expect(wizardHits).toHaveBeenCalled();
      });
      const hitsBeforeError = wizardHits.mock.calls.length;
      expect(hitsBeforeError).toBeGreaterThan(0);

      rejectWizard();

      // Fails open cleanly to ShellWithCreate and allows DisplayNamePrompt fallback.
      const dlg = await screen.findByRole("dialog", {
        name: "What do you like to be called?",
      });
      expect(dlg).toBeInTheDocument();
      expect(document.querySelector("[data-onboarding-wizard]")).toBeNull();
      expect(
        document.querySelector("[data-onboarding-wizard-loading]"),
      ).toBeNull();

      // Dismissing DisplayNamePrompt reveals the live app shell behind it with
      // zero retry loop from secondary consumers like FinishSetupBanner.
      fireEvent.click(within(dlg).getByRole("button", { name: "Not now" }));
      await screen.findByRole("navigation", { name: "Primary" });
      expect(wizardHits).toHaveBeenCalledTimes(hitsBeforeError);
    },
  );

  it.each([
    ["/a/id", "guest", false],
    ["/a/id", "guest", true],
    ["/a/id", "member", false],
    ["/a/id", "member", true],
    ["/@handle/slug", "guest", false],
    ["/@handle/slug", "guest", true],
    ["/@handle/slug", "member", false],
    ["/@handle/slug", "member", true],
  ] as const)(
    "direct artifact link (%s) shows DisplayNamePrompt for authenticated %s with onboarding.wizard_v1 ON (hosted=%s, #6165)",
    async (kind, role, hosted) => {
      const targetArtifact = fixtures.artifacts[0];
      const wizardHits = vi.fn();
      let savedName: string | null = null;
      const initialPath =
        kind === "/a/id" ? `/a/${targetArtifact.id}` : "/@ada/landing-page";
      const meMod = (m: Me): Me => ({
        ...m,
        user: {
          ...m.user,
          id: `u_direct_${role}_${hosted ? "h" : "s"}`,
          role,
          name: savedName,
        },
        displayName: savedName,
        suggestedName: "Ada Direct",
        needsDisplayName: savedName === null,
        instance: { ...m.instance, hosted },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      });
      const handlers = [
        http.get("*/api/v1/onboarding/wizard", () => {
          wizardHits();
          return HttpResponse.json(makeWizardState());
        }),
        http.get("*/api/v1/resolve-slug/ada/landing-page", () =>
          HttpResponse.json({
            id: targetArtifact.id,
            handle: "ada",
            slug: "landing-page",
            canonicalPath: `/a/${targetArtifact.id}`,
            slugPath: "/@ada/landing-page",
            redirect: false,
          }),
        ),
        http.patch("*/api/v1/me", async ({ request }) => {
          const body = (await request.json()) as { displayName?: string };
          savedName = body.displayName ?? "Ada Direct";
          return HttpResponse.json(meMod(fixtures.me));
        }),
        http.get("*/api/v1/me/handle", () =>
          HttpResponse.json({ available: true, suggestion: null }),
        ),
      ];

      if (hosted) {
        mountHosted(initialPath, true, meMod, handlers);
      } else {
        mountSelfHosted(meMod, handlers, initialPath);
      }

      const dlg = await screen.findByRole("dialog", {
        name: "What do you like to be called?",
      });
      expect(dlg).toBeInTheDocument();
      expect(document.querySelector("#oa-main.oa-bare")).not.toBeNull();
      expect(document.querySelector("[data-onboarding-wizard]")).toBeNull();
      expect(
        document.querySelector("[data-onboarding-wizard-loading]"),
      ).toBeNull();
      expect(wizardHits).not.toHaveBeenCalled();

      fireEvent.change(within(dlg).getByLabelText("Your name"), {
        target: { value: "Ada Direct" },
      });
      fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", {
            name: "What do you like to be called?",
          }),
        ).toBeNull();
      });
      expect(savedName).toBe("Ada Direct");
      expect(
        (
          await screen.findAllByRole("heading", {
            level: 1,
            name: targetArtifact.title,
          })
        ).length,
      ).toBeGreaterThan(0);
      expect(wizardHits).not.toHaveBeenCalled();
    },
  );

  it("direct artifact link preserves anonymous, /full, and embedded viewer behavior with no DisplayNamePrompt (#6165)", async () => {
    const publicArt =
      fixtures.artifacts.find((a) => a.visibility === "public") ??
      fixtures.artifacts[0];

    // 1. Anonymous visitor on public /a/:id: no DisplayNamePrompt.
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
      http.get("*/auth/providers", () => HttpResponse.json({ providers: [] })),
    );
    mount(`/a/${publicArt.id}`);
    expect(
      (
        await screen.findAllByRole("heading", {
          level: 1,
          name: publicArt.title,
        })
      ).length,
    ).toBeGreaterThan(0);
    expect(
      screen.queryByRole("dialog", {
        name: "What do you like to be called?",
      }),
    ).toBeNull();

    // 2. Authenticated user on /a/:id/full (non-standard viewer): no DisplayNamePrompt.
    document.body.innerHTML = "";
    mountSelfHosted(
      (m) => ({
        ...m,
        user: { ...m.user, id: "u_full_1", role: "guest", name: null },
        displayName: null,
        suggestedName: "Guest Full",
        needsDisplayName: true,
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      }),
      [],
      `/a/${publicArt.id}/full`,
    );
    await waitFor(() => {
      expect(document.querySelector("iframe")).not.toBeNull();
    });
    expect(
      screen.queryByRole("dialog", {
        name: "What do you like to be called?",
      }),
    ).toBeNull();

    // 3. Embedded /a/:id/full: no /me, no wizard, no DisplayNamePrompt.
    document.body.innerHTML = "";
    const meHits = vi.fn();
    setEmbedForTests(true);
    server.use(
      http.get("*/api/v1/me", () => {
        meHits();
        return HttpResponse.json({
          ...fixtures.me,
          needsDisplayName: true,
        });
      }),
    );
    mount(`/a/${publicArt.id}/full`);
    await waitFor(() => {
      expect(document.querySelector("iframe")).not.toBeNull();
    });
    expect(meHits).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", {
        name: "What do you like to be called?",
      }),
    ).toBeNull();
  });

  it.each([
    ["/", false],
    ["/", true],
    ["/mine", false],
    ["/mine", true],
    ["/team", false],
    ["/team", true],
  ] as const)(
    "cold visit to %s holds ShellWithCreate from first render through both deferred /me and /onboarding/wizard (hosted=%s, #6165)",
    async (entryPath, hosted) => {
      let resolveMe!: () => void;
      const pendingMe = new Promise<void>((resolve) => {
        resolveMe = resolve;
      });
      let resolveWizard!: () => void;
      const pendingWizard = new Promise<void>((resolve) => {
        resolveWizard = resolve;
      });
      const wizardHits = vi.fn();
      const wizard = makeWizardState({
        isOwner: false,
        shouldShow: true,
        currentStep: 1,
        displayName: "",
      });
      const meMod = (m: Me): Me => ({
        ...m,
        user: {
          ...m.user,
          id: `u_cold_${hosted ? "h" : "s"}`,
          role: "member",
          name: null,
        },
        displayName: null,
        suggestedName: "Cold Member",
        needsDisplayName: true,
        instance: { ...m.instance, hosted },
        flags: { ...m.flags, "onboarding.wizard_v1": true },
      });

      let sawPrimaryNav = false;
      let sawUploadFiles = false;
      let sawSidebarUpload = false;
      let sawDialog = false;
      const inspectDom = () => {
        if (document.querySelector('nav[aria-label="Primary"]'))
          sawPrimaryNav = true;
        if (document.querySelector('[data-testid="upload-files"]'))
          sawUploadFiles = true;
        if (
          document.querySelector('[data-testid="sidebar-create-upload-files"]')
        )
          sawSidebarUpload = true;
        if (document.querySelector('[role="dialog"]')) sawDialog = true;
      };
      const observer = new MutationObserver(inspectDom);
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
      });

      try {
        const baseHandlers = createHandlers({ hosted });
        const deferredMeHandler = http.get(
          "*/api/v1/me",
          async ({ request }) => {
            await pendingMe;
            const res = await getResponse(baseHandlers, request);
            if (!res?.ok) return res;
            return HttpResponse.json(meMod((await res.json()) as Me));
          },
        );
        const handlers = [
          deferredMeHandler,
          http.get("*/api/v1/onboarding/wizard", async () => {
            wizardHits();
            await pendingWizard;
            return HttpResponse.json(wizard);
          }),
          http.get("*/api/v1/artifacts", () => page([], null)),
        ];

        if (hosted) {
          mountHosted(entryPath, true, undefined, handlers);
        } else {
          server.use(...handlers);
          mount(entryPath);
        }
        inspectDom();

        // Phase 1: /me is still pending -> loading gate renders immediately,
        // zero wizard request yet, and ShellWithCreate never mounted.
        await waitFor(() => {
          expect(
            document.querySelector("[data-onboarding-wizard-loading]"),
          ).not.toBeNull();
        });
        expect(wizardHits).not.toHaveBeenCalled();
        expect(sawPrimaryNav).toBe(false);
        expect(sawUploadFiles).toBe(false);
        expect(sawSidebarUpload).toBe(false);
        expect(sawDialog).toBe(false);

        // Phase 2: /me resolves while /onboarding/wizard stays pending ->
        // loading gate stays up with zero transient shell mount.
        resolveMe();
        await waitFor(() => {
          expect(wizardHits).toHaveBeenCalled();
        });
        expect(
          document.querySelector("[data-onboarding-wizard-loading]"),
        ).not.toBeNull();
        expect(sawPrimaryNav).toBe(false);
        expect(sawUploadFiles).toBe(false);
        expect(sawSidebarUpload).toBe(false);
        expect(sawDialog).toBe(false);

        // Phase 3: /onboarding/wizard resolves with shouldShow: true ->
        // wizard mounts cleanly and Primary nav / upload input NEVER appeared.
        resolveWizard();
        await waitFor(() => {
          expect(
            screen.getByRole("heading", { name: "Confirm your name" }),
          ).toBeInTheDocument();
        });
        expect(
          document.querySelector("[data-onboarding-wizard-loading]"),
        ).toBeNull();
        expect(sawPrimaryNav).toBe(false);
        expect(sawUploadFiles).toBe(false);
        expect(sawSidebarUpload).toBe(false);
        expect(sawDialog).toBe(false);
      } finally {
        observer.disconnect();
      }
    },
  );
});

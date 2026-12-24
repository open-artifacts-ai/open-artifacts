import {
  AI_BYOK_FLAG,
  type AiCreditsView,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_FLAG,
  type Me,
  R,
} from "@oa/shared";
import { createByokMock } from "@oa/shared/mocks";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostedAssistantSettingsCard } from "../src/ai/HostedAssistantSettingsCard";
import { qk } from "../src/api/queries";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistant";
import { AskAgentComposer } from "../src/viewer/doc/DocBottomBar";
import { installHarness, lastClient, server } from "./harness";

installHarness();

const VENDOR_TERMS_RE = /\b(Cloudflare|Workers AI|D1|R2|KV)\b/i;

function assertCleanCopy(el: HTMLElement) {
  const txt = el.textContent ?? "";
  expect(txt).not.toMatch(VENDOR_TERMS_RE);
  expect(txt).not.toContain("—");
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

function mockCreditsView(remaining: number): AiCreditsView {
  return {
    hosted: true,
    unmetered: false,
    planTier: "team",
    seatCount: 2,
    periodKey: "2026-12",
    monthlyAllowanceMicroUsd: 2_000_000,
    includedUsedMicroUsd: 0,
    includedRemainingMicroUsd: remaining * 5_000,
    prepaidBalanceMicroUsd: 0,
    reservedMicroUsd: 0,
    availableMicroUsd: remaining * 5_000,
    includedCredits: 400,
    includedRemainingCredits: remaining,
    prepaidCredits: 0,
    totalRemainingCredits: remaining,
    modelCreditWeights: { deepseek: 1, luna: 2, terra: 4, sonnet: 5 },
    autoReload: {
      enabled: false,
      thresholdMicroUsd: 1_000_000,
      packUsd: 10,
      monthlyCapMicroUsd: 24_000_000,
      monthlySpentMicroUsd: 0,
      monthlyPeriodKey: "2026-12",
    },
    packs: [],
    recentLedger: [],
  };
}

function mockMe(opts: {
  hosted?: boolean;
  tier?: "free" | "trial" | "solo" | "team" | "business";
  status?: "active" | "suspended";
  role?: "owner" | "admin" | "member";
  byokFlag?: boolean;
  hostedAiFlag?: boolean;
}): Me {
  const hosted = opts.hosted ?? true;
  return {
    ...fixtures.me,
    user: {
      ...fixtures.me.user,
      id: `user_${opts.role ?? "owner"}_1`,
      role: opts.role ?? "owner",
    },
    instance: {
      ...fixtures.me.instance,
      hosted,
      plan: hosted ? "paid" : "free",
      ...(hosted
        ? {
            billing: {
              tier: opts.tier ?? "team",
              status: opts.status ?? "active",
              trialEndsAt: null,
              graceUntil: null,
              readOnly: opts.status === "suspended",
              locked: false,
            },
          }
        : {}),
    },
    canConnect: true,
    flags: {
      ...fixtures.me.flags,
      [HOSTED_AI_FLAG]: opts.hostedAiFlag ?? true,
      [AI_BYOK_FLAG]: opts.byokFlag ?? true,
    },
  } as unknown as Me;
}

function makeFakeCredential() {
  const buf = new Uint8Array([1, 2, 3, 4]).buffer;
  return {
    id: "cred-id-1",
    rawId: buf,
    type: "public-key",
    authenticatorAttachment: "platform",
    getClientExtensionResults: () => ({}),
    response: {
      clientDataJSON: buf,
      authenticatorData: buf,
      signature: buf,
      userHandle: null,
    },
    toJSON: () => ({
      id: "cred-id-1",
      rawId: "AQIDBA",
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: "AQIDBA",
        authenticatorData: "AQIDBA",
        signature: "AQIDBA",
      },
    }),
  } as unknown as PublicKeyCredential;
}

function stubWebAuthn(impl?: () => Promise<PublicKeyCredential | null>) {
  const get = vi.fn(impl ?? (async () => makeFakeCredential()));
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get },
  });
  return get;
}

beforeEach(() => {
  stubWebAuthn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("BYOK Settings (#5711 Slice 3)", () => {
  it("renders zero BYOK UI and makes zero BYOK requests when ai.byok is off", async () => {
    let byokHits = 0;
    const me = mockMe({ hosted: true, tier: "team", byokFlag: false });
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.aiByok}`, () => {
        byokHits += 1;
        return HttpResponse.json({}, { status: 404 });
      }),
      http.get("*/api/v1/billing/ai-credits", () =>
        HttpResponse.json({
          planTier: "team",
          periodKey: "2026-12",
          includedCredits: 400,
          includedRemainingCredits: 320,
          prepaidCredits: 0,
          totalRemainingCredits: 320,
          unmetered: false,
          modelCreditWeights: { deepseek: 1, luna: 2, terra: 4, sonnet: 5 },
          packs: [],
          autoReload: {
            enabled: false,
            thresholdMicroUsd: 0,
            packUsd: 10,
            monthlyCapMicroUsd: 24_000_000,
          },
          recentLedger: [],
        }),
      ),
    );
    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await screen.findByText(/Summon with/);
    expect(container.querySelector("[data-byok-settings]")).toBeNull();
    expect(byokHits).toBe(0);
  });

  it("covers full hosted paid setup, validation, test connection, passkey save, fallback policy, rotate, and remove", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
      http.get("*/api/v1/billing/ai-credits", () =>
        HttpResponse.json({
          planTier: "team",
          periodKey: "2026-12",
          includedCredits: 400,
          includedRemainingCredits: 400,
          prepaidCredits: 0,
          totalRemainingCredits: 400,
          unmetered: false,
          modelCreditWeights: { deepseek: 1, luna: 2, terra: 4, sonnet: 5 },
          packs: [],
          autoReload: {
            enabled: false,
            thresholdMicroUsd: 0,
            packUsd: 10,
            monthlyCapMicroUsd: 24_000_000,
          },
          recentLedger: [],
        }),
      ),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );

    // Default state.
    const defaultHeading = await screen.findByText("Open Artifacts credits");
    expect(defaultHeading).toBeTruthy();
    assertCleanCopy(container);

    // Open setup form.
    fireEvent.click(screen.getByRole("button", { name: "Bring your own key" }));
    expect(screen.getByText("One key for everyone")).toBeTruthy();
    const keyInput = screen.getByLabelText("API key") as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    expect(keyInput.autocomplete).toBe("off");
    expect(keyInput.value).toBe("");

    // Switching to Custom shows Base URL + Model ID and clears key.
    fireEvent.change(keyInput, { target: { value: "sk-ant-test-1234567890" } });
    fireEvent.change(screen.getByLabelText("Provider"), {
      target: { value: "custom" },
    });
    expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe(
      "",
    );
    expect(screen.getByLabelText("Base URL")).toBeTruthy();
    expect(screen.getByLabelText("Model ID")).toBeTruthy();

    // Blocked custom URL is refused cleanly.
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "http://127.0.0.1/v1" },
    });
    fireEvent.change(screen.getByLabelText("Model ID"), {
      target: { value: "my-model" },
    });
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-test-valid-key-123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText(/public HTTPS endpoint without redirects/),
    ).toBeTruthy();

    // Switch back to Anthropic, test invalid key, then valid key.
    fireEvent.change(screen.getByLabelText("Provider"), {
      target: { value: "anthropic" },
    });
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-invalid-key-9999999" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText(/The provider refused this key/),
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-ant-valid-key-7K2M" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText("Connection successful. The model responded."),
    ).toBeTruthy();

    // Fallback switch is off by default on setup.
    const sw = screen.getByRole("switch");
    expect(sw.getAttribute("aria-checked")).toBe("false");

    // Save with passkey dialog -> WebAuthn -> Connected state.
    fireEvent.click(screen.getByRole("button", { name: "Save with passkey" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Confirm workspace change")).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(await screen.findByText("Workspace settings saved.")).toBeTruthy();
    expect(screen.getByText(/Anthropic · •••• 7K2M/)).toBeTruthy();
    // Ensure no fabricated token numbers are shown.
    expect(container.textContent).not.toContain("18,420");
    assertCleanCopy(container);

    // Toggling fallback reveals Save with passkey; cancelling dialog leaves draft ready.
    fireEvent.click(screen.getByRole("switch"));
    expect(
      screen.getByRole("button", { name: "Save with passkey" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save with passkey" }));
    const polDialog = await screen.findByRole("dialog");
    fireEvent.click(within(polDialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe(
      "true",
    );

    // Passkey cancellation keeps settings unchanged and reverts fallback.
    stubWebAuthn(async () => {
      const e = new Error("cancelled");
      e.name = "NotAllowedError";
      throw e;
    });
    fireEvent.click(screen.getByRole("button", { name: "Save with passkey" }));
    const polDialog2 = await screen.findByRole("dialog");
    fireEvent.click(
      within(polDialog2).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(
      await screen.findByText(
        "Verification cancelled. Settings are unchanged.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe(
      "false",
    );

    // Rotate key keeping stored key (empty API key input).
    stubWebAuthn();
    fireEvent.click(screen.getByRole("button", { name: "Rotate key" }));
    const rotateKey = screen.getByLabelText("API key") as HTMLInputElement;
    expect(rotateKey.value).toBe("");
    expect(rotateKey.placeholder).toContain("Leave blank");
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "claude-haiku-5-5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save with passkey" }));
    const rotDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(rotDialog).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(await screen.findByText("Claude Haiku 5.5")).toBeTruthy();

    // Remove key via passkey.
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    const rmDialog = await screen.findByRole("dialog");
    expect(
      within(rmDialog).getByText(
        "Future requests will use Open Artifacts credits.",
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(rmDialog).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(await screen.findByText("Workspace key removed.")).toBeTruthy();
    expect(screen.getByText("Open Artifacts credits")).toBeTruthy();
  });

  it("shows upgrade state on hosted Free/Trial and Solo free month", async () => {
    const me = mockMe({ hosted: true, tier: "free", role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
    );
    const { unmount } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    expect(
      await screen.findByText(
        "Keep using your included credits. A workspace key is available on Solo, Team and Business.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Compare plans" })).toBeTruthy();
    unmount();
    lastClient.clear();

    const soloMe = mockMe({ hosted: true, tier: "solo", role: "owner" });
    const soloMock = createByokMock(
      () => soloMe.flags,
      () => soloMe,
      { eligibilityOverride: "needs_paid_plan" },
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(soloMe)),
      ...soloMock.handlers,
    );
    await renderWithApp(<HostedAssistantSettingsCard />, soloMe);
    expect(
      await screen.findByText(/starts once your Solo plan is paid/),
    ).toBeTruthy();
  });

  it("allows admin inspect and remove on plan_inactive workspace", async () => {
    const me = mockMe({
      hosted: true,
      tier: "team",
      status: "suspended",
      role: "admin",
    });
    const mock = createByokMock(
      () => me.flags,
      () => me,
      {
        configured: true,
        revision: 2,
        provider: "openai",
        endpoint: "https://api.openai.com/v1",
        model: "gpt-6.1-terra",
        keyLast4: "9P3Q",
        fallbackToOaCredits: false,
        updatedAt: "2026-12-23T00:00:00.000Z",
        eligibilityOverride: "plan_inactive",
      },
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
    );
    await renderWithApp(<HostedAssistantSettingsCard />, me);
    expect(await screen.findByText(/OpenAI · •••• 9P3Q/)).toBeTruthy();
    expect(
      screen.getByText(
        "Using your own model key is paused until the plan is paid.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rotate key" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(await screen.findByText("Workspace key removed.")).toBeTruthy();
  });

  it("supports self-hosted mode without fallback toggle", async () => {
    const me = mockMe({ hosted: false, role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
    );
    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    expect(await screen.findByText("Installation default")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Bring your own key" }));
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-selfhosted-valid-key-1234" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save with passkey" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(await screen.findByText("Workspace settings saved.")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    const rmDialog = await screen.findByRole("dialog");
    expect(
      within(rmDialog).getByText(
        "Future requests return to the installation default.",
      ),
    ).toBeTruthy();
    assertCleanCopy(container);
  });

  it("shows Reload action on 409 conflict and refreshes after uncertain write", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
      {
        configured: true,
        revision: 1,
        provider: "anthropic",
        endpoint: "https://api.anthropic.com/v1",
        model: "claude-sonnet-5-6",
        keyLast4: "7K2M",
        failNext: "conflict",
      },
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
    );
    await renderWithApp(<HostedAssistantSettingsCard />, me);
    await screen.findByText(/Anthropic · •••• 7K2M/);
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(
      await screen.findByText(
        "Settings changed elsewhere. Reload before saving.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });

  it("distinguishes HTTP 409 no_passkey and passkey_cooling from revision conflicts", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
      {
        configured: true,
        revision: 2,
        provider: "anthropic",
        endpoint: "https://api.anthropic.com",
        model: "claude-sonnet-5-6",
        keyLast4: "7K2M",
        failNext: "no_passkey",
      },
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
    );
    await renderWithApp(<HostedAssistantSettingsCard />, me);
    await screen.findByText(/Anthropic · •••• 7K2M/);

    // 409 no_passkey
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(
      await screen.findByText("Add a passkey in your settings first"),
    ).toBeTruthy();
    expect(screen.queryByText(/Settings changed elsewhere/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();

    // 409 passkey_cooling
    mock.state.failNext = "passkey_cooling";
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Continue with passkey" }),
    );
    expect(
      await screen.findByText(
        "A new passkey can approve 24 hours after it is added",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Settings changed elsewhere/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("keeps Reload recovery banner visible after uncertain 500 write and locks dialog during saving", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
    );
    const putGate: { resolve: ((res: Response) => void) | null } = {
      resolve: null,
    };
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.put(`*${R.aiByok}`, async () => {
        return await new Promise<Response>((resolve) => {
          putGate.resolve = resolve;
        });
      }),
      ...mock.handlers,
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    await screen.findByText("Open Artifacts credits");
    fireEvent.click(screen.getByRole("button", { name: "Bring your own key" }));
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-ant-valid-key-7K2M" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save with passkey" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Continue with passkey" }),
    );

    // Wait for the in-flight PUT ("saving" ceremony phase).
    await waitFor(() => expect(putGate.resolve).not.toBeNull());
    expect(within(dialog).getByText("Saving workspace settings…")).toBeTruthy();
    const cancelBtn = within(dialog).getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    expect(cancelBtn.disabled).toBe(true);
    // Escape must not close the dialog while saving.
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    // Clicking Cancel must not dismiss the dialog while saving.
    fireEvent.click(cancelBtn);
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Resolve with 500 (uncertain write).
    putGate.resolve?.(
      HttpResponse.json(
        { error: { code: "internal_error", message: "boom" } },
        { status: 500 },
      ),
    );

    expect(
      await screen.findByText(
        "The last change may not have completed. Reload before trying again.",
      ),
    ).toBeTruthy();
    expect(container.querySelector("[data-byok-reload-banner]")).toBeTruthy();

    // Editing a field or clicking Cancel must NOT dismiss the Reload banner.
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-ant-retry-key-8888" },
    });
    expect(container.querySelector("[data-byok-reload-banner]")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(container.querySelector("[data-byok-reload-banner]")).toBeTruthy();

    // Clicking Reload recovers cleanly once the refetch succeeds.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect(container.querySelector("[data-byok-reload-banner]")).toBeNull(),
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Bring your own key",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it("disables save when storageReady is false", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
      { storageReady: false },
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
    );
    await renderWithApp(<HostedAssistantSettingsCard />, me);
    expect(
      await screen.findByText(/encryption is not configured/),
    ).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Bring your own key",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("renders non-admin Member summary without calling admin BYOK endpoint", async () => {
    let adminHits = 0;
    const me = mockMe({ hosted: true, tier: "team", role: "member" });
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.aiByok}`, () => {
        adminHits += 1;
        return HttpResponse.json({}, { status: 403 });
      }),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "anthropic", model: "claude-sonnet-5-6" },
        }),
      ),
    );
    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );
    expect(
      await screen.findByText("Powered by workspace Anthropic key"),
    ).toBeTruthy();
    expect(
      screen.getByText(/Claude Sonnet 5.6 · Managed by your workspace admin/),
    ).toBeTruthy();
    expect(adminHits).toBe(0);
    assertCleanCopy(container);
  });

  it("aligns hosted owner badge and hides OA model grid and credits when workspace key is active with fallback off", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
      {
        configured: true,
        revision: 1,
        provider: "anthropic",
        endpoint: "https://api.anthropic.com",
        model: "claude-sonnet-5-6",
        keyLast4: "7K2M",
        fallbackToOaCredits: false,
      },
    );
    let creditsHits = 0;
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
      http.get("*/api/v1/billing/ai-credits", () => {
        creditsHits += 1;
        return HttpResponse.json(mockCreditsView(400));
      }),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );

    expect(
      await screen.findByText("Workspace Anthropic key active"),
    ).toBeTruthy();
    expect(screen.queryByText(/Paid tier · DeepSeek active/)).toBeNull();
    expect(
      screen.queryByRole("radiogroup", { name: "Assistant model" }),
    ).toBeNull();
    expect(
      screen.queryByText(/All models draw from one shared credit pool/),
    ).toBeNull();
    expect(screen.queryByText(/1 credit \/ reply/)).toBeNull();
    expect(container.querySelector("[data-byok-fallback-summary]")).toBeNull();
    expect(creditsHits).toBe(0);
    assertCleanCopy(container);
  });

  it("aligns hosted member badge and hides OA model grid and credits when workspace key is active", async () => {
    let adminHits = 0;
    const me = mockMe({ hosted: true, tier: "team", role: "member" });
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.aiByok}`, () => {
        adminHits += 1;
        return HttpResponse.json({}, { status: 403 });
      }),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "anthropic", model: "claude-sonnet-5-6" },
        }),
      ),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );

    expect(
      await screen.findByText("Workspace Anthropic key active"),
    ).toBeTruthy();
    expect(screen.queryByText(/Paid tier · DeepSeek active/)).toBeNull();
    expect(
      screen.queryByRole("radiogroup", { name: "Assistant model" }),
    ).toBeNull();
    expect(
      screen.queryByText(/All models draw from one shared credit pool/),
    ).toBeNull();
    expect(screen.queryByText(/1 credit \/ reply/)).toBeNull();
    expect(container.querySelector("[data-byok-fallback-summary]")).toBeNull();
    expect(adminHits).toBe(0);
    assertCleanCopy(container);
  });

  it("shows workspace key primary badge and labels OA fallback separately when fallback is on", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    const mock = createByokMock(
      () => me.flags,
      () => me,
      {
        configured: true,
        revision: 2,
        provider: "anthropic",
        endpoint: "https://api.anthropic.com",
        model: "claude-sonnet-5-6",
        keyLast4: "7K2M",
        fallbackToOaCredits: true,
      },
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      ...mock.handlers,
      http.get("*/api/v1/billing/ai-credits", () =>
        HttpResponse.json(mockCreditsView(325)),
      ),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );

    expect(
      await screen.findByText("Workspace Anthropic key active"),
    ).toBeTruthy();
    expect(screen.queryByText(/Paid tier · DeepSeek active/)).toBeNull();
    expect(
      screen.queryByRole("radiogroup", { name: "Assistant model" }),
    ).toBeNull();
    expect(screen.getByText(/Fallback · Open Artifacts credits/)).toBeTruthy();
    expect(await screen.findByText(/325 left/)).toBeTruthy();
    expect(
      screen.getByText(
        /Only used if your workspace key hits a rate limit or outage/,
      ),
    ).toBeTruthy();
    assertCleanCopy(container);
  });

  it("preserves existing credit/model UI when no workspace key is active and when flag is off", async () => {
    // Flag ON, no key configured
    const meOn = mockMe({ hosted: true, tier: "team", role: "owner" });
    const mock = createByokMock(
      () => meOn.flags,
      () => meOn,
      { configured: false },
    );
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(meOn)),
      ...mock.handlers,
      http.get("*/api/v1/billing/ai-credits", () =>
        HttpResponse.json(mockCreditsView(250)),
      ),
    );

    const view1 = await renderWithApp(<HostedAssistantSettingsCard />, meOn);
    expect(await screen.findByText("Paid tier · DeepSeek active")).toBeTruthy();
    expect(
      screen.getByRole("radiogroup", { name: "Assistant model" }),
    ).toBeTruthy();
    expect(
      screen.getByText(/All models draw from one shared credit pool/),
    ).toBeTruthy();
    expect(
      view1.container.querySelector("[data-byok-routing-badge]"),
    ).toBeNull();
    view1.unmount();

    // Flag OFF
    const meOff = mockMe({
      hosted: true,
      tier: "team",
      role: "owner",
      byokFlag: false,
    });
    server.use(http.get("*/api/v1/me", () => HttpResponse.json(meOff)));
    const view2 = await renderWithApp(<HostedAssistantSettingsCard />, meOff);
    expect(await screen.findByText("Paid tier · DeepSeek active")).toBeTruthy();
    expect(
      screen.getByRole("radiogroup", { name: "Assistant model" }),
    ).toBeTruthy();
    expect(
      screen.getByText(/All models draw from one shared credit pool/),
    ).toBeTruthy();
    expect(
      view2.container.querySelector("[data-byok-routing-badge]"),
    ).toBeNull();
  });

  it("shows checking state and blocks credit/DeepSeek UI while member library availability is pending", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "member" });
    me.flags["ai.member_credits"] = true;
    const gate: { resolve: ((res: Response) => void) | null } = {
      resolve: null,
    };
    let billingHits = 0;
    let personalHits = 0;
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get("*/api/v1/billing/ai-credits", () => {
        billingHits += 1;
        return HttpResponse.json(mockCreditsView(400));
      }),
      http.get(`*${R.myAiCredits}`, () => {
        personalHits += 1;
        return HttpResponse.json({});
      }),
      http.get(
        `*${R.aiLibrary}`,
        async () =>
          await new Promise<Response>((resolve) => {
            gate.resolve = resolve;
          }),
      ),
    );

    const { container } = await renderWithApp(
      <HostedAssistantSettingsCard />,
      me,
    );

    await waitFor(() => expect(gate.resolve).not.toBeNull());
    expect(screen.getByText("Checking workspace routing…")).toBeTruthy();
    expect(screen.getByText("Checking workspace settings…")).toBeTruthy();
    expect(screen.queryByText(/Paid tier · DeepSeek active/)).toBeNull();
    expect(
      screen.queryByRole("radiogroup", { name: "Assistant model" }),
    ).toBeNull();
    expect(billingHits).toBe(0);
    expect(personalHits).toBe(0);

    // Resolve with active workspace key -> zero credit queries still!
    gate.resolve?.(
      HttpResponse.json({
        available: true,
        docs: true,
        slides: false,
        byok: { provider: "anthropic", model: "claude-sonnet-5-6" },
      }),
    );
    expect(
      await screen.findByText("Workspace Anthropic key active"),
    ).toBeTruthy();
    expect(screen.queryByText(/Paid tier · DeepSeek active/)).toBeNull();
    expect(billingHits).toBe(0);
    expect(personalHits).toBe(0);
    assertCleanCopy(container);
  });

  it("shows unavailable with Retry and blocks credit/DeepSeek UI when member library availability returns 503", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "member" });
    me.flags["ai.member_credits"] = true;
    let fail = true;
    let billingHits = 0;
    let personalHits = 0;
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get("*/api/v1/billing/ai-credits", () => {
        billingHits += 1;
        return HttpResponse.json(mockCreditsView(400));
      }),
      http.get(`*${R.myAiCredits}`, () => {
        personalHits += 1;
        return HttpResponse.json({});
      }),
      http.get(`*${R.aiLibrary}`, () =>
        fail
          ? HttpResponse.json(
              { error: { code: "internal", message: "unavailable" } },
              { status: 503 },
            )
          : HttpResponse.json({
              available: true,
              docs: true,
              slides: false,
              byok: { provider: "anthropic", model: "claude-sonnet-5-6" },
            }),
      ),
    );

    await renderWithApp(<HostedAssistantSettingsCard />, me);

    expect(await screen.findByText("Routing unavailable")).toBeTruthy();
    expect(screen.getByText("Couldn’t load workspace settings.")).toBeTruthy();
    expect(screen.queryByText(/Paid tier · DeepSeek active/)).toBeNull();
    expect(
      screen.queryByRole("radiogroup", { name: "Assistant model" }),
    ).toBeNull();
    expect(billingHits).toBe(0);
    expect(personalHits).toBe(0);

    // Retry recovers cleanly to active workspace key.
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("Workspace Anthropic key active"),
    ).toBeTruthy();
    expect(billingHits).toBe(0);
    expect(personalHits).toBe(0);
  });

  it("shows unavailable with Try again and blocks credit/DeepSeek UI when owner BYOK read returns 503", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    me.flags["ai.member_credits"] = true;
    const mock = createByokMock(
      () => me.flags,
      () => me,
      {
        configured: true,
        revision: 1,
        provider: "anthropic",
        endpoint: "https://api.anthropic.com",
        model: "claude-sonnet-5-6",
        keyLast4: "7K2M",
        fallbackToOaCredits: false,
      },
    );
    let fail = true;
    let billingHits = 0;
    let personalHits = 0;
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get("*/api/v1/billing/ai-credits", () => {
        billingHits += 1;
        return HttpResponse.json(mockCreditsView(400));
      }),
      http.get(`*${R.myAiCredits}`, () => {
        personalHits += 1;
        return HttpResponse.json({});
      }),
      http.get(`*${R.aiByok}`, () =>
        fail
          ? HttpResponse.json(
              { error: { code: "internal", message: "unavailable" } },
              { status: 503 },
            )
          : undefined,
      ),
      ...mock.handlers,
    );

    await renderWithApp(<HostedAssistantSettingsCard />, me);

    expect(await screen.findByText("Routing unavailable")).toBeTruthy();
    expect(screen.getByText("Couldn’t load workspace settings.")).toBeTruthy();
    expect(screen.queryByText(/Paid tier · DeepSeek active/)).toBeNull();
    expect(
      screen.queryByRole("radiogroup", { name: "Assistant model" }),
    ).toBeNull();
    expect(screen.queryByText(/1 credit \/ reply/)).toBeNull();
    expect(billingHits).toBe(0);
    expect(personalHits).toBe(0);

    // Try again recovers cleanly to active workspace key.
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByText("Workspace Anthropic key active"),
    ).toBeTruthy();
    expect(billingHits).toBe(0);
    expect(personalHits).toBe(0);
  });

  it("makes zero billing or personal credit requests for owner and member when ai.member_credits is on and workspace key has fallback off", async () => {
    const ownerMe = mockMe({ hosted: true, tier: "team", role: "owner" });
    ownerMe.flags["ai.member_credits"] = true;
    const mock = createByokMock(
      () => ownerMe.flags,
      () => ownerMe,
      {
        configured: true,
        revision: 1,
        provider: "anthropic",
        endpoint: "https://api.anthropic.com",
        model: "claude-sonnet-5-6",
        keyLast4: "7K2M",
        fallbackToOaCredits: false,
      },
    );
    let billingHits = 0;
    let personalHits = 0;
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(ownerMe)),
      http.get("*/api/v1/billing/ai-credits", () => {
        billingHits += 1;
        return HttpResponse.json(mockCreditsView(400));
      }),
      http.get(`*${R.myAiCredits}`, () => {
        personalHits += 1;
        return HttpResponse.json({});
      }),
      ...mock.handlers,
    );

    const ownerView = await renderWithApp(
      <HostedAssistantSettingsCard />,
      ownerMe,
    );
    expect(
      await screen.findByText("Workspace Anthropic key active"),
    ).toBeTruthy();
    expect(billingHits).toBe(0);
    expect(personalHits).toBe(0);
    ownerView.unmount();

    const memberMe = mockMe({ hosted: true, tier: "team", role: "member" });
    memberMe.flags["ai.member_credits"] = true;
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(memberMe)),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "anthropic", model: "claude-sonnet-5-6" },
        }),
      ),
    );
    await renderWithApp(<HostedAssistantSettingsCard />, memberMe);
    expect(
      await screen.findByText("Workspace Anthropic key active"),
    ).toBeTruthy();
    expect(billingHits).toBe(0);
    expect(personalHits).toBe(0);
  });
});

describe("BYOK Composer cues (#5711 Slice 3)", () => {
  it("shows workspace key cue and fallback confirmation in LibraryAssistant", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "member" });
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "anthropic", model: "claude-sonnet-5-6" },
        }),
      ),
      http.post(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          reply: "Fallback reply.",
          sources: [],
          payer: "oa_fallback",
          fallbackReason: "rate_limited",
        }),
      ),
    );
    await renderWithApp(
      <LibraryAssistant
        destination={{ label: "My Library", readOnly: false }}
        docs
        slides={false}
        open
        onOpenChange={() => {}}
        hidden={false}
        onCreated={() => {}}
      />,
      me,
    );
    expect(
      await screen.findByText("Workspace Anthropic key · Claude Sonnet 5.6"),
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "Summarize" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(
      await screen.findByText(
        "Used Open Artifacts credits for this reply because the provider reached its rate limit.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Open Artifacts credits · DeepSeek v4.1 Flash"),
    ).toBeTruthy();

    // Sending another turn clears the stale fallback notice.
    server.use(
      http.post(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          reply: "Direct BYOK reply.",
          sources: [],
          payer: "byok",
        }),
      ),
    );
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "Follow up" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Direct BYOK reply.")).toBeTruthy();
    expect(
      screen.queryByText(/Used Open Artifacts credits for this reply/),
    ).toBeNull();
    expect(
      screen.getByText("Workspace Anthropic key · Claude Sonnet 5.6"),
    ).toBeTruthy();
  });

  it("surfaces self-hosted BYOK 429/503 errors visibly in LibraryAssistant", async () => {
    const me = mockMe({ hosted: false, role: "member" });
    let nextStatus = 429;
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "anthropic", model: "claude-sonnet-5-6" },
        }),
      ),
      http.post(`*${R.aiLibrary}`, () =>
        HttpResponse.json(
          {
            error: {
              code: nextStatus === 429 ? "rate_limited" : "ai_unavailable",
              message:
                nextStatus === 429
                  ? "The provider reached its rate limit."
                  : "The provider is temporarily unavailable.",
            },
          },
          { status: nextStatus },
        ),
      ),
    );
    await renderWithApp(
      <LibraryAssistant
        destination={{ label: "My Library", readOnly: false }}
        docs
        slides={false}
        open
        onOpenChange={() => {}}
        hidden={false}
        onCreated={() => {}}
      />,
      me,
    );
    await screen.findByText("Workspace Anthropic key · Claude Sonnet 5.6");

    // 429 provider rate limit
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "First try" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(
      await screen.findByText("The provider reached its rate limit."),
    ).toBeTruthy();

    // 503 provider unavailable
    nextStatus = 503;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("The provider is temporarily unavailable."),
    ).toBeTruthy();
  });

  it("surfaces hosted BYOK fallback 402 insufficient_credits visibly in LibraryAssistant", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "member" });
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "anthropic", model: "claude-sonnet-5-6" },
        }),
      ),
      http.post(`*${R.aiLibrary}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "insufficient_credits",
              message: "Not enough Open Artifacts credits for fallback.",
            },
          },
          { status: 402 },
        ),
      ),
    );
    await renderWithApp(
      <LibraryAssistant
        destination={{ label: "My Library", readOnly: false }}
        docs
        slides={false}
        open
        onOpenChange={() => {}}
        hidden={false}
        onCreated={() => {}}
      />,
      me,
    );
    await screen.findByText("Workspace Anthropic key · Claude Sonnet 5.6");

    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "Summarize" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(
      await screen.findByText("No credits left. Check Plan & Billing."),
    ).toBeTruthy();
  });

  it("shows workspace key cue and fallback notice in DocBottomBar AskAgentComposer", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "member" });
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get("*/api/v1/artifacts/art_1/agents", () =>
        HttpResponse.json([
          {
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
          },
        ]),
      ),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "openai", model: "gpt-6.1-terra" },
        }),
      ),
      http.post("*/api/v1/artifacts/art_1/ai/ask", () =>
        HttpResponse.json({
          threadId: "thr_1",
          reply: "Done.",
          model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
          attribution: "Hosted · DeepSeek v4.1 Flash",
          steps: 1,
          stoppedReason: "completed",
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
          payer: "oa_fallback",
          fallbackReason: "provider_error",
        }),
      ),
    );

    const { container } = await renderWithApp(
      <AskAgentComposer
        selection={{
          choice: { kind: "default" },
          setChoice: vi.fn(),
          last: null,
        }}
        artifactId="art_1"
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
      />,
      me,
    );

    expect(
      await screen.findByText("Workspace OpenAI key · GPT-6.1 Terra"),
    ).toBeTruthy();
    expect(container.querySelector("[data-hosted-ask-hint]")).toBeNull();

    fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
      target: { value: "Summarize this page" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));

    expect(
      await screen.findByText(
        "Used Open Artifacts credits for this reply because the provider was unavailable.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Open Artifacts credits · DeepSeek v4.1 Flash"),
    ).toBeTruthy();
    await waitFor(() => {
      assertCleanCopy(container);
    });
  });

  it("surfaces self-hosted BYOK 429/503 errors visibly in DocBottomBar AskAgentComposer", async () => {
    const me = mockMe({ hosted: false, role: "member" });
    let nextStatus = 429;
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get("*/api/v1/artifacts/art_1/agents", () =>
        HttpResponse.json([
          {
            key: HOSTED_AI_AGENT_KEY,
            name: "Assistant",
            online: true,
            state: "online",
            hosted: true,
            product: "Self-hosted · DeepSeek v4.1 Flash",
            model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
            lastActiveAt: null,
            machine: null,
            folder: null,
            startedAt: null,
            owner: null,
            askState: "listening",
          },
        ]),
      ),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "openai", model: "gpt-6.1-terra" },
        }),
      ),
      http.post("*/api/v1/artifacts/art_1/ai/ask", () =>
        HttpResponse.json(
          {
            error: {
              code: nextStatus === 429 ? "rate_limited" : "ai_unavailable",
              message:
                nextStatus === 429
                  ? "Provider rate limit reached on workspace key."
                  : "Workspace key provider is unavailable.",
            },
          },
          { status: nextStatus },
        ),
      ),
    );
    await renderWithApp(
      <AskAgentComposer
        selection={{
          choice: { kind: "default" },
          setChoice: vi.fn(),
          last: null,
        }}
        artifactId="art_1"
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
      />,
      me,
    );
    await screen.findByText("Workspace OpenAI key · GPT-6.1 Terra");

    fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
      target: { value: "Summarize" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));
    expect(
      await screen.findByText("Provider rate limit reached on workspace key."),
    ).toBeTruthy();

    nextStatus = 503;
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));
    expect(
      await screen.findByText("Workspace key provider is unavailable."),
    ).toBeTruthy();
  });

  it("surfaces hosted BYOK fallback 402 insufficient_credits visibly in DocBottomBar AskAgentComposer", async () => {
    const me = mockMe({ hosted: true, tier: "team", role: "owner" });
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json(me)),
      http.get("*/api/v1/artifacts/art_1/agents", () =>
        HttpResponse.json([
          {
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
          },
        ]),
      ),
      http.get(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          available: true,
          docs: true,
          slides: false,
          byok: { provider: "openai", model: "gpt-6.1-terra" },
        }),
      ),
      http.post("*/api/v1/artifacts/art_1/ai/ask", () =>
        HttpResponse.json(
          {
            error: {
              code: "insufficient_credits",
              message: "Out of credits for fallback.",
              details: {
                planTier: "team",
                canTopUp: true,
                canUpgrade: false,
              },
            },
          },
          { status: 402 },
        ),
      ),
    );
    const { container } = await renderWithApp(
      <AskAgentComposer
        selection={{
          choice: { kind: "default" },
          setChoice: vi.fn(),
          last: null,
        }}
        artifactId="art_1"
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
      />,
      me,
    );
    await screen.findByText("Workspace OpenAI key · GPT-6.1 Terra");

    fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
      target: { value: "Summarize" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));
    await waitFor(() =>
      expect(
        container.querySelector('[data-hosted-ai-exhausted="hosted"]'),
      ).toBeTruthy(),
    );
  });
});

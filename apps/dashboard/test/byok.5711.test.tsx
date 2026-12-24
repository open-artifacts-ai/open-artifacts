import {
  AI_BYOK_FLAG,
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
});

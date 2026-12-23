import {
  type Comment,
  type CommentThread,
  MCP_INSTANCE_CONFIG_FLAG,
  type Me,
  R,
  type SystemAsk,
} from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inboxSearchKeys } from "../src/api/inbox-search";
import { qk } from "../src/api/queries";
import { normalizeAssertionForSchema } from "../src/api/systemAsks";
import { useMe } from "../src/auth/useMe";
import { inboxKey } from "../src/foryou/api";
import {
  formatInstanceConfigDiffRows,
  InstanceConfigAskCard,
} from "../src/inbox/InstanceConfigAskCard";
import { AskBlock } from "../src/viewer/comments/asks";
import { installHarness, mountHosted, server, wrapper } from "./harness";

installHarness();

const BASE_NOW = Date.parse("2026-12-20T22:00:00.000Z");
const HANDOFF_TOKEN = "tok_handoff_1234567890abcdefghij";

const VENDOR_OR_DASH =
  /Cloudflare|Workers AI|AI Gateway|Wrangler|Vectorize|\b(D1|R2)\b|—/i;

function makeSystemAsk(overrides?: Partial<SystemAsk>): SystemAsk {
  return {
    id: "config_req_01",
    artifactId: null,
    kind: "instance_config_change",
    createdAt: "2026-12-20T21:59:30.000Z",
    diff: {
      section: "billing",
      operation: "billing.update_auto_reload",
      targetId: "AI credits",
      before: {
        packUsd: 10,
        monthlyCapMicroUsd: 48_000_000,
      },
      after: {
        packUsd: 24,
        monthlyCapMicroUsd: 100_000_000,
      },
      reason: "Use a larger pack for the next reload.",
    },
    ask: {
      question: "Change the auto-reload pack?",
      irreversible: true,
      decider: { kind: "user", id: "u1", name: "Leo", me: true },
      role: "decide",
      to: [{ kind: "user", id: "u1", name: "Leo", me: true }],
      expiresAt: "2026-12-21T21:59:30.000Z",
      confirm: "passkey",
      options: [
        { id: "approve", label: "Approve with passkey", action: "command" },
        { id: "reject", label: "Reject" },
      ],
      closed: false,
    },
    ...overrides,
  };
}

function mockCredentialsGet(
  impl: (opts: CredentialRequestOptions) => Promise<Credential | null>,
) {
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get: vi.fn(impl) },
  });
}

function makeFakeCredential() {
  return {
    id: "cred-1",
    rawId: new Uint8Array([1, 2, 3]).buffer,
    type: "public-key",
    toJSON: () => ({
      id: "cred-1",
      rawId: "AQID",
      type: "public-key",
      response: {
        clientDataJSON: "Y2xpZW50",
        authenticatorData: "YXV0aA",
        signature: "c2ln",
      },
      clientExtensionResults: {},
    }),
  } as unknown as PublicKeyCredential;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("formatInstanceConfigDiffRows", () => {
  it("formats billing, boolean, role, and stacked array values cleanly and strips secrets", () => {
    const rows = formatInstanceConfigDiffRows({
      section: "billing",
      operation: "billing.update_auto_reload",
      targetId: "AI credits",
      before: {
        packUsd: 10,
        monthlyCapMicroUsd: 24_000_000,
        outsideSharing: false,
        role: "member",
        allowedDomains: ["acme.example"],
        bearerToken: "secret-should-hide",
        apiKey: "hidden",
      },
      after: {
        packUsd: 24,
        monthlyCapMicroUsd: 48_000_000,
        outsideSharing: true,
        role: "admin",
        allowedDomains: ["acme.example", "research.international.acme.example"],
        bearerToken: "secret-should-hide-2",
        apiKey: "hidden-2",
      },
      reason: "Cover launch week.",
    });

    expect(rows.map((r) => r.key)).not.toContain("bearerToken");
    expect(rows.map((r) => r.key)).not.toContain("apiKey");

    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(byKey.packUsd).toMatchObject({
      label: "Pack per reload",
      before: "$10 · 1,500 credits",
      after: "$24 · 4,000 credits",
      wide: false,
    });
    expect(byKey.monthlyCapMicroUsd).toMatchObject({
      label: "Monthly purchase cap",
      before: "$24 / month",
      after: "$48 / month",
      wide: false,
    });
    expect(byKey.outsideSharing).toMatchObject({
      label: "Outside sharing",
      before: "Off",
      after: "On",
      wide: false,
    });
    expect(byKey.role).toMatchObject({
      label: "Workspace role",
      before: "Member",
      after: "Admin",
      wide: false,
    });
    expect(byKey.allowedDomains).toMatchObject({
      label: "Allowed domains",
      before: "acme.example",
      after: "acme.example\nresearch.international.acme.example",
      wide: true,
    });
  });

  it("renders raw HTML strings as literal plain text", () => {
    const ask = makeSystemAsk({
      diff: {
        section: "spaces",
        operation: "spaces.update",
        targetId: "Product",
        before: { name: "<b>Old</b>" },
        after: { name: "<img src=x onerror=alert(1)>" },
        reason: "Rename space.",
      },
    });
    const { container } = render(
      <InstanceConfigAskCard systemAsk={ask} now={BASE_NOW} />,
      { wrapper },
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("recursively redacts secret keys in nested objects/arrays and handles nullish before/after", () => {
    const rows = formatInstanceConfigDiffRows({
      section: "connectors",
      operation: "connectors.update",
      targetId: "c1",
      before: null as unknown as Record<string, unknown>,
      after: {
        config: {
          mode: "strict",
          nested: {
            apiKey: "super-secret-nested",
            bearerToken: "tok-nested",
          },
        },
        entries: [{ label: "a", customHeaders: { Authorization: "Bearer x" } }],
      },
      reason: "Recursive secret test.",
    });

    const json = JSON.stringify(rows);
    expect(json).not.toContain("super-secret-nested");
    expect(json).not.toContain("tok-nested");
    expect(json).not.toContain("Authorization");
    expect(json).not.toContain("Bearer x");
    expect(json).toContain("strict");
  });
});

describe("normalizeAssertionForSchema", () => {
  it("omits empty-string userHandle and unknown WebAuthn L3 fields", () => {
    const out = normalizeAssertionForSchema({
      id: "cred-1",
      rawId: "AQID",
      type: "public-key",
      authenticatorAttachment: "platform",
      unknownL3Field: { extra: true },
      clientExtensionResults: { credProps: { rk: true } },
      response: {
        clientDataJSON: "Y2xpZW50",
        authenticatorData: "YXV0aA",
        signature: "c2ln",
        userHandle: "",
        extraResponseField: "nope",
      },
    });
    expect(out).not.toHaveProperty("unknownL3Field");
    expect(out.response).not.toHaveProperty("userHandle");
    expect(out.response).not.toHaveProperty("extraResponseField");
    expect(out.response).toEqual({
      clientDataJSON: "Y2xpZW50",
      authenticatorData: "YXV0aA",
      signature: "c2ln",
    });
  });
});

describe("InstanceConfigAskCard (Passkey SystemAsk)", () => {
  it("runs real WebAuthn challenge + assertion and applies only after verified server answer", async () => {
    let challengeCalls = 0;
    let capturedBody: Record<string, unknown> | undefined;
    mockCredentialsGet(async () => makeFakeCredential());
    server.use(
      http.post(
        `*${R.systemAskChallenge("config_req_01")}`,
        async ({ request }) => {
          challengeCalls++;
          expect(await request.json()).toEqual({ optionId: "approve" });
          return HttpResponse.json({
            options: {
              challenge: "AQID",
              rpId: "example.com",
              timeout: 60_000,
              userVerification: "required",
              allowCredentials: [{ type: "public-key", id: "AQID" }],
            },
            expiresAt: "2026-12-20T22:05:00.000Z",
          });
        },
      ),
      http.post(
        `*${R.systemAskAnswer("config_req_01")}`,
        async ({ request }) => {
          capturedBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({
            systemAsk: makeSystemAsk({
              ask: {
                ...makeSystemAsk().ask,
                closed: true,
                answer: {
                  by: { kind: "user", id: "u1", name: "Leo", me: true },
                  typed: true,
                  at: "2026-12-20T22:00:05.000Z",
                  optionId: "approve",
                  yes: true,
                },
              },
            }),
            result: { applied: true },
          });
        },
      ),
    );

    const { container } = render(
      <InstanceConfigAskCard systemAsk={makeSystemAsk()} now={BASE_NOW} />,
      { wrapper },
    );
    expect(container.textContent).not.toMatch(VENDOR_OR_DASH);
    expect(screen.getByText("Pack per reload")).toBeInTheDocument();
    expect(screen.getByText("$10 · 1,500 credits")).toBeInTheDocument();
    expect(screen.getByText("$24 · 4,000 credits")).toBeInTheDocument();
    expect(
      screen.getByText("Approval requires your passkey."),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Approve with passkey" }),
    );

    await waitFor(() => {
      expect(
        screen.getByText("Change applied. Verified with passkey."),
      ).toBeInTheDocument();
    });
    expect(challengeCalls).toBe(1);
    expect(capturedBody?.optionId).toBe("approve");
    expect(capturedBody?.assertion).toMatchObject({
      id: "cred-1",
      type: "public-key",
    });
  });

  it("handles missing passkey cleanly without calling /answer", async () => {
    let answerCalls = 0;
    server.use(
      http.post(`*${R.systemAskChallenge("config_req_01")}`, () =>
        HttpResponse.json(
          { error: { code: "no_passkey", message: "Add a passkey first" } },
          { status: 400 },
        ),
      ),
      http.post(`*${R.systemAskAnswer("config_req_01")}`, () => {
        answerCalls++;
        return HttpResponse.json({});
      }),
    );

    render(
      <InstanceConfigAskCard systemAsk={makeSystemAsk()} now={BASE_NOW} />,
      { wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Approve with passkey" }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "A registered passkey is required. This request is still pending.",
        ),
      ).toBeInTheDocument();
    });
    expect(answerCalls).toBe(0);
  });

  it("handles cancelled WebAuthn prompt and keeps controls available for retry", async () => {
    mockCredentialsGet(async () => {
      const err = new Error("User cancelled");
      err.name = "NotAllowedError";
      throw err;
    });
    server.use(
      http.post(`*${R.systemAskChallenge("config_req_01")}`, () =>
        HttpResponse.json({
          options: { challenge: "AQID", allowCredentials: [] },
          expiresAt: "2026-12-20T22:05:00.000Z",
        }),
      ),
    );

    render(
      <InstanceConfigAskCard systemAsk={makeSystemAsk()} now={BASE_NOW} />,
      { wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Approve with passkey" }),
    );

    await waitFor(() => {
      expect(
        screen.getByText("Verification cancelled. No change was made."),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Approve with passkey" }),
    ).toBeEnabled();
  });

  it("declines without requesting a passkey challenge", async () => {
    let challengeCalls = 0;
    let capturedBody: Record<string, unknown> | undefined;
    server.use(
      http.post(`*${R.systemAskChallenge("config_req_01")}`, () => {
        challengeCalls++;
        return HttpResponse.json({});
      }),
      http.post(
        `*${R.systemAskAnswer("config_req_01")}`,
        async ({ request }) => {
          capturedBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({
            systemAsk: makeSystemAsk({
              ask: { ...makeSystemAsk().ask, closed: true },
            }),
            result: { applied: false },
          });
        },
      ),
    );

    render(
      <InstanceConfigAskCard systemAsk={makeSystemAsk()} now={BASE_NOW} />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));

    await waitFor(() => {
      expect(
        screen.getByText("Declined. No change was made."),
      ).toBeInTheDocument();
    });
    expect(challengeCalls).toBe(0);
    expect(capturedBody).toEqual({ optionId: "reject" });
  });

  it("reconciles unknown outcomes via Check status", async () => {
    mockCredentialsGet(async () => makeFakeCredential());
    server.use(
      http.post(`*${R.systemAskChallenge("config_req_01")}`, () =>
        HttpResponse.json({
          options: { challenge: "AQID", allowCredentials: [] },
          expiresAt: "2026-12-20T22:05:00.000Z",
        }),
      ),
      http.post(`*${R.systemAskAnswer("config_req_01")}`, () =>
        HttpResponse.error(),
      ),
      http.get(`*${R.systemAsk("config_req_01")}`, () =>
        HttpResponse.json(
          makeSystemAsk({
            ask: {
              ...makeSystemAsk().ask,
              closed: true,
              answer: {
                by: { kind: "user", id: "u1", name: "Leo", me: true },
                typed: true,
                at: "2026-12-20T22:00:05.000Z",
                optionId: "approve",
                yes: true,
              },
            },
          }),
        ),
      ),
    );

    render(
      <InstanceConfigAskCard systemAsk={makeSystemAsk()} now={BASE_NOW} />,
      { wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Approve with passkey" }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "Status unknown. Check the result before trying again.",
        ),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() => {
      expect(
        screen.getByText("Change applied. Verified with passkey."),
      ).toBeInTheDocument();
    });
  });

  it("prevents duplicate Decline submissions and locks both buttons while pending", async () => {
    let declineCalls = 0;
    let resolveDecline!: () => void;
    server.use(
      http.post(`*${R.systemAskAnswer("config_req_01")}`, async () => {
        declineCalls++;
        await new Promise<void>((resolve) => {
          resolveDecline = resolve;
        });
        return HttpResponse.json({
          systemAsk: makeSystemAsk({
            ask: { ...makeSystemAsk().ask, closed: true },
          }),
          result: { applied: false },
        });
      }),
    );

    render(
      <InstanceConfigAskCard systemAsk={makeSystemAsk()} now={BASE_NOW} />,
      { wrapper },
    );
    const declineBtn = screen.getByRole("button", { name: "Decline" });
    const approveBtn = screen.getByRole("button", {
      name: "Approve with passkey",
    });

    fireEvent.click(declineBtn);
    fireEvent.click(declineBtn);

    expect(declineBtn).toBeDisabled();
    expect(approveBtn).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Declining…");
    await waitFor(() => {
      expect(declineCalls).toBe(1);
    });

    await act(async () => {
      resolveDecline();
    });
    await waitFor(() => {
      expect(
        screen.getByText("Declined. No change was made."),
      ).toBeInTheDocument();
    });
    expect(declineCalls).toBe(1);
  });

  it("invalidates SearchableInbox queries, inboxKey, facets, and qk.me on decline", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const spy = vi.spyOn(qc, "invalidateQueries");
    server.use(
      http.post(`*${R.systemAskAnswer("config_req_01")}`, () =>
        HttpResponse.json({
          systemAsk: makeSystemAsk({
            ask: { ...makeSystemAsk().ask, closed: true },
          }),
          result: { applied: false },
        }),
      ),
    );

    render(
      <QueryClientProvider client={qc}>
        <InstanceConfigAskCard systemAsk={makeSystemAsk()} now={BASE_NOW} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));

    await waitFor(() => {
      expect(
        screen.getByText("Declined. No change was made."),
      ).toBeInTheDocument();
    });
    // Marked stale without a refetch, which would remove the card before its
    // receipt is read.
    for (const queryKey of [
      inboxKey,
      inboxSearchKeys.lists(),
      inboxSearchKeys.allFacets(),
    ])
      expect(spy).toHaveBeenCalledWith({ queryKey, refetchType: "none" });
    expect(spy).toHaveBeenCalledWith({ queryKey: qk.me, exact: true });
  });

  it("maps /challenge errors properly and keeps retry available on rate_limited and challenge_expired", async () => {
    const cases: Array<{
      label: string;
      handler: () => Response;
      expectedText: string;
      retryEnabled: boolean;
    }> = [
      {
        label: "preview_stale expired",
        handler: () =>
          HttpResponse.json(
            {
              error: {
                code: "preview_stale",
                message: "This confirmation has expired.",
              },
            },
            { status: 409 },
          ),
        expectedText: "Request expired. Ask for a new proposal.",
        retryEnabled: false,
      },
      {
        label: "forbidden",
        handler: () =>
          HttpResponse.json(
            { error: { code: "forbidden", message: "Forbidden" } },
            { status: 403 },
          ),
        expectedText: "You no longer have permission to approve this change.",
        retryEnabled: false,
      },
      {
        label: "rate_limited",
        handler: () =>
          HttpResponse.json(
            {
              error: {
                code: "rate_limited",
                message: "Too many attempts. Try again shortly.",
              },
            },
            { status: 429 },
          ),
        expectedText: "Too many attempts. Try again shortly.",
        retryEnabled: true,
      },
      {
        label: "challenge_expired",
        handler: () =>
          HttpResponse.json(
            {
              error: {
                code: "challenge_expired",
                message: "Challenge expired. Try again.",
              },
            },
            { status: 409 },
          ),
        expectedText: "Challenge expired. Try again.",
        retryEnabled: true,
      },
      {
        label: "network error",
        handler: () => HttpResponse.error(),
        expectedText: "Status unknown. Check the result before trying again.",
        retryEnabled: false,
      },
    ];

    for (const tc of cases) {
      server.resetHandlers();
      server.use(
        http.post(`*${R.systemAskChallenge("config_req_01")}`, tc.handler),
      );
      render(
        <InstanceConfigAskCard systemAsk={makeSystemAsk()} now={BASE_NOW} />,
        { wrapper },
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Approve with passkey" }),
      );
      await waitFor(() => {
        expect(screen.getByText(tc.expectedText)).toBeInTheDocument();
      });
      if (tc.retryEnabled) {
        expect(
          screen.getByRole("button", { name: "Approve with passkey" }),
        ).toBeEnabled();
      } else {
        expect(
          screen.queryByRole("button", { name: "Approve with passkey" }),
        ).toBeNull();
      }
      cleanup();
    }
  });
});

describe("ConnectorHandoffModal (/settings/connectors?handoff=...)", () => {
  function mountConnectors(
    flagOn: boolean,
    handlers: Parameters<typeof server.use>,
  ) {
    server.use(
      http.get(`*${R.aiConnectors}`, () =>
        HttpResponse.json({ connectors: [], catalog: [] }),
      ),
      ...handlers,
    );
    return mountHosted(
      `/settings/connectors?handoff=${HANDOFF_TOKEN}`,
      true,
      (m) => ({
        ...m,
        user: { ...m.user, role: "member" },
        flags: {
          ...m.flags,
          "agents.hosted_ai": true,
          "ai.connectors": true,
          [MCP_INSTANCE_CONFIG_FLAG]: flagOn,
        },
      }),
    );
  }

  it("fails closed when mcp.instance_config is false", async () => {
    let fetched = 0;
    mountConnectors(false, [
      http.get(`*${R.aiConnectorHandoff(HANDOFF_TOKEN)}`, () => {
        fetched++;
        return HttpResponse.json({});
      }),
    ]);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Add custom MCP" }),
      ).toBeInTheDocument();
    });
    expect(document.querySelector("[data-connector-handoff]")).toBeNull();
    expect(fetched).toBe(0);
  });

  it("reviews, strips URL token, sends secret once, and shows connected status", async () => {
    let completedBody: Record<string, unknown> | undefined;
    mountConnectors(true, [
      http.get(`*${R.aiConnectorHandoff(HANDOFF_TOKEN)}`, () =>
        HttpResponse.json({
          name: "Research tools",
          serverUrl: "https://tools.acme.example/mcp",
          authType: "bearer",
          writePolicy: "read_only",
          attachToAssistants: ["hosted:assistant"],
          expiresAt: new Date(Date.now() + 8 * 60_000).toISOString(),
        }),
      ),
      http.post(
        `*${R.aiConnectorHandoffComplete(HANDOFF_TOKEN)}`,
        async ({ request }) => {
          completedBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              connector: {
                id: "c1",
                slug: "research-tools",
                presetId: null,
                mark: "RT",
                name: "Research tools",
                scope: "personal",
                authType: "bearer",
                serverUrl: "https://tools.acme.example/mcp",
                accountLabel: null,
                status: "connected",
                statusMessage: null,
                writePolicy: "read_only",
                attachedAssistants: ["hosted:assistant"],
                readToolCount: 2,
                writeToolCount: 0,
                tools: [],
                lastCheckedAt: null,
                createdAt: "",
                updatedAt: "",
              },
            },
            { status: 201 },
          );
        },
      ),
    ]);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connect Research tools" }),
      ).toBeInTheDocument();
    });
    expect(window.location.search).not.toContain("handoff=");

    const dialog = document.querySelector("[data-connector-handoff]");
    expect(dialog?.textContent).not.toMatch(VENDOR_OR_DASH);

    const input = screen.getByPlaceholderText("Paste in this browser");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", "off");

    const reviewBtn = screen.getByRole("button", { name: "Review connection" });
    expect(reviewBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: "tok_super_secret" } });
    expect(reviewBtn).toBeEnabled();
    fireEvent.click(reviewBtn);

    await waitFor(() => {
      expect(screen.getByText("Connect Research tools?")).toBeInTheDocument();
    });
    expect(completedBody).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => {
      expect(
        screen.getByText("Research tools connected. Read only."),
      ).toBeInTheDocument();
    });
    expect(completedBody).toEqual({
      bearerToken: "tok_super_secret",
      writePolicy: "read_only",
      attachToAssistants: ["hosted:assistant"],
    });
  });

  it("shows exact expired, used, wrong-account, and blocked states", async () => {
    const cases: Array<[string, number, string]> = [
      [
        "preview_stale",
        400,
        "This link expired. Ask for a new connection link.",
      ],
      [
        "conflict",
        409,
        "This one-time link was already used. Check Connectors for its status.",
      ],
      [
        "not_found",
        404,
        "This link belongs to another account. Open it with the account that requested it.",
      ],
      [
        "ssrf_blocked",
        400,
        "This server could not be verified. No credential was requested.",
      ],
    ];
    for (const [code, status, copy] of cases) {
      server.resetHandlers();
      mountConnectors(true, [
        http.get(`*${R.aiConnectorHandoff(HANDOFF_TOKEN)}`, () =>
          HttpResponse.json({ error: { code, message: copy } }, { status }),
        ),
      ]);
      await waitFor(() => {
        expect(screen.getByText(copy)).toBeInTheDocument();
      });
      cleanup();
    }
  });

  it("clears the filled credential and transitions to Expired automatically at deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = BASE_NOW;
    vi.setSystemTime(start);

    mountConnectors(true, [
      http.get(`*${R.aiConnectorHandoff(HANDOFF_TOKEN)}`, () =>
        HttpResponse.json({
          name: "Research tools",
          serverUrl: "https://tools.acme.example/mcp",
          authType: "bearer",
          writePolicy: "read_only",
          attachToAssistants: ["hosted:assistant"],
          expiresAt: new Date(start + 8 * 60_000).toISOString(),
        }),
      ),
    ]);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connect Research tools" }),
      ).toBeInTheDocument();
    });

    const input = screen.getByPlaceholderText(
      "Paste in this browser",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "tok_expiring_secret" } });
    expect(input.value).toBe("tok_expiring_secret");
    expect(
      screen.getByText("One-time link · Expires in 8 minutes"),
    ).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(9 * 60_000);
    });

    expect(
      screen.getByText("This link expired. Ask for a new connection link."),
    ).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Paste in this browser")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Review connection" }),
    ).toBeNull();
    expect(input.value).toBe("");
  });

  it("prevents duplicate Decline DELETE calls and locks both buttons while pending", async () => {
    let deleteCalls = 0;
    let resolveDelete!: () => void;
    mountConnectors(true, [
      http.get(`*${R.aiConnectorHandoff(HANDOFF_TOKEN)}`, () =>
        HttpResponse.json({
          name: "Research tools",
          serverUrl: "https://tools.acme.example/mcp",
          authType: "bearer",
          writePolicy: "read_only",
          attachToAssistants: ["hosted:assistant"],
          expiresAt: new Date(Date.now() + 8 * 60_000).toISOString(),
        }),
      ),
      http.delete(`*${R.aiConnectorHandoff(HANDOFF_TOKEN)}`, async () => {
        deleteCalls++;
        await new Promise<void>((resolve) => {
          resolveDelete = resolve;
        });
        return HttpResponse.json({ cancelled: true });
      }),
    ]);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connect Research tools" }),
      ).toBeInTheDocument();
    });
    fireEvent.change(screen.getByPlaceholderText("Paste in this browser"), {
      target: { value: "tok_abc" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review connection" }));
    await waitFor(() => {
      expect(screen.getByText("Connect Research tools?")).toBeInTheDocument();
    });

    const declineBtn = screen.getByRole("button", { name: "Decline" });
    const connectBtn = screen.getByRole("button", { name: "Connect" });
    fireEvent.click(declineBtn);
    fireEvent.click(declineBtn);

    expect(declineBtn).toBeDisabled();
    expect(connectBtn).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Declining connection…",
    );
    await waitFor(() => {
      expect(deleteCalls).toBe(1);
    });

    await act(async () => {
      resolveDelete();
    });
    await waitFor(() => {
      expect(screen.getByText("Connection cancelled.")).toBeInTheDocument();
    });
    expect(deleteCalls).toBe(1);
  });

  it("shows accurate review copy when authType is none", async () => {
    mountConnectors(true, [
      http.get(`*${R.aiConnectorHandoff(HANDOFF_TOKEN)}`, () =>
        HttpResponse.json({
          name: "Public docs",
          serverUrl: "https://docs.acme.example/mcp",
          authType: "none",
          writePolicy: "read_only",
          attachToAssistants: ["hosted:assistant"],
          expiresAt: new Date(Date.now() + 8 * 60_000).toISOString(),
        }),
      ),
    ]);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connect Public docs" }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Review connection" }));
    await waitFor(() => {
      expect(screen.getByText("Connect Public docs?")).toBeInTheDocument();
    });
    expect(
      screen.getByText(
        "No credential is sent to this server. Assistant can use the tools after you enable them.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/sends your credential/i)).toBeNull();
  });
});

describe("AskBlock passkey guard under mcp.instance_config", () => {
  it("refuses plain unverified approval on confirm: 'passkey' when mcp.instance_config is on", async () => {
    let answerPosts = 0;
    const hosted = createHandlers({ hosted: true });
    server.use(
      http.get(`*${R.me}`, async ({ request }) => {
        const res = await getResponse(hosted, request);
        const body = (await res?.json()) as Me;
        return HttpResponse.json({
          ...body,
          flags: { ...body.flags, [MCP_INSTANCE_CONFIG_FLAG]: true },
        });
      }),
      http.post("*/comments/*/answer", () => {
        answerPosts++;
        return HttpResponse.json({});
      }),
    );

    const comment: Comment = {
      id: "c1",
      threadId: "t1",
      artifactId: "a1",
      author: { kind: "agent", id: "bot", name: "Assistant", me: false },
      body: "Confirm policy?",
      createdAt: "2026-12-20T21:59:00.000Z",
      updatedAt: null,
      ask: {
        question: "Enable outside sharing?",
        role: "decide",
        decider: { kind: "user", id: "u1", name: "Leo", me: true },
        to: [{ kind: "user", id: "u1", name: "Leo", me: true }],
        confirm: "passkey",
        options: [
          { id: "approve", label: "Approve", action: "command" },
          { id: "reject", label: "Decline" },
        ],
        closed: false,
      },
    } as unknown as Comment;
    const thread = {
      id: "t1",
      comments: [comment],
    } as unknown as CommentThread;

    function MeLoader() {
      useMe();
      return (
        <AskBlock
          artifactId="a1"
          thread={thread}
          c={comment}
          guest={false}
          outsider={false}
        />
      );
    }

    render(<MeLoader />, { wrapper });

    await waitFor(() => {
      expect(
        screen.getByText("Approval requires your passkey."),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await waitFor(() => {
      expect(
        screen.getByText(
          "Passkey verification is required to confirm this change.",
        ),
      ).toBeInTheDocument();
    });
    expect(answerPosts).toBe(0);
    // Own-words bypass must not be offered when mcp.instance_config is true.
    expect(screen.queryByRole("button", { name: /own words/i })).toBeNull();
  });

  it("keeps flag-off #2864 AskBlock parity when mcp.instance_config is false", async () => {
    let answerPosts = 0;
    const hosted = createHandlers({ hosted: true });
    server.use(
      http.get(`*${R.me}`, async ({ request }) => {
        const res = await getResponse(hosted, request);
        const body = (await res?.json()) as Me;
        return HttpResponse.json({
          ...body,
          flags: { ...body.flags, [MCP_INSTANCE_CONFIG_FLAG]: false },
        });
      }),
      http.post("*/comments/*/answer", () => {
        answerPosts++;
        return HttpResponse.json({});
      }),
    );

    const comment: Comment = {
      id: "c2",
      threadId: "t2",
      artifactId: "a1",
      author: { kind: "agent", id: "bot", name: "Assistant", me: false },
      body: "Confirm policy?",
      createdAt: "2026-12-20T21:59:00.000Z",
      updatedAt: null,
      ask: {
        question: "Pick a plan?",
        role: "decide",
        decider: { kind: "user", id: "u1", name: "Leo", me: true },
        to: [{ kind: "user", id: "u1", name: "Leo", me: true }],
        confirm: "passkey",
        options: [
          { id: "opt_a", label: "Standard" },
          { id: "opt_b", label: "Extended" },
        ],
        closed: false,
      },
    } as unknown as Comment;
    const thread = {
      id: "t2",
      comments: [comment],
    } as unknown as CommentThread;

    function MeLoader() {
      useMe();
      return (
        <AskBlock
          artifactId="a1"
          thread={thread}
          c={comment}
          guest={false}
          outsider={false}
        />
      );
    }

    render(<MeLoader />, { wrapper });

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Standard/ }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Approval requires your passkey.")).toBeNull();
    // Flag off preserves existing #2864 AskBlock own-words affordance.
    expect(document.querySelector("[data-own-words]")).toBeInTheDocument();
    expect(answerPosts).toBe(0);
  });
});

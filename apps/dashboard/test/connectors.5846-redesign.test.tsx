import { type ConnectorSummary, R, type SystemAsk } from "@oa/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type HttpHandler, HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { InstanceConfigAskCard } from "../src/inbox/InstanceConfigAskCard";
import { calls, installHarness, mountHosted, server, wrapper } from "./harness";

installHarness();

const fullCatalog = [
  {
    presetId: "linear",
    mark: "LN",
    name: "Linear",
    description: "Issues and projects",
    serverUrl: "https://mcp.linear.app/mcp",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: true,
    available: true,
  },
  {
    presetId: "github",
    mark: "GH",
    name: "GitHub",
    description: "Repos and pull requests",
    serverUrl: "https://api.githubcopilot.com/mcp/",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: true,
    available: true,
  },
  {
    presetId: "notion",
    mark: "NT",
    name: "Notion",
    description: "Pages and databases",
    serverUrl: "https://mcp.notion.com/mcp",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: true,
    available: true,
  },
  {
    presetId: "slack",
    mark: "SL",
    name: "Slack",
    description: "Channels and messages",
    serverUrl: "https://mcp.slack.com/mcp",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: true,
    available: true,
  },
  {
    presetId: "google-drive",
    mark: "GD",
    name: "Google Drive",
    description: "Files and folders",
    serverUrl: "https://drivemcp.googleapis.com/mcp/v1",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: false,
    available: true,
  },
  {
    presetId: "gmail",
    mark: "GM",
    name: "Gmail",
    description: "Messages and drafts",
    serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: false,
    available: true,
  },
  {
    presetId: "google-calendar",
    mark: "GC",
    name: "Google Calendar",
    description: "Events and schedules",
    serverUrl: "https://calendarmcp.googleapis.com/mcp/v1",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: false,
    available: true,
  },
  {
    presetId: "sentry",
    mark: "SE",
    name: "Sentry",
    description: "Errors and performance",
    serverUrl: "https://mcp.sentry.dev/mcp",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: false,
    available: true,
  },
  {
    presetId: "figma",
    mark: "FG",
    name: "Figma",
    description: "Files and components",
    serverUrl: "https://mcp.figma.com/mcp",
    authType: "oauth" as const,
    defaultWritePolicy: "ask_to_write" as const,
    featuredOnEmpty: false,
    available: false,
    unavailableReason: "Figma doesn't allow Open Artifacts to connect yet.",
  },
];

const mkConn = (over: Partial<ConnectorSummary>): ConnectorSummary => ({
  id: "c-1",
  slug: "github",
  presetId: "github",
  mark: "GH",
  name: "GitHub",
  scope: "personal",
  authType: "oauth",
  headerName: null,
  serverUrl: "https://api.githubcopilot.com/mcp/",
  accountLabel: "Atlas",
  status: "connected",
  statusMessage: null,
  writePolicy: "ask_to_write",
  attachedAssistants: ["hosted:assistant"],
  readToolCount: 2,
  writeToolCount: 1,
  tools: [
    { name: "search_repositories", access: "read", enabled: true },
    { name: "get_pull_request", access: "read", enabled: true },
    { name: "create_issue", access: "write", enabled: true },
  ],
  lastCheckedAt: "2026-12-25T00:00:00Z",
  createdAt: "2026-12-25T00:00:00Z",
  updatedAt: "2026-12-25T00:00:00Z",
  ...over,
});

function mountConnectors(
  connectors: ConnectorSummary[],
  handlers: HttpHandler[] = [],
  hosted: true | undefined = true,
) {
  return mountHosted(
    "/settings/connectors",
    hosted,
    (m) => ({
      ...m,
      user: { ...m.user, role: "member" },
      flags: {
        ...m.flags,
        "agents.hosted_ai": true,
        "ai.connectors": true,
        "mcp.instance_config": true,
      },
    }),
    [
      ...handlers,
      http.get(`*${R.aiConnectors}`, () =>
        HttpResponse.json({ connectors, catalog: fullCatalog }),
      ),
    ],
  );
}

describe("Connectors Redesign (DoR mv3u2EVXdeTZby4B) + #5846 audit fixes", () => {
  it("renders bundled SVG marks, inline 6-preset directory, Add account for connected presets, search filter, and clean copy", async () => {
    mountConnectors([
      mkConn({ id: "gh-1", presetId: "github", name: "GitHub" }),
      mkConn({
        id: "cust-1",
        slug: "research",
        presetId: null,
        name: "Research",
        authType: "header",
        headerName: "X-API-Key",
        serverUrl: "https://research.example.org/mcp",
        accountLabel: null,
      }),
    ]);

    await screen.findByText("Personal connections");
    expect(screen.getByText("All connectors")).toBeTruthy();

    // Bundled SVG logos for all 9 presets + MCP mark for custom server (no <img> favicons).
    expect(document.querySelectorAll(".connectors img")).toHaveLength(0);
    for (const id of [
      "linear",
      "github",
      "notion",
      "slack",
      "google-drive",
      "gmail",
      "google-calendar",
      "sentry",
      "figma",
      "custom",
    ]) {
      expect(
        document.querySelector(`[data-connector-logo="${id}"] svg`),
      ).toBeTruthy();
    }

    // Google Workspace presets render as three separate cards with Connect actions.
    expect(screen.getByLabelText("Connect Google Drive")).toBeTruthy();
    expect(screen.getByLabelText("Connect Gmail")).toBeTruthy();
    expect(screen.getByLabelText("Connect Google Calendar")).toBeTruthy();

    // Already-connected GitHub preset shows "Add account" (#8); Linear shows "Connect"; Figma is disabled (#5).
    expect(screen.getByLabelText("Add account for GitHub")).toBeTruthy();
    expect(screen.getByLabelText("Connect Linear")).toBeTruthy();
    const figmaBtn = screen.getByLabelText(
      "Connect Figma",
    ) as HTMLButtonElement;
    expect(figmaBtn.disabled).toBe(true);
    expect(
      screen.getByText("Figma doesn't allow Open Artifacts to connect yet."),
    ).toBeTruthy();

    // Header connector shows API key · X-API-Key (NOT Public) and allows switching writePolicy (#7).
    expect(
      screen.getByText("research.example.org · API key · X-API-Key"),
    ).toBeTruthy();
    const researchPolicy = screen.getByLabelText(
      "Write policy for Research",
    ) as HTMLSelectElement;
    const allowOpt = researchPolicy.querySelector(
      'option[value="allow_writes"]',
    ) as HTMLOptionElement;
    expect(allowOpt.disabled).toBe(false);

    // Search filters accounts and presets including "repositories" and Google Workspace aliases.
    const search = screen.getByLabelText("Search connectors and accounts");
    fireEvent.change(search, { target: { value: "repositories" } });
    expect(screen.getByText("Matching connectors")).toBeTruthy();
    expect(screen.getByLabelText("Add account for GitHub")).toBeTruthy();
    expect(screen.queryByLabelText("Connect Linear")).toBeNull();

    fireEvent.change(search, { target: { value: "email" } });
    expect(screen.getByLabelText("Connect Gmail")).toBeTruthy();
    expect(screen.queryByLabelText("Connect Google Drive")).toBeNull();

    fireEvent.change(search, { target: { value: "meetings" } });
    expect(screen.getByLabelText("Connect Google Calendar")).toBeTruthy();
    expect(screen.queryByLabelText("Connect Gmail")).toBeNull();

    fireEvent.change(search, { target: { value: "workspace" } });
    expect(screen.getByLabelText("Connect Google Drive")).toBeTruthy();
    expect(screen.getByLabelText("Connect Gmail")).toBeTruthy();
    expect(screen.getByLabelText("Connect Google Calendar")).toBeTruthy();

    fireEvent.change(search, { target: { value: "zzzznotfound" } });
    expect(screen.getByText("No matches")).toBeTruthy();
    fireEvent.click(screen.getByText("Clear search"));
    expect(screen.getByText("All connectors")).toBeTruthy();

    // Zero em dashes or infra vendor names anywhere on the page.
    const text = document.querySelector(".connectors")?.textContent ?? "";
    expect(text).not.toMatch(
      /—|–|Cloudflare|Workers AI|AI Gateway|\b(D1|R2)\b/i,
    );
  });

  it.each([true, undefined] as const)(
    "renders unavailable Google Workspace presets cleanly in hosted=%s mode (#6066)",
    async (hosted) => {
      const unavailCatalog = fullCatalog.map((item) =>
        item.presetId === "google-drive" ||
        item.presetId === "gmail" ||
        item.presetId === "google-calendar"
          ? {
              ...item,
              available: false,
              unavailableReason: hosted
                ? `${item.name} sign-in isn't set up for this workspace yet. Try again later.`
                : `${item.name} requires pre-registered OAuth credentials. Set GOOGLE_MCP_CLIENT_ID and GOOGLE_MCP_CLIENT_SECRET to enable this connector.`,
            }
          : item,
      );
      mountHosted(
        "/settings/connectors",
        hosted,
        (m) => ({
          ...m,
          user: { ...m.user, role: "member" },
          flags: {
            ...m.flags,
            "agents.hosted_ai": true,
            "ai.connectors": true,
          },
        }),
        [
          http.get(`*${R.aiConnectors}`, () =>
            HttpResponse.json({ connectors: [], catalog: unavailCatalog }),
          ),
        ],
      );
      await screen.findByText("All connectors");
      for (const name of ["Google Drive", "Gmail", "Google Calendar"]) {
        const btn = screen.getByLabelText(
          `Connect ${name}`,
        ) as HTMLButtonElement;
        expect(btn.disabled).toBe(true);
      }
      expect(
        (screen.getByLabelText("Connect Linear") as HTMLButtonElement).disabled,
      ).toBe(false);
      const text = document.querySelector(".connectors")?.textContent ?? "";
      expect(text).not.toMatch(/—|–/);
    },
  );

  it("rotates bearer tokens and API key headers in place via PATCH + refresh without disconnecting (#6)", async () => {
    const patches = calls("PATCH");
    const posts = calls("POST");
    const bearer = mkConn({
      id: "b-1",
      slug: "bearer-srv",
      presetId: null,
      name: "Internal API",
      authType: "bearer",
      serverUrl: "https://internal.example.org/mcp",
      accountLabel: null,
      status: "needs_reconnect",
      statusMessage: "Reconnect this account.",
    });
    const header = mkConn({
      id: "h-1",
      slug: "header-srv",
      presetId: null,
      name: "Docs API",
      authType: "header",
      headerName: "X-API-Key",
      serverUrl: "https://docs.example.org/mcp",
      accountLabel: null,
      status: "connected",
    });

    mountConnectors(
      [bearer, header],
      [
        http.patch(`*${R.aiConnector("b-1")}`, () =>
          HttpResponse.json({ connector: bearer }),
        ),
        http.post(`*${R.aiConnectorRefresh("b-1")}`, () =>
          HttpResponse.json({
            ok: true,
            connector: { ...bearer, status: "connected", statusMessage: null },
          }),
        ),
        http.patch(`*${R.aiConnector("h-1")}`, () =>
          HttpResponse.json({ connector: header }),
        ),
        http.post(`*${R.aiConnectorRefresh("h-1")}`, () =>
          HttpResponse.json({ ok: true, connector: header }),
        ),
      ],
    );

    // Bearer in needs_reconnect shows "Update token" right on the row!
    fireEvent.click(await screen.findByText("Update token"));
    fireEvent.change(
      await screen.findByLabelText("New bearer token (stored encrypted)"),
      { target: { value: "rotated-bearer-secret" } },
    );
    fireEvent.click(screen.getByText("Save and verify"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(patches.find((p) => p.path === R.aiConnector("b-1"))?.body).toEqual({
      bearerToken: "rotated-bearer-secret",
    });
    expect(posts.some((p) => p.path === R.aiConnectorRefresh("b-1"))).toBe(
      true,
    );

    // Header connector rotates via More -> Update API key!
    fireEvent.click(screen.getByLabelText("More options for Docs API"));
    fireEvent.click(screen.getByText("Update API key"));
    fireEvent.change(
      await screen.findByLabelText("New API key (stored encrypted)"),
      { target: { value: "rotated-header-key" } },
    );
    fireEvent.click(screen.getByText("Save and verify"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(patches.find((p) => p.path === R.aiConnector("h-1"))?.body).toEqual({
      customHeaders: { "X-API-Key": "rotated-header-key" },
    });
  });

  it("supports API key header in Custom MCP modal and surfaces actionable DCR errors (#7, #11)", async () => {
    const posts = calls("POST");
    mountConnectors(
      [],
      [
        http.post(`*${R.aiConnectorsTest}`, () =>
          HttpResponse.json({
            ok: true,
            totalTools: 1,
            readTools: [{ name: "get_doc" }],
            writeTools: [],
          }),
        ),
        http.post(`*${R.aiConnectors}`, async ({ request }) => {
          const body = (await request.json()) as { authType: string };
          if (body.authType === "oauth") {
            return HttpResponse.json(
              {
                error: {
                  code: "connector_oauth_unavailable",
                  message:
                    "NoDCR needs an app registered ahead of time and can't be connected yet.",
                },
              },
              { status: 502 },
            );
          }
          return HttpResponse.json(
            {
              connector: mkConn({
                id: "h-new",
                presetId: null,
                name: "Keyed",
                authType: "header",
                headerName: "X-Custom-Key",
              }),
            },
            { status: 201 },
          );
        }),
      ],
    );

    await screen.findByText("All connectors");
    fireEvent.click(screen.getByText("+ Custom MCP"));
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "NoDCR" },
    });
    fireEvent.change(screen.getByLabelText("Server URL (HTTPS)"), {
      target: { value: "https://nodcr.example.org/mcp" },
    });
    fireEvent.click(screen.getByText("Test connection"));
    await screen.findByText(/1 tools discovered/);
    fireEvent.click(
      screen.getByRole("dialog").querySelector('button[type="submit"]')!,
    );
    await screen.findByText(
      "NoDCR needs an app registered ahead of time and can't be connected yet.",
    );

    // Switch to API key header (#7) and connect!
    fireEvent.change(screen.getByLabelText("Authentication"), {
      target: { value: "header" },
    });
    fireEvent.change(screen.getByLabelText("Header name"), {
      target: { value: "X-Custom-Key" },
    });
    fireEvent.change(screen.getByLabelText("API key (stored encrypted)"), {
      target: { value: "my-key-123" },
    });
    fireEvent.click(screen.getByText("Test connection"));
    await screen.findByText(/1 tools discovered/);
    fireEvent.click(
      screen.getByRole("dialog").querySelector('button[type="submit"]')!,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const headerPost = posts.filter((p) => p.path === R.aiConnectors).at(-1);
    expect(headerPost?.body).toMatchObject({
      authType: "header",
      customHeaders: { "X-Custom-Key": "my-key-123" },
      writePolicy: "ask_to_write",
    });
  });

  it("opens https authorizeUrl after approving a staged start_oauth InstanceConfigAskCard (#9)", async () => {
    const assignSpy = vi.fn();
    const origLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...origLocation, assign: assignSpy },
    });

    const getCredSpy = vi.fn().mockResolvedValue({
      id: "cred-1",
      rawId: new Uint8Array([1, 2, 3]).buffer,
      type: "public-key",
      authenticatorAttachment: "platform",
      getClientExtensionResults: () => ({}),
      response: {
        clientDataJSON: new Uint8Array([4, 5]).buffer,
        authenticatorData: new Uint8Array([6, 7]).buffer,
        signature: new Uint8Array([8, 9]).buffer,
        userHandle: new Uint8Array([10]).buffer,
      },
    });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { get: getCredSpy },
    });

    try {
      server.use(
        http.post(`*${R.systemAskChallenge("ask-oauth-1")}`, () =>
          HttpResponse.json({
            options: {
              challenge: "AQID",
              rpId: "localhost",
              allowCredentials: [],
            },
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        ),
        http.post(`*${R.systemAskAnswer("ask-oauth-1")}`, () =>
          HttpResponse.json({
            systemAsk: {
              id: "ask-oauth-1",
              artifactId: null,
              kind: "instance_config_change",
              createdAt: new Date().toISOString(),
              ask: {
                question: "Connect Linear?",
                irreversible: true,
                decider: { kind: "user", id: "u1", name: "Leo", me: true },
                role: "decide",
                to: [],
                options: [
                  { id: "approve", label: "Approve" },
                  { id: "reject", label: "Decline" },
                ],
                closed: true,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                answer: {
                  by: { kind: "user", id: "u1", me: true, name: "Leo" },
                  at: new Date().toISOString(),
                  typed: true,
                  yes: true,
                  optionId: "approve",
                },
              },
            },
            result: {
              applied: true,
              status: "awaiting_browser_oauth",
              authorizeUrl: "https://mcp.linear.app/authorize?state=abc",
            },
          }),
        ),
      );

      const askCard: SystemAsk = {
        id: "ask-oauth-1",
        artifactId: null,
        kind: "instance_config_change",
        createdAt: new Date().toISOString(),
        diff: {
          section: "connectors",
          operation: "connectors.start_oauth",
          targetId: null,
          before: {},
          after: { presetId: "linear" },
          reason: "Requested after reading untrusted content.",
        },
        ask: {
          question: "Connect Linear?",
          irreversible: true,
          decider: { kind: "user", id: "u1", name: "Leo", me: true },
          role: "decide",
          to: [],
          options: [
            { id: "approve", label: "Approve" },
            { id: "reject", label: "Decline" },
          ],
          closed: false,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      };

      render(<InstanceConfigAskCard systemAsk={askCard} />, { wrapper });
      fireEvent.click(
        screen.getByRole("button", { name: "Approve with passkey" }),
      );

      await waitFor(() =>
        expect(assignSpy).toHaveBeenCalledWith(
          "https://mcp.linear.app/authorize?state=abc",
        ),
      );
      expect(screen.getByText("Continue to sign in")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: origLocation,
      });
    }
  });
});

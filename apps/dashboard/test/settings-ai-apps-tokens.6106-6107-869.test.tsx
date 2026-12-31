import {
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  type OAuthClient,
  R,
  SCOPED_PATS_FLAG,
  STREAMS_FLAG,
  type StreamListItem,
  type Token,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { installHarness, mount, mountHosted, server } from "./harness";

installHarness();

function setMe(opts: {
  hosted?: boolean;
  scopedPats: boolean;
  streams: boolean;
  name?: string;
  appUrl?: string;
}) {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: {
          ...fixtures.me.instance,
          name: opts.name ?? "Acme Design",
          appUrl: opts.appUrl ?? "https://acme.open-artifacts.app",
          hosted: opts.hosted ?? false,
        },
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [SCOPED_PATS_FLAG]: opts.scopedPats,
          [STREAMS_FLAG]: opts.streams,
        },
      }),
    ),
  );
}

const directOAuthGrant: OAuthClient = {
  grantId: "g-direct-1",
  clientName: "Claude Code",
  clientVersion: "1.4.2",
  label: "Work laptop",
  createdAt: "2026-12-20T10:00:00.000Z",
  lastUsedAt: "2026-12-30T14:00:00.000Z",
  redirectKind: "computer",
  approvedFrom: { browser: "chrome", os: "macos" },
  versionsPublished: 12,
  resource: "/mcp",
};

const gatewayClaude: OAuthClient = {
  grantId: "gw-claude-1",
  clientName: "Claude",
  createdAt: "2026-12-20T12:00:00.000Z",
  lastUsedAt: "2026-12-30T12:00:00.000Z",
  versionsPublished: 0,
  resource: "/mcp",
  source: "gateway",
};

const gatewayCodex: OAuthClient = {
  grantId: "gw-codex-2",
  clientName: "Codex",
  createdAt: "2026-12-22T12:00:00.000Z",
  lastUsedAt: "2026-12-29T12:00:00.000Z",
  versionsPublished: 0,
  resource: "/mcp",
  source: "gateway",
};

const gatewayUnnamed: OAuthClient = {
  grantId: "gw-anon-3",
  clientName: "MCP gateway",
  createdAt: "2026-12-14T12:00:00.000Z",
  lastUsedAt: "2026-12-25T12:00:00.000Z",
  versionsPublished: 0,
  resource: "/mcp",
  source: "gateway",
};

const streamHealth = (
  stream: string,
  overrides: Partial<NonNullable<StreamListItem["health"]>> = {},
): NonNullable<StreamListItem["health"]> => ({
  stream,
  producerConnected: true,
  lastFrameAt: Date.now() - 4_000,
  acceptedFrames: 42,
  refusedFrames: 0,
  activeViewers: 3,
  bufferedFrames: 42,
  allowedActions: [],
  ...overrides,
});

describe("Settings > AI Apps & Tokens (#6106, #6107, cloud#869)", () => {
  it("#6106: renames tab & document title to AI Apps & Tokens while keeping /settings/connections working", async () => {
    setMe({ hosted: true, scopedPats: true, streams: true });
    mount("/settings/connections");
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const tab = await within(nav).findByRole("link", {
      name: "AI Apps & Tokens",
    });
    expect(tab).toHaveAttribute("href", "/settings/connections");
    expect(tab).toHaveAttribute("aria-current", "page");
    expect(document.title).toBe("AI Apps & Tokens · Acme Design");
  });

  it("cloud#869 (hosted): renders direct OAuth + gateway_grants in ONE flat list with no MCP gateway badge, fallback Connected app copy, and per-workspace revoke dialog", async () => {
    setMe({ hosted: true, scopedPats: true, streams: true });
    const longName = "Very Long External AI Assistant Application Name ".repeat(
      2,
    );
    const grants: OAuthClient[] = [
      directOAuthGrant,
      gatewayClaude,
      gatewayCodex,
      gatewayUnnamed,
      {
        ...gatewayCodex,
        grantId: "gw-long-4",
        clientName: longName.trim(),
      },
    ];
    server.use(
      http.get(`*${R.oauthClients}`, () => HttpResponse.json(grants)),
      http.get(`*${R.tokens}`, () => HttpResponse.json([])),
    );

    mount("/settings/connections");
    const card = await screen.findByRole("region", { name: "Connected apps" });
    await within(card).findByText("Work laptop");

    // Flat unified list: 5 list items in one <ul>, zero "MCP gateway" text.
    expect(within(card).getAllByRole("listitem")).toHaveLength(5);
    expect(card.textContent).not.toMatch(/mcp gateway/i);

    // Filter counts include gateway grants under Main.
    expect(
      within(card).getByRole("button", { name: "All (5)" }),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole("button", { name: "Main (5)" }),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole("button", { name: "Memory (0)" }),
    ).toBeInTheDocument();

    // Named gateway row: plain Connected copy, no reported tag, no Main badge, direct Revoke.
    const claudeRow = within(card)
      .getByText("Claude")
      .closest("li") as HTMLElement;
    expect(claudeRow).toHaveTextContent(/Connected · First seen Dec 20/);
    expect(claudeRow).toHaveTextContent(/Last used/);
    expect(within(claudeRow).queryByText("reported by the agent")).toBeNull();
    expect(within(claudeRow).queryByText("Main")).toBeNull();
    expect(
      within(claudeRow).queryByRole("button", { name: /More/ }),
    ).toBeNull();
    expect(
      within(claudeRow).getByRole("button", { name: "Revoke Claude" }),
    ).toBeVisible();

    // Unnamed / fallback gateway row ("MCP gateway" from server) renders "Connected app" + dashed globe face.
    const fallbackRow = within(card)
      .getByText("Connected app")
      .closest("li") as HTMLElement;
    expect(fallbackRow.querySelector("[data-face-fallback]")).not.toBeNull();
    expect(fallbackRow).toHaveTextContent(
      /Connected · First seen Dec 14, before app names were recorded/,
    );

    // Long name keeps full title attribute for hover/a11y.
    const longTitle = within(card).getByText(longName.trim());
    expect(longTitle).toHaveAttribute("title", longName.trim());

    // Clicking Revoke opens per-workspace ConfirmDialog with one scope sentence.
    fireEvent.click(
      within(claudeRow).getByRole("button", { name: "Revoke Claude" }),
    );
    const dlg = await screen.findByRole("alertdialog");
    expect(
      within(dlg).getByText('Revoke "Claude" for this workspace?'),
    ).toBeInTheDocument();
    expect(dlg).toHaveTextContent(
      "Claude loses access to Acme Design (acme.open-artifacts.app) immediately.",
    );
    expect(dlg).toHaveTextContent(
      "Other workspaces connected to this app won't be affected.",
    );
    expect(
      within(dlg).getByRole("button", { name: "Revoke access" }),
    ).toBeVisible();
    fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("cloud#869: optimistically removes gateway grant on revoke and rolls back with visible error on server refusal", async () => {
    setMe({ hosted: true, scopedPats: true, streams: true });
    let activeGrants: OAuthClient[] = [gatewayClaude, gatewayCodex];
    const deleteCalls: string[] = [];

    server.use(
      http.get(`*${R.oauthClients}`, () => HttpResponse.json(activeGrants)),
      http.get(`*${R.tokens}`, () => HttpResponse.json([])),
    );

    mount("/settings/connections");
    const card = await screen.findByRole("region", { name: "Connected apps" });
    await within(card).findByText("Claude");

    // First attempt: server refuses -> optimistic remove, then rollback + visible error.
    let gateResolve: () => void = () => {};
    const gate = new Promise<void>((r) => {
      gateResolve = r;
    });
    server.use(
      http.delete(`*${R.oauthClients}/:grantId`, async ({ request }) => {
        const u = new URL(request.url);
        deleteCalls.push(`${u.pathname}${u.search}`);
        await gate;
        return HttpResponse.json(
          { error: { code: "forbidden", message: "Revocation refused" } },
          { status: 403 },
        );
      }),
    );

    fireEvent.click(
      within(card).getByRole("button", { name: "Revoke Claude" }),
    );
    const dlg = await screen.findByRole("alertdialog");
    fireEvent.click(within(dlg).getByRole("button", { name: "Revoke access" }));

    // Removed optimistically before the server responds!
    await waitFor(() => expect(within(card).queryByText("Claude")).toBeNull());
    expect(within(card).getByText("Codex")).toBeInTheDocument();

    // Release server 403 -> Claude rolls back and error is visible!
    gateResolve();
    await within(card).findByText("Claude");
    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "Revocation refused",
    );
    expect(deleteCalls[0]).toBe(
      `${R.oauthClient("gw-claude-1")}?source=gateway`,
    );

    // Second attempt: server succeeds -> row stays removed.
    server.use(
      http.delete(`*${R.oauthClients}/:grantId`, ({ request, params }) => {
        const u = new URL(request.url);
        deleteCalls.push(`${u.pathname}${u.search}`);
        activeGrants = activeGrants.filter((g) => g.grantId !== params.grantId);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    fireEvent.click(
      within(card).getByRole("button", { name: "Revoke Claude" }),
    );
    const dlg2 = await screen.findByRole("alertdialog");
    fireEvent.click(
      within(dlg2).getByRole("button", { name: "Revoke access" }),
    );
    await waitFor(() => expect(within(card).queryByText("Claude")).toBeNull());
    expect(within(card).getByText("Codex")).toBeInTheDocument();
  });

  it("cloud#869 (capped / restricted member): stays mounted on last-grant revoke in flight & 403 refusal, and redirects to /settings/profile only after confirmed success", async () => {
    let activeGrants: OAuthClient[] = [gatewayClaude];
    const capped = (m: Me): Me => ({
      ...m,
      user: { ...m.user, role: "member" },
      auth: m.auth && { ...m.auth, readOnly: true, cap: "restricted" },
    });

    let gateResolve: () => void = () => {};
    let gate = new Promise<void>((r) => {
      gateResolve = r;
    });
    let nextStatus: 403 | 200 = 403;

    const router = mountHosted("/settings/connections", true, capped, [
      http.get(`*${R.tokens}`, () => HttpResponse.json([])),
      http.get(`*${R.oauthClients}`, () => HttpResponse.json(activeGrants)),
      http.get("*/api/v1/me/agent-listens", () =>
        HttpResponse.json({ entries: [] }),
      ),
      http.get("*/api/v1/me/agent-asks/held", () =>
        HttpResponse.json({ requests: [] }),
      ),
      http.delete(`*${R.oauthClients}/:grantId`, async ({ params }) => {
        await gate;
        if (nextStatus === 403) {
          return HttpResponse.json(
            {
              error: {
                code: "forbidden",
                message: "Last grant revocation refused",
              },
            },
            { status: 403 },
          );
        }
        activeGrants = activeGrants.filter((g) => g.grantId !== params.grantId);
        return HttpResponse.json({ ok: true }, { status: 200 });
      }),
    ]);

    const card = await screen.findByRole("region", { name: "Connected apps" });
    await within(card).findByText("Claude");

    // 1. Trigger last-grant revoke while DELETE is in flight: must NOT redirect early.
    fireEvent.click(
      within(card).getByRole("button", { name: "Revoke Claude" }),
    );
    const dlg = await screen.findByRole("alertdialog");
    fireEvent.click(within(dlg).getByRole("button", { name: "Revoke access" }));

    await waitFor(() => expect(within(card).queryByText("Claude")).toBeNull());
    expect(router.state.location.pathname).toBe("/settings/connections");
    expect(within(card).queryByText("No apps connected yet.")).toBeNull();
    expect(
      within(card).queryByText(
        /Connect any AI agent with the MCP server above/,
      ),
    ).toBeNull();

    // 2. Server returns 403: stays on /settings/connections, restores row, and shows inline error.
    gateResolve();
    await within(card).findByText("Claude");
    expect(router.state.location.pathname).toBe("/settings/connections");
    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "Last grant revocation refused",
    );

    // 3. Server confirms 200: redirects to /settings/profile and toasts "Revoked.".
    nextStatus = 200;
    gate = new Promise<void>((r) => {
      gateResolve = r;
    });
    fireEvent.click(
      within(card).getByRole("button", { name: "Revoke Claude" }),
    );
    const dlg2 = await screen.findByRole("alertdialog");
    fireEvent.click(
      within(dlg2).getByRole("button", { name: "Revoke access" }),
    );

    await waitFor(() => expect(within(card).queryByText("Claude")).toBeNull());
    expect(router.state.location.pathname).toBe("/settings/connections");
    expect(within(card).queryByText("No apps connected yet.")).toBeNull();
    expect(
      within(card).queryByText(
        /Connect any AI agent with the MCP server above/,
      ),
    ).toBeNull();

    gateResolve();
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/profile"),
    );
    expect(await screen.findByText("Revoked.")).toBeInTheDocument();
  });

  it("cloud#869 (self-hosted): renders cleanly without gateway clutter and preserves GitHub repo reads toggle", async () => {
    setMe({ hosted: false, scopedPats: true, streams: true });
    server.use(
      http.get(`*${R.oauthClients}`, () =>
        HttpResponse.json([directOAuthGrant]),
      ),
      http.get(`*${R.tokens}`, () => HttpResponse.json([])),
    );
    mount("/settings/connections");
    const card = await screen.findByRole("region", { name: "Connected apps" });
    await within(card).findByText("Work laptop");
    expect(
      within(card).getByRole("switch", {
        name: "GitHub repo reads for Work laptop",
      }),
    ).toBeInTheDocument();
    expect(card.textContent).not.toMatch(/mcp gateway/i);
  });

  describe("#6107: all 4 flag combinations (SCOPED_PATS_FLAG x STREAMS_FLAG)", () => {
    it("1. SCOPED_PATS=false, STREAMS=false: legacy Tokens card only, no StreamsCard, no /streams request", async () => {
      let streamHits = 0;
      setMe({ scopedPats: false, streams: false });
      server.use(
        http.get(`*${R.tokens}`, () => HttpResponse.json([])),
        http.get(`*${R.streams}`, () => {
          streamHits++;
          return HttpResponse.json([]);
        }),
      );
      mount("/settings/connections");
      await screen.findByText(/Create one for a script or an agent/);
      expect(
        screen.queryByRole("heading", { name: "Live telemetry streams" }),
      ).toBeNull();
      expect(streamHits).toBe(0);
    });

    it("2. SCOPED_PATS=false, STREAMS=true: legacy Tokens card + standalone Live telemetry streams card", async () => {
      setMe({ scopedPats: false, streams: true });
      server.use(
        http.get(`*${R.tokens}`, () => HttpResponse.json([])),
        http.get(`*${R.streams}`, () => HttpResponse.json([])),
      );
      mount("/settings/connections");
      await screen.findByText(/Create one for a script or an agent/);
      expect(
        await screen.findByRole("heading", { name: "Live telemetry streams" }),
      ).toBeInTheDocument();
    });

    it("3. SCOPED_PATS=true, STREAMS=false: ScopedTokensCard only, no StreamsCard, no /streams request, no Access type picker", async () => {
      let streamHits = 0;
      setMe({ scopedPats: true, streams: false });
      server.use(
        http.get(`*${R.tokens}`, () => HttpResponse.json([])),
        http.get(`*${R.streams}`, () => {
          streamHits++;
          return HttpResponse.json([]);
        }),
      );
      mount("/settings/connections");
      await screen.findByText("No tokens yet");
      expect(
        screen.queryByRole("heading", { name: "Live telemetry streams" }),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Create token" }));
      const dlg = await screen.findByRole("dialog", { name: "Create token" });
      expect(
        within(dlg).queryByRole("group", { name: "Access type" }),
      ).toBeNull();
      expect(streamHits).toBe(0);
    });

    it("4. SCOPED_PATS=true, STREAMS=true: removes standalone StreamsCard, zero clutter when empty, inline health on stream tokens, and stream key creation inside Create token modal", async () => {
      let streamHits = 0;
      const nowIso = new Date().toISOString();
      let tokenList: Token[] = [];
      const streamList: StreamListItem[] = [
        {
          name: "ci-build-logs",
          keys: 2,
          health: streamHealth("ci-build-logs", { activeViewers: 3 }),
        },
        {
          name: "train-loss",
          keys: 1,
          health: streamHealth("train-loss", {
            activeViewers: 1,
            refusedFrames: 14,
          }),
        },
        {
          name: "staging-smoke",
          keys: 1,
          health: streamHealth("staging-smoke", {
            producerConnected: false,
            activeViewers: 0,
          }),
        },
      ];
      const postBodies: unknown[] = [];

      setMe({ hosted: true, scopedPats: true, streams: true });
      server.use(
        http.get(`*${R.tokens}`, () => HttpResponse.json(tokenList)),
        http.get(`*${R.streams}`, () => {
          streamHits++;
          return HttpResponse.json(streamList);
        }),
        http.post(`*${R.tokens}`, async ({ request }) => {
          const body = (await request.json()) as {
            label: string;
            scope: "stream";
            streamName: string;
          };
          postBodies.push(body);
          const created = {
            id: "sk-new-1",
            label: body.label,
            createdAt: nowIso,
            lastUsedAt: null,
            versionsPublished: 0,
            githubReads: false,
            scope: "stream" as const,
            streamName: body.streamName,
            token: "oa_pat_stream_secret_key_value_999999",
          };
          tokenList = [
            {
              id: created.id,
              label: created.label,
              createdAt: created.createdAt,
              lastUsedAt: null,
              scope: "stream",
              streamName: created.streamName,
            },
            ...tokenList,
          ];
          return HttpResponse.json(created, { status: 201 });
        }),
      );

      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      // Empty state: no standalone StreamsCard and zero /api/v1/streams fetches.
      mount("/settings/connections");
      await screen.findByText("No tokens yet");
      expect(
        screen.queryByRole("heading", { name: "Live telemetry streams" }),
      ).toBeNull();
      expect(streamHits).toBe(0);

      // Open Create token modal -> switch to Write-only live stream -> validate -> submit.
      fireEvent.click(screen.getByRole("button", { name: "Create token" }));
      const dlg = await screen.findByRole("dialog", { name: "Create token" });
      const group = within(dlg).getByRole("group", {
        name: "Access type",
      });
      const streamRadio = within(group).getByRole("radio", {
        name: /Write-only live stream/,
      });
      fireEvent.click(streamRadio);
      expect(streamRadio).toBeChecked();

      const submitBtn = within(dlg).getByRole("button", {
        name: "Create stream key",
      });
      expect(submitBtn).toBeDisabled();

      fireEvent.change(within(dlg).getByLabelText("Label"), {
        target: { value: "CI runner (primary)" },
      });
      const channelInput = within(dlg).getByLabelText("Channel name");
      fireEvent.change(channelInput, { target: { value: "Bad Channel!" } });
      expect(submitBtn).toBeDisabled();
      expect(
        within(dlg).getByText("Enter a valid channel name"),
      ).toBeInTheDocument();

      fireEvent.change(channelInput, { target: { value: "ci-build-logs" } });
      expect(submitBtn).not.toBeDisabled();
      expect(
        within(dlg).getByText("Write-only · ci-build-logs"),
      ).toBeInTheDocument();
      expect(dlg).toHaveTextContent(
        "This key can only push live updates to ci-build-logs.",
      );

      fireEvent.click(submitBtn);

      // Show-once stream key modal with safe terminal command (secret not embedded).
      const createdDlg = await screen.findByRole("dialog", {
        name: "Stream key created",
      });
      expect(postBodies[0]).toEqual({
        label: "CI runner (primary)",
        scope: "stream",
        streamName: "ci-build-logs",
      });
      expect(
        within(createdDlg).getByText("oa_pat_stream_secret_key_value_999999"),
      ).toBeInTheDocument();
      expect(createdDlg).toHaveTextContent(
        'oa-bus stream ci-build-logs --run "npm test -- --json"',
      );
      fireEvent.click(within(createdDlg).getByRole("button", { name: "Done" }));

      // Add second shared key, rate-limited key, and idle key, then verify inline health.
      tokenList = [
        ...tokenList,
        {
          id: "sk-ci-2",
          label: "CI runner (nightly)",
          createdAt: nowIso,
          lastUsedAt: nowIso,
          scope: "stream",
          streamName: "ci-build-logs",
        },
        {
          id: "sk-gpu",
          label: "GPU training metrics",
          createdAt: nowIso,
          lastUsedAt: nowIso,
          scope: "stream",
          streamName: "train-loss",
        },
        {
          id: "sk-idle",
          label: "Staging smoke tests",
          createdAt: nowIso,
          lastUsedAt: nowIso,
          scope: "stream",
          streamName: "staging-smoke",
        },
      ];
      // Trigger refetch by remounting cleanly or waiting on query invalidation
      await waitFor(() => expect(streamHits).toBeGreaterThan(0));
      await screen.findByText("Producer live");
      expect(screen.getByText("3 viewers")).toBeInTheDocument();
    });

    it("4b. renders inline health rows: Producer live, shared channel, rate-limited warning, and Idle", async () => {
      const nowIso = new Date().toISOString();
      const tokens: Token[] = [
        {
          id: "t-std",
          label: "Release bot",
          createdAt: nowIso,
          lastUsedAt: nowIso,
          scope: "read",
          scopes: ["artifacts:read", "artifacts:write"],
        },
        {
          id: "sk-1",
          label: "CI runner (primary)",
          createdAt: nowIso,
          lastUsedAt: nowIso,
          scope: "stream",
          streamName: "ci-build-logs",
        },
        {
          id: "sk-2",
          label: "CI runner (nightly)",
          createdAt: nowIso,
          lastUsedAt: nowIso,
          scope: "stream",
          streamName: "ci-build-logs",
        },
        {
          id: "sk-gpu",
          label: "GPU training metrics",
          createdAt: nowIso,
          lastUsedAt: nowIso,
          scope: "stream",
          streamName: "train-loss",
        },
        {
          id: "sk-idle",
          label: "Staging smoke tests",
          createdAt: nowIso,
          lastUsedAt: nowIso,
          scope: "stream",
          streamName: "staging-smoke",
        },
      ];
      setMe({ hosted: false, scopedPats: true, streams: true });
      server.use(
        http.get(`*${R.tokens}`, () => HttpResponse.json(tokens)),
        http.get(`*${R.streams}`, () =>
          HttpResponse.json([
            {
              name: "ci-build-logs",
              keys: 2,
              health: streamHealth("ci-build-logs", { activeViewers: 3 }),
            },
            {
              name: "train-loss",
              keys: 1,
              health: streamHealth("train-loss", {
                activeViewers: 1,
                refusedFrames: 14,
              }),
            },
            {
              name: "staging-smoke",
              keys: 1,
              health: streamHealth("staging-smoke", {
                producerConnected: false,
                activeViewers: 0,
                lastFrameAt: null,
              }),
            },
          ]),
        ),
      );
      mount("/settings/connections");
      const card = await screen.findByRole("region", {
        name: "Personal access tokens",
      });
      await within(card).findByText("GPU training metrics");

      // Standalone card is absent.
      expect(
        screen.queryByRole("heading", { name: "Live telemetry streams" }),
      ).toBeNull();

      // Shared channel note appears on ci-build-logs rows.
      const ciRow = within(card)
        .getByText("CI runner (nightly)")
        .closest(".oa-pats-row") as HTMLElement;
      expect(within(ciRow).getByText("ci-build-logs")).toBeInTheDocument();
      expect(within(ciRow).getByText("Producer live")).toBeInTheDocument();
      expect(within(ciRow).getByText("3 viewers")).toBeInTheDocument();
      expect(
        within(ciRow).getByText("Channel shared by 2 keys"),
      ).toBeInTheDocument();
      expect(
        within(ciRow).queryByRole("button", { name: "Details" }),
      ).toBeNull();
      expect(within(ciRow).queryByRole("switch")).toBeNull();

      // Rate-limited warning pill appears on train-loss row.
      const gpuRow = within(card)
        .getByText("GPU training metrics")
        .closest(".oa-pats-row") as HTMLElement;
      expect(
        within(gpuRow).getByText("14 frames rate-limited"),
      ).toBeInTheDocument();
      expect(within(gpuRow).getByText("1 viewer")).toBeInTheDocument();

      // Idle row shows Idle + 0 viewers + No frames yet.
      const idleRow = within(card)
        .getByText("Staging smoke tests")
        .closest(".oa-pats-row") as HTMLElement;
      expect(within(idleRow).getByText("Idle")).toBeInTheDocument();
      expect(within(idleRow).getByText("0 viewers")).toBeInTheDocument();
      expect(within(idleRow).getByText("No frames yet")).toBeInTheDocument();
    });
  });
});

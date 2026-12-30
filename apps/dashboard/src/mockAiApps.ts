import type { OAuthClient, StreamListItem, Token } from "@oa/shared";
import { HttpResponse, http, type RequestHandler } from "msw";

/**
 * Mock-only (#6106, #6107, cloud#869): ?mock=ai-apps[&aiapps=empty|error|long]
 * Exercises the unified Connected apps list (direct OAuth + gateway_grants) and
 * consolidated Personal access tokens + inline live stream health in Playwright.
 */
const H = 3_600_000;
const D = 24 * H;
const agoIso = (ms: number) => new Date(Date.now() - ms).toISOString();

const directGrants = (): OAuthClient[] => [
  {
    grantId: "g-claude-code",
    clientName: "Claude Code",
    clientVersion: "1.4.2",
    label: "Work laptop",
    createdAt: agoIso(6 * D),
    lastUsedAt: agoIso(14 * 60_000),
    redirectKind: "computer",
    approvedFrom: { browser: "chrome", os: "macos" },
    versionsPublished: 12,
    resource: "/mcp",
  },
  {
    grantId: "g-cursor",
    clientName: "Cursor",
    clientVersion: "0.48",
    createdAt: agoIso(14 * D),
    lastUsedAt: agoIso(3 * D),
    redirectKind: "hosted",
    redirectHost: "cursor.sh",
    approvedFrom: { browser: "safari", os: "macos" },
    versionsPublished: 4,
    resource: "/mcp",
  },
];

const gatewayGrants = (withLong: boolean): OAuthClient[] => [
  {
    grantId: "gw-claude",
    clientName: "Claude",
    createdAt: agoIso(10 * D),
    lastUsedAt: agoIso(2 * H),
    versionsPublished: 0,
    resource: "/mcp",
    source: "gateway",
  },
  {
    grantId: "gw-codex",
    clientName: "Codex",
    createdAt: agoIso(8 * D),
    lastUsedAt: agoIso(1 * D),
    versionsPublished: 0,
    resource: "/mcp",
    source: "gateway",
  },
  {
    grantId: "gw-legacy",
    clientName: "MCP gateway",
    createdAt: agoIso(16 * D),
    lastUsedAt: agoIso(5 * D),
    versionsPublished: 0,
    resource: "/mcp",
    source: "gateway",
  },
  ...(withLong
    ? [
        {
          grantId: "gw-long",
          clientName:
            "Enterprise Analytics Copilot Assistant With Very Long Organization Client Name",
          createdAt: agoIso(4 * D),
          lastUsedAt: agoIso(3 * H),
          versionsPublished: 0,
          resource: "/mcp",
          source: "gateway" as const,
        },
      ]
    : []),
];

const makeTokens = (): Token[] => [
  {
    id: "tok-release",
    label: "Release bot",
    createdAt: agoIso(16 * D),
    lastUsedAt: agoIso(8 * 60_000),
    scope: "read",
    scopes: ["artifacts:read", "artifacts:write", "bus:send"],
    busRecipient: "@design",
    expiresAt: new Date(Date.now() + 74 * D).toISOString(),
  },
  {
    id: "tok-deploy",
    label: "Deploy script",
    createdAt: agoIso(57 * D),
    lastUsedAt: agoIso(2 * D),
    scope: "full",
    githubReads: true,
  },
  {
    id: "sk-ci-1",
    label: "CI runner (primary)",
    createdAt: agoIso(9 * D),
    lastUsedAt: agoIso(4_000),
    scope: "stream",
    streamName: "ci-build-logs",
  },
  {
    id: "sk-ci-2",
    label: "CI runner (nightly)",
    createdAt: agoIso(4 * D),
    lastUsedAt: agoIso(2 * H),
    scope: "stream",
    streamName: "ci-build-logs",
  },
  {
    id: "sk-gpu",
    label: "GPU training metrics",
    createdAt: agoIso(11 * D),
    lastUsedAt: agoIso(1_000),
    scope: "stream",
    streamName: "train-loss",
  },
  {
    id: "sk-smoke",
    label: "Staging smoke tests",
    createdAt: agoIso(20 * D),
    lastUsedAt: agoIso(3 * D),
    scope: "stream",
    streamName: "staging-smoke",
  },
];

const makeStreams = (): StreamListItem[] => [
  {
    name: "ci-build-logs",
    keys: 2,
    health: {
      stream: "ci-build-logs",
      producerConnected: true,
      lastFrameAt: Date.now() - 4_000,
      acceptedFrames: 240,
      refusedFrames: 0,
      activeViewers: 3,
      bufferedFrames: 200,
      allowedActions: [],
    },
  },
  {
    name: "train-loss",
    keys: 1,
    health: {
      stream: "train-loss",
      producerConnected: true,
      lastFrameAt: Date.now() - 1_000,
      acceptedFrames: 512,
      refusedFrames: 14,
      activeViewers: 1,
      bufferedFrames: 200,
      allowedActions: [],
    },
  },
  {
    name: "staging-smoke",
    keys: 1,
    health: {
      stream: "staging-smoke",
      producerConnected: false,
      lastFrameAt: Date.now() - 3 * D,
      acceptedFrames: 18,
      refusedFrames: 0,
      activeViewers: 0,
      bufferedFrames: 18,
      allowedActions: [],
    },
  },
];

export function aiAppsHandlers(opts: {
  hosted: boolean;
  variant: string | null;
}): RequestHandler[] {
  const isEmpty = opts.variant === "empty";
  const isError = opts.variant === "error";
  const isLong = opts.variant === "long";

  let grants: OAuthClient[] = isEmpty
    ? []
    : [...directGrants(), ...(opts.hosted ? gatewayGrants(isLong) : [])];
  let tokens: Token[] = isEmpty ? [] : makeTokens();
  const streams: StreamListItem[] = isEmpty ? [] : makeStreams();

  return [
    http.get("*/api/v1/oauth-clients", () => HttpResponse.json(grants)),
    http.delete("*/api/v1/oauth-clients/:grantId", ({ params }) => {
      if (isError) {
        return HttpResponse.json(
          {
            error: {
              code: "forbidden",
              message: "Could not revoke this app right now.",
            },
          },
          { status: 403 },
        );
      }
      grants = grants.filter((g) => g.grantId !== params.grantId);
      return new HttpResponse(null, { status: 204 });
    }),
    http.get("*/api/v1/tokens", () => HttpResponse.json(tokens)),
    http.post("*/api/v1/tokens", async ({ request }) => {
      const body = (await request.json()) as {
        label: string;
        scope?: "full" | "read" | "stream";
        streamName?: string;
        scopes?: Token["scopes"];
        busRecipient?: string | null;
        expiresAt?: string | null;
      };
      const created: Token & { token: string } = {
        id: `tok_${Date.now()}`,
        label: body.label,
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        scope: body.scope ?? (body.scopes ? "read" : "full"),
        streamName: body.streamName ?? null,
        scopes: body.scopes ?? null,
        busRecipient: body.busRecipient ?? null,
        expiresAt: body.expiresAt ?? null,
        token: "oa_pat_MockCreatedSecretToken1234567890",
      };
      const { token: _secret, ...row } = created;
      tokens = [row, ...tokens];
      return HttpResponse.json(created, { status: 201 });
    }),
    http.delete("*/api/v1/tokens/:id", ({ params }) => {
      tokens = tokens.filter((t) => t.id !== params.id);
      return new HttpResponse(null, { status: 204 });
    }),
    http.get("*/api/v1/streams", () => HttpResponse.json(streams)),
  ];
}

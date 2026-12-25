/**
 * Stable IDs, independent of prefix spelling. Changing a prefix starts a new
 * bucket. Keep the small constants separate so Workers can drop the route
 * metadata and the hosted export can still derive both from the same IDs.
 */
export const RATE_PREFIX = {
  busDevice: "bus-dev:ip:",
  busTokenIp: "bus-tok:ip:",
  busTokenCode: "bus-tok:dc:",
  busApprove: "bus-approve:u:",
  busCode: "bus-code:u:",
  busCodeIp: "bus-code:ip:",
  busWrite: "bus-write:u:",
  busConnect: "bus-conn:ip:",
  busStreamCreate: "bus-skreq:u:",
  busStreamMachine: "bus-skreq:m:",
  busStreamApprove: "bus-skapprove:u:",
  oauthRegister: "reg:ip:",
  oauthTokenIp: "tok:ip:",
  oauthTokenClient: "tok:",
  oauthConsent: "consent:u:",
  oauthCopy: "oauth-copy:",
  desktopConsent: "desktop:consent:u:",
  desktopToken: "desktop:token:ip:",
  desktopEnroll: "desktop:enroll:u:",
  desktopHandoff: "desktop:handoff:u:",
  subscribe: "sub:ip:",
  events: "ev:ip:",
  doc: "doc:ip:",
  stream: "stream:ip:",
  anonId: "anonid:ip:",
  dataWrite: "ip:",
  askSlots: "ask-slots:",
  pdfIp: "pdf:ip:",
  pdfArtifact: "pdf:art:",
  directory: "dir:",
  onboarding: "onboarding-events:u:",
  brokerCheck: "broker-check:",
  code: `\${installKey}:`,
  testHook: "test:",
  githubRead: "ghr:u:",
  githubWebhook: "gh-wh:",
  reviewerLoginIp: "rev-login:ip:",
  reviewerLoginEmail: "rev-login:u:",
  adminTelemetry: "admin-telemetry:",
  supportRedeem: "support-redeem:",
} as const;

export type RateKeyId = keyof typeof RATE_PREFIX;
export type RatePrefix<I extends RateKeyId> = (typeof RATE_PREFIX)[I];
export type RateKey<I extends RateKeyId> = I extends "code"
  ? `${string}:${string}`
  : `${RatePrefix<I>}${string}`;

export const RATE_SCOPES = [
  "ip",
  "user",
  "machine",
  "device-code",
  "client",
  "artifact",
  "install",
  "install-ip",
  "install-github-installation",
] as const;
export const RATE_BINDINGS = [
  "RL_ANON",
  "RL_ANON_WRITES",
  "RL_AUTH",
  "RL_DIRECTORY",
  "RL_HOOKS",
  "RL_GITHUB_READ",
  "RL_GITHUB_WEBHOOK",
] as const;
export const RATE_CONDITIONS = [
  "anonymous",
  "step=code",
  "step=decide",
] as const;
type Route =
  `${"GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "ALL"} /${string}`;
type Binding = (typeof RATE_BINDINGS)[number];
const bucket = (
  scope: (typeof RATE_SCOPES)[number],
  routes: readonly [Route, ...Route[]],
  binding: Binding = "RL_ANON",
  options: { fallback?: Binding; when?: (typeof RATE_CONDITIONS)[number] } = {},
) => ({ scope, routes, binding, ...options });

/** Keep the hosted route map out of Workers that only use the prefixes. */
export const RATE_LIMITS = /* @__PURE__ */ rateLimitDefinitions();

function rateLimitDefinitions() {
  const artifact = "/api/v1/artifacts/:id";
  const repo = "/api/v1/integrations/github/repos/:owner/:name";
  const answer = "POST /api/v1/me/system-asks/:id/answer";
  const anonymous = { when: "anonymous" } as const;
  const fallback = { fallback: "RL_ANON" } as const;

  /** Public request classification only. Consumers choose their own test policy. */
  return {
    busDevice: bucket("ip", ["POST /bus/device"]),
    busTokenIp: bucket("ip", ["POST /bus/device/token"]),
    busTokenCode: bucket("device-code", ["POST /bus/device/token"]),
    busApprove: bucket("user", ["POST /bus/approve"], "RL_ANON", {
      when: "step=decide",
    }),
    busCode: bucket("user", ["POST /bus/approve"], "RL_ANON", {
      when: "step=code",
    }),
    busCodeIp: bucket("ip", ["POST /bus/approve"], "RL_ANON", {
      when: "step=code",
    }),
    busWrite: bucket("user", [
      "PUT /api/v1/bus/run-version",
      "PUT /api/v1/bus/updates-paused",
      "POST /api/v1/bus/machines/:id/install-now",
      "POST /api/v1/bus/roles",
      "PUT /api/v1/bus/roles",
      "POST /api/v1/bus/roles/proposals/:id",
      "DELETE /api/v1/bus/roles/:id",
      "POST /api/v1/bus/roles/cleared/acknowledge",
      "POST /api/v1/bus/roles/cleared/:id",
      "DELETE /api/v1/bus/roles/cleared/:id",
      "PUT /api/v1/bus/links",
      "DELETE /api/v1/bus/links/:id",
      "PUT /api/v1/bus/reach",
      "DELETE /api/v1/bus/reach/:id",
      answer,
    ]),
    busConnect: bucket("ip", ["GET /bus/connect"], "RL_ANON_WRITES", fallback),
    busStreamCreate: bucket("user", ["POST /api/v1/bus/stream-keys/requests"]),
    busStreamMachine: bucket("machine", [
      "POST /api/v1/bus/stream-keys/requests",
    ]),
    busStreamApprove: bucket("user", [
      "POST /bus/stream-keys/approve/:id",
      answer,
    ]),
    oauthRegister: bucket("ip", ["POST /oauth/register"]),
    oauthTokenIp: bucket("ip", ["POST /oauth/token"]),
    oauthTokenClient: bucket("client", ["POST /oauth/token"]),
    oauthConsent: bucket("user", ["GET /oauth/authorize"]),
    oauthCopy: bucket("install-ip", ["POST /__oa/oauth-store/copy"]),
    desktopConsent: bucket("user", ["GET /auth/desktop/authorize"]),
    desktopToken: bucket("ip", ["POST /auth/desktop/token"]),
    desktopEnroll: bucket("user", ["POST /api/v1/desktop/enroll-machine"]),
    desktopHandoff: bucket("user", ["POST /api/v1/desktop/handoff"]),
    subscribe: bucket(
      "ip",
      [`GET ${artifact}/data-subscribe`],
      "RL_ANON",
      anonymous,
    ),
    events: bucket("ip", [`GET ${artifact}/events`], "RL_ANON", anonymous),
    doc: bucket("ip", [`GET ${artifact}/doc`], "RL_ANON", anonymous),
    stream: bucket(
      "ip",
      [`GET ${artifact}/streams/:name`],
      "RL_ANON",
      anonymous,
    ),
    anonId: bucket("ip", [`GET ${artifact}/anon-id`], "RL_ANON", anonymous),
    dataWrite: bucket(
      "ip",
      [
        `PUT ${artifact}/data/:col/:doc`,
        `PATCH ${artifact}/data/:col/:doc`,
        `DELETE ${artifact}/data/:col/:doc`,
      ],
      "RL_ANON_WRITES",
      { ...anonymous, ...fallback },
    ),
    askSlots: bucket("user", [`GET ${artifact}/ask-slots`]),
    pdfIp: bucket("ip", [`GET ${artifact}/pdf/download`]),
    pdfArtifact: bucket("artifact", [`GET ${artifact}/pdf/download`]),
    directory: bucket("user", ["GET /api/v1/directory/groups"], "RL_DIRECTORY"),
    onboarding: bucket("user", ["POST /api/v1/onboarding/events"]),
    brokerCheck: bucket(
      "install",
      ["POST /api/v1/admin/broker-check"],
      "RL_AUTH",
    ),
    code: bucket(
      "install-ip",
      ["POST /auth/code/request", "POST /auth/code/verify"],
      "RL_AUTH",
    ),
    testHook: bucket("install-ip", ["ALL /__test/*"], "RL_HOOKS", fallback),
    githubRead: bucket(
      "user",
      [
        `GET ${repo}/pulls/:number`,
        `GET ${repo}/checks`,
        `GET ${repo}/releases`,
        `GET ${repo}/contents`,
        `GET ${repo}/diff`,
      ],
      "RL_GITHUB_READ",
    ),
    githubWebhook: bucket(
      "install-github-installation",
      ["POST /webhooks/github"],
      "RL_GITHUB_WEBHOOK",
      { fallback: "RL_ANON_WRITES" },
    ),
    reviewerLoginIp: bucket("ip", ["POST /auth/reviewer"]),
    reviewerLoginEmail: bucket("user", ["POST /auth/reviewer"]),
    adminTelemetry: bucket("install-ip", [
      "GET /__oa/admin/telemetry",
      "POST /__oa/admin/support-access/redeem",
    ]),
    supportRedeem: bucket("install-ip", ["GET /auth/support-access/redeem"]),
  } satisfies Record<RateKeyId, ReturnType<typeof bucket>>;
}

import {
  type InstanceConfigDiff,
  MCP_INSTANCE_CONFIG_FLAG,
  R,
  type SystemAsk,
  SystemAskSchema,
} from "@oa/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { obtainSystemAskPasskeyAssertion } from "../src/api/systemAsks";
import {
  formatInstanceConfigDiffRows,
  InstanceConfigAskCard,
} from "../src/inbox/InstanceConfigAskCard";
import { installHarness, mountHosted, server, wrapper } from "./harness";

installHarness();

const diffOf = (d: Partial<InstanceConfigDiff>): InstanceConfigDiff => ({
  section: "spaces",
  operation: "spaces.set_member",
  targetId: "spc_1",
  before: {},
  after: {},
  reason: "Let Marie update the research notes.",
  ...d,
});
const me = { kind: "user" as const, id: "u1", name: "Leo", me: true };
const ask = (diff: InstanceConfigDiff, question: string): SystemAsk =>
  // Through the wire schema: a field it drops never reaches the card.
  SystemAskSchema.parse({
    id: "config_req_02",
    artifactId: null,
    kind: "instance_config_change",
    createdAt: "2026-12-20T21:59:30.000Z",
    diff,
    ask: {
      question,
      irreversible: true,
      decider: me,
      role: "decide",
      to: [me],
      expiresAt: "2099-12-21T21:59:30.000Z",
      confirm: "passkey",
      options: [
        { id: "approve", label: "Approve with passkey", action: "command" },
        { id: "reject", label: "Reject" },
      ],
      closed: false,
    },
  });
const rows = (d: Partial<InstanceConfigDiff>) =>
  formatInstanceConfigDiffRows(diffOf(d)).map((r) => [
    r.label,
    r.before,
    r.after,
  ]);

describe("the before/after card", () => {
  it("names the person and the space, never their ids", () => {
    const { container } = render(
      <InstanceConfigAskCard
        systemAsk={ask(
          diffOf({
            targetLabel: "Product research",
            subject: "marie@acme.example",
            before: { spaceRole: null },
            after: { spaceRole: "editor" },
          }),
          "Add a space member?",
        )}
      />,
      { wrapper },
    );
    expect(screen.getByText(/Product research$/)).toBeInTheDocument();
    expect(screen.getByText("marie@acme.example")).toBeInTheDocument();
    expect(container.textContent).toContain("BeforeNo access");
    expect(container.textContent).toContain("AfterEditor");
    expect(container.textContent).not.toContain("spc_1");
  });

  it("shows one row for each change and none for what stays", () => {
    expect(
      rows({
        section: "members",
        operation: "members.invite",
        subject: "new@acme.example",
        before: { email: null, role: null },
        after: { email: "new@acme.example", role: "member" },
      }),
    ).toEqual([["new@acme.example", "No invitation", "Invite as member"]]);
    expect(
      rows({
        operation: "billing.update_auto_reload",
        before: { packUsd: 10, monthlyCapMicroUsd: 24_000_000 },
        after: { packUsd: 10, monthlyCapMicroUsd: 48_000_000 },
      }),
    ).toEqual([["Monthly purchase cap", "$24 / month", "$48 / month"]]);
    expect(
      rows({
        operation: "sharing.update_login_domains",
        before: { allowedDomains: ["acme.example"], autoJoin: false },
        after: {
          allowedDomains: ["acme.example", "research.acme.example"],
          autoJoin: false,
        },
      }),
    ).toEqual([
      [
        "Allowed domains",
        "acme.example",
        "acme.example\nresearch.acme.example",
      ],
    ]);
    // Nothing left to change still shows the values asked for.
    expect(
      rows({ before: { publicLinks: true }, after: { publicLinks: true } }),
    ).toEqual([["Public links", "On", "On"]]);
  });
});

it("returns only a same-origin login when a fresh one is needed", async () => {
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get: vi.fn() },
  });
  let reauthUrl = "/auth/login/google?reauth=1&next=%2Finbox";
  server.use(
    http.post(`*${R.systemAskChallenge("config_req_02")}`, () =>
      HttpResponse.json(
        {
          error: {
            code: "reauth_required",
            message: "Confirm it's you: log in again",
            details: { reauthUrl },
          },
        },
        { status: 401 },
      ),
    ),
  );
  const prompt = () =>
    obtainSystemAskPasskeyAssertion("config_req_02", "approve");
  expect(await prompt()).toMatchObject({
    ok: false,
    reauthUrl: expect.stringContaining("/auth/login/google"),
  });
  reauthUrl = "https://evil.example/login";
  expect(await prompt()).not.toHaveProperty("reauthUrl");
  expect(navigator.credentials.get).not.toHaveBeenCalled();
});

it("logs in again when the login ran out during the passkey prompt", async () => {
  const assign = vi.fn();
  vi.stubGlobal("location", {
    href: window.location.href,
    origin: window.location.origin,
    assign,
  });
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: {
      get: async () => ({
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
      }),
    },
  });
  let reauthUrl = "https://evil.example/login";
  server.use(
    http.post(`*${R.systemAskChallenge("config_req_02")}`, () =>
      HttpResponse.json({
        options: {
          challenge: "AQID",
          rpId: "example.com",
          timeout: 60_000,
          userVerification: "required",
          allowCredentials: [{ type: "public-key", id: "AQID" }],
        },
        expiresAt: "2099-12-20T22:05:00.000Z",
      }),
    ),
    http.post(`*${R.systemAskAnswer("config_req_02")}`, () =>
      HttpResponse.json(
        {
          error: {
            code: "reauth_required",
            message: "Confirm it's you: log in again",
            details: { reauthUrl },
          },
        },
        { status: 401 },
      ),
    ),
  );
  const approve = () => {
    const view = render(
      <InstanceConfigAskCard
        systemAsk={ask(diffOf({}), "Change sign-in domains?")}
      />,
      { wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Approve with passkey" }),
    );
    return view;
  };
  try {
    // Another site's address is never followed: the card says what happened.
    const first = approve();
    await screen.findByText(/log in again/);
    expect(assign).not.toHaveBeenCalled();
    first.unmount();
    reauthUrl = "/auth/login/google?reauth=1&next=%2Finbox";
    approve();
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        expect.stringContaining("/auth/login/google"),
      ),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("collects an API key for the one header the link names", async () => {
  const token = "tok_handoff_1234567890abcdefghij";
  let body: unknown;
  server.use(
    http.get(`*${R.aiConnectors}`, () =>
      HttpResponse.json({ connectors: [], catalog: [] }),
    ),
    http.get(`*${R.aiConnectorHandoff(token)}`, () =>
      HttpResponse.json({
        name: "Research tools",
        serverUrl: "https://tools.acme.example/mcp",
        authType: "header",
        headerName: "X-API-Key",
        writePolicy: "read_only",
        attachToAssistants: ["hosted:assistant"],
        expiresAt: new Date(Date.now() + 8 * 60_000).toISOString(),
      }),
    ),
    http.post(
      `*${R.aiConnectorHandoffComplete(token)}`,
      async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(
          { error: { code: "ai_unavailable", message: "Unavailable" } },
          { status: 503 },
        );
      },
    ),
  );
  mountHosted(`/settings/connectors?handoff=${token}`, true, (m) => ({
    ...m,
    flags: {
      ...m.flags,
      "agents.hosted_ai": true,
      "ai.connectors": true,
      [MCP_INSTANCE_CONFIG_FLAG]: true,
    },
  }));
  const field = await screen.findByLabelText("API key · X-API-Key");
  expect(field).toHaveAttribute("type", "password");
  // An accent cannot go in a header. A prefix and space can.
  fireEvent.change(field, { target: { value: "clé" } });
  fireEvent.click(screen.getByRole("button", { name: "Review connection" }));
  expect(
    await screen.findByText("Enter a valid credential to continue."),
  ).toBeInTheDocument();
  fireEvent.change(field, { target: { value: " Token sample-key " } });
  fireEvent.click(screen.getByRole("button", { name: "Review connection" }));
  expect(
    await screen.findByText("API key · X-API-Key · Read only"),
  ).toBeInTheDocument();
  expect(body).toBeUndefined();
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() =>
    expect(body).toEqual({
      customHeaders: { "X-API-Key": "Token sample-key" },
      writePolicy: "read_only",
      attachToAssistants: ["hosted:assistant"],
    }),
  );
});

it("still refuses a space inside a bearer token", async () => {
  const token = "tok_handoff_1234567890abcdefghik";
  server.use(
    http.get(`*${R.aiConnectors}`, () =>
      HttpResponse.json({ connectors: [], catalog: [] }),
    ),
    http.get(`*${R.aiConnectorHandoff(token)}`, () =>
      HttpResponse.json({
        name: "Research tools",
        serverUrl: "https://tools.acme.example/mcp",
        authType: "bearer",
        writePolicy: "read_only",
        attachToAssistants: [],
        expiresAt: new Date(Date.now() + 8 * 60_000).toISOString(),
      }),
    ),
  );
  mountHosted(`/settings/connectors?handoff=${token}`, true, (m) => ({
    ...m,
    flags: {
      ...m.flags,
      "agents.hosted_ai": true,
      "ai.connectors": true,
      [MCP_INSTANCE_CONFIG_FLAG]: true,
    },
  }));
  const field = await screen.findByLabelText("Bearer token");
  fireEvent.change(field, { target: { value: "sample token" } });
  fireEvent.click(screen.getByRole("button", { name: "Review connection" }));
  expect(
    await screen.findByText("Enter a valid credential to continue."),
  ).toBeInTheDocument();
});

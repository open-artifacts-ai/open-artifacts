import { type ConnectorSummary, R } from "@oa/shared";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { type HttpHandler, HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import { ApiClientError } from "../src/api/client";
import {
  callbackErrorTitle,
  startErrorTitle,
} from "../src/connectors/oauthErrors";
import { calls, installHarness, mountHosted } from "./harness";

installHarness();

// #5839: a connector that can't be connected says why. Nothing here changes
// how the page looks. It only words real errors and respects availability.

const github: ConnectorSummary = {
  id: "gh",
  slug: "github",
  presetId: "github",
  mark: "GH",
  name: "GitHub",
  scope: "personal",
  authType: "oauth",
  serverUrl: "https://api.githubcopilot.com/mcp/",
  accountLabel: null,
  status: "needs_reconnect",
  statusMessage: "Reconnect this account.",
  writePolicy: "ask_to_write",
  attachedAssistants: [],
  readToolCount: 0,
  writeToolCount: 0,
  tools: [],
  lastCheckedAt: null,
  createdAt: "",
  updatedAt: "",
};
const reason =
  "GitHub sign-in isn't set up for this workspace yet. Try again later.";
const preset = (presetId: string, name: string, over = {}) => ({
  presetId,
  name,
  mark: name.slice(0, 2).toUpperCase(),
  description: `${name} things`,
  serverUrl: `https://${presetId}.example.com`,
  authType: "oauth" as const,
  defaultWritePolicy: "ask_to_write" as const,
  featuredOnEmpty: true,
  ...over,
});
const catalog = [
  preset("linear", "Linear", { available: true }),
  preset("github", "GitHub", { available: false, unavailableReason: reason }),
];

function settings(
  query: string,
  connectors: ConnectorSummary[],
  handlers: HttpHandler[] = [],
) {
  return mountHosted(
    `/settings/connectors${query}`,
    true,
    (m) => ({
      ...m,
      user: { ...m.user, role: "member" },
      flags: { ...m.flags, "agents.hosted_ai": true, "ai.connectors": true },
    }),
    [
      ...handlers,
      http.get(`*${R.aiConnectors}`, () =>
        HttpResponse.json({ connectors, catalog }),
      ),
    ],
  );
}

it("does not offer a preset the workspace cannot connect, and says why", async () => {
  const requests = calls("POST");
  settings("", []);
  await screen.findByText(reason);
  const button = screen.getByText("Connect GitHub") as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(requests.some((r) => r.path === R.aiConnectorsOAuthStart)).toBe(false);
  expect(
    (screen.getByText("Connect Linear") as HTMLButtonElement).disabled,
  ).toBe(false);
});

it("does the same inside the Add connector directory", async () => {
  settings("", [{ ...github, status: "connected" }]);
  fireEvent.click(await screen.findByText("Add connector"));
  const button = (await screen.findByLabelText(
    "Connect GitHub",
  )) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  const reasons = screen.getAllByText(reason);
  expect(reasons.length).toBeGreaterThan(0);
  expect(reasons.every((el) => el.classList.contains("conn-sub-wrap"))).toBe(
    true,
  );
  expect(
    screen.getByText("Linear things").classList.contains("conn-sub-wrap"),
  ).toBe(false);
  expect(
    (screen.getByLabelText("Connect Linear") as HTMLButtonElement).disabled,
  ).toBe(false);
});

it("shows the server's own words when authorization cannot start and refetches the list", async () => {
  let lists = 0;
  settings(
    "",
    [github],
    [
      http.post(`*${R.aiConnectorsOAuthStart}`, () =>
        HttpResponse.json(
          { error: { code: "connector_oauth_unavailable", message: reason } },
          { status: 502 },
        ),
      ),
      http.get(`*${R.aiConnectors}`, () => {
        lists++;
        return HttpResponse.json({ connectors: [github], catalog });
      }),
    ],
  );
  fireEvent.click(await screen.findByText("Reconnect"));
  await screen.findByText(reason, {
    selector: "[role=status],[role=alert],li,div",
  });
  await waitFor(() => expect(lists).toBeGreaterThan(1));
  expect(
    screen.queryByText("Couldn't start authorization. Try again."),
  ).toBeNull();
});

it("never lets an unworded failure leak a server message", () => {
  const err = (
    code: ConstructorParameters<typeof ApiClientError>[0],
    message: string,
  ) => new ApiClientError(code, message, 500);
  expect(
    startErrorTitle(
      err("connector_unreachable", "Could not reach Linear. Try again."),
    ),
  ).toBe("Could not reach Linear. Try again.");
  expect(
    startErrorTitle(err("connector_exists", "This connector already exists.")),
  ).toBe("This connector already exists.");
  expect(startErrorTitle(err("internal", "stack trace at /src/x.ts"))).toBe(
    "Couldn't start authorization. Try again.",
  );
  expect(
    startErrorTitle(
      err("connector_oauth_unavailable", "Unable to start authorization."),
    ),
  ).toBe("Couldn't start authorization. Try again.");
  expect(startErrorTitle(new TypeError("Failed to fetch"))).toBe(
    "Couldn't start authorization. Try again.",
  );
});

it.each([
  ["access_denied", "Authorization was cancelled. Try connecting again."],
  ["expired", "Authorization took too long. Try connecting again."],
  [
    "not_configured",
    "This connector isn't set up for your workspace yet. Try again later.",
  ],
  [
    "issuer_mismatch",
    "The provider sent an unexpected response. Try connecting again.",
  ],
  ["invalid_grant", "The provider rejected the sign-in. Try connecting again."],
  [
    "discovery_failed",
    "Connected, but its tools couldn't be loaded. Refresh the connector.",
  ],
  ["invalid_state", "Authorization failed. Try connecting again."],
  ["something_new", "Authorization failed. Try connecting again."],
  ["constructor", "Authorization failed. Try connecting again."],
])("words the callback reason %s", async (code, message) => {
  expect(callbackErrorTitle(code)).toBe(message);
  expect(message).not.toMatch(/—|Cloudflare|broker/i);
  settings(`?oauth_error=${code}`, []);
  await screen.findByText(message);
});

it("falls back to the general sentence with no reason", () => {
  expect(callbackErrorTitle(null)).toBe(
    "Authorization failed. Try connecting again.",
  );
});

// #6217: Inline connector Connect / Reconnect recovery prompt inside LibraryThreadAssistant
// and stateless LibraryAssistant, matching page-thread ConnectorRecovery.
import {
  AI_CONNECTORS_FLAG,
  type ConnectorPrompt,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

afterEach(() => {
  vi.restoreAllMocks();
});

const makeMe = (
  hosted: boolean,
  opts: { libraryThread?: boolean; connectors?: boolean } = {},
) => ({
  ...fixtures.me,
  canConnect: true,
  user: {
    ...fixtures.me.user,
    role: "owner" as const,
  },
  instance: {
    ...fixtures.me.instance,
    hosted,
    ...(hosted
      ? { billing: { tier: "team" as const, status: "active" as const } }
      : {}),
  },
  flags: {
    ...fixtures.me.flags,
    [HOSTED_AI_FLAG]: true,
    [LIBRARY_THREAD_FLAG]: opts.libraryThread ?? true,
    [AI_CONNECTORS_FLAG]: opts.connectors ?? true,
  },
});

const libraryDest: LibraryDestination = {
  label: "Library",
  readOnly: false,
};

function threadWithPrompt(
  connectorPrompt: ConnectorPrompt,
  extra: Partial<LibraryThread["entries"][number]> = {},
): LibraryThread {
  const now = new Date().toISOString();
  return {
    status: "answered",
    entries: [
      {
        id: "entryUser0001",
        seq: 1,
        role: "user",
        body: "Check my Gmail for the Q1 invoice.",
        status: "answered",
        createdAt: now,
      },
      {
        id: "entryAsst0002",
        seq: 2,
        role: "assistant",
        replyTo: 1,
        body: "Your Gmail connection expired. Reconnect it below and try again.",
        createdAt: now,
        connectorPrompt,
        ...extra,
      },
    ],
    hasEarlier: false,
    summarized: false,
    draft: null,
    steps: [],
    pending: [],
    unread: false,
    empty: false,
  };
}

function renderLibrary(
  hosted: boolean,
  opts: { libraryThread?: boolean; connectors?: boolean } = {},
) {
  lastClient.setQueryData(qk.me, makeMe(hosted, opts));
  return render(
    <LibraryAssistant
      destination={libraryDest}
      docs
      slides
      open
      onOpenChange={vi.fn()}
      hidden={false}
      onCreated={vi.fn()}
    />,
    { wrapper },
  );
}

describe("Library Assistant inline connector reconnect prompt (#6217)", () => {
  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "renders Reconnect button in LibraryThreadAssistant for expired OAuth connector and starts OAuth on click (%s)",
    async (_mode, hosted) => {
      const oauthPosts: unknown[] = [];
      server.use(
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json(
            threadWithPrompt({
              kind: "expired",
              connectorName: "Gmail",
              connectorId: "conn-gmail-1",
              presetId: "gmail",
            }),
          ),
        ),
        http.post(`*${R.aiConnectorsOAuthStart}`, async ({ request }) => {
          oauthPosts.push(await request.json());
          return HttpResponse.error();
        }),
      );

      renderLibrary(hosted);

      const reconnectBtn = await screen.findByRole("button", {
        name: "Reconnect Gmail",
      });
      expect(reconnectBtn).toHaveClass(
        "btn",
        "primary",
        "sm",
        "conn-recovery-btn",
      );
      expect(reconnectBtn).toHaveAttribute("title", "Reconnect Gmail");
      expect(screen.queryByText("Open Connectors")).toBeNull();

      fireEvent.click(reconnectBtn);
      await waitFor(() => expect(oauthPosts).toHaveLength(1));
      expect(oauthPosts[0]).toEqual({
        connectorId: "conn-gmail-1",
        returnTo: `${window.location.pathname}${window.location.search}` || "/",
      });
    },
  );

  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "renders Connect button and Open Connectors link for unconnected preset in LibraryThreadAssistant (%s)",
    async (_mode, hosted) => {
      const oauthPosts: unknown[] = [];
      server.use(
        http.get(`*${R.assistantThread}`, () =>
          HttpResponse.json(
            threadWithPrompt(
              {
                kind: "unconnected",
                connectorName: "Sentry",
                presetId: "sentry",
              },
              // Also verify Searched-with-no-sources does not swallow connectorPrompt via foundNothing.
              { steps: ["Searched library"] },
            ),
          ),
        ),
        http.post(`*${R.aiConnectorsOAuthStart}`, async ({ request }) => {
          oauthPosts.push(await request.json());
          return HttpResponse.error();
        }),
      );

      renderLibrary(hosted);

      const connectBtn = await screen.findByRole("button", {
        name: "Connect Sentry",
      });
      expect(connectBtn).toHaveClass("btn", "primary", "sm");
      const openLink = screen.getByRole("link", { name: "Open Connectors" });
      expect(openLink).toHaveAttribute("href", "/settings/connectors");

      fireEvent.click(connectBtn);
      await waitFor(() => expect(oauthPosts).toHaveLength(1));
      expect(oauthPosts[0]).toEqual({
        presetId: "sentry",
        returnTo: `${window.location.pathname}${window.location.search}` || "/",
      });
    },
  );

  it("hides ConnectorRecovery when ai.connectors flag is OFF (fails closed)", async () => {
    server.use(
      http.get(`*${R.assistantThread}`, () =>
        HttpResponse.json(
          threadWithPrompt({
            kind: "expired",
            connectorName: "Gmail",
            connectorId: "conn-gmail-1",
            presetId: "gmail",
          }),
        ),
      ),
    );

    renderLibrary(true, { connectors: false });
    await screen.findByText(/Your Gmail connection expired/);
    expect(
      screen.queryByRole("button", { name: "Reconnect Gmail" }),
    ).toBeNull();
    expect(screen.queryByText("Open Connectors")).toBeNull();
  });

  it("renders inline Reconnect button on stateless LibraryAssistant (/api/v1/ai/library) turns", async () => {
    const oauthPosts: unknown[] = [];
    server.use(
      http.post(`*${R.aiLibrary}`, () =>
        HttpResponse.json({
          reply: "Gmail needs reconnection. Click Reconnect Gmail below.",
          sources: [],
          connectorPrompt: {
            kind: "expired",
            connectorName: "Gmail",
            connectorId: "conn-gmail-9",
            presetId: "gmail",
          },
        }),
      ),
      http.post(`*${R.aiConnectorsOAuthStart}`, async ({ request }) => {
        oauthPosts.push(await request.json());
        return HttpResponse.error();
      }),
    );

    renderLibrary(true, { libraryThread: false });
    const textarea = await screen.findByRole("textbox", { name: "Prompt" });
    fireEvent.change(textarea, { target: { value: "Check my Gmail" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const reconnectBtn = await screen.findByRole("button", {
      name: "Reconnect Gmail",
    });
    fireEvent.click(reconnectBtn);
    await waitFor(() => expect(oauthPosts).toHaveLength(1));
    expect(oauthPosts[0]).toEqual({
      connectorId: "conn-gmail-9",
      returnTo: `${window.location.pathname}${window.location.search}` || "/",
    });
  });
});

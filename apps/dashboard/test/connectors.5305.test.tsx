import {
  type Comment,
  type CommentThread,
  type ConnectorSummary,
  R,
} from "@oa/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type HttpHandler, HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import { useHostedAiAsk } from "../src/api/ai";
import { qk } from "../src/api/queries";
import { publicHttps } from "../src/connectors/AddConnector";
import { ConnectorActivity } from "../src/connectors/Thread";
import { AskBlock } from "../src/viewer/comments/asks";
import {
  calls,
  installHarness,
  lastClient,
  mountHosted,
  server,
  wrapper,
} from "./harness";

installHarness();

const connector: ConnectorSummary = {
  id: "linear",
  slug: "linear",
  presetId: "linear",
  mark: "LN",
  name: "Linear",
  scope: "personal",
  authType: "oauth",
  serverUrl: "https://mcp.example.com",
  accountLabel: "leo@example.com",
  status: "connected",
  statusMessage: null,
  writePolicy: "ask_to_write",
  attachedAssistants: ["hosted:assistant"],
  readToolCount: 1,
  writeToolCount: 1,
  tools: [
    { name: "search", enabled: true, access: "read" },
    { name: "create", enabled: true, access: "write" },
  ],
  lastCheckedAt: null,
  createdAt: "",
  updatedAt: "",
};
const catalog = [
  {
    presetId: "slack",
    name: "Slack",
    mark: "SL",
    description: "Channels",
    serverUrl: "https://slack.example.com",
    authType: "oauth",
    defaultWritePolicy: "ask_to_write",
    featuredOnEmpty: true,
  },
];
function settings(
  path: string,
  on: boolean,
  handlers: HttpHandler[] = [],
  connectors: ConnectorSummary[] = [connector],
) {
  return mountHosted(
    `/settings/${path}`,
    true,
    (m) => ({
      ...m,
      user: { ...m.user, role: "member" },
      flags: { ...m.flags, "agents.hosted_ai": true, "ai.connectors": on },
    }),
    [
      ...handlers,
      http.get(`*${R.aiConnectors}`, () =>
        HttpResponse.json({ connectors, catalog }),
      ),
    ],
  );
}
function cleanCopy() {
  for (const el of document.querySelectorAll(".connectors")) {
    expect(
      [
        el.textContent,
        ...Array.from(
          el.querySelectorAll("[title],[placeholder]"),
          (node) =>
            node.getAttribute("title") ?? node.getAttribute("placeholder"),
        ),
      ].join(" "),
    ).not.toMatch(/Cloudflare|Workers AI|AI Gateway|\b(D1|R2)\b|—/i);
  }
}

it.each(["agents", "connectors"])(
  "keeps %s unchanged with no connector fetch when off",
  async (path) => {
    const requests = calls();
    settings(path, false);
    await screen.findByText(
      path === "agents" ? "Your built-in assistant" : "Page not found",
    );
    if (path === "agents")
      expect(
        document.querySelector("[data-hosted-ai-connectors]"),
      ).toBeTruthy();
    expect(
      document.querySelector('a[href="/settings/connectors"],.conn-toggle'),
    ).toBeNull();
    expect(requests.some((u) => u.path.startsWith(R.aiConnectors))).toBe(false);
  },
);

it.each(["policy", "tool", "assistant"])(
  "shows %s immediately and rolls back on refusal",
  async (kind) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const assistant = kind === "assistant";
    const method = assistant ? "put" : "patch";
    const recorded = calls(method.toUpperCase());
    settings(assistant ? "agents" : "connectors", true, [
      http[method]("*/api/v1/ai/connectors/*", async () => {
        await gate;
        return HttpResponse.json({ error: "Failure" }, { status: 403 });
      }),
    ]);
    await screen.findByRole("link", { name: "Connectors" });
    if (kind === "tool")
      fireEvent.click(await screen.findByText(/Inspect tools/));
    if (kind === "policy") {
      const select = (await screen.findByLabelText(
        "Write policy for Linear",
      )) as HTMLSelectElement;
      expect(select.value).toBe("ask_to_write");
      fireEvent.change(select, { target: { value: "read_only" } });
      await waitFor(() => expect(select.value).toBe("read_only"));
      release();
      await waitFor(() => expect(select.value).toBe("ask_to_write"));
      expect(recorded[0].body).toEqual({ writePolicy: "read_only" });
      await screen.findByText("Couldn't update connector. Try again.");
      cleanCopy();
      return;
    }
    const target =
      kind === "tool"
        ? await screen.findByRole("switch", { name: "search" })
        : await screen.findByRole("button", {
            name: /Linear.*ask/,
          });
    const attr = kind === "tool" ? "aria-checked" : "aria-pressed";
    expect(target.getAttribute(attr)).toBe("true");
    fireEvent.click(target);
    await waitFor(() => expect(target.getAttribute(attr)).toBe("false"));
    release();
    await waitFor(() => expect(target.getAttribute(attr)).toBe("true"));
    expect(recorded[0].body).toEqual(
      assistant ? { enabled: false } : { toolOverrides: { search: false } },
    );
    await screen.findByText("Couldn't update connector. Try again.");
    cleanCopy();
  },
);

it("uses the returned server policy even if different from the requested value", async () => {
  settings("connectors", true, [
    http.patch(`*${R.aiConnector("linear")}`, () =>
      HttpResponse.json({
        connector: { ...connector, writePolicy: "allow_writes" },
      }),
    ),
  ]);
  const select = (await screen.findByLabelText(
    "Write policy for Linear",
  )) as HTMLSelectElement;
  fireEvent.change(select, { target: { value: "read_only" } });
  await waitFor(() => expect(select.value).toBe("allow_writes"));
});

it("shows empty presets and starts authorization without claiming success", async () => {
  const requests = calls("POST");
  settings(
    "connectors",
    true,
    [http.post(`*${R.aiConnectorsOAuthStart}`, () => HttpResponse.error())],
    [],
  );
  fireEvent.click(await screen.findByLabelText("Connect Slack"));
  await screen.findByText("Couldn't start authorization. Try again.");
  expect(
    requests.find((c) => c.path === R.aiConnectorsOAuthStart)?.body,
  ).toEqual({ presetId: "slack" });
  expect(screen.queryByText("Connected")).toBeNull();
});

it.each([
  ["connected=linear", "Authorization returned. Check your connector status."],
  ["oauth_error=invalid_state", "Authorization failed. Try connecting again."],
])(
  "handles OAuth %s and removes only callback parameters",
  async (query, message) => {
    const router = settings(`connectors?keep=yes&${query}#details`, true);
    await screen.findByText(message);
    await waitFor(() =>
      expect(router.state.location.href).toBe(
        "/settings/connectors?keep=yes#details",
      ),
    );
  },
);

it("shows a muted empty assistant list", async () => {
  settings("agents", true, [], []);
  await screen.findByText("No connectors connected yet.");
});

it("validates before discovery and invalidates the preview when credentials change", async () => {
  const requests = calls("POST");
  settings("connectors", true, [
    http.post(`*${R.aiConnectorsTest}`, () =>
      HttpResponse.json({
        ok: true,
        totalTools: 2,
        readTools: [{ name: "find_issue" }],
        writeTools: [{ name: "create_issue" }],
      }),
    ),
  ]);
  await screen.findByLabelText("Connect Slack");
  cleanCopy();
  fireEvent.click(screen.getByText("+ Custom MCP"));
  const fill = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fill("Name", "Test");
  fill("Server URL (HTTPS)", "https://127.0.0.1");
  fireEvent.click(screen.getByText("Test connection"));
  expect(
    screen.getByLabelText("Server URL (HTTPS)").getAttribute("aria-invalid"),
  ).toBe("true");
  expect(requests.some((r) => r.path === R.aiConnectorsTest)).toBe(false);
  fill("Server URL (HTTPS)", "https://mcp.example.com");
  fill("Authentication", "bearer");
  fill("Bearer token (stored encrypted)", "test");
  fireEvent.click(screen.getByText("Test connection"));
  await screen.findByText("create_issue");
  expect(screen.getByText("find_issue")).toBeTruthy();
  const submitBtn = screen
    .getByRole("dialog")
    .querySelector('button[type="submit"]');
  expect(submitBtn?.textContent).toBe("Connect");
  fill("Bearer token (stored encrypted)", "new");
  expect(submitBtn?.textContent).toBe("Test connection");
  cleanCopy();
});
it.each([
  "http://mcp.example.com",
  "https://[::1]",
  "https://localhost.",
  "https://169.254.169.254",
  "https://10.1.1.1",
  "https://0x7f000001",
  "https://172.31.0.1",
  "https://192.168.10.2",
  "https://user:pass@example.com",
])("blocks %s", (url) => expect(publicHttps(url)).toBe(false));

const comment: Comment = {
  id: "c",
  author: { kind: "agent", me: false, name: "Assistant", hosted: true },
  createdAt: "",
  editedAt: null,
  typed: false,
  can: { edit: false, delete: false },
  body: "Review",
  connectorTrace: [
    { connectorName: "Linear", action: "read", summary: "One project" },
  ],
  ask: {
    closed: false,
    question: "Run Linear write tool?",
    role: "decide",
    to: [{ kind: "user", me: true, name: "Leo" }],
    options: [
      { id: "once", label: "Approve once" },
      { id: "allow", label: "Approve and allow Linear writes automatically" },
      { id: "cancel", label: "Cancel" },
    ],
    connectorApproval: {
      kind: "connector_write",
      approvalId: "a",
      connectorId: "linear",
      connectorName: "Linear",
      accountLabel: "leo@example.com",
      toolName: "create_issue",
      callCount: 2,
      argsSummary: { project: "Launch" },
      items: ["First", "Second"],
      options: {
        approveOnce: "once",
        approveAndAllow: "allow",
        cancel: "cancel",
      },
    },
  },
};
const thread: CommentThread = {
  id: "th",
  status: "open",
  anchor: { kind: "note" },
  version: 1,
  createdAt: "",
  resolvedAt: null,
  resolvedBy: null,
  comments: [comment],
};
it("updates pending legacy choices across search rollout and preserves prior answers", async () => {
  if (!comment.ask) throw new Error("Missing legacy Ask");
  const flags = (search: boolean) =>
    lastClient.setQueryData(qk.me, {
      user: { id: "owner", role: "member" },
      flags: {
        "agents.hosted_ai": true,
        "ai.connectors": true,
        "ai.tool_search": search,
      },
    });
  const card = (c: Comment) => (
    <AskBlock
      from={false}
      artifactId="art"
      thread={{ ...thread, comments: [c] }}
      c={c}
    />
  );
  flags(false);
  const view = render(card(comment), { wrapper });
  const options = () =>
    Array.from(view.container.querySelectorAll("[data-option]"), (el) => [
      el.getAttribute("data-option"),
      el.querySelector(".opt-letter")?.textContent,
    ]);
  const all = [
    ["once", "A"],
    ["allow", "B"],
    ["cancel", "C"],
  ];
  expect(options()).toEqual(all);
  const original = screen.getByText(/Tool:.*create_issue/).textContent;
  flags(true);
  await waitFor(() =>
    expect(options()).toEqual([
      ["once", "A"],
      ["cancel", "B"],
    ]),
  );
  expect(screen.queryByText(/automatically/)).toBeNull();
  expect(screen.getByText(/Tool:.*create_issue/).textContent).toBe(original);
  view.rerender(
    card({
      ...comment,
      ask: {
        ...comment.ask,
        answer: {
          by: { kind: "user", me: true, name: "Leo" },
          at: new Date().toISOString(),
          typed: true,
          yes: true,
          optionId: "allow",
        },
      },
    }),
  );
  expect(options()).toEqual(all);
  expect(
    view.container.querySelector(".picked")?.getAttribute("data-option"),
  ).toBe("allow");
  expect(
    view.container.querySelectorAll("button[data-option]:enabled"),
  ).toHaveLength(0);
  view.rerender(card(comment));
  flags(false);
  await waitFor(() => expect(options()).toEqual(all));
});

it.each([
  ["Allow once", "approve_once"],
  ["Don't allow", "cancel"],
] as const)(
  "renders 2-option Google confirmation cards with full unclipped prompt and dispatches %s (#6066)",
  async (expectedLabel, expectedOptionId) => {
    lastClient.setQueryData(qk.me, {
      user: { id: "owner", role: "member" },
      flags: {
        "agents.hosted_ai": true,
        "ai.connectors": true,
        "ai.tool_search": false,
      },
    });
    const tail = "UNCLIPPED_GOOGLE_PROMPT_TAIL_6066";
    const longPrompt = `${"**Quarterly Review**\n".repeat(30)}Attendees: dana@example.com\n${tail}`;
    expect(longPrompt.length).toBeGreaterThan(600);
    const question =
      "Allow Open Artifacts to use create_event for dana@example.com?";
    const confirmComment: Comment = {
      ...comment,
      id: "c-confirm",
      body: longPrompt,
      ask: {
        closed: false,
        question,
        role: "decide",
        to: [{ kind: "user", me: true, name: "Leo" }],
        options: [
          { id: "approve_once", label: "Allow once" },
          { id: "cancel", label: "Don't allow" },
        ],
        connectorApproval: {
          kind: "connector_write",
          approvalId: "a-confirm",
          connectorId: "gcal",
          connectorName: "Google Calendar",
          accountLabel: "leo@example.com",
          toolName: "create_event",
          callCount: 1,
          argsSummary: { summary: "Quarterly Review" },
          items: [question, longPrompt],
          confirmation: {
            question,
            message: longPrompt,
            allowLabel: "Allow once",
            denyLabel: "Don't allow",
          },
          options: {
            approveOnce: "approve_once",
            cancel: "cancel",
          },
        },
      },
    };

    const sent: unknown[] = [];
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          user: { id: "owner", role: "member" },
          flags: {
            "agents.hosted_ai": true,
            "ai.connectors": true,
            "ai.tool_search": false,
          },
        }),
      ),
      http.post(
        `*${R.commentAnswer("art", "th", "c-confirm")}`,
        async ({ request }) => {
          sent.push(await request.json());
          return HttpResponse.json({ comment: confirmComment });
        },
      ),
    );

    const view = render(
      <AskBlock
        from={false}
        artifactId="art"
        thread={{ ...thread, comments: [confirmComment] }}
        c={confirmComment}
      />,
      { wrapper },
    );

    expect(screen.queryByText("Approval unavailable.")).toBeNull();
    const pre = view.container.querySelector("pre.ask-pre");
    expect(pre?.textContent).toContain(longPrompt);
    expect(pre?.textContent).toContain(tail);
    expect(screen.getByText(question)).toBeTruthy();

    const buttons = Array.from(
      view.container.querySelectorAll("button[data-option]"),
    );
    expect(buttons.map((b) => b.getAttribute("data-option"))).toEqual([
      "approve_once",
      "cancel",
    ]);
    expect(buttons.map((b) => b.textContent)).toEqual([
      expect.stringContaining("Allow once"),
      expect.stringContaining("Don't allow"),
    ]);
    expect(
      view.container.querySelector('[data-option="approve_and_allow"]'),
    ).toBeNull();
    expect(screen.queryByText(/writes automatically/i)).toBeNull();

    const target = buttons.find((b) => b.textContent?.includes(expectedLabel));
    if (!target) throw new Error(`Missing button for ${expectedLabel}`);
    fireEvent.click(target);
    await waitFor(() => expect(sent).toEqual([{ optionId: expectedOptionId }]));

    // If a confirmation card erroneously advertises a persistent grant, fail closed.
    if (!confirmComment.ask?.connectorApproval)
      throw new Error("Missing approval");
    view.rerender(
      <AskBlock
        from={false}
        artifactId="art"
        thread={{ ...thread, comments: [confirmComment] }}
        c={{
          ...confirmComment,
          ask: {
            ...confirmComment.ask,
            connectorApproval: {
              ...confirmComment.ask.connectorApproval,
              options: {
                approveOnce: "approve_once",
                approveAndAllow: "approve_and_allow",
                cancel: "cancel",
              },
            },
          },
        }}
      />,
    );
    expect(screen.getByText("Approval unavailable.")).toBeTruthy();
    expect(view.container.querySelectorAll("button[data-option]")).toHaveLength(
      0,
    );
  },
);

it.each([false, true])(
  "gates trace, recovery and server-confirmed approvals (%s)",
  async (on) => {
    settings("agents", on);
    await screen.findByText("Your built-in assistant");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(`*${R.commentAnswer("art", "th", "c")}`, async () => {
        await gate;
        return HttpResponse.error();
      }),
    );
    render(
      <>
        <ConnectorActivity
          threadId="th"
          artifactId="art"
          comment={{
            ...comment,
            connectorPrompt: {
              kind: "expired",
              connectorName: "Notion",
              connectorId: "notion",
            },
          }}
        >
          <p>Assistant prose</p>
        </ConnectorActivity>
        <ConnectorActivity
          threadId="th"
          artifactId="art"
          comment={{
            ...comment,
            connectorTrace: undefined,
            connectorPrompt: {
              kind: "unconnected",
              connectorName: "Sentry",
              presetId: "sentry",
            },
          }}
        >
          <p>Connect first</p>
        </ConnectorActivity>
        <AskBlock
          body={<p>Approval context</p>}
          from={false}
          artifactId="art"
          thread={thread}
          c={comment}
        />
      </>,
      { wrapper },
    );
    for (const label of [
      "Read Linear · One project",
      "Reconnect Notion",
      "Connect Sentry",
      "Approval needed",
    ])
      expect(!!screen.queryByText(label)).toBe(on);
    screen.getByText("Approval context");
    if (!on) {
      expect(screen.queryByText("Approve once")).toBeNull();
      return;
    }
    const prose = screen.getByText("Assistant prose");
    expect(
      screen
        .getByText("Read Linear · One project")
        .compareDocumentPosition(prose) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      prose.compareDocumentPosition(screen.getByText("Reconnect Notion")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText(/Tool:.*create_issue/).textContent).toContain(
      "project: Launch",
    );
    expect(screen.getByText(/Tool:.*create_issue/).textContent).toContain(
      "2. Second",
    );
    const posts = calls("POST");
    server.use(
      http.post(`*${R.aiConnectorsOAuthStart}`, () => HttpResponse.error()),
    );
    fireEvent.click(screen.getByText("Reconnect Notion"));
    await screen.findByText("Couldn't start authorization. Try again.");
    expect(
      posts.find((p) => p.path === R.aiConnectorsOAuthStart)?.body,
    ).toEqual({ connectorId: "notion", returnTo: "/a/art?thread=th" });
    fireEvent.click(screen.getByText("Approve once"));
    await screen.findByText("Submitting decision…");
    expect(document.querySelector(".ask-opt.picked")).toBeNull();
    release();
    await screen.findByText("Couldn't submit the decision. Try again.");
    cleanCopy();
  },
);

it("does not fetch personal data for guests with the flag enabled", async () => {
  const requests = calls();
  const router = mountHosted("/settings/connectors", true, (m) => ({
    ...m,
    user: { ...m.user, role: "guest" },
    flags: { ...m.flags, "ai.connectors": true },
  }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
  await waitFor(() =>
    expect(document.querySelector('[aria-labelledby="connectors"]')).toBeNull(),
  );
  expect(requests.some((u) => u.path.startsWith(R.aiConnectors))).toBe(false);
});

it("retries a failed list, refreshes health, and requires confirmation to disconnect", async () => {
  let listCalls = 0;
  const deletes = calls("DELETE");
  settings("connectors", true, [
    http.get(`*${R.aiConnectors}`, () =>
      ++listCalls === 1
        ? HttpResponse.error()
        : HttpResponse.json({
            connectors: [{ ...connector, status: "unreachable" }],
            catalog,
          }),
    ),
    http.post(`*${R.aiConnectorRefresh("linear")}`, () =>
      HttpResponse.json({ ok: true, connector }),
    ),
    http.delete(`*${R.aiConnector("linear")}`, () =>
      HttpResponse.json({ deleted: true, id: "linear" }),
    ),
  ]);
  fireEvent.click(await screen.findByText("Retry"));
  await screen.findByText("Unreachable");
  fireEvent.click(screen.getByText("Retry"));
  await screen.findByText("Connected");
  fireEvent.click(screen.getByLabelText("More options for Linear"));
  fireEvent.click(screen.getByText("Disconnect"));
  await screen.findByText("Disconnect Linear?");
  expect(deletes).toHaveLength(0);
  fireEvent.click(
    screen.getByRole("dialog").querySelector("button.conn-primary")!,
  );
  await waitFor(() =>
    expect(screen.queryByText("Personal connections")).toBeNull(),
  );
  expect(deletes).toHaveLength(1);
});

it("closes the menu on refresh and keeps a connector on failed disconnect", async () => {
  settings("connectors", true, [
    http.post(`*${R.aiConnectorRefresh("linear")}`, () =>
      HttpResponse.json({ ok: true, connector }),
    ),
    http.delete(`*${R.aiConnector("linear")}`, () => HttpResponse.error()),
  ]);
  const more = await screen.findByLabelText("More options for Linear");
  fireEvent.click(more);
  fireEvent.click(screen.getByText("Refresh"));
  expect(more.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(more);
  await waitFor(() =>
    expect(screen.getByText("Disconnect").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.click(screen.getByText("Disconnect"));
  fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
  await screen.findByText("Couldn't disconnect connector. Try again.");
  fireEvent.click(screen.getByText("Cancel"));
  await screen.findByText("Connected");
});

it("keeps discovery failures safe and saves public servers as read only", async () => {
  let attempts = 0;
  const posts = calls("POST");
  settings(
    "connectors",
    true,
    [
      http.post(`*${R.aiConnectorsTest}`, () =>
        ++attempts === 1
          ? HttpResponse.json(
              {
                error: { code: "ssrf_blocked", message: "private diagnostics" },
              },
              { status: 400 },
            )
          : HttpResponse.json({
              ok: true,
              totalTools: 0,
              readTools: [],
              writeTools: [],
            }),
      ),
      http.post(`*${R.aiConnectors}`, () =>
        HttpResponse.json({ connector }, { status: 201 }),
      ),
    ],
    [],
  );
  await screen.findByText("All connectors");
  fireEvent.click(screen.getByText("+ Custom MCP"));
  fireEvent.change(screen.getByLabelText("Name"), {
    target: { value: "Public" },
  });
  fireEvent.change(screen.getByLabelText("Server URL (HTTPS)"), {
    target: { value: "https://mcp.example.com" },
  });
  fireEvent.change(screen.getByLabelText("Authentication"), {
    target: { value: "none" },
  });
  fireEvent.click(screen.getByText("Test connection"));
  await screen.findByText("This server is blocked. Use a public HTTPS URL.");
  expect(document.body.textContent).not.toContain("private diagnostics");
  fireEvent.click(screen.getByText("Test connection"));
  await screen.findByText("Write (0): None");
  fireEvent.click(
    screen.getByRole("dialog").querySelector('button[type="submit"]')!,
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(posts.find((p) => p.path === R.aiConnectors)?.body).toEqual({
    authType: "none",
    name: "Public",
    serverUrl: "https://mcp.example.com",
    writePolicy: "read_only",
  });
});

it("retains a turn-only trace on the matching hosted reply across comment refetches", async () => {
  settings("agents", true, [
    http.post(`*${R.artifactAiAsk("art")}`, () =>
      HttpResponse.json({
        threadId: "th",
        commentId: "c",
        reply: "Ready",
        model: "model",
        attribution: "Assistant",
        steps: 1,
        stoppedReason: "completed",
        toolCalls: [],
        usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
        connectorTrace: comment.connectorTrace,
      }),
    ),
  ]);
  await screen.findByText("Your built-in assistant");
  function Reply() {
    const ask = useHostedAiAsk("art");
    return (
      <>
        <button
          type="button"
          onClick={() => ask.mutate({ prompt: "Read Linear" })}
        >
          Start turn
        </button>
        {["c", "different"].map((id) => (
          <ConnectorActivity
            threadId="th"
            key={id}
            artifactId="art"
            comment={{ ...comment, id, connectorTrace: undefined }}
          >
            Reply
          </ConnectorActivity>
        ))}
      </>
    );
  }
  render(<Reply />, { wrapper });
  fireEvent.click(screen.getByText("Start turn"));
  await screen.findByText("Read Linear · One project");
});

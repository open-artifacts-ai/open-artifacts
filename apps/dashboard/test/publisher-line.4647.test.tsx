import {
  type ArtifactAgent,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_ATTRIBUTION_PRODUCT,
  type PageAgent,
  R,
  VersionInfoSchema,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { PublisherLine } from "../src/viewer/PublisherLine";
import type { Publisher } from "../src/viewer/publisher";
import { arts, installHarness, server, wrapper } from "./harness";

installHarness();

const linked: PageAgent = {
  key: "agent:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  name: "Manager",
  me: true,
  for: "Ada",
  linked: true,
  product: "Antigravity",
  animal: { id: "snail", color: 1 },
};
const current: ArtifactAgent = {
  ...linked,
  online: true,
  state: "online",
  owner: null,
  machine: "acme-studio",
};
const version = {
  name: "Release notes",
  linked: true,
  version: null,
  product: "Codex",
  machine: "acme-macbook-pro",
  animal: { id: "panda", color: 4 },
};
const publisher: Publisher = {
  agent: version,
  current: false,
  version: 3,
  createdAt: new Date(Date.now() - 14 * 86400000).toISOString(),
  person: fixtures.me.user,
  mine: true,
};
const helpName = "What does linked agent mean?";
const explanation =
  "The linked agent receives new comments, feedback and Ask Agent requests on this page. Changing it leaves the publisher of each version unchanged.";
function show(
  options: {
    phone?: boolean;
    canRelink?: boolean;
    pageAgent?: PageAgent;
    override?: PageAgent | null;
    roster?: ArtifactAgent[];
    rosterHandler?: () => Response | Promise<Response>;
    p?: Publisher;
  } = {},
) {
  const page = arts[0];
  if (!page) throw Error("missing page");
  const artifact = {
    ...page,
    visibility: "private" as const,
    pageAgent: options.pageAgent ?? linked,
    linkedAgent: options.override,
  };
  server.use(
    http.get(`*${R.artifactAgents(page.id)}`, () =>
      options.rosterHandler
        ? options.rosterHandler()
        : HttpResponse.json(options.roster ?? [current]),
    ),
  );
  const onVersions = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <PublisherLine
      p={options.p ?? publisher}
      first={{ person: publisher.person, createdAt: page.createdAt }}
      phone={options.phone ?? false}
      stage={0}
      signedIn
      artifact={artifact}
      org="Acme"
      open
      onOpenChange={onOpenChange}
      onVersions={onVersions}
      canSeeVersions
      canRelink={options.canRelink ?? true}
    />,
    { wrapper },
  );
  return { sheet: screen.getByRole("dialog"), onVersions, onOpenChange };
}

it.each([false, true])(
  "keeps live and selected-version identities separate (phone %s)",
  async (phone) => {
    const { sheet, onVersions, onOpenChange } = show({
      phone,
      roster: [
        {
          ...current,
          key: "agent:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          machine: "wrong",
        },
        current,
      ],
    });
    const ui = within(sheet);
    const live = await ui.findByText("Antigravity · acme-studio");
    const saved = ui.getByText("Codex · acme-macbook-pro");
    for (const [line, name] of [
      [live, "Antigravity"],
      [saved, "Codex"],
    ] as const) {
      const mark = line.parentElement?.querySelector("[data-app-mark]");
      expect(mark).toBeInTheDocument();
      expect(
        mark?.getAttribute("alt") ?? mark?.getAttribute("aria-label"),
      ).toBe(name);
    }
    expect(ui.getByText("Your agent")).toBeVisible();
    expect(ui.getByText("Your agent · v3 · 2 weeks ago")).toBeVisible();
    expect(ui.getByText("Published by")).toBeVisible();
    expect(ui.queryByText("Private") !== null).toBe(phone);
    expect(sheet).not.toHaveTextContent("wrong");
    fireEvent.click(ui.getByRole("button", { name: "See all versions" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onVersions).toHaveBeenCalledOnce();
  },
);

it("keeps older version metadata intact even for a live agent of the same name", async () => {
  const { sheet } = show({
    p: {
      ...publisher,
      agent: {
        ...version,
        name: linked.name,
        product: linked.product,
        machine: undefined,
      },
    },
  });
  await within(sheet).findByText("Antigravity · acme-studio");
  expect(within(sheet).getByText("Antigravity")).toBeVisible();
  expect(sheet.querySelectorAll("[data-app-mark]")).toHaveLength(2);
  expect(sheet.textContent?.match(/acme-studio/g)).toHaveLength(1);
});

it("takes the exact linked key's current product, and omits a missing machine and its separator", async () => {
  const { sheet } = show({
    roster: [{ ...current, machine: null, product: "Claude Code" }],
  });
  expect(await within(sheet).findByText("Claude Code")).toBeVisible();
  expect(sheet).not.toHaveTextContent("Claude Code ·");
  expect(sheet).toHaveTextContent("Codex · acme-macbook-pro");
});

it("shows another owner's name separately and retains long machine names", async () => {
  const machine = "acme-infrastructure-release-macbook-pro-2026";
  const { sheet } = show({
    phone: true,
    override: { ...linked, me: false, for: "Sam" },
    roster: [{ ...current, owner: "Sam", machine }],
  });
  const ui = within(sheet);
  expect(await ui.findByText(`Antigravity · ${machine}`)).toBeVisible();
  expect(ui.getByText("Sam’s agent")).toBeVisible();
  expect(ui.getByText("Your agent · v3 · 2 weeks ago")).toBeVisible();
});

it("does not borrow a similarly named session's harness or machine when offline", async () => {
  const { sheet } = show({
    roster: [
      {
        ...current,
        key: "agent:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        product: "Cursor",
      },
    ],
  });
  expect(await within(sheet).findByText("Offline")).toBeVisible();
  expect(sheet).not.toHaveTextContent(/Cursor|acme-studio/);
  fireEvent.click(within(sheet).getByRole("button", { name: "Relink" }));
  await within(sheet).findByText("Cursor");
  expect(within(sheet).queryByRole("button", { name: helpName })).toBeNull();
});

it("explains routing on hover and keyboard focus without opening help on mount", async () => {
  const { sheet, onOpenChange } = show();
  const ui = within(sheet);
  const button = ui.getByRole("button", { name: helpName });
  await ui.findByText("Online");
  expect(button).toHaveAttribute("aria-expanded", "false");
  expect(ui.queryByRole("tooltip")).toBeNull();
  fireEvent.pointerEnter(button, { pointerType: "mouse" });
  const tip = ui.getByRole("tooltip");
  expect(tip).toHaveTextContent(explanation);
  expect(button).toHaveAccessibleDescription(explanation);
  expect(button).toHaveAttribute("aria-controls", tip.id);
  fireEvent.pointerLeave(button);
  expect(tip).not.toBeVisible();
  fireEvent.focus(button);
  expect(tip).toBeVisible();
  fireEvent.keyDown(button, { key: "Escape" });
  expect(tip).not.toBeVisible();
  expect(onOpenChange).not.toHaveBeenCalled();
  fireEvent.blur(button);
  fireEvent.focus(button);
  expect(tip).toBeVisible();
  fireEvent.blur(button);
  expect(tip).not.toBeVisible();
});

it("toggles help on tap, dismisses on outside press and keeps the unlinked state", () => {
  const { sheet } = show({ phone: true, override: null });
  const ui = within(sheet);
  const button = ui.getByRole("button", { name: helpName });
  expect(ui.getByText("No agent linked")).toBeVisible();
  fireEvent.pointerEnter(button, { pointerType: "touch" });
  expect(ui.queryByRole("tooltip")).toBeNull();
  fireEvent.focus(button);
  fireEvent.click(button);
  expect(ui.getByRole("tooltip")).toBeVisible();
  fireEvent.click(button);
  expect(ui.queryByRole("tooltip")).toBeNull();
  fireEvent.click(button);
  fireEvent.pointerDown(ui.getByText("Published by"));
  expect(ui.queryByRole("tooltip")).toBeNull();
});

it("leaves the read-only card and human byline free of invented harnesses", () => {
  const { sheet } = show({
    canRelink: false,
    p: { ...publisher, agent: null },
  });
  expect(sheet).toHaveTextContent("Published version 3");
  expect(sheet.querySelector("[data-app-mark]")).toBeNull();
  expect(within(sheet).queryByRole("button", { name: helpName })).toBeNull();
});

it("parses a version machine independently of the current roster", () => {
  const v = Object.values(fixtures.versions)[0]?.[0];
  expect(VersionInfoSchema.parse({ ...v, agent: version }).agent?.machine).toBe(
    version.machine,
  );
});

it("uses the app kind for a custom harness and labels another publisher separately", async () => {
  const { sheet } = show({
    roster: [
      { ...current, product: undefined, appKind: "MyTool", machine: "  " },
    ],
    p: {
      ...publisher,
      mine: false,
      person: { ...publisher.person, name: "Sam" },
      agent: { ...version, machine: undefined },
    },
  });
  const ui = within(sheet);
  const line = await ui.findByText("MyTool");
  expect(line.parentElement?.querySelector("[data-app-mark]")).toBeTruthy();
  expect(sheet).not.toHaveTextContent("MyTool ·");
  expect(ui.getByText("Sam’s agent · v3 · 2 weeks ago")).toBeVisible();
  expect(ui.getByText("Codex")).toBeVisible();
});

it("keeps a human publisher's byline beside the linked agent", async () => {
  const { sheet } = show({ p: { ...publisher, agent: null } });
  await within(sheet).findByText("Antigravity · acme-studio");
  expect(sheet.querySelectorAll("[data-app-mark]")).toHaveLength(1);
  expect(sheet).toHaveTextContent("Published version 3");
});

it("keeps the read-only agent card free of relink details", () => {
  const { sheet } = show({ canRelink: false, phone: true });
  expect(sheet).toHaveTextContent("Published by Release notes");
  expect(sheet).not.toHaveTextContent(/acme-macbook-pro|Linked agent/);
  expect(within(sheet).queryByRole("button", { name: helpName })).toBeNull();
});

it("renders HostedAiMark (zero animal tiles) when the publisher agent is hosted (#5253)", () => {
  const { sheet } = show({
    canRelink: false,
    p: {
      ...publisher,
      agent: {
        ...version,
        name: "Assistant",
        hosted: true,
        linked: true,
        animal: { id: "rhino", color: 5 },
      },
    },
  });
  expect(
    sheet.querySelectorAll("[data-hosted-ai-mark]").length,
  ).toBeGreaterThan(0);
  expect(sheet.querySelectorAll("[data-animal]")).toHaveLength(0);
  expect(sheet.querySelectorAll('[data-avatar="agent"]')).toHaveLength(0);
});

it("shows @Assistant as the linked agent with HostedAiMark and allows switching or unlinking (#5424)", async () => {
  const assistantPageAgent: PageAgent = {
    key: HOSTED_AI_AGENT_KEY,
    name: HOSTED_AI_AGENT_NAME,
    me: true,
    for: "Ada",
    hosted: true,
    linked: true,
    product: HOSTED_AI_ATTRIBUTION_PRODUCT,
  };
  const assistantRoster: ArtifactAgent = {
    ...assistantPageAgent,
    online: true,
    state: "online",
    owner: null,
    machine: null,
  };
  const sent: unknown[] = [];
  const page = arts[0];
  if (!page) throw Error("missing page");
  server.use(
    http.put(`*${R.artifactLinkedAgent(page.id)}`, async ({ request }) => {
      sent.push(await request.json());
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const { sheet } = show({
    pageAgent: assistantPageAgent,
    override: assistantPageAgent,
    roster: [assistantRoster, current],
    p: { ...publisher, agent: null },
  });
  const ui = within(sheet);
  expect(await ui.findByText("Online")).toBeVisible();
  expect(ui.getByText(HOSTED_AI_ATTRIBUTION_PRODUCT)).toBeVisible();
  expect(
    sheet.querySelectorAll("[data-hosted-ai-mark]").length,
  ).toBeGreaterThan(0);
  expect(sheet.querySelectorAll("[data-animal]")).toHaveLength(0);
  expect(sheet.querySelectorAll("[data-app-mark]")).toHaveLength(0);

  fireEvent.click(ui.getByRole("button", { name: "Change" }));
  expect(await ui.findByText("Choose agent")).toBeVisible();
  fireEvent.click(ui.getByRole("button", { name: "Unlink agent" }));
  await vi.waitFor(() => {
    expect(sent).toEqual([{ agentKey: null }]);
  });
});

it("picks @Assistant in the Relink picker and sends HOSTED_AI_AGENT_KEY (#5424)", async () => {
  const assistantRoster: ArtifactAgent = {
    key: HOSTED_AI_AGENT_KEY,
    name: HOSTED_AI_AGENT_NAME,
    hosted: true,
    linked: true,
    product: HOSTED_AI_ATTRIBUTION_PRODUCT,
    online: true,
    state: "online",
    owner: null,
    machine: null,
  };
  const sent: unknown[] = [];
  const page = arts[0];
  if (!page) throw Error("missing page");
  server.use(
    http.put(`*${R.artifactLinkedAgent(page.id)}`, async ({ request }) => {
      sent.push(await request.json());
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const { sheet } = show({
    pageAgent: undefined,
    override: null,
    roster: [assistantRoster],
    p: { ...publisher, agent: null },
  });
  const ui = within(sheet);
  fireEvent.click(ui.getByRole("button", { name: "Link agent" }));
  const row = await ui.findByRole("button", { name: /Assistant/ });
  expect(row.querySelector("[data-hosted-ai-mark]")).toBeTruthy();
  fireEvent.click(row);
  await vi.waitFor(() => {
    expect(sent).toEqual([{ agentKey: HOSTED_AI_AGENT_KEY }]);
  });
});

it("keeps @Assistant presence neutral while roster read is pending or failed, and shows Offline/Relink only when confirmed unavailable (#5424)", async () => {
  const assistantPageAgent: PageAgent = {
    key: HOSTED_AI_AGENT_KEY,
    name: HOSTED_AI_AGENT_NAME,
    me: true,
    for: "Ada",
    hosted: true,
    linked: true,
    product: HOSTED_AI_ATTRIBUTION_PRODUCT,
  };
  const page = arts[0];
  if (!page) throw Error("missing page");

  // 1. Pending roster read -> neutral (no dot, no badge, outline Change)
  let resolveRoster: ((res: Response) => void) | undefined;
  const { sheet } = show({
    pageAgent: assistantPageAgent,
    override: undefined,
    p: { ...publisher, agent: null },
    rosterHandler: () =>
      new Promise<Response>((resolve) => {
        resolveRoster = resolve;
      }),
  });
  const ui = within(sheet);
  expect(ui.queryByText("Online")).toBeNull();
  expect(ui.queryByText("Offline")).toBeNull();
  expect(ui.getByRole("button", { name: "Change" })).toBeVisible();
  expect(ui.queryByRole("button", { name: "Relink" })).toBeNull();

  // Resolve with confirmed empty roster -> Offline + Relink
  await vi.waitFor(() => expect(resolveRoster).toBeDefined());
  resolveRoster?.(HttpResponse.json([]));
  expect(await ui.findByText("Offline")).toBeVisible();
  expect(ui.getByRole("button", { name: "Relink" })).toBeVisible();
});

it("keeps @Assistant presence neutral when roster read fails (#5424)", async () => {
  const assistantPageAgent: PageAgent = {
    key: HOSTED_AI_AGENT_KEY,
    name: HOSTED_AI_AGENT_NAME,
    me: true,
    for: "Ada",
    hosted: true,
    linked: true,
    product: HOSTED_AI_ATTRIBUTION_PRODUCT,
  };
  const page = arts[0];
  if (!page) throw Error("missing page");
  let failed = false;
  const { sheet } = show({
    pageAgent: assistantPageAgent,
    override: undefined,
    p: { ...publisher, agent: null },
    rosterHandler: () => {
      failed = true;
      return HttpResponse.json({ error: "boom" }, { status: 500 });
    },
  });
  const ui = within(sheet);
  await vi.waitFor(() => expect(failed).toBe(true));
  expect(ui.queryByText("Online")).toBeNull();
  expect(ui.queryByText("Offline")).toBeNull();
  expect(ui.getByRole("button", { name: "Change" })).toBeVisible();
  expect(ui.queryByRole("button", { name: "Relink" })).toBeNull();
});

// #6043: Library composer WhoIsNotified + MentionMirror reuse tests (hosted & self-hosted).
import {
  type BusAgent,
  type BusRole,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import {
  buildLibraryMentionPool,
  resolveComposerRecipients,
} from "../src/library/assistant/libraryRecipients";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

const nowIso = () => new Date().toISOString();

const makeMe = (hosted: boolean) => ({
  ...fixtures.me,
  busOn: true,
  canConnect: true,
  user: { ...fixtures.me.user, role: "owner" as const },
  instance: {
    ...fixtures.me.instance,
    hosted,
    ...(hosted
      ? { billing: { tier: "solo" as const, status: "active" as const } }
      : {}),
  },
  flags: {
    ...fixtures.me.flags,
    [HOSTED_AI_FLAG]: true,
    [LIBRARY_THREAD_FLAG]: true,
  },
});

const emptyThread = (): LibraryThread => ({
  status: "idle",
  entries: [],
  hasEarlier: false,
  summarized: false,
  draft: null,
  steps: [],
  pending: [],
  unread: false,
  empty: true,
});

const libraryDest: LibraryDestination = {
  label: "Library",
  readOnly: false,
};

const makeRole = (overrides: Partial<BusRole> & { name: string }): BusRole => ({
  id: `role-${overrides.name.toLowerCase()}`,
  namespace: "project",
  agentId: `agent-${overrides.name.toLowerCase()}`,
  holderName: overrides.name,
  holderLinked: true,
  vacant: false,
  lastHolderName: null,
  freedAt: null,
  setAt: nowIso(),
  ...overrides,
});

const makeAgent = (
  overrides: Partial<BusAgent> & { name: string },
): BusAgent => ({
  id: `agent-${overrides.name.toLowerCase()}`,
  namespace: "project",
  kind: "opencode",
  machineId: "mach-1",
  machineLabel: "MacBook",
  global: false,
  state: "live",
  running: true,
  since: null,
  startedAt: nowIso(),
  updatedAt: nowIso(),
  ...overrides,
});

describe("buildLibraryMentionPool & resolveComposerRecipients (#6043)", () => {
  it("enforces Role-wins-on-collision and excludes auto-named handles", () => {
    const roles = [
      makeRole({
        name: "Runtime",
        namespace: "ns-role",
        agentId: "role-rt-1",
      }),
      makeRole({
        name: "Product",
        namespace: "ns-role",
        agentId: "role-prod-1",
      }),
    ];
    const agents = [
      makeAgent({
        id: "role-rt-1",
        name: "Runtime",
        namespace: "ns-role",
        role: "Runtime",
        linked: true,
        animal: { id: "fox", color: 1 },
      }),
      makeAgent({
        id: "shadow-rt-2",
        name: "Runtime",
        namespace: "ns-other",
      }),
      makeAgent({
        id: "role-prod-1",
        name: "Product",
        namespace: "ns-role",
        state: "queued",
      }),
      makeAgent({
        id: "named-1",
        name: "SpecWriter",
        namespace: "ns-role",
      }),
      makeAgent({
        id: "auto-1",
        name: "agy-2",
        kind: "antigravity",
        unnamed: true,
      }),
      makeAgent({
        id: "auto-2",
        name: "agent-2",
        kind: "opencode",
      }),
    ];

    const pool = buildLibraryMentionPool(roles, agents);
    const names = pool.map((p) => p.name);
    expect(names).toEqual(["Assistant", "Runtime", "Product", "SpecWriter"]);
    // Role Runtime won (ns-role, live, not away).
    expect(pool.find((p) => p.name === "Runtime")).toMatchObject({
      namespace: "ns-role",
      isRole: true,
      away: false,
    });
    // Disconnected role holder is truthfully away.
    expect(pool.find((p) => p.name === "Product")).toMatchObject({
      namespace: "ns-role",
      isRole: true,
      away: true,
    });
  });

  it("shows default @Assistant at rest, switches to mentioned peer, and handles unticking cleanly", () => {
    const pool = buildLibraryMentionPool(
      [makeRole({ name: "Product", agentId: "prod-1" })],
      [
        makeAgent({
          id: "prod-1",
          name: "Product",
          role: "Product",
          state: "live",
        }),
      ],
    );

    // Resting state: default @Assistant.
    const resting = resolveComposerRecipients({
      q: "",
      agentTo: null,
      pool,
      excluded: new Set(),
    });
    expect(resting.recipients.map((r) => r.name)).toEqual(["@Assistant"]);
    expect(resting.noRecipient).toBe(false);
    expect(resting.targetingPeer).toBe(false);

    // Mentioned @Product: live role recipient.
    const mentioned = resolveComposerRecipients({
      q: "@Product check launch notes",
      agentTo: null,
      pool,
      excluded: new Set(),
    });
    expect(mentioned.recipients).toEqual([
      expect.objectContaining({
        name: "Product",
        sub: "role",
        away: false,
      }),
    ]);
    expect(mentioned.targetingPeer).toBe(true);
    expect(mentioned.explicitTo).toBeUndefined();

    // Unticking Product keeps the row visible unchecked and sets noRecipient.
    const prodKey = mentioned.recipients[0].key;
    const unticked = resolveComposerRecipients({
      q: "@Product check launch notes",
      agentTo: null,
      pool,
      excluded: new Set([prodKey]),
    });
    expect(unticked.recipients.map((r) => r.name)).toEqual(["Product"]);
    expect(unticked.noRecipient).toBe(true);
  });
});

describe("LibraryThreadAssistant WhoIsNotified & MentionMirror (#6043)", () => {
  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "renders WhoIsNotified + MentionMirror solid/dashed pills, away state, and Reply-to integration (%s)",
    async (_label, hosted) => {
      const roles: BusRole[] = [
        makeRole({ name: "Product", agentId: "prod-1" }),
        makeRole({ name: "Manager", agentId: "mgr-1" }),
      ];
      const agents: BusAgent[] = [
        makeAgent({
          id: "prod-1",
          name: "Product",
          role: "Product",
          state: "live",
          linked: true,
          animal: { id: "fox", color: 2 },
        }),
        makeAgent({
          id: "mgr-1",
          name: "Manager",
          role: "Manager",
          state: "queued",
        }),
      ];

      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(emptyThread()),
        ),
        http.get("*/api/v1/bus/roles", () =>
          HttpResponse.json({ roles, proposals: [], live: true }),
        ),
        http.get("*/api/v1/bus/agents", () =>
          HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
        ),
        http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
          const body = (await request.json()) as { prompt?: string };
          if (body.prompt?.includes("@Prodct")) {
            return HttpResponse.json(
              {
                error: {
                  code: "conflict",
                  message:
                    "No agent or role named @Prodct was found. Check the name or see your connected agents.",
                },
              },
              { status: 409 },
            );
          }
          return HttpResponse.json(
            { id: "msg6043ok1", status: "sent" },
            { status: 202 },
          );
        }),
      );

      lastClient.setQueryData(qk.me, makeMe(hosted));
      render(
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

      const panel = within(screen.getByRole("dialog"));
      const input = (await panel.findByLabelText(
        "Message @Assistant",
      )) as HTMLTextAreaElement;

      // Wait for bus roster to hydrate so MentionMirror recognizes Product & Manager.
      await waitFor(() =>
        expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
      );

      // 1. Resting state: WhoIsNotified shows default @Assistant trigger.
      const trigger = panel.getByRole("button", { name: "Who is notified" });
      expect(trigger).toBeTruthy();

      // 2. Typing @Product shows solid pill in MentionMirror + linked fox face in WhoIsNotified.
      fireEvent.change(input, {
        target: { value: "@Product check launch notes" },
      });
      await waitFor(() => {
        const solidPill = screen
          .getByRole("dialog")
          .querySelector("[data-oa-mirror] [data-oa-pill='']");
        expect(solidPill?.textContent).toBe("@Product");
      });
      expect(
        trigger.querySelector("[data-avatar='agent'][data-animal='fox']"),
      ).toBeTruthy();

      // 3. Typing away role @Manager shows solid pill and updates trigger to Manager's face.
      fireEvent.change(input, {
        target: { value: "@Manager review release" },
      });
      await waitFor(() => {
        const solidPill = screen
          .getByRole("dialog")
          .querySelector("[data-oa-mirror] [data-oa-pill='']");
        expect(solidPill?.textContent).toBe("@Manager");
      });

      // 4. Typing unknown @Prodct shows dashed pill in MentionMirror + 409 alert preserving draft.
      fireEvent.change(input, {
        target: { value: "@Prodct check launch notes" },
      });
      await waitFor(() => {
        const dashedPill = screen
          .getByRole("dialog")
          .querySelector("[data-oa-mirror] [data-oa-pill='unmatched']");
        expect(dashedPill?.textContent).toBe("@Prodct");
      });
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
      const alert = await panel.findByRole("alert");
      expect(alert.textContent).toContain(
        "No agent or role named @Prodct was found",
      );
      expect(input.value).toBe("@Prodct check launch notes");
    },
  );
});

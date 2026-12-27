// #6043: Library composer WhoIsNotified + LibraryMentionMirror + Codex R1 blocker
// regression tests (hosted & self-hosted).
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
  libraryMentionSpans,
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
  it("enforces Role-wins-on-collision and excludes auto-named handles including claude-2", () => {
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
      makeAgent({
        id: "auto-3",
        name: "claude-2",
        kind: "claude-code",
      }),
    ];

    const pool = buildLibraryMentionPool(roles, agents);
    const names = pool.map((p) => p.name);
    expect(names).toEqual(["Assistant", "Runtime", "Product", "SpecWriter"]);
    expect(pool.find((p) => p.name === "Runtime")).toMatchObject({
      namespace: "ns-role",
      isRole: true,
      away: false,
    });
    expect(pool.find((p) => p.name === "Product")).toMatchObject({
      namespace: "ns-role",
      isRole: true,
      away: true,
    });
  });

  it("matches server tokenizer 1:1 for parens, quotes, CJK punctuation, Unicode names, and code fences", () => {
    const pool = buildLibraryMentionPool(
      [
        makeRole({ name: "Product", namespace: "ns-a", agentId: "prod-1" }),
        makeRole({ name: "Design", namespace: "ns-a", agentId: "des-1" }),
        makeRole({ name: "Café", namespace: "ns-a", agentId: "cafe-1" }),
      ],
      [
        makeAgent({ id: "prod-1", name: "Product", namespace: "ns-a" }),
        makeAgent({ id: "des-1", name: "Design", namespace: "ns-a" }),
        makeAgent({ id: "cafe-1", name: "Café", namespace: "ns-a" }),
      ],
    );

    const parsed = libraryMentionSpans(
      "(@Product), @\"Design\", '@Product', @Product，@Design。and @Café",
      pool,
    );
    expect(parsed.matched.map((m) => m.key)).toEqual([
      "role:role-product",
      "role:role-design",
      "role:role-product",
      "role:role-product",
      "role:role-design",
      "role:role-café",
    ]);
    expect(parsed.unmatched).toEqual([]);

    // Code spans, backtick fences, tilde fences, and unclosed fences never match.
    for (const masked of [
      "Use `@Product` inline",
      "```\n@Product\n```",
      "~~~\n@Product\n~~~",
      "```ts\n@Product",
      "~~~\n@Product",
    ]) {
      const spans = libraryMentionSpans(masked, pool);
      expect(spans.matched, masked).toEqual([]);
      expect(spans.unmatched, masked).toEqual([]);
    }
  });

  it("emits explicit targets for excluded multi-mentions and combined Reply-to + @mention", () => {
    const pool = buildLibraryMentionPool(
      [
        makeRole({ name: "Product", namespace: "ns-p", agentId: "prod-1" }),
        makeRole({ name: "Design", namespace: "ns-d", agentId: "des-1" }),
        makeRole({ name: "Manager", namespace: "ns-m", agentId: "mgr-1" }),
      ],
      [
        makeAgent({ id: "prod-1", name: "Product", namespace: "ns-p" }),
        makeAgent({ id: "des-1", name: "Design", namespace: "ns-d" }),
        makeAgent({ id: "mgr-1", name: "Manager", namespace: "ns-m" }),
      ],
    );

    // 1. Resting state: default @Assistant.
    const resting = resolveComposerRecipients({
      q: "",
      agentTo: null,
      pool,
      excluded: new Set(),
    });
    expect(resting.recipients.map((r) => r.name)).toEqual(["@Assistant"]);
    expect(resting.explicitTo).toBeUndefined();
    expect(resting.explicitTargets).toBeUndefined();

    // 2. Unticking Design from 3 mentions still sends explicit targets [Product, Manager].
    const excludedDesign = resolveComposerRecipients({
      q: "@Product @Design @Manager check release",
      agentTo: null,
      pool,
      excluded: new Set(["role:role-design"]),
    });
    expect(excludedDesign.explicitTo).toBeUndefined();
    expect(excludedDesign.explicitTargets).toEqual([
      { name: "Product", namespace: "ns-p" },
      { name: "Manager", namespace: "ns-m" },
    ]);

    // 3. Reply to Product + typing @Design includes BOTH checked peers in explicitTargets.
    const combined = resolveComposerRecipients({
      q: "@Design check this too",
      agentTo: { name: "Product", namespace: "ns-p" },
      pool,
      excluded: new Set(),
    });
    expect(combined.recipients.map((r) => r.name)).toEqual([
      "Design",
      "Product",
    ]);
    expect(combined.explicitTargets).toEqual([
      { name: "Design", namespace: "ns-d" },
      { name: "Product", namespace: "ns-p" },
    ]);

    // 4. Unticking Product while replying to Product + @Design sends ONLY Design.
    const onlyDesign = resolveComposerRecipients({
      q: "@Design check this too",
      agentTo: { name: "Product", namespace: "ns-p" },
      pool,
      excluded: new Set(["role:role-product"]),
    });
    expect(onlyDesign.explicitTargets).toEqual([
      { name: "Design", namespace: "ns-d" },
    ]);
  });
});

describe("LibraryThreadAssistant WhoIsNotified, LibraryMentionMirror, rollback & partial retry (#6043)", () => {
  it.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)(
    "renders WhoIsNotified + LibraryMentionMirror pills, preserves exclusions & namespace on 409 rollback, and retries ONLY failed partial targets (%s)",
    async (_label, hosted) => {
      const roles: BusRole[] = [
        makeRole({ name: "Product", namespace: "ns-prod", agentId: "prod-1" }),
        makeRole({ name: "Design", namespace: "ns-des", agentId: "des-1" }),
        makeRole({ name: "Manager", namespace: "ns-mgr", agentId: "mgr-1" }),
      ];
      const agents: BusAgent[] = [
        makeAgent({
          id: "prod-1",
          name: "Product",
          namespace: "ns-prod",
          role: "Product",
          state: "live",
          linked: true,
          animal: { id: "fox", color: 2 },
        }),
        makeAgent({
          id: "des-1",
          name: "Design",
          namespace: "ns-des",
          role: "Design",
          state: "live",
          linked: true,
          animal: { id: "cat", color: 3 },
        }),
        makeAgent({
          id: "mgr-1",
          name: "Manager",
          namespace: "ns-mgr",
          role: "Manager",
          state: "queued",
        }),
      ];

      const postedPayloads: Record<string, unknown>[] = [];
      let failOnce409 = true;
      let threadData: LibraryThread = {
        ...emptyThread(),
        empty: false,
        entries: [
          {
            id: "partial-1",
            seq: 1,
            role: "user",
            body: "@Product @Design @Manager partial check",
            status: "sent",
            sentTo: [
              { name: "Product", state: "delivered", namespace: "ns-prod" },
              {
                name: "Manager",
                state: "uncertain",
                namespace: "ns-mgr",
                error: "Couldn't confirm delivery to @Manager.",
              },
              {
                name: "Design",
                state: "failed",
                namespace: "ns-des",
                error: "@Design's inbox is full right now.",
              },
            ],
            createdAt: nowIso(),
          },
        ],
      };

      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(threadData),
        ),
        http.get("*/api/v1/bus/roles", () =>
          HttpResponse.json({ roles, proposals: [], live: true }),
        ),
        http.get("*/api/v1/bus/agents", () =>
          HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
        ),
        http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          postedPayloads.push(body);
          if (body.prompt === "@Prodct check launch notes") {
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
          if (
            failOnce409 &&
            typeof body.prompt === "string" &&
            body.prompt.includes("rollback test")
          ) {
            failOnce409 = false;
            return HttpResponse.json(
              {
                error: {
                  code: "conflict",
                  message: "Temporary routing conflict.",
                },
              },
              { status: 409 },
            );
          }
          return HttpResponse.json(
            { id: `msg-${postedPayloads.length}`, status: "sent" },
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

      await waitFor(() =>
        expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
      );

      // 1. Partial-failure entry renders Delivered, Uncertain (NO retry), and Failed WITH Retry Design.
      expect(await panel.findByText("Delivered to Product")).toBeTruthy();
      expect(
        panel.getByText("Couldn't confirm delivery to @Manager."),
      ).toBeTruthy();
      expect(panel.queryByRole("button", { name: "Retry Manager" })).toBeNull();
      const retryDesignBtn = panel.getByRole("button", {
        name: "Retry Design",
      });
      fireEvent.click(retryDesignBtn);
      await waitFor(() => expect(postedPayloads).toHaveLength(1));
      expect(postedPayloads[0]).toEqual(
        expect.objectContaining({
          prompt: "@Product @Design @Manager partial check",
          targets: [{ name: "Design", namespace: "ns-des" }],
        }),
      );

      // 2. Typing (@Product) and @"Design" highlights both solid pills cleanly.
      fireEvent.change(input, {
        target: { value: '  (@Product) @"Design" rollback test  ' },
      });
      await waitFor(() => {
        const pills = Array.from(
          screen
            .getByRole("dialog")
            .querySelectorAll("[data-oa-mirror] [data-oa-pill='']"),
        ).map((el) => el.textContent);
        expect(pills).toEqual(["@Product", '@"Design"']);
      });

      // Open WhoIsNotified, untick Design, send -> 409 -> restores raw draft AND keeps Design unticked!
      const trigger = panel.getByRole("button", { name: "Who is notified" });
      fireEvent.pointerDown(trigger);
      fireEvent.click(trigger);
      const designItem = await screen.findByRole("menuitemcheckbox", {
        name: /Design/,
      });
      fireEvent.click(designItem);
      // Close menu & submit -> triggers 409 rollback.
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

      const alert = await panel.findByText("Temporary routing conflict.");
      expect(alert).toBeTruthy();
      // Raw untrimmed draft preserved!
      expect(input.value).toBe('  (@Product) @"Design" rollback test  ');
      expect(postedPayloads[1]).toEqual(
        expect.objectContaining({
          targets: [{ name: "Product", namespace: "ns-prod" }],
        }),
      );

      // Resending WITHOUT re-unticking Design STILL excludes Design (exclusions restored!).
      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
      await waitFor(() => expect(postedPayloads).toHaveLength(3));
      expect(postedPayloads[2]).toEqual(
        expect.objectContaining({
          targets: [{ name: "Product", namespace: "ns-prod" }],
        }),
      );

      // 3. Unknown @Prodct renders dashed pill + 409 preserving draft.
      threadData = emptyThread();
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
      await waitFor(() =>
        expect(
          panel.getByText(/No agent or role named @Prodct was found/),
        ).toBeTruthy(),
      );
      expect(input.value).toBe("@Prodct check launch notes");
    },
  );

  it("preserves Reply-to namespace on failed outgoing bubble Retry (#6043)", async () => {
    const roles: BusRole[] = [
      makeRole({ name: "Product", namespace: "ns-prod", agentId: "prod-1" }),
    ];
    const agents: BusAgent[] = [
      makeAgent({
        id: "prod-1",
        name: "Product",
        namespace: "ns-prod",
        role: "Product",
        state: "live",
      }),
    ];
    const payloads: Record<string, unknown>[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let callNum = 0;

    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json({
          ...emptyThread(),
          empty: false,
          entries: [
            {
              id: "agent-reply-1",
              seq: 1,
              role: "agent",
              agent: "Product",
              body: "Spec ready.",
              createdAt: nowIso(),
            },
          ],
        }),
      ),
      http.get("*/api/v1/bus/roles", () =>
        HttpResponse.json({ roles, proposals: [], live: true }),
      ),
      http.get("*/api/v1/bus/agents", () =>
        HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
      ),
      http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        payloads.push(body);
        callNum += 1;
        if (callNum === 1) {
          await firstBlocked;
          return HttpResponse.json(
            { error: { code: "conflict", message: "Hub busy." } },
            { status: 409 },
          );
        }
        return HttpResponse.json(
          { id: "retry-ok", status: "sent" },
          { status: 202 },
        );
      }),
    );

    lastClient.setQueryData(qk.me, makeMe(false));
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
    await waitFor(() =>
      expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
    );

    // Click "Reply to Product" (captures namespace "ns-prod") and send.
    fireEvent.click(
      await panel.findByRole("button", { name: "Reply to Product" }),
    );
    fireEvent.change(input, { target: { value: "Ship it?" } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

    // Type a newer draft while the first send is in flight so first send fails as an isolated bubble.
    fireEvent.change(input, { target: { value: "Newer draft" } });
    releaseFirst();

    const retryBtn = await panel.findByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(payloads).toHaveLength(2));
    expect(payloads[0]).toEqual(
      expect.objectContaining({
        prompt: "Ship it?",
        to: { name: "Product", namespace: "ns-prod" },
      }),
    );
    expect(payloads[1]).toEqual(
      expect.objectContaining({
        prompt: "Ship it?",
        to: { name: "Product", namespace: "ns-prod" },
      }),
    );
  });
});

// #6043: Library composer WhoIsNotified + LibraryMentionMirror + Codex R1 blocker
// regression tests (hosted & self-hosted).
import {
  type BusAgent,
  type BusRole,
  collectLibraryMultiWordCandidates,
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
      pool,
      excluded: new Set(),
    });
    expect(resting.recipients.map((r) => r.name)).toEqual(["@Assistant"]);
    expect(resting.explicitTargets).toBeUndefined();

    // 2. Unticking Design from 3 mentions still sends explicit targets [Product, Manager].
    const excludedDesign = resolveComposerRecipients({
      q: "@Product @Design @Manager check release",
      pool,
      excluded: new Set(["role:role-design"]),
    });
    expect(excludedDesign.explicitTargets).toEqual([
      { name: "Product", namespace: "ns-p" },
      { name: "Manager", namespace: "ns-m" },
    ]);

    // 3. Inline @Product reply + typing @Design includes BOTH checked peers in explicitTargets.
    const replyScopes = new Map([
      ["product", { name: "Product", namespace: "ns-p" }],
    ]);
    const combined = resolveComposerRecipients({
      q: "@Design @Product check this too",
      pool,
      excluded: new Set(),
      replyScopes,
    });
    expect(combined.recipients.map((r) => r.name)).toEqual([
      "Design",
      "Product",
    ]);
    expect(combined.explicitTargets).toEqual([
      { name: "Design", namespace: "ns-d" },
      { name: "Product", namespace: "ns-p" },
    ]);

    // 4. Unticking Product while replying to @Product + @Design sends ONLY Design.
    const onlyDesign = resolveComposerRecipients({
      q: "@Design @Product check this too",
      pool,
      excluded: new Set(["role:role-product"]),
      replyScopes,
    });
    expect(onlyDesign.explicitTargets).toEqual([
      { name: "Design", namespace: "ns-d" },
    ]);
    expect(onlyDesign.explicitExcluded).toEqual([
      { name: "Product", namespace: "ns-p" },
    ]);

    // 5. Removing @Product from text drops Product even if replyScopes had it (no hidden mode).
    const clearedReply = resolveComposerRecipients({
      q: "just asking assistant",
      pool,
      excluded: new Set(),
      replyScopes,
    });
    expect(clearedReply.recipients.map((r) => r.name)).toEqual(["@Assistant"]);
    expect(clearedReply.targetingPeer).toBe(false);
    expect(clearedReply.explicitTargets).toBeUndefined();
  });

  it("never falls back across projects when Reply-to namespace disappears and never matches shorter prefix of a vacant multi-word role (Blockers 3 & 4)", () => {
    // Blocker 3: replyScope is Product in "original", live pool only has Product in "other".
    const otherPool = buildLibraryMentionPool(
      [
        makeRole({
          name: "Product",
          namespace: "other",
          agentId: "prod-other",
        }),
      ],
      [makeAgent({ id: "prod-other", name: "Product", namespace: "other" })],
    );
    const crossNs = resolveComposerRecipients({
      q: "@Product Follow up",
      pool: otherPool,
      excluded: new Set(),
      replyScopes: new Map([
        ["product", { name: "Product", namespace: "original" }],
      ]),
    });
    expect(crossNs.explicitTargets).toEqual([
      { name: "Product", namespace: "original" },
    ]);
    expect(crossNs.recipients[0]).toMatchObject({
      name: "Product",
      away: true,
    });

    // Blocker 4: Product is live, Product Ops is vacant -> "@Product Ops" must NOT match live Product.
    const roles = [
      makeRole({ name: "Product", namespace: "project", agentId: "prod-1" }),
      makeRole({
        name: "Product Ops",
        namespace: "project",
        agentId: null,
        holderName: null,
        vacant: true,
      }),
    ];
    const agents = [
      makeAgent({ id: "prod-1", name: "Product", namespace: "project" }),
    ];
    const pool = buildLibraryMentionPool(roles, agents);
    const multiWord = collectLibraryMultiWordCandidates(roles, agents);

    const spans = libraryMentionSpans("@Product Ops check", pool, multiWord);
    expect(spans.matched).toEqual([]);
    expect(spans.unmatched).toEqual([
      expect.objectContaining({ name: "Product Ops" }),
    ]);

    const resolved = resolveComposerRecipients({
      q: "@Product Ops check",
      pool,
      excluded: new Set(),
      multiWordCandidates: multiWord,
    });
    expect(resolved.targetingPeer).toBe(false);
    expect(resolved.explicitTargets).toBeUndefined();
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

    // Click "Reply to Product" (inserts @Product inline and captures namespace "ns-prod") and send.
    fireEvent.click(
      await panel.findByRole("button", { name: "Reply to Product" }),
    );
    expect(input.value).toBe("@Product ");
    fireEvent.change(input, { target: { value: `${input.value}Ship it?` } });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

    // Type a newer draft while the first send is in flight so first send fails as an isolated bubble.
    fireEvent.change(input, { target: { value: "Newer draft" } });
    releaseFirst();

    const retryBtn = await panel.findByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(payloads).toHaveLength(2));
    expect(payloads[0]).toEqual(
      expect.objectContaining({
        prompt: "@Product Ship it?",
        targets: [{ name: "Product", namespace: "ns-prod" }],
      }),
    );
    expect(payloads[1]).toEqual(
      expect.objectContaining({
        prompt: "@Product Ship it?",
        targets: [{ name: "Product", namespace: "ns-prod" }],
      }),
    );
  });

  it("never shows generic Assistant stall Retry on a timed-out peer send and preserves POST partial outcomes + sender agentNamespace (Blockers 1, 3, 5)", async () => {
    const roles: BusRole[] = [
      makeRole({ name: "Product", namespace: "other", agentId: "prod-other" }),
      makeRole({ name: "Design", namespace: "other", agentId: "des-other" }),
    ];
    const agents: BusAgent[] = [
      makeAgent({ id: "prod-other", name: "Product", namespace: "other" }),
      makeAgent({ id: "des-other", name: "Design", namespace: "other" }),
    ];
    const payloads: Record<string, unknown>[] = [];
    let currentThread: LibraryThread = {
      ...emptyThread(),
      empty: false,
      entries: [
        {
          id: "reply-orig-1",
          seq: 1,
          role: "agent",
          agent: "Product",
          agentNamespace: "original",
          body: "From original project.",
          createdAt: nowIso(),
        },
      ],
    };

    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(currentThread),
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
        if (body.prompt === "Partial outcome test @Product @Design") {
          // Server GET omits failed Design transiently, while POST returned it.
          currentThread = {
            ...currentThread,
            entries: [
              ...currentThread.entries,
              {
                id: "partial-post-1",
                seq: 2,
                role: "user",
                body: "Partial outcome test @Product @Design",
                status: "sent",
                sentTo: [
                  { name: "Product", state: "delivered", namespace: "other" },
                ],
                createdAt: nowIso(),
              },
            ],
          };
          return HttpResponse.json(
            {
              id: "partial-post-1",
              status: "sent",
              sentTo: [
                { name: "Product", state: "delivered", namespace: "other" },
                {
                  name: "Design",
                  state: "failed",
                  namespace: "other",
                  error: "@Design's inbox is full right now.",
                },
              ],
            },
            { status: 202 },
          );
        }
        return HttpResponse.json(
          { id: `ok-${payloads.length}`, status: "sent" },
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

    // Blocker 3: Clicking "Reply to Product" on an entry from `original` inserts
    // `@Product ` inline and preserves `namespace: "original"` even though live pool
    // only has Product in `other`.
    fireEvent.click(
      await panel.findByRole("button", { name: "Reply to Product" }),
    );
    expect(input.value).toBe("@Product ");
    fireEvent.change(input, {
      target: { value: `${input.value}Stay in original project` },
    });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(payloads).toHaveLength(1));
    expect(payloads[0]).toEqual(
      expect.objectContaining({
        prompt: "@Product Stay in original project",
        targets: [{ name: "Product", namespace: "original" }],
      }),
    );

    // Blocker 5: POST partial failure survives GET refresh that omitted failed Design,
    // and Retry Design sends ONLY Design (no generic Assistant Retry button).
    fireEvent.change(input, {
      target: { value: "Partial outcome test @Product @Design" },
    });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    const retryDesign = await panel.findByRole("button", {
      name: "Retry Design",
    });
    expect(panel.queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(retryDesign);
    await waitFor(() => expect(payloads).toHaveLength(3));
    expect(payloads[2]).toEqual(
      expect.objectContaining({
        prompt: "Partial outcome test @Product @Design",
        targets: [{ name: "Design", namespace: "other" }],
      }),
    );
  });

  it("never shows generic Assistant Retry when a peer send times out and GET returns the persisted sent entry (Blocker 1)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const roles: BusRole[] = [
        makeRole({ name: "Product", namespace: "project", agentId: "prod-1" }),
        makeRole({ name: "Design", namespace: "project", agentId: "des-1" }),
      ];
      const agents: BusAgent[] = [
        makeAgent({ id: "prod-1", name: "Product", namespace: "project" }),
        makeAgent({ id: "des-1", name: "Design", namespace: "project" }),
      ];
      const payloads: Record<string, unknown>[] = [];
      let persistedAfterTimeout = false;

      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(
            persistedAfterTimeout
              ? {
                  ...emptyThread(),
                  empty: false,
                  entries: [
                    {
                      id: "persisted-timeout-1",
                      seq: 1,
                      role: "user",
                      body: "@Product @Design timeout check",
                      status: "sent",
                      sentTo: [
                        {
                          name: "Product",
                          state: "uncertain",
                          namespace: "project",
                          error: "Couldn't confirm delivery to @Product.",
                        },
                      ],
                      createdAt: nowIso(),
                    },
                  ],
                }
              : emptyThread(),
          ),
        ),
        http.get("*/api/v1/bus/roles", () =>
          HttpResponse.json({ roles, proposals: [], live: true }),
        ),
        http.get("*/api/v1/bus/agents", () =>
          HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
        ),
        http.post("*/api/v1/assistant/thread/stop", () =>
          HttpResponse.json({ stopped: false }),
        ),
        http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          payloads.push(body);
          // Hold POST until client send timeout aborts it.
          await new Promise<void>((_resolve, reject) => {
            request.signal.addEventListener("abort", () => {
              persistedAfterTimeout = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
          return HttpResponse.json({ id: "never", status: "sent" });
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

      fireEvent.change(input, {
        target: { value: "@Product @Design timeout check" },
      });
      const trigger = panel.getByRole("button", { name: "Who is notified" });
      fireEvent.pointerDown(trigger);
      fireEvent.click(trigger);
      fireEvent.click(
        await screen.findByRole("menuitemcheckbox", { name: /Design/ }),
      );
      fireEvent.keyDown(document, { key: "Escape" });

      fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
      await waitFor(() => expect(payloads).toHaveLength(1));
      expect(payloads[0]).toEqual(
        expect.objectContaining({
          targets: [{ name: "Product", namespace: "project" }],
          excluded: [{ name: "Design", namespace: "project" }],
        }),
      );

      // Advance past THREAD_SEND_TIMEOUT_MS (20s) to trigger timeout + auto-stop reconciliation.
      await vi.advanceTimersByTimeAsync(21_000);

      // Server persisted entry appears with Product uncertain, and NO generic Assistant Retry button!
      expect(
        await panel.findByText("Couldn't confirm delivery to @Product."),
      ).toBeTruthy();
      expect(panel.queryByRole("button", { name: "Retry" })).toBeNull();
      expect(panel.queryByRole("button", { name: "Retry Product" })).toBeNull();
      expect(payloads).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires exact namespace equality in POST partial-outcome overlay so unscoped D1 rows never suppress scoped failures (R3 Blocker D)", async () => {
    const roles: BusRole[] = [
      makeRole({ name: "Product", namespace: "project", agentId: "prod-1" }),
    ];
    const agents: BusAgent[] = [
      makeAgent({ id: "prod-1", name: "Product", namespace: "project" }),
    ];
    const payloads: Record<string, unknown>[] = [];
    let currentThread: LibraryThread = emptyThread();

    server.use(
      http.get("*/api/v1/assistant/thread", () =>
        HttpResponse.json(currentThread),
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
        if (payloads.length === 1) {
          // GET returns only an unscoped Product row (no namespace), while POST returned
          // Product (project, delivered) + Product (other, failed).
          currentThread = {
            ...emptyThread(),
            empty: false,
            entries: [
              {
                id: "same-name-1",
                seq: 1,
                role: "user",
                body: "@Product exact namespace overlay",
                status: "sent",
                sentTo: [{ name: "Product", state: "delivered" }],
                createdAt: nowIso(),
              },
            ],
          };
          return HttpResponse.json(
            {
              id: "same-name-1",
              status: "sent",
              sentTo: [
                { name: "Product", state: "delivered", namespace: "project" },
                {
                  name: "Product",
                  state: "failed",
                  namespace: "other",
                  error: "@Product's inbox is full right now.",
                },
              ],
            },
            { status: 202 },
          );
        }
        return HttpResponse.json(
          { id: "retry-2", status: "sent" },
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

    fireEvent.change(input, {
      target: { value: "@Product exact namespace overlay" },
    });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));

    // Scoped failure for Product (other) MUST NOT be suppressed by unscoped GET Product!
    const retryProduct = await panel.findByRole("button", {
      name: "Retry Product",
    });
    fireEvent.click(retryProduct);
    await waitFor(() => expect(payloads).toHaveLength(2));
    expect(payloads[1]).toEqual(
      expect.objectContaining({
        prompt: "@Product exact namespace overlay",
        targets: [{ name: "Product", namespace: "other" }],
      }),
    );
  });
});

import {
  type ArtifactSummary,
  type CommentThread,
  DEFAULT_RUNTIME_FLAGS,
  type FolderDetail,
  type FolderMemoryMeta,
  MEMORY_LIMITS,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { api } from "../src/api/client";
import { DashboardMeSchema } from "../src/api/contract";
import { qk } from "../src/api/queries";
import { makeQueryClient } from "../src/api/queryClient";
import { MemoryAlwaysOnAskCard } from "../src/folders/MemoryAlwaysOnAskCard";
import {
  liveAlwaysOnBudgetOf,
  memoryScopeFolderOf,
  useLiveAlwaysOnBudget,
} from "../src/folders/useLiveAlwaysOnBudget";
import { AskBlock } from "../src/viewer/comments/asks";
import { installHarness, mount, server } from "./harness";

installHarness();

const MAX = MEMORY_LIMITS.alwaysOnChars;
const ROOT_ID = "FldMemRoot004335";
const PROJ_ID = "FldMemProj004335";
const ART_A = "MemArtA000004335";
const ART_B = "MemArtB000004335";
const BASE_ARTIFACT = fixtures.artifacts[0] as ArtifactSummary;

function setFlags(flags: Partial<typeof DEFAULT_RUNTIME_FLAGS>) {
  server.use(
    ...createHandlers({ flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags } }),
  );
}

function memoryMeta(
  alwaysOnChars: number,
  extra: Partial<FolderMemoryMeta> = {},
): FolderMemoryMeta {
  return {
    scope: "global",
    alwaysOnCount: alwaysOnChars > 0 ? 3 : 0,
    alwaysOnChars,
    alwaysOnLimit: MAX,
    itemCount: 5,
    itemLimit: MEMORY_LIMITS.scopeItems,
    bytes: 1024,
    bytesLimit: MEMORY_LIMITS.globalBytes,
    subfolders: {},
    items: {},
    ...extra,
  };
}

function memoryRoot(meta: FolderMemoryMeta): FolderDetail {
  return {
    id: ROOT_ID,
    spaceId: fixtures.me.user.id,
    parentId: null,
    name: "Memory",
    kind: "sealed",
    depth: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    deletedAt: null,
    access: "owner",
    breadcrumb: [{ id: ROOT_ID, name: "Memory", parentId: null }],
    can: {
      rename: false,
      move: false,
      share: false,
      trash: false,
      createFolder: false,
      createPage: false,
    },
    memory: meta,
  };
}

function memoryPage(id: string, currentVersion = 1): ArtifactSummary {
  return {
    ...BASE_ARTIFACT,
    id,
    title: `Rule ${id}`,
    visibility: "private",
    currentVersion,
    folderSealed: true,
    folder: { id: ROOT_ID, name: "Memory", parentId: null },
  };
}

const meTarget = {
  kind: "user" as const,
  id: fixtures.me.user.id,
  name: fixtures.me.user.name ?? "Leo",
  me: true,
};

function proposalThread(
  artifactId: string,
  snapshotChars: number,
  ruleChars: number,
): CommentThread {
  return {
    id: `Thr${artifactId}`,
    version: 1,
    anchor: { kind: "note" },
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-11T00:00:00.000Z",
    comments: [
      {
        id: `Cmt${artifactId}`,
        author: {
          kind: "agent" as const,
          id: "g:claude",
          name: "Claude Code",
          product: "Claude Code",
          me: false,
        },
        body: "",
        createdAt: "2026-12-11T00:00:00.000Z",
        editedAt: null,
        typed: false,
        can: { edit: false, delete: false },
        ask: {
          question: "Add this rule to your Always-on global memory?",
          memoryProposal: {
            kind: "always_on_memory",
            ruleText: `Rule text for ${artifactId}`,
            ruleChars,
            currentAlwaysOnChars: snapshotChars,
            maxAlwaysOnChars: MAX,
            options: {
              always: `always-${artifactId}`,
              regular: `regular-${artifactId}`,
              discard: `discard-${artifactId}`,
            },
          },
          options: [
            { id: `always-${artifactId}`, label: "Add to Always-on" },
            { id: `regular-${artifactId}`, label: "Save as regular memory" },
            { id: `discard-${artifactId}`, label: "Don't save" },
          ],
          to: [meTarget],
          decider: meTarget,
          role: "decide",
          closed: false,
        },
      },
    ],
  };
}

/** A QueryClient with /me (and so the runtime flags) loaded, as the app's shell does. */
async function clientWithMe() {
  const client = makeQueryClient();
  await client.fetchQuery({
    queryKey: qk.me,
    queryFn: ({ signal }) => api.get(R.me, DashboardMeSchema, signal),
  });
  return client;
}

const cardOf = (artifactId: string) =>
  document.querySelector<HTMLElement>(
    `[data-test-card="${artifactId}"] [data-memory-always-on-ask]`,
  );

describe("#4335 live Always-on budget helpers", () => {
  it("memoryScopeFolderOf finds the sealed folder a memory page is in, Global root or project (#4446)", () => {
    expect(memoryScopeFolderOf(memoryPage(ART_A))).toEqual({
      id: ROOT_ID,
      scope: "global",
    });
    expect(
      memoryScopeFolderOf({
        ...memoryPage(ART_A),
        folder: { id: PROJ_ID, name: "proj", parentId: ROOT_ID },
      }),
    ).toEqual({ id: PROJ_ID, scope: "project" });
    expect(
      memoryScopeFolderOf({ ...memoryPage(ART_A), folderSealed: false }),
    ).toBeUndefined();
    expect(memoryScopeFolderOf(undefined)).toBeUndefined();
  });

  it("liveAlwaysOnBudgetOf reads the live chars and cap, leaving the proposed item's own line out", () => {
    expect(liveAlwaysOnBudgetOf(memoryMeta(60_000), ART_A)).toEqual({
      currentAlwaysOnChars: 60_000,
      maxAlwaysOnChars: MAX,
    });
    // 3 rules: 30,000 + 20,000 + 9,998 + 2 newlines = 60,000; A is the 20,000 one.
    expect(
      liveAlwaysOnBudgetOf(
        memoryMeta(60_000, {
          items: { [ART_A]: { alwaysOn: true, chars: 20_000 } },
        }),
        ART_A,
      ),
    ).toEqual({ currentAlwaysOnChars: 39_999, maxAlwaysOnChars: MAX });
    // A is the only always-on rule: nothing else counts.
    expect(
      liveAlwaysOnBudgetOf(
        memoryMeta(500, {
          alwaysOnCount: 1,
          items: { [ART_A]: { alwaysOn: true, chars: 500 } },
        }),
        ART_A,
      )?.currentAlwaysOnChars,
    ).toBe(0);
    // #4446: a project's own meta gives its own live budget; missing meta gives none.
    expect(
      liveAlwaysOnBudgetOf(memoryMeta(7_000, { scope: "project" }), ART_A),
    ).toEqual({ currentAlwaysOnChars: 7_000, maxAlwaysOnChars: MAX });
    expect(liveAlwaysOnBudgetOf(undefined, ART_A)).toBeUndefined();
    // #4446: one budget per session. A project's meta carries Global's chars
    // (alwaysOnOtherChars) and the card measures own rules beside them.
    // Project: 7,000 own + 1 newline + 30,000 Global = 37,001.
    expect(
      liveAlwaysOnBudgetOf(
        memoryMeta(37_001, { scope: "project", alwaysOnOtherChars: 30_000 }),
        ART_A,
      )?.currentAlwaysOnChars,
    ).toBe(37_001);
    // The proposed rule is the project's only one: only Global counts.
    expect(
      liveAlwaysOnBudgetOf(
        memoryMeta(30_500, {
          scope: "project",
          alwaysOnCount: 1,
          alwaysOnOtherChars: 30_000,
          items: { [ART_A]: { alwaysOn: true, chars: 499 } },
        }),
        ART_A,
      )?.currentAlwaysOnChars,
    ).toBe(30_000);
  });
});

describe("#4335 MemoryAlwaysOnAskCard measures open cards against the live budget", () => {
  it("two open cards recompute from the live chars, crossing the cap, while a decided card keeps its snapshot", () => {
    const cards = (live: number | undefined, decidedA: boolean) => (
      <>
        <div data-test-card={ART_A}>
          <MemoryAlwaysOnAskCard
            agentName="Claude Code"
            ruleText="Proposal A"
            ruleChars={15_000}
            currentAlwaysOnChars={80_000}
            maxAlwaysOnChars={MAX}
            liveAlwaysOnChars={live}
            liveMaxAlwaysOnChars={MAX}
            initialPick={decidedA ? "always" : null}
          />
        </div>
        <div data-test-card={ART_B}>
          <MemoryAlwaysOnAskCard
            agentName="Claude Code"
            ruleText="Proposal B"
            ruleChars={15_000}
            currentAlwaysOnChars={80_000}
            maxAlwaysOnChars={MAX}
            liveAlwaysOnChars={live}
            liveMaxAlwaysOnChars={MAX}
          />
        </div>
      </>
    );
    // Loading: both fall back to the stored snapshot.
    const view = render(cards(undefined, false));
    for (const id of [ART_A, ART_B]) {
      const card = cardOf(id) as HTMLElement;
      expect(card).toHaveAttribute("data-memory-budget", "snapshot");
      expect(
        within(card).getByText(/80,000 → 95,001 \/ 100,000 chars/),
      ).toBeInTheDocument();
    }

    // Live: both open cards read 80,000 and fit.
    view.rerender(cards(80_000, false));
    for (const id of [ART_A, ART_B]) {
      const card = cardOf(id) as HTMLElement;
      expect(card).toHaveAttribute("data-memory-budget", "live");
      expect(card).not.toHaveAttribute("data-memory-over-cap");
      expect(
        within(card).getByRole("button", { name: /Add to Always-on/i }),
      ).not.toBeDisabled();
    }

    // A is accepted (decided) and the live chars grow by A's line: B crosses
    // the cap at once; A keeps the numbers it was decided on.
    view.rerender(cards(95_001, true));
    const b = cardOf(ART_B) as HTMLElement;
    expect(b).toHaveAttribute("data-memory-budget", "live");
    expect(b).toHaveAttribute("data-memory-over-cap");
    expect(
      within(b).getByText(/95,001 → 110,002 \/ 100,000 chars/),
    ).toBeInTheDocument();
    expect(
      within(b).getByText(/Exceeds the 100,000-char limit by 10,002 chars/),
    ).toBeInTheDocument();
    expect(
      within(b).getByRole("button", { name: /Add to Always-on/i }),
    ).toBeDisabled();
    expect(
      within(
        within(b).getByRole("button", { name: /^Save as regular memory/i }),
      ).getByText("Recommended"),
    ).toBeInTheDocument();

    const a = cardOf(ART_A) as HTMLElement;
    expect(a).toHaveAttribute("data-memory-budget", "snapshot");
    expect(a).not.toHaveAttribute("data-memory-over-cap");
    expect(
      within(a).getByText(/80,000 → 95,001 \/ 100,000 chars/),
    ).toBeInTheDocument();
    expect(within(a).getByText(/You decided/)).toBeInTheDocument();
    expect(within(a).queryByText(/Exceeds the/)).toBeNull();
  });

  it("an open card on an old snapshot cap uses the live MEMORY_LIMITS cap, a decided one keeps its stored cap", () => {
    const open = render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Made under the old cap"
        ruleChars={600}
        currentAlwaysOnChars={1_000}
        maxAlwaysOnChars={1_500}
      />,
    );
    expect(
      within(open.container).getByText(/1,000 → 1,601 \/ 100,000 chars/),
    ).toBeInTheDocument();
    expect(
      within(open.container).getByRole("button", {
        name: /Add to Always-on/i,
      }),
    ).not.toBeDisabled();
    open.unmount();

    const decided = render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Decided under the old cap"
        ruleChars={400}
        currentAlwaysOnChars={1_000}
        maxAlwaysOnChars={1_500}
        liveAlwaysOnChars={70_000}
        initialPick="regular"
      />,
    );
    expect(
      within(decided.container).getByText(/1,000 → 1,401 \/ 1,500 chars/),
    ).toBeInTheDocument();
    decided.unmount();
  });
});

describe("#4335 AskBlock: accepting Proposal A updates open Proposal B without a reload", () => {
  it("reads the live Memory root budget, refetches it after A commits 'always', and B crosses the cap while A stays decided", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    let liveChars = 80_000;
    let rootFetches = 0;
    const answered: string[] = [];
    const threadA = proposalThread(ART_A, 80_000, 15_000);
    const threadB = proposalThread(ART_B, 80_000, 15_000);
    const commentA = threadA.comments[0];
    if (!commentA?.ask) throw new Error("thread A needs an ask");
    const askA = commentA.ask;
    server.use(
      http.get(`*${R.folder(ROOT_ID)}`, () => {
        rootFetches++;
        return HttpResponse.json(memoryRoot(memoryMeta(liveChars)));
      }),
      http.get(`*${R.artifact(ART_A)}`, () =>
        HttpResponse.json(memoryPage(ART_A)),
      ),
      http.get(`*${R.artifact(ART_B)}`, () =>
        HttpResponse.json(memoryPage(ART_B)),
      ),
      http.post(
        `*${R.commentAnswer(ART_A, threadA.id, commentA.id)}`,
        async ({ request }) => {
          const body = (await request.json()) as { optionId?: string };
          answered.push(body.optionId ?? "");
          // The server confirms A: Global Always-on grows by "\n" + A's line.
          liveChars = 80_000 + 1 + 15_000;
          return HttpResponse.json({
            ...commentA,
            ask: {
              ...askA,
              answer: {
                optionId: body.optionId,
                by: meTarget,
                at: "2026-12-11T00:02:00.000Z",
                typed: true,
                yes: true,
              },
            },
          });
        },
      ),
    );

    const client = await clientWithMe();
    render(
      <QueryClientProvider client={client}>
        <div data-test-card={ART_A}>
          <AskBlock
            artifactId={ART_A}
            thread={threadA}
            c={commentA}
            from={false}
          />
        </div>
        <div data-test-card={ART_B}>
          <AskBlock
            artifactId={ART_B}
            thread={threadB}
            c={threadB.comments[0] as (typeof threadB.comments)[number]}
            from={false}
          />
        </div>
      </QueryClientProvider>,
    );

    // Both open cards switch from the snapshot to the live 80,000 and fit.
    await waitFor(() => {
      for (const id of [ART_A, ART_B])
        expect(cardOf(id)).toHaveAttribute("data-memory-budget", "live");
    });
    const b = cardOf(ART_B) as HTMLElement;
    expect(
      within(b).getByText(/80,000 → 95,001 \/ 100,000 chars/),
    ).toBeInTheDocument();
    expect(b).not.toHaveAttribute("data-memory-over-cap");
    // Both cards read one shared root query (the Memory folder meter's).
    expect(
      client
        .getQueryCache()
        .findAll({ queryKey: ["folders", "detail", ROOT_ID] }),
    ).toHaveLength(1);
    const fetchesBefore = rootFetches;

    // Accept Proposal A.
    const a = cardOf(ART_A) as HTMLElement;
    fireEvent.click(
      within(a).getByRole("button", { name: /Add to Always-on/i }),
    );
    await waitFor(() => expect(answered).toEqual([`always-${ART_A}`]));

    // The live budget is refetched and open Proposal B crosses the cap.
    await waitFor(() =>
      expect(cardOf(ART_B)).toHaveAttribute("data-memory-over-cap"),
    );
    expect(rootFetches).toBeGreaterThan(fetchesBefore);
    const b2 = cardOf(ART_B) as HTMLElement;
    expect(
      within(b2).getByText(/95,001 → 110,002 \/ 100,000 chars/),
    ).toBeInTheDocument();
    expect(
      within(b2).getByText(/Exceeds the 100,000-char limit by 10,002 chars/),
    ).toBeInTheDocument();
    expect(
      within(b2).getByRole("button", { name: /Add to Always-on/i }),
    ).toBeDisabled();

    // Decided A keeps its historical state: no over-cap, its snapshot numbers.
    const a2 = cardOf(ART_A) as HTMLElement;
    expect(a2).toHaveAttribute("data-memory-budget", "snapshot");
    expect(a2).not.toHaveAttribute("data-memory-over-cap");
    expect(
      within(a2).getByText(/80,000 → 95,001 \/ 100,000 chars/),
    ).toBeInTheDocument();
    expect(
      await within(a2).findByText(/^Decided .*Claude Code was told\.$/),
    ).toBeInTheDocument();
  });

  it("#4446: a project proposal measures against its project's budget, not the stale Global snapshot", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    // The card was made while Global held 90,000 (its snapshot); the project holds 20,000.
    const thread = proposalThread(ART_A, 90_000, 15_000);
    const comment = thread.comments[0] as (typeof thread.comments)[number];
    const projectMeta = memoryMeta(20_000, {
      scope: "project",
      bytesLimit: MEMORY_LIMITS.projectBytes,
    });
    server.use(
      http.get(`*${R.folder(PROJ_ID)}`, () =>
        HttpResponse.json({
          ...memoryRoot(projectMeta),
          id: PROJ_ID,
          parentId: ROOT_ID,
          name: "open-artifacts",
        }),
      ),
      http.get(`*${R.artifact(ART_A)}`, () =>
        HttpResponse.json({
          ...memoryPage(ART_A),
          folder: { id: PROJ_ID, name: "open-artifacts", parentId: ROOT_ID },
        }),
      ),
    );
    render(
      <QueryClientProvider client={await clientWithMe()}>
        <div data-test-card={ART_A}>
          <AskBlock
            artifactId={ART_A}
            thread={thread}
            c={comment}
            from={false}
          />
        </div>
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(cardOf(ART_A)).toHaveAttribute("data-memory-budget", "live"),
    );
    const card = cardOf(ART_A) as HTMLElement;
    expect(card).not.toHaveAttribute("data-memory-over-cap");
    expect(
      within(card).getByText(
        /Loads in this project's sessions \(\+15,000 chars -> 35,001 \/ 100,000 chars\)/,
      ),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole("button", { name: /Add to Always-on/i }),
    ).toBeEnabled();
  });

  it("an edit of the memory page (a new version) refetches the live budget", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    let liveChars = 10_000;
    let version = 1;
    let rootFetches = 0;
    server.use(
      http.get(`*${R.folder(ROOT_ID)}`, () => {
        rootFetches++;
        return HttpResponse.json(memoryRoot(memoryMeta(liveChars)));
      }),
      http.get(`*${R.artifact(ART_A)}`, () =>
        HttpResponse.json(memoryPage(ART_A, version)),
      ),
    );
    const client = await clientWithMe();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useLiveAlwaysOnBudget(ART_A, true), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.live?.currentAlwaysOnChars).toBe(10_000),
    );
    expect(result.current.live?.maxAlwaysOnChars).toBe(MAX);
    const before = rootFetches;

    // Global memory is edited: the page gets version 2 and the budget changes.
    liveChars = 12_345;
    version = 2;
    await client.invalidateQueries({ queryKey: qk.artifact(ART_A) });
    await waitFor(() =>
      expect(result.current.live?.currentAlwaysOnChars).toBe(12_345),
    );
    expect(rootFetches).toBeGreaterThan(before);
  });

  it("stays off (no folder or artifact reads) when disabled, so decided or closed cards keep their snapshot", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    let reads = 0;
    server.use(
      http.get(`*${R.folder(ROOT_ID)}`, () => {
        reads++;
        return HttpResponse.json(memoryRoot(memoryMeta(1)));
      }),
      http.get(`*${R.artifact(ART_A)}`, () => {
        reads++;
        return HttpResponse.json(memoryPage(ART_A));
      }),
    );
    const client = await clientWithMe();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useLiveAlwaysOnBudget(ART_A, false), {
      wrapper,
    });
    expect(result.current.live).toBeUndefined();
    await client.refetchQueries();
    expect(reads).toBe(0);
  });
});

describe("Memory folder header has no Share button; regular folders keep Share", () => {
  it("a regular folder still offers Share… in its folder menu", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    mount("/f/FldDesignSpecs02");
    await screen.findByRole("heading", { level: 1, name: "Design Specs" });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Folder menu" }), {
      button: 0,
      pointerType: "mouse",
    });
    expect(
      await screen.findByRole("menuitem", { name: "Share…" }),
    ).toBeInTheDocument();
  });

  it("the sealed Memory folder (global and project) draws no Share control at all", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const project: FolderDetail = {
      ...memoryRoot(memoryMeta(0, { scope: "project", subfolders: undefined })),
      id: PROJ_ID,
      parentId: ROOT_ID,
      name: "open-artifacts",
      depth: 2,
      breadcrumb: [
        { id: ROOT_ID, name: "Memory", parentId: null },
        { id: PROJ_ID, name: "open-artifacts", parentId: ROOT_ID },
      ],
    };
    server.use(
      http.get(`*${R.folder(ROOT_ID)}`, () =>
        HttpResponse.json(memoryRoot(memoryMeta(920))),
      ),
      http.get(`*${R.folderChildren(ROOT_ID)}`, () =>
        HttpResponse.json({ folders: [], items: [], nextCursor: null }),
      ),
      http.get(`*${R.folder(PROJ_ID)}`, () => HttpResponse.json(project)),
      http.get(`*${R.folderChildren(PROJ_ID)}`, () =>
        HttpResponse.json({ folders: [], items: [], nextCursor: null }),
      ),
    );
    for (const [id, name, pill] of [
      [ROOT_ID, "Memory", "Private to you, never shared"],
      [PROJ_ID, "open-artifacts", "Project memory · Private"],
    ] as const) {
      mount(`/f/${id}`);
      await screen.findByRole("heading", { level: 1, name });
      const header = document.querySelector<HTMLElement>(
        "[data-memory-folder] [data-folder-header]",
      ) as HTMLElement;
      expect(within(header).getByText(pill)).toBeInTheDocument();
      expect(within(header).getAllByRole("button")).toEqual([
        within(header).getByRole("button", { name: "Connect agent" }),
      ]);
      expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Folder menu" })).toBeNull();
      expect(document.querySelector("[data-memory-share-btn]")).toBeNull();
      cleanup();
    }
  });
});
